/**
 * Heartbeat watchdog: scans active cameras for missed heartbeats, flips online_state to
 * offline, and detects possible pole/cable sabotage when a camera drops offline within
 * PRE_TAMPER_MOTION_WINDOW_MS of a motion/change hit (escalating to CRITICAL with the last
 * pre-offline frame attached and sealed as evidence).
 */
import crypto from 'node:crypto';
import { PRE_TAMPER_MOTION_WINDOW_MS } from '../../../shared/domain.js';
import type { EvidenceRecord } from '../../../shared/types.js';
import type { CameraStore } from '../cameraStore.js';
import type { EvidenceSigner } from '../evidence.js';
import { logger } from '../logger.js';
import { planNotificationsForIncident } from '../notifications/router.js';
import { ALL, type Store } from '../store.js';

export interface WatchdogDeps {
  cameraStore: CameraStore;
  store: Store;
  signer: EvidenceSigner;
  appBaseUrl: string;
  opsAlertEmail?: string | null;
  opsWebhookUrl?: string | null;
  now?: () => Date;
}

export interface WatchdogReport {
  checked: number;
  wentOffline: number;
  sabotageCritical: number;
}

export async function runHeartbeatWatchdogTick(deps: WatchdogDeps): Promise<WatchdogReport> {
  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const cameras = await deps.cameraStore.listAllCameras();
  let wentOffline = 0;
  let sabotageCritical = 0;

  for (const cam of cameras) {
    if (cam.status !== 'active') continue;
    const lastHbMs = cam.lastHeartbeatAt ? Date.parse(cam.lastHeartbeatAt) : null;
    if (lastHbMs === null) continue;
    const lagMs = nowMs - lastHbMs;
    const thresholdMs = cam.offlineThresholdS * 1000;

    if (lagMs <= thresholdMs) {
      if (cam.onlineState === 'offline') {
        await deps.cameraStore.updateCamera(cam.id, {
          onlineState: 'online',
          lastOnlineTransitionAt: nowIso
        });
      }
      continue;
    }

    if (cam.onlineState === 'offline') continue;

    // Camera just crossed the offline threshold!
    wentOffline += 1;
    const motionMs = cam.lastMotionAt ? Date.parse(cam.lastMotionAt) : null;
    const recentMotionBeforeDrop = motionMs !== null && lastHbMs - motionMs >= 0 && lastHbMs - motionMs <= PRE_TAMPER_MOTION_WINDOW_MS;
    const lowBatteryMonsoon = cam.batteryPct !== null && cam.batteryPct <= 15 && !cam.solarCharging;

    const severity = recentMotionBeforeDrop ? 'CRITICAL' : lowBatteryMonsoon ? 'LOW' : 'MEDIUM';
    if (recentMotionBeforeDrop) sabotageCritical += 1;

    await deps.cameraStore.updateCamera(cam.id, {
      onlineState: 'offline',
      lastOnlineTransitionAt: nowIso
    });

    const latestFrames = await deps.cameraStore.listLatestFrames(cam.id, 1);
    const preOfflineFrame = latestFrames[0] ?? null;
    const bucket = `offline:${Math.floor(nowMs / (30 * 60_000))}`;
    const title = recentMotionBeforeDrop
      ? 'Camera went offline immediately after motion — check pole'
      : lowBatteryMonsoon
        ? 'Camera entered low-battery offline sleep'
        : `Camera offline for over ${Math.round(cam.offlineThresholdS)} seconds`;
    const summary = recentMotionBeforeDrop
      ? `Heartbeat stopped ${Math.round((lastHbMs - (motionMs ?? lastHbMs)) / 1000)}s after motion was detected. Treated as possible sabotage.`
      : lowBatteryMonsoon
        ? `Battery dropped to ${cam.batteryPct}% with no solar charge.`
        : `No heartbeat received since ${cam.lastHeartbeatAt}.`;

    const { incident, created } = await deps.cameraStore.upsertOrOpenIncident(
      {
        id: `inc-${crypto.randomUUID().slice(0, 12)}`,
        propertyId: cam.propertyId,
        cameraId: cam.id,
        incidentType: 'HEARTBEAT_OFFLINE',
        severity,
        status: recentMotionBeforeDrop ? 'CONFIRMED' : lowBatteryMonsoon ? 'OPEN' : 'OPS_TRIAGE',
        title,
        summary,
        confidence: recentMotionBeforeDrop ? 0.92 : 0.85,
        firstFrameId: preOfflineFrame?.id ?? null,
        latestFrameId: preOfflineFrame?.id ?? null,
        dedupeBucket: bucket,
        slaDueAt: recentMotionBeforeDrop ? new Date(nowMs + 5 * 60_000).toISOString() : null
      },
      {
        fromStatus: null,
        toStatus: recentMotionBeforeDrop ? 'CONFIRMED' : lowBatteryMonsoon ? 'OPEN' : 'OPS_TRIAGE',
        actorKind: 'system',
        actorUserId: null,
        reason: recentMotionBeforeDrop ? 'pre_tamper_sabotage_detector' : 'heartbeat_timeout',
        metadata: { lagSeconds: Math.round(lagMs / 1000), batteryPct: cam.batteryPct }
      }
    );

    if (preOfflineFrame) {
      await deps.cameraStore.attachIncidentFrame(incident.id, preOfflineFrame.id, 'pre_offline');
      if (recentMotionBeforeDrop) await deps.cameraStore.lockFrames([preOfflineFrame.id]);
    }

    if (created && recentMotionBeforeDrop) {
      const prevSha256 = await deps.cameraStore.getLatestEvidenceSha256(cam.propertyId);
      const signed = deps.signer.sign({
        kind: 'HEARTBEAT_OFFLINE',
        propertyId: cam.propertyId,
        cameraId: cam.id,
        incidentId: incident.id,
        lastHeartbeatAt: cam.lastHeartbeatAt,
        lastMotionAt: cam.lastMotionAt,
        preOfflineFrameSha256: preOfflineFrame?.sha256Masked ?? preOfflineFrame?.sha256Raw ?? null,
        prevEvidenceSha256: prevSha256,
        detectedAt: nowIso
      });
      const ev: EvidenceRecord = {
        id: `EV-${crypto.randomUUID()}`,
        propertyId: cam.propertyId,
        kind: 'HEARTBEAT_OFFLINE',
        receivedAt: nowIso,
        ...signed
      };
      await deps.cameraStore.recordEvidence({
        ...ev,
        incidentId: incident.id,
        prevSha256,
        mediaSha256: preOfflineFrame?.sha256Masked ?? preOfflineFrame?.sha256Raw ?? null
      });
      await deps.cameraStore.transitionIncident(
        incident.id,
        { evidenceRecordId: ev.id },
        {
          fromStatus: incident.status,
          toStatus: incident.status,
          actorKind: 'system',
          actorUserId: null,
          reason: 'evidence_sealed',
          metadata: { evidenceRecordId: ev.id }
        }
      );
      await deps.store.updateProperty(cam.propertyId, ALL, (p) => {
        p.activity = [
          {
            id: `act-${crypto.randomUUID()}`,
            at: nowIso,
            category: 'CAMERA' as const,
            title: 'Camera offline immediately after motion',
            description: `${summary} Sealed evidence ${ev.id.slice(0, 12)}….`,
            severity: 'ALERT' as const
          },
          ...p.activity
        ].slice(0, 50);
      });
    }

    if (created && !lowBatteryMonsoon) {
      const property = await deps.store.getProperty(cam.propertyId, ALL);
      if (property) {
        const ownerUserId = await deps.store.findUserIdByEmail(property.owner.email);
        const pref = ownerUserId
          ? await deps.cameraStore.getNotificationPreference(ownerUserId, cam.propertyId)
          : undefined;
        const recentCount = await deps.cameraStore.countRecentOwnerAlerts(
          cam.propertyId,
          new Date(nowMs - 60 * 60_000).toISOString()
        );
        const planned = planNotificationsForIncident({
          incident,
          stage: recentMotionBeforeDrop ? 'confirmed' : 'opened',
          propertyName: property.name,
          ownerUserId: ownerUserId ?? null,
          ownerEmail: property.owner.email,
          ownerTimeZone: property.owner.timeZone,
          preference: pref ?? null,
          opsAlertEmail: deps.opsAlertEmail,
          opsWebhookUrl: deps.opsWebhookUrl,
          deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(cam.propertyId)}&tab=site`,
          recentOwnerAlertsLastHour: recentCount,
          now
        });
        for (const n of planned) {
          await deps.cameraStore.enqueueOutbox({
            incidentId: n.incidentId,
            propertyId: n.propertyId,
            recipientUserId: n.recipientUserId,
            recipientAddress: n.recipientAddress,
            channel: n.channel,
            templateKey: n.templateKey,
            payload: n.payload,
            dedupeKey: n.dedupeKey,
            priority: n.priority,
            nextAttemptAt: n.deferUntil ?? nowIso
          });
        }
      }
    }

    logger.warn('Camera offline detected', {
      cameraId: cam.id,
      propertyId: cam.propertyId,
      severity,
      lagSeconds: Math.round(lagMs / 1000)
    });
  }

  return { checked: cameras.length, wentOffline, sabotageCritical };
}
