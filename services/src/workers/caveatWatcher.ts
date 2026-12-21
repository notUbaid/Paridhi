/**
 * Caveat expiry & renewal reminder watcher (Track F1):
 * Scans monitored properties periodically and enqueues deduplicated outbox email alerts
 * to both the owner and assigned advocate at 15 days left, 3 days left, and upon expiry.
 */
import { getCaveatStatus } from '../../../shared/domain.js';
import type { CameraStore } from '../cameraStore.js';
import { ALL, type Store } from '../store.js';

export interface CaveatWatcherDeps {
  store: Store;
  cameraStore: CameraStore;
  appBaseUrl: string;
  now?: () => Date;
}

export interface CaveatWatcherReport {
  checked: number;
  alertsQueued: number;
}

export async function runCaveatExpiryTick(deps: CaveatWatcherDeps): Promise<CaveatWatcherReport> {
  const now = deps.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const staffProps = await deps.store.listStaffProperties(ALL);
  let alertsQueued = 0;

  for (const sp of staffProps) {
    const p = sp.property;
    const caveat = getCaveatStatus(p.legal, now);
    if (!p.legal.caveat || caveat.daysRemaining === null) continue;
    if (caveat.state === 'ACTIVE') continue;

    const milestone =
      caveat.state === 'EXPIRED' ? 'expired' : caveat.daysRemaining <= 3 ? '3d' : '15d';
    const baseKey = `caveat:${p.id}:${p.legal.caveat.lodgedOn.slice(0, 10)}:${milestone}`;
    const subject =
      milestone === 'expired'
        ? `[Paridhi · ATTENTION] Court caveat lapsed on ${p.name}`
        : `[Paridhi] Court caveat lapses in ${caveat.daysRemaining} day${caveat.daysRemaining === 1 ? '' : 's'}: ${p.name}`;
    const summary =
      milestone === 'expired'
        ? `Section 148A CPC caveat in ${p.legal.caveat.court} lapsed on ${caveat.expiresOn?.slice(0, 10)}. Please lodge a fresh caveat.`
        : `Section 148A CPC caveat in ${p.legal.caveat.court} lapses on ${caveat.expiresOn?.slice(0, 10)}. Start renewal before expiry.`;
    const link = `${deps.appBaseUrl.replace(/\/+$/, '')}/app?plot=${encodeURIComponent(p.id)}&tab=legal`;

    const ownerUserId = await deps.store.findUserIdByEmail(p.owner.email);
    const ownerQueued = await deps.cameraStore.enqueueOutbox({
      incidentId: null,
      propertyId: p.id,
      recipientUserId: ownerUserId ?? null,
      recipientAddress: p.owner.email,
      channel: 'email',
      templateKey: 'paridhi_caveat_expiry',
      payload: { subject, summary, deepLinkUrl: link },
      dedupeKey: `${baseKey}:owner`,
      priority: milestone === 'expired' ? 10 : 25,
      nextAttemptAt: nowIso
    });
    if (ownerQueued) alertsQueued += 1;

    if (sp.advocateUserId) {
      const advocate = await deps.store.getStaffMember(sp.advocateUserId);
      if (advocate?.email) {
        const advQueued = await deps.cameraStore.enqueueOutbox({
          incidentId: null,
          propertyId: p.id,
          recipientUserId: advocate.userId,
          recipientAddress: advocate.email,
          channel: 'email',
          templateKey: 'paridhi_caveat_expiry_advocate',
          payload: { subject, summary, deepLinkUrl: `${deps.appBaseUrl.replace(/\/+$/, '')}/staff` },
          dedupeKey: `${baseKey}:advocate`,
          priority: milestone === 'expired' ? 10 : 25,
          nextAttemptAt: nowIso
        });
        if (advQueued) alertsQueued += 1;
      }
    }
  }

  return { checked: staffProps.length, alertsQueued };
}
