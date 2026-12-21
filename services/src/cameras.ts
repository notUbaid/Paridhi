/**
 * Camera screening network REST routers:
 *   - /api/devices/*            Per-device authenticated ingest & closed-loop heartbeat
 *   - /api/properties/:id/*     Owner camera views, incidents, quick responses & alert prefs
 *   - /api/staff/*              Ops fleet provisioning, credential rotation, DPDP zone editor,
 *                               baseline approval, triage queue, incident review/resolve & DLQ
 *   - /api/webhooks/*           HMAC-verified Meta WhatsApp replies & email bounce receipts
 */
import crypto from 'node:crypto';
import express, { type RequestHandler, type Response, type Router } from 'express';
import {
  FALSE_POSITIVE_REASONS,
  type CameraConfig,
  type CameraRecord,
  type CameraVendorAdapter,
  type CameraView,
  type EnrichedCameraIncident,
  type IncidentStatus,
  type LightingRegime,
  type OwnerIncidentResponse,
  type ReviewVerdict,
  type SamplingProfile,
  type ZoneType
} from '../../shared/camera.js';
import { buildPropertyHealthDigest, renderDigestEmail } from './workers/digestWorker.js';
import {
  BACKFILL_THRESHOLD_MS,
  CLOCK_SKEW_WARN_MS,
  PHOTO_GEOFENCE_METERS,
  canTransitionIncident,
  computeJitteredDelayMs,
  distanceMeters,
  getLightingRegime,
  isValidNormalizedPolygon,
  selectAdaptiveSamplingProfile
} from '../../shared/domain.js';
import type { EvidenceRecord, StaffMember, Viewer } from '../../shared/types.js';
import { istDateString, type CameraStore, type NewZoneInput } from './cameraStore.js';
import { generateDeviceCredential, parseDeviceToken, verifyDeviceSecret } from './deviceAuth.js';
import type { EvidenceSigner } from './evidence.js';
import {
  HttpError,
  bearerToken,
  handle,
  notFound,
  readBool,
  readDate,
  readNumber,
  readText,
  requireText,
  safeEqual,
  type AddActivity
} from './http.js';
import { logger } from './logger.js';
import { planNotificationsForIncident } from './notifications/router.js';
import { verifyMetaWebhookSignature } from './notifications/whatsapp.js';
import { SlidingWindowRateLimiter, rateLimitMiddleware, type RateLimiter } from './rateLimit.js';
import { staffScopeOf } from './staff.js';
import { FRAME_MAGIC_CHECKS, FRAME_SIZE_LIMITS, type ObjectStorage } from './storage.js';
import { ALL, type Scope, type Store } from './store.js';

const VENDOR_ADAPTERS: CameraVendorAdapter[] = ['http_push', 'ftp_relay', 'rtsp_pull'];
const SAMPLING_PROFILES: SamplingProfile[] = ['solar_adaptive', 'rtsp_continuous', 'low_power_monsoon', 'pir_only'];
const ZONE_TYPES: ZoneType[] = ['include_roi', 'exclude_privacy', 'exclude_foliage', 'boundary_peg', 'entrance_gate'];
const LIGHTING_REGIMES: LightingRegime[] = ['day_clear', 'day_overcast', 'dusk_dawn', 'night_ir'];
const FRAME_TIERS = ['probe', 'keyframe', 'burst', 'evidence', 'crop'] as const;
const EXT_FOR_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/png': 'png',
  'video/mp4': 'mp4'
};

function extFromKey(key: string): string {
  const m = /\.([a-z0-9]{2,5})$/i.exec(key);
  return m ? m[1].toLowerCase() : 'jpg';
}

async function ensureReady(store: CameraStore): Promise<void> {
  const maybeReady = (store as CameraStore & { ready?: Promise<void> }).ready;
  if (maybeReady) await maybeReady;
}

const MAX_OTP_ATTEMPTS = 5;

export interface CameraRouterDeps {
  store: Store;
  cameraStore: CameraStore;
  storage: ObjectStorage;
  signer: EvidenceSigner;
  addActivity: AddActivity;
  now: () => Date;
  appBaseUrl: string;
  opsAlertEmail?: string | null;
  opsWebhookUrl?: string | null;
  emailWebhookSecret?: string | null;
  whatsappAppSecret?: string | null;
  whatsappVerifyToken?: string | null;
  rateLimiter?: RateLimiter;
}

const viewerOf = (res: Response) => res.locals.viewer as Viewer;
const staffOf = (res: Response) => res.locals.staff as StaffMember | undefined;

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'cam';
}

function ttlHoursForTier(tier: string): number | null {
  if (tier === 'probe') return 72;
  if (tier === 'keyframe') return 24 * 30;
  if (tier === 'burst' || tier === 'crop') return 24 * 90;
  return null;
}

function validCameraConfig(raw: unknown): CameraConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: CameraConfig = {};
  if (obj.dayProbeBaseSeconds !== undefined) out.dayProbeBaseSeconds = readNumber(obj.dayProbeBaseSeconds, 'config.dayProbeBaseSeconds', { min: 2, max: 3600 });
  if (obj.nightProbeBaseSeconds !== undefined) out.nightProbeBaseSeconds = readNumber(obj.nightProbeBaseSeconds, 'config.nightProbeBaseSeconds', { min: 5, max: 7200 });
  if (obj.lowPowerProbeBaseSeconds !== undefined) out.lowPowerProbeBaseSeconds = readNumber(obj.lowPowerProbeBaseSeconds, 'config.lowPowerProbeBaseSeconds', { min: 30, max: 14400 });
  if (obj.jitterMinFactor !== undefined) out.jitterMinFactor = readNumber(obj.jitterMinFactor, 'config.jitterMinFactor', { min: 0.2, max: 1 });
  if (obj.jitterMaxFactor !== undefined) out.jitterMaxFactor = readNumber(obj.jitterMaxFactor, 'config.jitterMaxFactor', { min: 1, max: 2.5 });
  if (obj.fastDiffThreshold !== undefined) out.fastDiffThreshold = readNumber(obj.fastDiffThreshold, 'config.fastDiffThreshold', { min: 0.02, max: 0.9 });
  if (obj.slowDiffThreshold !== undefined) out.slowDiffThreshold = readNumber(obj.slowDiffThreshold, 'config.slowDiffThreshold', { min: 0.02, max: 0.9 });
  if (obj.burstFramesOnHit !== undefined) out.burstFramesOnHit = Math.round(readNumber(obj.burstFramesOnHit, 'config.burstFramesOnHit', { min: 2, max: 15 }));
  if (obj.shadowAuditSampleRate !== undefined) out.shadowAuditSampleRate = readNumber(obj.shadowAuditSampleRate, 'config.shadowAuditSampleRate', { min: 0, max: 0.25 });
  if (obj.globalDailyVlmSpendCapUsd !== undefined) out.globalDailyVlmSpendCapUsd = readNumber(obj.globalDailyVlmSpendCapUsd, 'config.globalDailyVlmSpendCapUsd', { min: 0, max: 1000 });
  return out;
}

/* ---------------------------------------------------------------------------------------- */
/* Per-device authenticated camera API (/api/devices/*)                                     */
/* ---------------------------------------------------------------------------------------- */

export function createDeviceRouter(deps: CameraRouterDeps): Router {
  const router = express.Router();
  const limiter = deps.rateLimiter ?? new SlidingWindowRateLimiter();

  // Authenticate strictly ONE camera per credential; zero global blast radius.
  const authenticateDevice: RequestHandler = (req, res, next) => {
    const parsed = parseDeviceToken(bearerToken(req));
    if (!parsed) {
      next(new HttpError(401, 'Missing or malformed per-device camera token'));
      return;
    }
    deps.cameraStore
      .findCredentialByKeyIdentifier(parsed.keyIdentifier)
      .then(async (cred) => {
        if (!cred || cred.status === 'revoked') throw new HttpError(401, 'Camera credential revoked or unknown');
        if (cred.status === 'grace' && cred.expiresAt && Date.parse(cred.expiresAt) < deps.now().getTime()) {
          throw new HttpError(401, 'Rotated camera credential grace period has expired');
        }
        if (!verifyDeviceSecret(parsed.secret, cred.secretHash)) {
          throw new HttpError(401, 'Invalid camera credential');
        }
        const camera = await deps.cameraStore.getCamera(cred.cameraId);
        if (!camera || camera.status === 'decommissioned') {
          throw new HttpError(403, 'Camera is decommissioned');
        }
        await deps.cameraStore.touchCredential(cred.id, deps.now());
        res.locals.camera = camera;
        next();
      })
      .catch(next);
  };

  router.use(
    authenticateDevice,
    rateLimitMiddleware(limiter, {
      prefix: 'device',
      maxRequests: 120,
      windowMs: 60_000,
      keyFn: (req) => (req.res?.locals.camera as CameraRecord | undefined)?.id ?? req.ip ?? 'unknown'
    })
  );

  const cameraOf = (res: Response) => res.locals.camera as CameraRecord;

  router.get(
    '/config',
    handle(async (_req, res) => {
      const cam = cameraOf(res);
      const now = deps.now();
      const zones = await deps.cameraStore.listActiveZones(cam.id);
      const regime = getLightingRegime(cam.lat, cam.lng, now);
      const activeWindow = await deps.cameraStore.getActiveAuthorizedWindow(cam.propertyId, now.toISOString());
      res.json({
        cameraId: cam.id,
        propertyId: cam.propertyId,
        status: cam.status,
        samplingProfile: cam.samplingProfile,
        lightingRegime: regime,
        heartbeatIntervalS: cam.heartbeatIntervalS,
        nextProbeDelayMs: computeJitteredDelayMs(cam.samplingProfile, regime, Math.random, cam.config),
        privacyMaskVersion: zones.reduce((m, z) => Math.max(m, z.version), 1),
        activeAuthorizedWindow: activeWindow ?? null,
        burstRequested: cam.lastMotionAt !== null && now.getTime() - Date.parse(cam.lastMotionAt) < 30_000
      });
    })
  );

  router.post(
    '/heartbeat',
    handle(async (req, res) => {
      const cam = cameraOf(res);
      const now = deps.now();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const deviceAt = body.deviceAt ? readDate(body.deviceAt, 'deviceAt') : null;
      const clockSkewMs = deviceAt ? Math.abs(now.getTime() - Date.parse(deviceAt)) : null;
      const batteryPct = body.batteryPct !== undefined && body.batteryPct !== null ? Math.round(readNumber(body.batteryPct, 'batteryPct', { min: 0, max: 100 })) : null;
      const solarCharging = typeof body.solarCharging === 'boolean' ? body.solarCharging : cam.solarCharging;
      const signalDbm = body.signalDbm !== undefined && body.signalDbm !== null ? Math.round(readNumber(body.signalDbm, 'signalDbm', { min: -140, max: 0 })) : null;
      const tempC = body.tempC !== undefined && body.tempC !== null ? readNumber(body.tempC, 'tempC', { min: -30, max: 90 }) : null;
      const tamperOk = typeof body.tamperOk === 'boolean' ? body.tamperOk : true;
      const uploadQueueDepth = body.uploadQueueDepth !== undefined ? Math.max(0, Math.round(readNumber(body.uploadQueueDepth, 'uploadQueueDepth', { min: 0, max: 100_000 }))) : 0;
      const firmwareVersion = readText(body, 'firmwareVersion', { max: 60 }) ?? cam.firmwareVersion;

      const nextProfile = selectAdaptiveSamplingProfile({
        samplingProfile: cam.samplingProfile,
        batteryPct: batteryPct ?? cam.batteryPct,
        solarCharging
      });

      await deps.cameraStore.recordHeartbeat({
        cameraId: cam.id,
        serverReceivedAt: now.toISOString(),
        deviceAt,
        clockSkewMs,
        batteryPct,
        solarCharging,
        signalDbm,
        tempC,
        tamperOk,
        samplingProfile: nextProfile,
        uploadQueueDepth
      });

      const becameActive = cam.status === 'provisioning';
      await deps.cameraStore.updateCamera(cam.id, {
        status: becameActive ? 'active' : cam.status,
        onlineState: 'online',
        batteryPct: batteryPct ?? cam.batteryPct,
        solarCharging,
        signalDbm: signalDbm ?? cam.signalDbm,
        tempC: tempC ?? cam.tempC,
        tamperSwitchNormal: tamperOk,
        firmwareVersion,
        samplingProfile: nextProfile,
        lastHeartbeatAt: now.toISOString(),
        lastOnlineTransitionAt: cam.onlineState !== 'online' ? now.toISOString() : cam.lastOnlineTransitionAt
      });

      await deps.cameraStore.incrementDailyUsage(cam.id, istDateString(now), { heartbeatsReceived: 1 });

      // Immediate enclosure tamper switch alert!
      if (!tamperOk) {
        const bucket = `tamper:${Math.floor(now.getTime() / (30 * 60_000))}`;
        await deps.cameraStore.upsertOrOpenIncident(
          {
            id: `inc-${crypto.randomUUID().slice(0, 12)}`,
            propertyId: cam.propertyId,
            cameraId: cam.id,
            incidentType: 'CAMERA_TAMPER',
            severity: 'CRITICAL',
            status: 'CONFIRMED',
            title: 'Camera enclosure tamper switch tripped',
            summary: `Enclosure open/tamper signal received from ${cam.id}. Dispatch an inspector to check the pole.`,
            confidence: 1,
            firstFrameId: null,
            latestFrameId: null,
            dedupeBucket: bucket,
            slaDueAt: new Date(now.getTime() + 5 * 60_000).toISOString()
          },
          {
            fromStatus: null,
            toStatus: 'CONFIRMED',
            actorKind: 'system',
            actorUserId: null,
            reason: 'hardware_tamper_switch',
            metadata: { batteryPct, signalDbm }
          }
        );
      }

      const regime = getLightingRegime(cam.lat, cam.lng, now);
      const activeWindow = await deps.cameraStore.getActiveAuthorizedWindow(cam.propertyId, now.toISOString());
      res.json({
        ok: true,
        serverTime: now.toISOString(),
        clockSkewWarn: clockSkewMs !== null && clockSkewMs > CLOCK_SKEW_WARN_MS,
        samplingProfile: nextProfile,
        nextHeartbeatInS: cam.heartbeatIntervalS,
        nextProbeDelayMs: computeJitteredDelayMs(nextProfile, regime, Math.random, cam.config),
        burstRequested: cam.lastMotionAt !== null && now.getTime() - Date.parse(cam.lastMotionAt) < 30_000,
        activeAuthorizedWindow: activeWindow ?? null
      });
    })
  );

  router.post(
    '/frames/upload-url',
    handle(async (req, res) => {
      const cam = cameraOf(res);
      if (cam.status === 'paused') throw new HttpError(409, 'Camera is paused');
      const now = deps.now();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const idempotencyKey = requireText(body, 'idempotencyKey', 160);
      if (idempotencyKey.length < 8) throw new HttpError(400, '"idempotencyKey" must be at least 8 characters');
      const tier = requireText(body, 'tier', 20) as (typeof FRAME_TIERS)[number];
      if (!FRAME_TIERS.includes(tier)) throw new HttpError(400, `"tier" must be one of ${FRAME_TIERS.join(', ')}`);
      const contentType = requireText(body, 'contentType', 40);
      const ext = EXT_FOR_TYPE[contentType];
      if (!ext) throw new HttpError(415, 'Unsupported contentType. Use image/jpeg, image/webp, image/png, or video/mp4.');
      const sizeBytes = Math.round(readNumber(body.sizeBytes, 'sizeBytes', { min: 1, max: FRAME_SIZE_LIMITS[tier] }));
      const sha256Raw = requireText(body, 'sha256Raw', 64).toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha256Raw)) throw new HttpError(400, '"sha256Raw" must be a 64-character hex SHA-256');

      const existing = await deps.cameraStore.getFrameByIdempotencyKey(idempotencyKey);
      if (existing) {
        res.json({ duplicate: true, frame: existing });
        return;
      }

      const usage = await deps.cameraStore.getDailyUsage(cam.id, istDateString(now));
      if (usage.bytesIngested + sizeBytes > cam.dailyByteBudget && tier === 'probe') {
        throw new HttpError(429, 'Camera daily probe byte budget reached');
      }

      const frameId = `frm-${crypto.randomUUID().slice(0, 16)}`;
      const storageKey = `staging/${cam.id}/${frameId}.${ext}`;
      const presigned = await deps.storage.presignPut(storageKey, contentType, sizeBytes, 300);
      res.status(201).json({
        duplicate: false,
        frameId,
        storageKey,
        uploadUrl: presigned.url,
        headers: presigned.headers,
        expiresInS: presigned.expiresInS
      });
    })
  );

  router.post(
    '/frames/finalize',
    handle(async (req, res) => {
      const cam = cameraOf(res);
      const now = deps.now();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const frameId = requireText(body, 'frameId', 80);
      const storageKey = requireText(body, 'storageKey', 512);
      const idempotencyKey = requireText(body, 'idempotencyKey', 160);
      const tier = requireText(body, 'tier', 20) as (typeof FRAME_TIERS)[number];
      const expectedSha256 = requireText(body, 'sha256Raw', 64).toLowerCase();
      const contentType = requireText(body, 'contentType', 40) as 'image/jpeg' | 'image/webp' | 'image/png' | 'video/mp4';
      const burstGroupId = readText(body, 'burstGroupId', { max: 80 }) ?? null;
      const width = body.width !== undefined && body.width !== null ? Math.round(readNumber(body.width, 'width', { min: 16, max: 8192 })) : null;
      const height = body.height !== undefined && body.height !== null ? Math.round(readNumber(body.height, 'height', { min: 16, max: 8192 })) : null;
      const deviceCapturedAt = body.deviceCapturedAt ? readDate(body.deviceCapturedAt, 'deviceCapturedAt') : null;

      if (!FRAME_TIERS.includes(tier) || !EXT_FOR_TYPE[contentType]) {
        throw new HttpError(400, 'Invalid tier or contentType');
      }
      if (!storageKey.startsWith(`staging/${cam.id}/`)) {
        throw new HttpError(403, 'storageKey does not belong to this camera');
      }

      const existing = await deps.cameraStore.getFrameByIdempotencyKey(idempotencyKey);
      if (existing) {
        res.status(200).json({ duplicate: true, frame: existing, jobId: null });
        return;
      }

      const uploaded = await deps.storage.get(storageKey);
      if (!uploaded) throw new HttpError(400, 'Uploaded frame not found in staging storage');
      if (uploaded.data.length > FRAME_SIZE_LIMITS[tier]) {
        await deps.storage.delete(storageKey).catch(() => undefined);
        throw new HttpError(413, 'Uploaded frame exceeds tier size limit');
      }
      if (uploaded.sha256 !== expectedSha256) {
        await deps.storage.delete(storageKey).catch(() => undefined);
        throw new HttpError(400, 'SHA-256 mismatch between upload metadata and stored object');
      }
      const magicOk = FRAME_MAGIC_CHECKS[contentType]?.(uploaded.data) ?? false;
      if (!magicOk) {
        await deps.storage.delete(storageKey).catch(() => undefined);
        throw new HttpError(415, 'Stored object failed image/video magic-byte verification');
      }

      const clockSkewMs = deviceCapturedAt ? now.getTime() - Date.parse(deviceCapturedAt) : null;
      // Future timestamps (>5 min) are flagged and clamped back to server time for sorting.
      const backfilled = clockSkewMs !== null && clockSkewMs > BACKFILL_THRESHOLD_MS;
      const effectiveAt = deviceCapturedAt && clockSkewMs !== null && clockSkewMs >= -CLOCK_SKEW_WARN_MS
        ? new Date(deviceCapturedAt)
        : now;
      const regime = getLightingRegime(cam.lat, cam.lng, effectiveAt);
      const dayPath = now.toISOString().slice(0, 10).replace(/-/g, '/');
      const finalPrefix = tier === 'evidence' ? 'evidence' : tier === 'probe' ? 'probes' : tier === 'keyframe' ? 'keyframes' : 'incidents';
      const finalKey = `${finalPrefix}/${cam.propertyId}/${cam.id}/${dayPath}/${frameId}.${EXT_FOR_TYPE[contentType]}`;

      await deps.storage.copy(storageKey, finalKey, { lock: tier === 'evidence' });
      await deps.storage.delete(storageKey).catch(() => undefined);

      const zones = await deps.cameraStore.listActiveZones(cam.id);
      const privacyMaskVersion = zones.reduce((m, z) => Math.max(m, z.version), 1);
      const activeWindow = await deps.cameraStore.getActiveAuthorizedWindow(cam.propertyId, effectiveAt.toISOString());
      const ttlHours = ttlHoursForTier(tier);
      const expiresAt = ttlHours !== null ? new Date(now.getTime() + ttlHours * 3600_000).toISOString() : null;

      const { frame, duplicate } = await deps.cameraStore.createFrame({
        id: frameId,
        cameraId: cam.id,
        propertyId: cam.propertyId,
        idempotencyKey,
        tier,
        storageBucket: deps.storage.bucket,
        storageKey: finalKey,
        contentType,
        width,
        height,
        sizeBytes: uploaded.data.length,
        sha256Raw: uploaded.sha256,
        privacyMaskVersion,
        lightingRegime: regime,
        deviceCapturedAt,
        serverReceivedAt: now.toISOString(),
        clockSkewMs,
        backfilled,
        isAuthorizedWindow: Boolean(activeWindow),
        retentionLock: tier === 'evidence',
        expiresAt,
        burstGroupId
      });

      if (duplicate) {
        res.status(200).json({ duplicate: true, frame, jobId: null });
        return;
      }

      if (!backfilled) {
        await deps.cameraStore.updateCamera(cam.id, {
          lastFrameAt: now.toISOString(),
          lastHeartbeatAt: now.toISOString(),
          onlineState: 'online',
          status: cam.status === 'provisioning' ? 'active' : cam.status
        });
      }

      await deps.cameraStore.incrementDailyUsage(cam.id, istDateString(now), {
        probesCount: tier === 'probe' ? 1 : 0,
        burstsCount: tier === 'burst' ? 1 : 0,
        bytesIngested: uploaded.data.length
      });

      let jobId: number | null = null;
      if (tier === 'probe' || tier === 'burst' || tier === 'keyframe') {
        jobId = await deps.cameraStore.enqueueScreeningJob({
          frameId: frame.id,
          cameraId: cam.id,
          propertyId: cam.propertyId,
          jobType: tier === 'burst' ? 'screen_burst' : 'screen_probe',
          priority: tier === 'burst' ? 10 : backfilled ? 70 : 50
        });
      }

      res.status(201).json({ duplicate: false, frame, jobId });
    })
  );

  return router;
}

/* ---------------------------------------------------------------------------------------- */
/* Owner camera, incidents & notification preference routes (/api/properties/:id/*)         */
/* ---------------------------------------------------------------------------------------- */

export function createOwnerCameraRouter(deps: CameraRouterDeps, demo: boolean): Router {
  const router = express.Router();
  const scopeOf = (res: Response): Scope => (demo ? ALL : { kind: 'owner', userId: viewerOf(res).userId! });

  async function enrichIncidents(incidents: Awaited<ReturnType<CameraStore['listIncidentsForProperty']>>): Promise<EnrichedCameraIncident[]> {
    const out: EnrichedCameraIncident[] = [];
    for (const inc of incidents) {
      const refs = await deps.cameraStore.listIncidentFrames(inc.id);
      const frames = await Promise.all(
        refs.map(async (r) => ({
          frameId: r.frameId,
          role: r.role,
          boxes: r.boxes,
          url: r.frame.deletedFromStorageAt ? null : await deps.storage.presignGet(r.frame.storageKey, 900),
          capturedAt: r.frame.deviceCapturedAt ?? r.frame.serverReceivedAt,
          sha256: r.frame.sha256Masked ?? r.frame.sha256Raw
        }))
      );
      const baseline = inc.baselineId
        ? (await deps.cameraStore.listBaselines(inc.cameraId)).find((b) => b.id === inc.baselineId)
        : undefined;
      const latestScreening = inc.latestFrameId
        ? (await deps.cameraStore.listScreeningRunsForFrame(inc.latestFrameId))[0] ?? null
        : null;
      out.push({
        ...inc,
        frames,
        baselineUrl: baseline ? await deps.storage.presignGet(baseline.storageKey, 900) : null,
        latestScreening
      });
    }
    return out;
  }

  router.get(
    '/properties/:id/cameras',
    handle(async (req, res) => {
      await ensureReady(deps.cameraStore);
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const cams = await deps.cameraStore.listCamerasForProperty(property.id);
      const now = deps.now();
      const views: CameraView[] = await Promise.all(
        cams.map(async (camera) => {
          const zones = await deps.cameraStore.listActiveZones(camera.id);
          const latest = (await deps.cameraStore.listLatestFrames(camera.id, 1))[0];
          const regime = getLightingRegime(camera.lat, camera.lng, now);
          const baseline =
            (await deps.cameraStore.getActiveBaseline(camera.id, regime)) ??
            (await deps.cameraStore.listBaselines(camera.id)).find((b) => b.isActive);
          const openIncidents = (await deps.cameraStore.listIncidentsForProperty(property.id)).filter(
            (i) => i.cameraId === camera.id && !['FALSE_POSITIVE', 'AUTHORIZED', 'RESOLVED'].includes(i.status)
          );
          return {
            camera,
            zones,
            latestFrameUrl: latest && !latest.deletedFromStorageAt ? await deps.storage.presignGet(latest.storageKey, 900) : null,
            latestFrameAt: latest ? (latest.deviceCapturedAt ?? latest.serverReceivedAt) : null,
            baselineUrl: baseline ? await deps.storage.presignGet(baseline.storageKey, 900) : null,
            baselineAt: baseline?.createdAt ?? null,
            privacyMaskActive: zones.some((z) => z.zoneType === 'exclude_privacy'),
            activeAuthorizedWindow: (await deps.cameraStore.getActiveAuthorizedWindow(property.id, now.toISOString())) ?? null,
            recentHeartbeats: await deps.cameraStore.listRecentHeartbeats(camera.id, 24),
            openIncidentCount: openIncidents.length,
            todayUsage: await deps.cameraStore.getDailyUsage(camera.id, istDateString(now))
          };
        })
      );
      res.json({ cameras: views });
    })
  );

  router.get(
    '/properties/:id/incidents',
    handle(async (req, res) => {
      await ensureReady(deps.cameraStore);
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const status = readText(req.query, 'status', { max: 30 }) as IncidentStatus | undefined;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 30) || 30));
      const incidents = await deps.cameraStore.listIncidentsForProperty(property.id, { status, limit });
      res.json({ incidents: await enrichIncidents(incidents) });
    })
  );

  router.post(
    '/properties/:id/incidents/:incidentId/respond',
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const response = requireText(req.body, 'response', 20) as OwnerIncidentResponse;
      if (!['authorized', 'not_me', 'acknowledged'].includes(response)) {
        throw new HttpError(400, '"response" must be authorized, not_me, or acknowledged');
      }
      const note = readText(req.body, 'note', { max: 500 }) ?? '';
      const inc = await deps.cameraStore.getIncident(String(req.params.incidentId));
      if (!inc || inc.propertyId !== property.id) throw new HttpError(404, 'Incident not found');

      const now = deps.now();
      const actorId = demo ? null : viewerOf(res).userId;
      const nextStatus: IncidentStatus =
        response === 'authorized' && canTransitionIncident(inc.status, 'AUTHORIZED', 'owner')
          ? 'AUTHORIZED'
          : response === 'not_me' && canTransitionIncident(inc.status, 'OPS_TRIAGE', 'ops')
            ? 'OPS_TRIAGE'
            : inc.status;

      const updated = await deps.cameraStore.transitionIncident(
        inc.id,
        {
          status: nextStatus,
          severity: response === 'not_me' && inc.severity !== 'CRITICAL' ? 'HIGH' : inc.severity,
          ownerResponse: response,
          ownerRespondedAt: now.toISOString()
        },
        {
          fromStatus: inc.status,
          toStatus: nextStatus,
          actorKind: 'owner',
          actorUserId: actorId,
          reason: `owner_${response}${note ? `: ${note}` : ''}`,
          metadata: { response }
        }
      );

      if (response === 'not_me' && updated && deps.opsAlertEmail) {
        await deps.cameraStore.enqueueOutbox({
          incidentId: updated.id,
          propertyId: property.id,
          recipientUserId: null,
          recipientAddress: deps.opsAlertEmail,
          channel: 'email',
          templateKey: 'paridhi_owner_escalated',
          payload: {
            subject: `[URGENT] Owner rejected activity on ${property.name}`,
            summary: `Owner marked incident ${updated.title} as NOT authorized. ${note}`.trim(),
            deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/staff`
          },
          dedupeKey: `${updated.id}:owner_not_me:ops`,
          priority: 1
        });
      }

      res.json({ incident: updated });
    })
  );

  if (demo) return router;

  router.get(
    '/properties/:id/notification-preferences',
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const userId = viewerOf(res).userId!;
      const pref = (await deps.cameraStore.getNotificationPreference(userId, property.id)) ?? {
        userId,
        propertyId: property.id,
        emailEnabled: true,
        whatsappEnabled: false,
        whatsappPhoneE164: null,
        whatsappVerifiedAt: null,
        smsFallbackEnabled: false,
        smsPhoneE164: null,
        pushEnabled: false,
        quietHoursStart: '22:00',
        quietHoursEnd: '07:00',
        bypassQuietForCritical: true,
        digestCadence: 'weekly',
        updatedAt: deps.now().toISOString()
      };
      res.json({ preference: pref });
    })
  );

  router.put(
    '/properties/:id/notification-preferences',
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const userId = viewerOf(res).userId!;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const existing = await deps.cameraStore.getNotificationPreference(userId, property.id);
      const waPhone = readText(body, 'whatsappPhoneE164', { max: 20 }) ?? null;
      const smsPhone = readText(body, 'smsPhoneE164', { max: 20 }) ?? null;
      const e164 = /^\+[1-9][0-9]{7,14}$/;
      if (waPhone && !e164.test(waPhone)) throw new HttpError(400, '"whatsappPhoneE164" must be E.164 format, e.g. +14085550192');
      if (smsPhone && !e164.test(smsPhone)) throw new HttpError(400, '"smsPhoneE164" must be E.164 format, e.g. +14085550192');
      const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
      const quietStart = readText(body, 'quietHoursStart', { max: 8 }) ?? null;
      const quietEnd = readText(body, 'quietHoursEnd', { max: 8 }) ?? null;
      if (quietStart && !hhmm.test(quietStart)) throw new HttpError(400, '"quietHoursStart" must be HH:MM');
      if (quietEnd && !hhmm.test(quietEnd)) throw new HttpError(400, '"quietHoursEnd" must be HH:MM');
      const digest = (readText(body, 'digestCadence', { max: 12 }) ?? 'weekly') as 'off' | 'daily' | 'weekly';
      if (!['off', 'daily', 'weekly'].includes(digest)) throw new HttpError(400, '"digestCadence" must be off, daily, or weekly');

      // Changing the phone number resets WhatsApp verification.
      const verifiedAt = waPhone && waPhone === existing?.whatsappPhoneE164 ? existing.whatsappVerifiedAt : null;
      const saved = await deps.cameraStore.upsertNotificationPreference({
        userId,
        propertyId: property.id,
        emailEnabled: body.emailEnabled !== undefined ? readBool(body, 'emailEnabled') : (existing?.emailEnabled ?? true),
        whatsappEnabled: body.whatsappEnabled !== undefined ? readBool(body, 'whatsappEnabled') : (existing?.whatsappEnabled ?? false),
        whatsappPhoneE164: waPhone,
        whatsappVerifiedAt: verifiedAt,
        smsFallbackEnabled: body.smsFallbackEnabled !== undefined ? readBool(body, 'smsFallbackEnabled') : (existing?.smsFallbackEnabled ?? false),
        smsPhoneE164: smsPhone,
        pushEnabled: body.pushEnabled !== undefined ? readBool(body, 'pushEnabled') : (existing?.pushEnabled ?? false),
        quietHoursStart: quietStart,
        quietHoursEnd: quietEnd,
        bypassQuietForCritical:
          body.bypassQuietForCritical !== undefined ? readBool(body, 'bypassQuietForCritical') : (existing?.bypassQuietForCritical ?? true),
        digestCadence: digest
      });
      res.json({ preference: saved });
    })
  );

  // Two-step WhatsApp phone verification so unverified numbers can never receive private plot alerts.
  router.post(
    '/properties/:id/notification-preferences/verify-whatsapp',
    rateLimitMiddleware(deps.rateLimiter ?? new SlidingWindowRateLimiter(), {
      prefix: 'wa-otp-req',
      maxRequests: 5,
      windowMs: 15 * 60_000,
      keyFn: (req) => `${req.res?.locals.viewer?.userId ?? req.ip}:${req.params.id}`
    }),
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const userId = viewerOf(res).userId!;
      const pref = await deps.cameraStore.getNotificationPreference(userId, property.id);
      const phone = readText(req.body, 'phone', { max: 20 }) ?? pref?.whatsappPhoneE164;
      if (!phone || !/^\+[1-9][0-9]{7,14}$/.test(phone)) {
        throw new HttpError(400, 'Enter a valid E.164 WhatsApp number, e.g. +14085550192');
      }
      const nowMs = deps.now().getTime();
      const code = String(crypto.randomInt(100000, 1000000));
      const codeHash = crypto.createHash('sha256').update(code).digest('hex');
      await deps.cameraStore.saveWhatsappOtp({
        userId,
        propertyId: property.id,
        phoneE164: phone,
        codeHash,
        expiresAtIso: new Date(nowMs + 10 * 60_000).toISOString()
      });
      await deps.cameraStore.enqueueOutbox({
        incidentId: null,
        propertyId: property.id,
        recipientUserId: userId,
        recipientAddress: phone,
        channel: 'whatsapp',
        templateKey: 'paridhi_whatsapp_verify',
        payload: { templateParams: [code], summary: `Your Paridhi verification code is ${code}` },
        dedupeKey: `wa-otp:${userId}:${property.id}:${phone}:${codeHash.slice(0, 8)}`,
        priority: 10,
        nextAttemptAt: deps.now().toISOString()
      });
      res.status(202).json({ sent: true, expiresInS: 600 });
    })
  );

  router.post(
    '/properties/:id/notification-preferences/confirm-whatsapp',
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const userId = viewerOf(res).userId!;
      const code = requireText(req.body, 'code', 10);
      const nowMs = deps.now().getTime();
      const record = await deps.cameraStore.getWhatsappOtp(userId, property.id);
      if (!record || Date.parse(record.expiresAtIso) < nowMs) {
        await deps.cameraStore.deleteWhatsappOtp(userId, property.id);
        throw new HttpError(400, 'Verification code expired or not requested');
      }
      const suppliedHash = crypto.createHash('sha256').update(code).digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(suppliedHash), Buffer.from(record.codeHash))) {
        const attempts = await deps.cameraStore.incrementWhatsappOtpAttempt(userId, property.id);
        if (attempts >= MAX_OTP_ATTEMPTS) {
          await deps.cameraStore.deleteWhatsappOtp(userId, property.id);
          throw new HttpError(429, 'Too many wrong codes. Please request a new code.');
        }
        throw new HttpError(400, 'Incorrect verification code');
      }
      await deps.cameraStore.deleteWhatsappOtp(userId, property.id);
      const existing = await deps.cameraStore.getNotificationPreference(userId, property.id);
      const saved = await deps.cameraStore.upsertNotificationPreference({
        userId,
        propertyId: property.id,
        emailEnabled: existing?.emailEnabled ?? true,
        whatsappEnabled: true,
        whatsappPhoneE164: record.phoneE164,
        whatsappVerifiedAt: deps.now().toISOString(),
        smsFallbackEnabled: existing?.smsFallbackEnabled ?? false,
        smsPhoneE164: existing?.smsPhoneE164 ?? null,
        pushEnabled: existing?.pushEnabled ?? false,
        quietHoursStart: existing?.quietHoursStart ?? '22:00',
        quietHoursEnd: existing?.quietHoursEnd ?? '07:00',
        bypassQuietForCritical: existing?.bypassQuietForCritical ?? true,
        digestCadence: existing?.digestCadence ?? 'weekly'
      });
      res.json({ preference: saved });
    })
  );

  router.post(
    '/properties/:id/digest/send',
    rateLimitMiddleware(deps.rateLimiter ?? new SlidingWindowRateLimiter(), {
      prefix: 'digest-send',
      maxRequests: 4,
      windowMs: 60 * 60_000,
      keyFn: (req) => `${req.res?.locals.viewer?.userId ?? req.ip}:${req.params.id}`
    }),
    handle(async (req, res) => {
      const property = await deps.store.getProperty(String(req.params.id), scopeOf(res));
      if (!property) throw notFound();
      const rawCadence = readText(req.body, 'cadence', { max: 12 }) ?? 'daily';
      const cadence: 'daily' | 'weekly' = rawCadence === 'weekly' ? 'weekly' : 'daily';
      const now = deps.now();
      const cams = await deps.cameraStore.listCamerasForProperty(property.id);
      const usages = await Promise.all(cams.map((c) => deps.cameraStore.getDailyUsage(c.id, istDateString(now))));
      const incidents = await deps.cameraStore.listIncidentsForProperty(property.id, { limit: 50 });
      const docs = await deps.store.listDocuments(property.id);
      const digest = await buildPropertyHealthDigest({
        property,
        cameras: cams,
        usages,
        incidents,
        documentCount: docs.length,
        cadence,
        now,
        groqApiKey: process.env.GROQ_API_KEY?.trim() || null,
        groqModel: process.env.GROQ_DIGEST_MODEL?.trim() || 'qwen/qwen3.8-27b'
      });
      const rendered = renderDigestEmail(digest, deps.appBaseUrl);
      const queued = await deps.cameraStore.enqueueOutbox({
        incidentId: null,
        propertyId: property.id,
        recipientUserId: viewerOf(res).userId,
        recipientAddress: property.owner.email,
        channel: 'email',
        templateKey: 'paridhi_property_digest_manual',
        payload: {
          subject: rendered.subject,
          summary: digest.narrative,
          bodyText: rendered.bodyText,
          bodyHtml: rendered.bodyHtml,
          deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(property.id)}&tab=site`
        },
        dedupeKey: `digest-manual:${property.id}:${viewerOf(res).userId}:${Math.floor(now.getTime() / 60_000)}`,
        priority: 30,
        nextAttemptAt: now.toISOString()
      });
      res.status(202).json({ queued: Boolean(queued), digest });
    })
  );

  // Web Push VAPID browser subscriptions (Track A8).
  router.post(
    '/push/subscriptions',
    handle(async (req, res) => {
      const userId = viewerOf(res).userId!;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const endpoint = requireText(body, 'endpoint', 1000);
      const keys = (body.keys ?? {}) as Record<string, unknown>;
      const p256dh = requireText(keys, 'p256dh', 200);
      const auth = requireText(keys, 'auth', 100);
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw new HttpError(400, 'Invalid push endpoint URL');
      }
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol !== 'https:' && !isLocal) {
        throw new HttpError(400, 'Push endpoint must use HTTPS');
      }
      await deps.cameraStore.upsertPushSubscription({
        id: `ps-${crypto.randomUUID().slice(0, 12)}`,
        userId,
        endpoint,
        p256dh,
        authSecret: auth
      });
      res.status(201).json({ subscribed: true });
    })
  );

  router.delete(
    '/push/subscriptions',
    handle(async (req, res) => {
      const userId = viewerOf(res).userId!;
      const endpoint = requireText(req.body, 'endpoint', 1000);
      await deps.cameraStore.deletePushSubscription(endpoint, userId);
      res.status(204).end();
    })
  );

  return router;
}

/* ---------------------------------------------------------------------------------------- */
/* Staff Ops Console Camera & Triage routes (/api/staff/*)                                  */
/* ---------------------------------------------------------------------------------------- */

export function createStaffCameraRouter(deps: CameraRouterDeps): Router {
  const router = express.Router();

  function allow(res: Response, ...roles: ('ops' | 'inspector' | 'advocate')[]) {
    const viewer = viewerOf(res);
    if (!viewer.staffRole || !roles.includes(viewer.staffRole)) {
      throw new HttpError(403, 'Your role cannot do this');
    }
  }

  router.post(
    '/properties/:id/cameras',
    handle(async (req, res) => {
      allow(res, 'ops');
      const property = await deps.store.getProperty(String(req.params.id), ALL);
      if (!property) throw notFound();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const vendorAdapter = requireText(body, 'vendorAdapter', 20) as CameraVendorAdapter;
      if (!VENDOR_ADAPTERS.includes(vendorAdapter)) {
        throw new HttpError(400, `"vendorAdapter" must be one of ${VENDOR_ADAPTERS.join(', ')}`);
      }
      const samplingProfile = (readText(body, 'samplingProfile', { max: 30 }) ?? 'solar_adaptive') as SamplingProfile;
      if (!SAMPLING_PROFILES.includes(samplingProfile)) {
        throw new HttpError(400, `"samplingProfile" must be one of ${SAMPLING_PROFILES.join(', ')}`);
      }
      const deviceModel = requireText(body, 'deviceModel', 120);
      const cameraId = readText(body, 'id', { max: 60 }) ?? `cam-${slug(property.id)}-${crypto.randomBytes(2).toString('hex')}`;
      const camera = await deps.cameraStore.createCamera({
        id: cameraId,
        propertyId: property.id,
        vendorAdapter,
        deviceModel,
        carrier: readText(body, 'carrier', { max: 60 }) ?? '',
        poleHeightMeters: body.poleHeightMeters !== undefined ? readNumber(body.poleHeightMeters, 'poleHeightMeters', { min: 1, max: 20 }) : 4.5,
        lat: body.lat !== undefined ? readNumber(body.lat, 'lat', { min: 6, max: 37 }) : property.location.center.lat,
        lng: body.lng !== undefined ? readNumber(body.lng, 'lng', { min: 68, max: 98 }) : property.location.center.lng,
        headingDeg: body.headingDeg !== undefined && body.headingDeg !== null ? readNumber(body.headingDeg, 'headingDeg', { min: 0, max: 360 }) : null,
        samplingProfile,
        heartbeatIntervalS: body.heartbeatIntervalS !== undefined ? Math.round(readNumber(body.heartbeatIntervalS, 'heartbeatIntervalS', { min: 15, max: 3600 })) : 60,
        offlineThresholdS: body.offlineThresholdS !== undefined ? Math.round(readNumber(body.offlineThresholdS, 'offlineThresholdS', { min: 45, max: 7200 })) : 120,
        dailyVlmBudget: body.dailyVlmBudget !== undefined ? Math.round(readNumber(body.dailyVlmBudget, 'dailyVlmBudget', { min: 0, max: 1000 })) : 40,
        hourlyVlmLimit: body.hourlyVlmLimit !== undefined ? Math.round(readNumber(body.hourlyVlmLimit, 'hourlyVlmLimit', { min: 0, max: 200 })) : 15,
        config: validCameraConfig(body.config)
      });

      const gen = generateDeviceCredential();
      const credMeta = await deps.cameraStore.addCredential({
        id: gen.id,
        cameraId: camera.id,
        kind: vendorAdapter === 'ftp_relay' ? 'ftp_secret_hash' : 'bearer_sha256',
        keyIdentifier: gen.keyIdentifier,
        secretHash: gen.secretHash,
        createdBy: viewerOf(res).userId
      });

      res.status(201).json({ camera, credential: credMeta, oneTimeToken: gen.plaintextToken });
    })
  );

  router.get(
    '/cameras',
    handle(async (_req, res) => {
      allow(res, 'ops', 'inspector');
      const snapshot = await deps.cameraStore.listFleetSnapshot(viewerOf(res).staffRole === 'ops');
      const enriched = await Promise.all(
        snapshot.map(async (item) => ({
          camera: item.camera,
          credentials: item.credentials,
          zones: item.zones,
          latestFrameUrl:
            item.latestFrame && !item.latestFrame.deletedFromStorageAt
              ? await deps.storage.presignGet(item.latestFrame.storageKey, 900)
              : null,
          baselineUrl: item.baseline ? await deps.storage.presignGet(item.baseline.storageKey, 900) : null
        }))
      );
      res.json({ cameras: enriched });
    })
  );

  router.patch(
    '/cameras/:cameraId',
    handle(async (req, res) => {
      allow(res, 'ops');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Parameters<CameraStore['updateCamera']>[1] = {};
      if (body.status !== undefined) {
        const s = requireText(body, 'status', 20);
        if (!['provisioning', 'active', 'paused', 'decommissioned'].includes(s)) throw new HttpError(400, 'Invalid camera status');
        patch.status = s as CameraRecord['status'];
      }
      if (body.samplingProfile !== undefined) {
        const p = requireText(body, 'samplingProfile', 30) as SamplingProfile;
        if (!SAMPLING_PROFILES.includes(p)) throw new HttpError(400, 'Invalid samplingProfile');
        patch.samplingProfile = p;
      }
      if (body.dailyVlmBudget !== undefined) patch.dailyVlmBudget = Math.round(readNumber(body.dailyVlmBudget, 'dailyVlmBudget', { min: 0, max: 1000 }));
      if (body.hourlyVlmLimit !== undefined) patch.hourlyVlmLimit = Math.round(readNumber(body.hourlyVlmLimit, 'hourlyVlmLimit', { min: 0, max: 200 }));
      if (body.dailyByteBudget !== undefined) patch.dailyByteBudget = Math.round(readNumber(body.dailyByteBudget, 'dailyByteBudget', { min: 0, max: 10_000_000_000 }));
      if (body.offlineThresholdS !== undefined) patch.offlineThresholdS = Math.round(readNumber(body.offlineThresholdS, 'offlineThresholdS', { min: 45, max: 7200 }));
      if (body.config !== undefined) patch.config = validCameraConfig(body.config);

      const updated = await deps.cameraStore.updateCamera(String(req.params.cameraId), patch);
      if (!updated) throw new HttpError(404, 'Camera not found');
      res.json({ camera: updated });
    })
  );

  router.post(
    '/cameras/:cameraId/credentials/rotate',
    handle(async (req, res) => {
      allow(res, 'ops');
      const cam = await deps.cameraStore.getCamera(String(req.params.cameraId));
      if (!cam) throw new HttpError(404, 'Camera not found');
      const gen = generateDeviceCredential();
      const meta = await deps.cameraStore.rotateCredentials(
        cam.id,
        {
          id: gen.id,
          cameraId: cam.id,
          kind: cam.vendorAdapter === 'ftp_relay' ? 'ftp_secret_hash' : 'bearer_sha256',
          keyIdentifier: gen.keyIdentifier,
          secretHash: gen.secretHash,
          createdBy: viewerOf(res).userId
        },
        deps.now()
      );
      res.status(201).json({ credential: meta, oneTimeToken: gen.plaintextToken });
    })
  );

  router.delete(
    '/cameras/:cameraId/credentials/:credId',
    handle(async (req, res) => {
      allow(res, 'ops');
      const ok = await deps.cameraStore.revokeCredential(String(req.params.cameraId), String(req.params.credId), deps.now());
      if (!ok) throw new HttpError(404, 'Credential not found');
      res.status(204).end();
    })
  );

  router.get(
    '/cameras/:cameraId/zones',
    handle(async (req, res) => {
      allow(res, 'ops', 'inspector');
      const cam = await deps.cameraStore.getCamera(String(req.params.cameraId));
      if (!cam) throw new HttpError(404, 'Camera not found');
      res.json({ zones: await deps.cameraStore.listActiveZones(cam.id) });
    })
  );

  router.put(
    '/cameras/:cameraId/zones',
    handle(async (req, res) => {
      allow(res, 'ops');
      const cam = await deps.cameraStore.getCamera(String(req.params.cameraId));
      if (!cam) throw new HttpError(404, 'Camera not found');
      const rawZones = (req.body as Record<string, unknown>)?.zones;
      if (!Array.isArray(rawZones) || rawZones.length > 30) {
        throw new HttpError(400, '"zones" must be an array of at most 30 polygons');
      }
      const parsed: NewZoneInput[] = rawZones.map((item, i) => {
        const z = item as Record<string, unknown>;
        const zoneType = requireText(z, 'zoneType', 30) as ZoneType;
        if (!ZONE_TYPES.includes(zoneType)) throw new HttpError(400, `zones[${i}].zoneType invalid`);
        if (!isValidNormalizedPolygon(z.polygon)) {
          throw new HttpError(400, `zones[${i}].polygon must have 3-32 normalized [x,y] points with non-zero area`);
        }
        return {
          name: requireText(z, 'name', 80),
          zoneType,
          polygon: z.polygon,
          minAreaPct: z.minAreaPct !== undefined ? readNumber(z.minAreaPct, `zones[${i}].minAreaPct`, { min: 0.1, max: 100 }) : zoneType === 'boundary_peg' ? 0.5 : 1.5,
          ssimDeltaThreshold: z.ssimDeltaThreshold !== undefined ? readNumber(z.ssimDeltaThreshold, `zones[${i}].ssimDeltaThreshold`, { min: 0.03, max: 0.9 }) : zoneType === 'boundary_peg' ? 0.14 : 0.18
        };
      });
      const saved = await deps.cameraStore.replaceZones(cam.id, parsed, viewerOf(res).userId);
      res.json({ zones: saved });
    })
  );

  router.post(
    '/cameras/:cameraId/baselines',
    handle(async (req, res) => {
      allow(res, 'ops');
      const cam = await deps.cameraStore.getCamera(String(req.params.cameraId));
      if (!cam) throw new HttpError(404, 'Camera not found');
      const frameId = requireText(req.body, 'frameId', 80);
      const regime = requireText(req.body, 'lightingRegime', 20) as LightingRegime;
      if (!LIGHTING_REGIMES.includes(regime)) throw new HttpError(400, 'Invalid lightingRegime');
      const frame = await deps.cameraStore.getFrame(frameId);
      if (!frame || frame.cameraId !== cam.id) throw new HttpError(404, 'Frame not found for this camera');

      // Guard against accidental baseline poisoning while ANY incident is open, in triage, confirmed, or dispatched.
      const open = (await deps.cameraStore.listIncidentsForProperty(cam.propertyId)).some(
        (i) =>
          i.cameraId === cam.id &&
          (i.status === 'OPEN' || i.status === 'OPS_TRIAGE' || i.status === 'CONFIRMED' || i.status === 'INSPECTOR_DISPATCHED')
      );
      if (open && req.body?.force !== true) {
        throw new HttpError(409, 'Resolve open/confirmed incidents before promoting a new baseline (or pass force: true)');
      }

      const baselineId = `bl-${crypto.randomUUID().slice(0, 12)}`;
      const destKey = `baselines/${cam.propertyId}/${cam.id}/${baselineId}.${extFromKey(frame.storageKey)}`;
      await deps.storage.copy(frame.storageKey, destKey, { lock: false });
      await deps.cameraStore.lockFrames([frame.id]);

      const baseline = await deps.cameraStore.setActiveBaseline({
        id: baselineId,
        cameraId: cam.id,
        lightingRegime: regime,
        frameId: frame.id,
        storageKey: destKey,
        sha256Masked: frame.sha256Masked ?? frame.sha256Raw,
        approvedSource: 'ops_manual',
        approvedBy: viewerOf(res).userId
      });

      const prevSha256 = await deps.cameraStore.getLatestEvidenceSha256(cam.propertyId);
      const nowIso = deps.now().toISOString();
      const signed = deps.signer.sign({
        kind: 'BASELINE_APPROVED',
        propertyId: cam.propertyId,
        cameraId: cam.id,
        baselineId,
        lightingRegime: regime,
        frameSha256: baseline.sha256Masked,
        approvedBy: viewerOf(res).userId,
        prevEvidenceSha256: prevSha256,
        approvedAt: nowIso
      });
      await deps.cameraStore.recordEvidence({
        id: `EV-${crypto.randomUUID()}`,
        propertyId: cam.propertyId,
        kind: 'BASELINE_APPROVED',
        receivedAt: nowIso,
        prevSha256,
        mediaSha256: baseline.sha256Masked,
        ...signed
      });

      res.status(201).json({ baseline });
    })
  );

  router.post(
    '/properties/:id/authorized-windows',
    handle(async (req, res) => {
      allow(res, 'ops', 'inspector');
      const property = await deps.store.getProperty(String(req.params.id), staffScopeOf(viewerOf(res)));
      if (!property) throw notFound();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reason = requireText(body, 'reason', 200);
      const durationMin = Math.round(readNumber(body.durationMinutes ?? 60, 'durationMinutes', { min: 10, max: 480 }));

      // Inspectors must be physically within the 50 m geofence of the plot to suppress alerts!
      if (viewerOf(res).staffRole === 'inspector') {
        const lat = readNumber(body.lat, 'lat', { min: -90, max: 90 });
        const lng = readNumber(body.lng, 'lng', { min: -180, max: 180 });
        const nearest = Math.min(...property.location.boundaryPegs.map((peg) => distanceMeters({ lat, lng }, peg.position)));
        if (nearest > PHOTO_GEOFENCE_METERS * 3) {
          throw new HttpError(403, 'Inspector check-in must be near the surveyed plot pegs');
        }
      }

      const now = deps.now();
      const win = await deps.cameraStore.addAuthorizedWindow({
        id: `aw-${crypto.randomUUID().slice(0, 12)}`,
        propertyId: property.id,
        actorUserId: viewerOf(res).userId,
        reason,
        startsAt: now.toISOString(),
        endsAt: new Date(now.getTime() + durationMin * 60_000).toISOString()
      });
      res.status(201).json({ window: win });
    })
  );

  router.get(
    '/incidents/queue',
    handle(async (req, res) => {
      allow(res, 'ops', 'inspector');
      const statusParam = readText(req.query, 'status', { max: 120 });
      const statuses = statusParam
        ? (statusParam.split(',').map((s) => s.trim()) as IncidentStatus[])
        : (['OPS_TRIAGE', 'OPEN', 'DETECTED', 'SCREENING'] as IncidentStatus[]);
      const queue = await deps.cameraStore.listTriageQueue({ statuses, limit: 100 });
      const scope = staffScopeOf(viewerOf(res));
      const enriched: EnrichedCameraIncident[] = [];
      for (const inc of queue) {
        const prop = await deps.store.getProperty(inc.propertyId, scope);
        if (!prop) continue;
        const refs = await deps.cameraStore.listIncidentFrames(inc.id);
        const frames = await Promise.all(
          refs.map(async (r) => ({
            frameId: r.frameId,
            role: r.role,
            boxes: r.boxes,
            url: r.frame.deletedFromStorageAt ? null : await deps.storage.presignGet(r.frame.storageKey, 900),
            capturedAt: r.frame.deviceCapturedAt ?? r.frame.serverReceivedAt,
            sha256: r.frame.sha256Masked ?? r.frame.sha256Raw
          }))
        );
        const bl = inc.baselineId
          ? (await deps.cameraStore.listBaselines(inc.cameraId)).find((b) => b.id === inc.baselineId)
          : undefined;
        enriched.push({
          ...inc,
          frames,
          baselineUrl: bl ? await deps.storage.presignGet(bl.storageKey, 900) : null,
          latestScreening: inc.latestFrameId ? (await deps.cameraStore.listScreeningRunsForFrame(inc.latestFrameId))[0] ?? null : null
        });
      }
      res.json({ incidents: enriched });
    })
  );

  router.post(
    '/incidents/:incidentId/review',
    handle(async (req, res) => {
      allow(res, 'ops');
      const inc = await deps.cameraStore.getIncident(String(req.params.incidentId));
      if (!inc) throw new HttpError(404, 'Incident not found');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const verdict = requireText(body, 'verdict', 20) as ReviewVerdict;
      if (!['confirmed', 'false_positive', 'authorized', 'inconclusive'].includes(verdict)) {
        throw new HttpError(400, 'Invalid verdict');
      }
      const fpReason = readText(body, 'falsePositiveReason', { max: 80 }) ?? null;
      if (verdict === 'false_positive' && fpReason && !FALSE_POSITIVE_REASONS.includes(fpReason as (typeof FALSE_POSITIVE_REASONS)[number])) {
        throw new HttpError(400, 'Invalid falsePositiveReason');
      }
      const dispatchInspector = body.dispatchInspector === true;
      const targetStatus: IncidentStatus =
        verdict === 'confirmed'
          ? dispatchInspector
            ? 'INSPECTOR_DISPATCHED'
            : 'CONFIRMED'
          : verdict === 'false_positive'
            ? 'FALSE_POSITIVE'
            : verdict === 'authorized'
              ? 'AUTHORIZED'
              : 'OPS_TRIAGE';

      if (inc.status !== targetStatus && !canTransitionIncident(inc.status, targetStatus, 'ops')) {
        throw new HttpError(409, `Cannot transition incident from ${inc.status} to ${targetStatus}`);
      }

      const now = deps.now();
      const nowIso = now.toISOString();
      let evidenceRecordId: string | undefined;

      if (verdict === 'confirmed') {
        const refs = await deps.cameraStore.listIncidentFrames(inc.id);
        const frameIds = refs.map((r) => r.frameId);
        await deps.cameraStore.lockFrames(frameIds);
        for (const r of refs) {
          const evKey = `evidence/${inc.propertyId}/${inc.id}/${r.frameId}.${extFromKey(r.frame.storageKey)}`;
          await deps.storage.copy(r.frame.storageKey, evKey, { lock: true }).catch((err) => {
            logger.warn('Evidence copy skipped', { incId: inc.id, frameId: r.frameId, error: String(err) });
          });
        }
        const primaryFrame = refs[0]?.frame;
        const prevSha256 = await deps.cameraStore.getLatestEvidenceSha256(inc.propertyId);
        const signed = deps.signer.sign({
          kind: inc.incidentType === 'CAMERA_TAMPER' ? 'CAMERA_TAMPER' : 'CAMERA_INCIDENT',
          propertyId: inc.propertyId,
          cameraId: inc.cameraId,
          incidentId: inc.id,
          incidentType: inc.incidentType,
          severity: inc.severity,
          summary: inc.summary,
          mediaSha256: primaryFrame?.sha256Masked ?? primaryFrame?.sha256Raw ?? null,
          reviewedBy: viewerOf(res).userId,
          prevEvidenceSha256: prevSha256,
          confirmedAt: nowIso
        });
        const ev: EvidenceRecord = {
          id: `EV-${crypto.randomUUID()}`,
          propertyId: inc.propertyId,
          kind: inc.incidentType === 'CAMERA_TAMPER' ? 'CAMERA_TAMPER' : 'CAMERA_INCIDENT',
          receivedAt: nowIso,
          ...signed
        };
        await deps.cameraStore.recordEvidence({
          ...ev,
          incidentId: inc.id,
          prevSha256,
          mediaSha256: primaryFrame?.sha256Masked ?? primaryFrame?.sha256Raw ?? null
        });
        evidenceRecordId = ev.id;
      }

      if (verdict === 'false_positive') {
        await deps.cameraStore.incrementDailyUsage(inc.cameraId, istDateString(now), { falsePositives: 1 });
      }

      const updated = await deps.cameraStore.transitionIncident(
        inc.id,
        {
          status: targetStatus,
          reviewVerdict: verdict,
          falsePositiveReason: fpReason,
          reviewedBy: viewerOf(res).userId,
          reviewedAt: nowIso,
          acknowledgedBy: inc.acknowledgedBy ?? viewerOf(res).userId,
          acknowledgedAt: inc.acknowledgedAt ?? nowIso,
          ...(evidenceRecordId ? { evidenceRecordId } : {})
        },
        {
          fromStatus: inc.status,
          toStatus: targetStatus,
          actorKind: 'ops',
          actorUserId: viewerOf(res).userId,
          reason: `ops_review_${verdict}${fpReason ? `:${fpReason}` : ''}`,
          metadata: { verdict, fpReason, dispatchInspector, actorName: staffOf(res)?.displayName ?? 'Ops' }
        }
      );

      if (verdict === 'confirmed' && updated) {
        const prop = await deps.store.getProperty(inc.propertyId, ALL);
        if (prop) {
          const ownerUserId = await deps.store.findUserIdByEmail(prop.owner.email);
          const pref = ownerUserId ? await deps.cameraStore.getNotificationPreference(ownerUserId, prop.id) : undefined;
          const recentCount = await deps.cameraStore.countRecentOwnerAlerts(prop.id, new Date(now.getTime() - 3600_000).toISOString());
          const planned = planNotificationsForIncident({
            incident: updated,
            stage: 'confirmed',
            propertyName: prop.name,
            ownerUserId: ownerUserId ?? null,
            ownerEmail: prop.owner.email,
            ownerTimeZone: prop.owner.timeZone,
            preference: pref ?? null,
            opsAlertEmail: deps.opsAlertEmail,
            opsWebhookUrl: deps.opsWebhookUrl,
            deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(prop.id)}&tab=site`,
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
          await deps.store.updateProperty(prop.id, ALL, (p) => {
            deps.addActivity(p, {
              category: 'CAMERA',
              title: `Confirmed: ${updated.title}`,
              description: `${updated.summary}${evidenceRecordId ? ` Sealed evidence ${evidenceRecordId.slice(0, 12)}….` : ''}`,
              severity: updated.severity === 'CRITICAL' || updated.severity === 'HIGH' ? 'ALERT' : 'WARNING'
            });
          });
        }
      }

      res.json({ incident: updated, evidenceRecordId: evidenceRecordId ?? null });
    })
  );

  router.post(
    '/incidents/:incidentId/resolve',
    handle(async (req, res) => {
      allow(res, 'ops', 'inspector');
      const inc = await deps.cameraStore.getIncident(String(req.params.incidentId));
      if (!inc) throw new HttpError(404, 'Incident not found');
      const prop = await deps.store.getProperty(inc.propertyId, staffScopeOf(viewerOf(res)));
      if (!prop) throw notFound();
      const role = viewerOf(res).staffRole!;
      if (!canTransitionIncident(inc.status, 'RESOLVED', role)) {
        throw new HttpError(409, `Cannot resolve incident in status ${inc.status} as ${role}`);
      }
      const resolutionNote = requireText(req.body, 'resolutionNote', 1000);
      const nowIso = deps.now().toISOString();
      const updated = await deps.cameraStore.transitionIncident(
        inc.id,
        { status: 'RESOLVED', resolvedAt: nowIso, resolutionNote },
        {
          fromStatus: inc.status,
          toStatus: 'RESOLVED',
          actorKind: role,
          actorUserId: viewerOf(res).userId,
          reason: resolutionNote.slice(0, 200),
          metadata: { actorName: staffOf(res)?.displayName ?? role }
        }
      );
      res.json({ incident: updated });
    })
  );

  router.get(
    '/ops/screening-health',
    handle(async (_req, res) => {
      allow(res, 'ops');
      res.json({ health: await deps.cameraStore.getScreeningHealth(deps.now()) });
    })
  );

  router.post(
    '/ops/dlq/:kind/:jobId/retry',
    handle(async (req, res) => {
      allow(res, 'ops');
      const kind = String(req.params.kind);
      const jobId = Number(req.params.jobId);
      if (!Number.isInteger(jobId) || jobId < 1) throw new HttpError(400, 'Invalid jobId');
      const ok =
        kind === 'screening'
          ? await deps.cameraStore.retryDlqScreeningJob(jobId)
          : kind === 'outbox'
            ? await deps.cameraStore.retryDlqOutbox(jobId)
            : false;
      if (!ok) throw new HttpError(404, 'DLQ job not found');
      res.json({ queued: true });
    })
  );

  return router;
}

/* ---------------------------------------------------------------------------------------- */
/* Webhooks (Meta WhatsApp Cloud API two-way replies + email bounces)                       */
/* ---------------------------------------------------------------------------------------- */

export function createWebhookRouter(deps: CameraRouterDeps): Router {
  const router = express.Router();

  // Meta webhook verification challenge
  router.get('/whatsapp', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && deps.whatsappVerifyToken && token === deps.whatsappVerifyToken) {
      res.status(200).send(String(challenge ?? ''));
      return;
    }
    res.status(403).json({ error: 'Verification failed' });
  });

  // Two-way button reply handler (HMAC-SHA256 verified against raw body bytes).
  router.post(
    '/whatsapp',
    express.raw({ type: 'application/json', limit: '256kb' }),
    handle(async (req, res) => {
      if (!deps.whatsappAppSecret) throw new HttpError(503, 'WhatsApp webhook is not configured');
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
      if (!verifyMetaWebhookSignature(raw, req.get('x-hub-signature-256'), deps.whatsappAppSecret)) {
        throw new HttpError(401, 'Invalid webhook signature');
      }
      const payload = JSON.parse(raw.toString('utf8')) as any;
      const messages = payload?.entry?.flatMap((e: any) => e?.changes ?? []).flatMap((c: any) => c?.value?.messages ?? []) ?? [];
      for (const msg of messages) {
        const buttonPayload = String(msg?.button?.payload ?? msg?.interactive?.button_reply?.id ?? '');
        const match = /^(AUTH|NOTME):(inc-[a-z0-9-]+)$/i.exec(buttonPayload);
        if (!match) continue;
        const action = match[1].toUpperCase();
        const inc = await deps.cameraStore.getIncident(match[2]);
        if (!inc) continue;
        const nowIso = deps.now().toISOString();
        const nextStatus: IncidentStatus =
          action === 'AUTH' && canTransitionIncident(inc.status, 'AUTHORIZED', 'owner')
            ? 'AUTHORIZED'
            : action === 'NOTME' && canTransitionIncident(inc.status, 'OPS_TRIAGE', 'ops')
              ? 'OPS_TRIAGE'
              : inc.status;
        await deps.cameraStore.transitionIncident(
          inc.id,
          {
            status: nextStatus,
            ownerResponse: action === 'AUTH' ? 'authorized' : 'not_me',
            ownerRespondedAt: nowIso
          },
          {
            fromStatus: inc.status,
            toStatus: nextStatus,
            actorKind: 'owner',
            actorUserId: null,
            reason: `whatsapp_quick_reply_${action.toLowerCase()}`,
            metadata: { waMessageId: msg.id ?? null }
          }
        );
      }
      res.status(200).json({ received: true });
    })
  );

  // Email bounce/complaint webhook (suppresses failing owner addresses & alerts ops).
  // Verified via AppConfig.emailWebhookSecret / EMAIL_WEBHOOK_SECRET bearer token whenever configured.
  router.post(
    '/email',
    express.json({ limit: '64kb' }),
    handle(async (req, res) => {
      const secret = deps.emailWebhookSecret?.trim() || process.env.EMAIL_WEBHOOK_SECRET?.trim();
      if (secret && !safeEqual(bearerToken(req), secret)) {
        throw new HttpError(401, 'Invalid email webhook secret');
      }
      const body = (req.body ?? {}) as { type?: string; data?: { to?: string[]; email_id?: string } };
      if (body.type === 'email.bounced' || body.type === 'email.complained') {
        const recipients = Array.isArray(body.data?.to) ? body.data.to : [];
        const reason = body.type === 'email.bounced' ? 'bounced' : 'complained';
        for (const recipient of recipients) {
          if (typeof recipient === 'string' && recipient.includes('@')) {
            await deps.cameraStore.suppressEmail(recipient, reason, body.data?.email_id ?? null);
          }
        }
        logger.warn('Email delivery bounce/complaint received', {
          eventType: body.type,
          emailId: body.data?.email_id ?? null,
          suppressedCount: recipients.length
        });
      }
      res.status(200).json({ received: true });
    })
  );

  return router;
}
