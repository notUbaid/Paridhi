/**
 * Meta WhatsApp Cloud API utility template provider + HMAC-SHA256 webhook signature verifier.
 *
 * Outbound messages outside the 24h customer-service window MUST use Meta-approved utility
 * templates (see docs/RUNBOOK.md for exact template wording to submit).
 */
import crypto from 'node:crypto';
import type { OutboxEntry } from '../../../shared/camera.js';
import { safeEqual } from '../http.js';
import type { DeliveryResult, NotificationProvider } from './types.js';

export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  appSecret: string;
  graphApiVersion?: string;
}

export class WhatsAppCloudProvider implements NotificationProvider {
  readonly channel = 'whatsapp' as const;
  readonly configured = true;
  private readonly config: WhatsAppConfig;

  constructor(config: WhatsAppConfig) {
    this.config = config;
  }

  async send(entry: OutboxEntry): Promise<DeliveryResult> {
    const version = this.config.graphApiVersion ?? 'v21.0';
    const url = `https://graph.facebook.com/${version}/${encodeURIComponent(this.config.phoneNumberId)}/messages`;
    const toDigits = entry.recipientAddress.replace(/\D/g, '');
    const params = Array.isArray(entry.payload.templateParams)
      ? (entry.payload.templateParams as string[]).map((text) => ({ type: 'text', text: String(text).slice(0, 200) }))
      : [{ type: 'text', text: String(entry.payload.summary ?? 'Plot alert').slice(0, 200) }];
    const buttons = Array.isArray(entry.payload.quickReplies)
      ? (entry.payload.quickReplies as { index: number; payload: string }[]).map((btn) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(btn.index),
          parameters: [{ type: 'payload', payload: btn.payload }]
        }))
      : [];

    const body = {
      messaging_product: 'whatsapp',
      to: toDigits,
      type: 'template',
      template: {
        name: entry.templateKey,
        language: { code: String(entry.payload.languageCode ?? 'en') },
        components: [{ type: 'body', parameters: params }, ...buttons]
      }
    };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) {
        const msg = (await res.text()).slice(0, 240);
        return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `WhatsApp ${res.status}: ${msg}` };
      }
      const data = (await res.json()) as { messages?: { id?: string }[] };
      return { ok: true, providerMessageId: data.messages?.[0]?.id };
    } catch (error) {
      return { ok: false, retryable: true, error: error instanceof Error ? error.message : 'WhatsApp network error' };
    }
  }
}

/** Verifies Meta's `X-Hub-Signature-256: sha256=<hex>` header against raw request bytes. */
export function verifyMetaWebhookSignature(rawBody: Buffer, headerValue: string | undefined, appSecret: string): boolean {
  if (!headerValue || !appSecret) return false;
  if (!headerValue.startsWith('sha256=')) return false;
  const provided = headerValue.slice('sha256='.length).trim().toLowerCase();
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(provided, expected);
}
