/**
 * Transactional notification outbox dispatcher: claims due rows via FOR UPDATE SKIP LOCKED,
 * enforces email bounce suppression and quiet hours at send time, sends through configured
 * Email/WhatsApp/SMS/HMAC-signed Webhook providers with SSRF blocking, falls back from failed
 * WhatsApp to India DLT SMS on HIGH/CRITICAL alerts, and parks exhausted items in DLQ.
 */
import crypto from 'node:crypto';
import type { NotificationChannel, OutboxEntry } from '../../../shared/camera.js';
import { isWithinQuietHours, nextQuietWindowEnd } from '../../../shared/domain.js';
import type { CameraStore } from '../cameraStore.js';
import { logger } from '../logger.js';
import type { NotificationProvider } from '../notifications/types.js';
import { ALL, type Store } from '../store.js';

export interface OutboxDispatcherDeps {
  cameraStore: CameraStore;
  store?: Store | null;
  providers: Partial<Record<NotificationChannel, NotificationProvider>>;
  opsWebhookSecret?: string | null;
  allowPrivateWebhooks?: boolean;
  batchSize?: number;
  now?: () => Date;
  rng?: () => number;
}

export interface DispatcherReport {
  claimed: number;
  sent: number;
  retried: number;
  deferred: number;
  suppressed: number;
  dlq: number;
  smsFallbacksQueued: number;
}

function isBlockedWebhookHost(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'Invalid webhook URL';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return `Unsupported webhook protocol: ${parsed.protocol}`;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '169.254.169.254' ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^127\./.test(host) ||
    /^169\.254\./.test(host)
  ) {
    return `Blocked private/loopback webhook target: ${host}`;
  }
  return null;
}

export async function runOutboxDispatchTick(deps: OutboxDispatcherDeps): Promise<DispatcherReport> {
  const now = deps.now ? deps.now() : new Date();
  const rng = deps.rng ?? Math.random;
  const batch = await deps.cameraStore.claimOutboxBatch(deps.batchSize ?? 25, now.toISOString());
  let sent = 0;
  let retried = 0;
  let deferred = 0;
  let suppressed = 0;
  let dlq = 0;
  let smsFallbacksQueued = 0;

  for (const entry of batch) {
    // Hard-bounce/complaint suppression check before attempting email delivery.
    if (entry.channel === 'email' && (await deps.cameraStore.isEmailSuppressed(entry.recipientAddress))) {
      await deps.cameraStore.updateOutbox(entry.id, {
        status: 'suppressed',
        lastError: 'Recipient email is suppressed (previous bounce/complaint)'
      });
      suppressed += 1;
      continue;
    }

    // Re-check owner quiet hours at actual dispatch time (prevents premature wakeups after retries/deferral).
    if (entry.recipientUserId && entry.priority > 5 && deps.store) {
      const pref = await deps.cameraStore.getNotificationPreference(entry.recipientUserId, entry.propertyId);
      const property = pref ? await deps.store.getProperty(entry.propertyId, ALL) : undefined;
      if (pref && property && isWithinQuietHours(property.owner.timeZone, pref.quietHoursStart, pref.quietHoursEnd, now)) {
        const wakeAt = nextQuietWindowEnd(property.owner.timeZone, pref.quietHoursStart, pref.quietHoursEnd, now);
        await deps.cameraStore.updateOutbox(entry.id, {
          status: 'pending',
          nextAttemptAt: wakeAt,
          lastError: 'Deferred for owner quiet hours'
        });
        deferred += 1;
        continue;
      }
    }

    if (entry.channel === 'ops_webhook') {
      const blocked = deps.allowPrivateWebhooks ? null : isBlockedWebhookHost(entry.recipientAddress);
      if (blocked) {
        await deps.cameraStore.updateOutbox(entry.id, { status: 'dlq', attempt: entry.attempt + 1, lastError: blocked });
        dlq += 1;
        continue;
      }
    } else {
      const provider = deps.providers[entry.channel];
      if (!provider || !provider.configured) {
        await deps.cameraStore.updateOutbox(entry.id, {
          status: 'dlq',
          attempt: entry.attempt + 1,
          lastError: `Channel provider "${entry.channel}" is not configured`
        });
        dlq += 1;
        continue;
      }
    }

    const result =
      entry.channel === 'ops_webhook'
        ? await sendOpsWebhook(entry, deps.opsWebhookSecret ?? null, now)
        : await deps.providers[entry.channel]!.send(entry);

    const nextAttempt = entry.attempt + 1;
    if (result.ok) {
      await deps.cameraStore.updateOutbox(entry.id, {
        status: 'sent',
        attempt: nextAttempt,
        providerMessageId: result.providerMessageId ?? null,
        sentAt: now.toISOString(),
        lastError: null
      });
      sent += 1;
      continue;
    }

    const shouldRetry = (result.retryable ?? true) && nextAttempt < entry.maxAttempts;
    if (shouldRetry) {
      const baseMs = Math.min(30 * 60_000, Math.pow(2, nextAttempt) * 15_000);
      const jitteredMs = Math.round(baseMs * (0.7 + 0.6 * rng()));
      await deps.cameraStore.updateOutbox(entry.id, {
        status: 'pending',
        attempt: nextAttempt,
        nextAttemptAt: new Date(now.getTime() + jitteredMs).toISOString(),
        lastError: result.error ?? 'Unknown provider error'
      });
      retried += 1;
    } else {
      await deps.cameraStore.updateOutbox(entry.id, {
        status: 'dlq',
        attempt: nextAttempt,
        lastError: result.error ?? 'Max attempts reached'
      });
      dlq += 1;

      // Critical/High WhatsApp failure automatically falls back to SMS if owner configured a fallback number.
      if (entry.channel === 'whatsapp' && entry.recipientUserId && entry.incidentId && entry.priority <= 15) {
        const pref = await deps.cameraStore.getNotificationPreference(entry.recipientUserId, entry.propertyId);
        if (pref?.smsFallbackEnabled && pref.smsPhoneE164) {
          const enqueued = await deps.cameraStore.enqueueOutbox({
            incidentId: entry.incidentId,
            propertyId: entry.propertyId,
            recipientUserId: entry.recipientUserId,
            recipientAddress: pref.smsPhoneE164,
            channel: 'sms',
            templateKey: entry.templateKey,
            payload: entry.payload,
            dedupeKey: `${entry.dedupeKey}:wa_sms_fallback`,
            priority: 1,
            nextAttemptAt: now.toISOString()
          });
          if (enqueued) smsFallbacksQueued += 1;
        }
      }
      logger.error('Outbox entry moved to DLQ', { outboxId: entry.id, channel: entry.channel, error: result.error });
    }
  }

  return { claimed: batch.length, sent, retried, deferred, suppressed, dlq, smsFallbacksQueued };
}

async function sendOpsWebhook(entry: OutboxEntry, secret: string | null, now: Date) {
  try {
    const rawBody = JSON.stringify({ event: entry.templateKey, ...entry.payload });
    const ts = String(Math.floor(now.getTime() / 1000));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Paridhi-Timestamp': ts
    };
    if (secret) {
      const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
      headers['X-Paridhi-Signature'] = `sha256=${sig}`;
    }
    const res = await fetch(entry.recipientAddress, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000)
    });
    if (!res.ok) {
      return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `Webhook ${res.status}` };
    }
    return { ok: true, providerMessageId: res.headers.get('x-request-id') ?? `webhook-${entry.id}` };
  } catch (error) {
    return { ok: false, retryable: true, error: error instanceof Error ? error.message : 'Webhook failed' };
  }
}
