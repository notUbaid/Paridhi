/**
 * Periodic Property Health Report generator & scheduler (Piece 3):
 * Combines 2-tier activity (Routine Logs vs Immediate Attention Alerts), camera fleet health,
 * and legal/inspection posture into an owner-friendly daily or weekly summary.
 * Optionally uses Groq (`qwen/qwen3.8-27b`) to narrate a crisp plain-English briefing,
 * always falling back safely to a deterministic template if Groq is unset or unreachable.
 */
import {
  OPEN_INCIDENT_STATUSES,
  type CameraDailyUsage,
  type CameraIncident,
  type CameraRecord,
  type DigestCadence,
  type PropertyHealthDigest
} from '../../../shared/camera.js';
import { getCaveatStatus } from '../../../shared/domain.js';
import type { PropertyRecord } from '../../../shared/types.js';
import { istDateString, type CameraStore } from '../cameraStore.js';
import { ALL, type Store } from '../store.js';

export interface BuildDigestInput {
  property: PropertyRecord;
  cameras: CameraRecord[];
  usages: CameraDailyUsage[];
  incidents: CameraIncident[];
  documentCount: number;
  cadence: Exclude<DigestCadence, 'off'>;
  now: Date;
  groqApiKey?: string | null;
  groqModel?: string;
}

export interface DigestTickDeps {
  store: Store;
  cameraStore: CameraStore;
  appBaseUrl: string;
  now?: () => Date;
  groqApiKey?: string | null;
  groqModel?: string;
}

export interface DigestTickReport {
  checked: number;
  digestsQueued: number;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function istWeekKey(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const day = ist.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = day === 0 ? -6 : 1 - day;
  const monday = new Date(ist.getTime() + diffToMon * 86_400_000);
  return monday.toISOString().slice(0, 10);
}

function deterministicNarrative(digest: Omit<PropertyHealthDigest, 'narrative' | 'summarySource'>): string {
  const span = digest.cadence === 'daily' ? 'in the past 24 hours' : 'over the past 7 days';
  const parts: string[] = [];
  if (digest.immediateAlerts.open > 0) {
    parts.push(
      `${digest.immediateAlerts.open} incident${digest.immediateAlerts.open === 1 ? '' : 's'} require attention (${digest.immediateAlerts.critical} critical, ${digest.immediateAlerts.high} high).`
    );
  } else {
    parts.push(`No urgent security alerts ${span}.`);
  }
  if (digest.routineLogs.total > 0) {
    parts.push(
      `${digest.routineLogs.total} routine log${digest.routineLogs.total === 1 ? '' : 's'} recorded (${digest.routineLogs.camera} camera, ${digest.routineLogs.inspections} inspection, ${digest.routineLogs.registry} registry, ${digest.routineLogs.legal} legal).`
    );
  } else {
    parts.push(`Plot remained quiet with no routine activity entries ${span}.`);
  }
  if (digest.cameras.total > 0) {
    const camBits = `${digest.cameras.online}/${digest.cameras.total} camera${digest.cameras.total === 1 ? '' : 's'} online`;
    const issueBits = digest.cameras.obscuredOrShifted > 0 ? `, ${digest.cameras.obscuredOrShifted} lens/alignment warning` : '';
    const batBits = digest.cameras.minBatteryPct !== null ? `, lowest battery ${digest.cameras.minBatteryPct}%` : '';
    parts.push(`Hardware: ${camBits}${issueBits}${batBits}.`);
  }
  if (digest.legalPosture.caveatDaysRemaining !== null) {
    parts.push(
      digest.legalPosture.caveatState === 'EXPIRED'
        ? 'Court caveat has lapsed — renewal recommended.'
        : `Court caveat status: ${digest.legalPosture.caveatState} (${digest.legalPosture.caveatDaysRemaining} days left).`
    );
  }
  return parts.join(' ');
}

function formatIstDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata'
  }).format(d);
}

async function generateGroqNarrative(
  digest: Omit<PropertyHealthDigest, 'narrative' | 'summarySource'>,
  apiKey: string,
  model: string
): Promise<string | null> {
  try {
    const compact = {
      propertyName: digest.propertyName,
      cadence: digest.cadence,
      status: digest.status,
      routineLogs: {
        total: digest.routineLogs.total,
        camera: digest.routineLogs.camera,
        inspections: digest.routineLogs.inspections,
        registry: digest.routineLogs.registry,
        legal: digest.routineLogs.legal,
        recentTitles: digest.routineLogs.items.slice(0, 6).map((i) => i.title)
      },
      immediateAlerts: {
        open: digest.immediateAlerts.open,
        totalInWindow: digest.immediateAlerts.totalInWindow,
        critical: digest.immediateAlerts.critical,
        high: digest.immediateAlerts.high,
        titles: digest.immediateAlerts.items.slice(0, 5).map((i) => `${i.severity}: ${i.title}`)
      },
      cameras: digest.cameras,
      legalPosture: {
        caveatState: digest.legalPosture.caveatState,
        caveatDaysRemaining: digest.legalPosture.caveatDaysRemaining,
        nextVisitDueIST: formatIstDate(digest.legalPosture.nextVisitDue),
        latestVisitIST: formatIstDate(digest.legalPosture.latestVisitAt),
        documentCount: digest.legalPosture.documentCount
      }
    };
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 180,
        messages: [
          {
            role: 'system',
            content:
              'You write calm, factual property health briefings for overseas Indian land owners. Write 2-3 concise plain sentences using ONLY the supplied JSON facts. Do not invent events, timestamps, or actions. Clearly separate routine logs from urgent alerts.'
          },
          { role: 'user', content: JSON.stringify(compact) }
        ]
      }),
      signal: AbortSignal.timeout(7_000)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content?.trim();
    return text && text.length >= 20 ? text.slice(0, 600) : null;
  } catch {
    return null;
  }
}

export async function buildPropertyHealthDigest(input: BuildDigestInput): Promise<PropertyHealthDigest> {
  const { property, cameras, usages, incidents, documentCount, cadence, now } = input;
  const windowMs = (cadence === 'daily' ? 1 : 7) * 86_400_000;
  const startMs = now.getTime() - windowMs;
  const windowStart = new Date(startMs).toISOString();
  const windowEnd = now.toISOString();

  const inWindowActivity = property.activity.filter((ev) => Date.parse(ev.at) >= startMs && Date.parse(ev.at) <= now.getTime());
  const routineEvents = inWindowActivity.filter((ev) => ev.severity === 'INFO' || ev.severity === 'SUCCESS');

  const openIncidents = incidents.filter((inc) => OPEN_INCIDENT_STATUSES.includes(inc.status));
  const inWindowIncidents = incidents.filter((inc) => Date.parse(inc.createdAt) >= startMs);
  const criticalCount = openIncidents.filter((inc) => inc.severity === 'CRITICAL').length;
  const highCount = openIncidents.filter((inc) => inc.severity === 'HIGH').length;
  const offlineCount = cameras.filter((c) => c.onlineState === 'offline').length;
  const obscuredOrShifted = cameras.filter((c) => c.lensObscured || c.cameraShifted).length;
  const caveat = getCaveatStatus(property.legal, now);

  const batteries = cameras.map((c) => c.batteryPct).filter((b): b is number => typeof b === 'number');
  const minBatteryPct = batteries.length > 0 ? Math.min(...batteries) : null;
  const vlmCallsToday = usages.reduce((sum, u) => sum + u.vlmCalls, 0);
  const estimatedCostUsdToday = Number(usages.reduce((sum, u) => sum + u.vlmCostUsd, 0).toFixed(4));

  const status: PropertyHealthDigest['status'] =
    openIncidents.length > 0 || offlineCount > 0 || obscuredOrShifted > 0 || caveat.state === 'EXPIRED'
      ? 'ATTENTION'
      : routineEvents.length > 0
        ? 'QUIET_ACTIVITY'
        : 'ALL_CLEAR';

  const headline =
    status === 'ATTENTION'
      ? `${openIncidents.length > 0 ? `${openIncidents.length} alert${openIncidents.length === 1 ? '' : 's'}` : 'Camera or caveat check'} needs attention`
      : status === 'QUIET_ACTIVITY'
        ? `Plot secure · ${routineEvents.length} routine log${routineEvents.length === 1 ? '' : 's'} ${cadence === 'daily' ? 'today' : 'this week'}`
        : `All clear ${cadence === 'daily' ? 'today' : 'this week'}`;

  const base: Omit<PropertyHealthDigest, 'narrative' | 'summarySource'> = {
    propertyId: property.id,
    propertyName: property.name,
    cadence,
    windowStart,
    windowEnd,
    generatedAt: windowEnd,
    status,
    headline,
    routineLogs: {
      total: routineEvents.length,
      camera: routineEvents.filter((e) => e.category === 'CAMERA').length,
      inspections: routineEvents.filter((e) => e.category === 'INSPECTION').length,
      registry: routineEvents.filter((e) => e.category === 'REGISTRY').length,
      legal: routineEvents.filter((e) => e.category === 'LEGAL').length,
      items: routineEvents.slice(0, 12).map((e) => ({
        at: e.at,
        category: e.category,
        title: e.title,
        description: e.description
      }))
    },
    immediateAlerts: {
      open: openIncidents.length,
      totalInWindow: inWindowIncidents.length,
      critical: criticalCount,
      high: highCount,
      items: (openIncidents.length > 0 ? openIncidents : inWindowIncidents).slice(0, 8).map((inc) => ({
        id: inc.id,
        title: inc.title,
        severity: inc.severity,
        status: inc.status,
        createdAt: inc.createdAt
      }))
    },
    cameras: {
      total: cameras.length,
      online: cameras.filter((c) => c.onlineState === 'online').length,
      offline: offlineCount,
      obscuredOrShifted,
      minBatteryPct,
      vlmCallsToday,
      estimatedCostUsdToday
    },
    legalPosture: {
      caveatState: caveat.state,
      caveatDaysRemaining: caveat.daysRemaining,
      nextVisitDue: property.inspection.nextVisitDue,
      latestVisitAt: property.inspection.latestVisit?.inspectedAt ?? null,
      documentCount
    }
  };

  if (input.groqApiKey) {
    const aiText = await generateGroqNarrative(base, input.groqApiKey, input.groqModel ?? 'qwen/qwen3.8-27b');
    if (aiText) return { ...base, narrative: aiText, summarySource: 'groq' };
  }
  return { ...base, narrative: deterministicNarrative(base), summarySource: 'template' };
}

export function renderDigestEmail(digest: PropertyHealthDigest, appBaseUrl: string): {
  subject: string;
  bodyText: string;
  bodyHtml: string;
} {
  const cadenceLabel = digest.cadence === 'daily' ? 'Daily' : 'Weekly';
  const link = `${appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(digest.propertyId)}&tab=site`;
  const subject = `[Paridhi · ${cadenceLabel} Report] ${digest.propertyName}: ${digest.headline}`;
  const routineLines = digest.routineLogs.items.slice(0, 6).map((i) => `- [${i.category}] ${i.title}`);
  const alertLines = digest.immediateAlerts.items.slice(0, 5).map((i) => `- [${i.severity}] ${i.title} (${i.status})`);

  const bodyText = [
    `${cadenceLabel} Property Health Report — ${digest.propertyName}`,
    `Status: ${digest.headline}`,
    '',
    digest.narrative,
    '',
    `Immediate attention alerts: ${digest.immediateAlerts.open} open (${digest.immediateAlerts.totalInWindow} in period)`,
    ...(alertLines.length ? alertLines : ['- None']),
    '',
    `Routine logs: ${digest.routineLogs.total}`,
    ...(routineLines.length ? routineLines : ['- None']),
    '',
    `Cameras: ${digest.cameras.online}/${digest.cameras.total} online | Caveat: ${digest.legalPosture.caveatState}`,
    `Open dashboard: ${link}`
  ].join('\n');

  const accent = digest.status === 'ATTENTION' ? '#a73a35' : '#2f6b45';
  const bodyHtml = `<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#f6f2e8;color:#3a2721;padding:24px;margin:0">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dfd7c5;border-radius:14px;padding:24px">
      <div style="font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#6b5848">${cadenceLabel} Property Health Report</div>
      <h1 style="margin:6px 0 4px;font-size:20px;color:#3a2721">${escapeHtml(digest.propertyName)}</h1>
      <div style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;color:#fff;background:${accent};margin-bottom:14px">${escapeHtml(digest.headline)}</div>
      <p style="font-size:14px;line-height:1.6;margin:0 0 18px">${escapeHtml(digest.narrative)}</p>
      <div style="border-top:1px solid #ebe4d5;padding-top:14px;margin-top:14px">
        <div style="font-size:12px;font-weight:600;color:#3a2721;margin-bottom:6px">Immediate attention alerts (${digest.immediateAlerts.open} open)</div>
        ${alertLines.length ? `<ul style="margin:0;padding-left:18px;font-size:13px">${digest.immediateAlerts.items.slice(0, 5).map((i) => `<li><strong>${escapeHtml(i.severity)}</strong>: ${escapeHtml(i.title)}</li>`).join('')}</ul>` : '<p style="font-size:13px;color:#6b5848;margin:0">No urgent alerts recorded.</p>'}
      </div>
      <div style="border-top:1px solid #ebe4d5;padding-top:14px;margin-top:14px">
        <div style="font-size:12px;font-weight:600;color:#3a2721;margin-bottom:6px">Routine logs (${digest.routineLogs.total})</div>
        ${routineLines.length ? `<ul style="margin:0;padding-left:18px;font-size:13px;color:#4f3e34">${digest.routineLogs.items.slice(0, 6).map((i) => `<li>${escapeHtml(i.title)}</li>`).join('')}</ul>` : '<p style="font-size:13px;color:#6b5848;margin:0">No routine logs in this period.</p>'}
      </div>
      <div style="margin-top:20px;font-size:12px;color:#6b5848">
        Cameras online: ${digest.cameras.online}/${digest.cameras.total} &middot; Caveat: ${escapeHtml(digest.legalPosture.caveatState)}
      </div>
      <div style="margin-top:18px">
        <a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;background:#3a2721;color:#f6f2e8;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600">Open Paridhi Dashboard</a>
      </div>
    </div>
  </body></html>`;

  return { subject, bodyText, bodyHtml };
}

export async function runDigestTick(deps: DigestTickDeps): Promise<DigestTickReport> {
  const now = deps.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const dayIst = istDateString(now);
  const weekKey = istWeekKey(now);
  const staffProps = await deps.store.listStaffProperties(ALL);
  let digestsQueued = 0;

  for (const sp of staffProps) {
    const property = sp.property;
    const ownerEmail = property.owner.email?.trim();
    if (!ownerEmail) continue;
    const ownerUserId = (await deps.store.findUserIdByEmail(ownerEmail)) ?? null;
    const pref = ownerUserId ? await deps.cameraStore.getNotificationPreference(ownerUserId, property.id) : undefined;
    const cadence = pref?.digestCadence ?? 'weekly';
    if (cadence === 'off') continue;
    if (pref && pref.emailEnabled === false) continue;

    const cameras = await deps.cameraStore.listCamerasForProperty(property.id);
    const usages = await Promise.all(cameras.map((c) => deps.cameraStore.getDailyUsage(c.id, dayIst)));
    const incidents = await deps.cameraStore.listIncidentsForProperty(property.id, { limit: 50 });
    const docs = await deps.store.listDocuments(property.id);

    const digest = await buildPropertyHealthDigest({
      property,
      cameras,
      usages,
      incidents,
      documentCount: docs.length,
      cadence,
      now,
      groqApiKey: deps.groqApiKey,
      groqModel: deps.groqModel
    });
    const rendered = renderDigestEmail(digest, deps.appBaseUrl);
    const windowKey = cadence === 'daily' ? dayIst : weekKey;

    const queued = await deps.cameraStore.enqueueOutbox({
      incidentId: null,
      propertyId: property.id,
      recipientUserId: ownerUserId,
      recipientAddress: ownerEmail,
      channel: 'email',
      templateKey: 'paridhi_property_digest',
      payload: {
        subject: rendered.subject,
        summary: digest.narrative,
        bodyText: rendered.bodyText,
        bodyHtml: rendered.bodyHtml,
        deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(property.id)}&tab=site`
      },
      dedupeKey: `digest:${property.id}:${ownerUserId ?? 'owner'}:${cadence}:${windowKey}`,
      priority: 50,
      nextAttemptAt: nowIso
    });
    if (queued) digestsQueued += 1;
  }

  return { checked: staffProps.length, digestsQueued };
}
