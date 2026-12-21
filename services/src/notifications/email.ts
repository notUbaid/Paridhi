/**
 * Email notification provider supporting Resend HTTP API (production) and Mailpit HTTP API
 * (local docker-compose dev parity).
 */
import type { OutboxEntry } from '../../../shared/camera.js';
import type { DeliveryResult, NotificationProvider } from './types.js';

export interface ResendConfig {
  apiKey: string;
  fromAddress: string;
  apiBaseUrl?: string;
}

export class ResendEmailProvider implements NotificationProvider {
  readonly channel = 'email' as const;
  readonly configured = true;
  private readonly config: ResendConfig;

  constructor(config: ResendConfig) {
    this.config = config;
  }

  async send(entry: OutboxEntry): Promise<DeliveryResult> {
    const base = (this.config.apiBaseUrl ?? 'https://api.resend.com').replace(/\/+$/, '');
    const subject = String(entry.payload.subject ?? 'Paridhi plot update');
    const text = String(entry.payload.bodyText ?? entry.payload.summary ?? 'Open your Paridhi dashboard for details.');
    const html = typeof entry.payload.bodyHtml === 'string' ? entry.payload.bodyHtml : undefined;
    try {
      const res = await fetch(`${base}/emails`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': entry.dedupeKey
        },
        body: JSON.stringify({
          from: this.config.fromAddress,
          to: [entry.recipientAddress],
          subject,
          text,
          ...(html ? { html } : {})
        }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) {
        const msg = (await res.text()).slice(0, 240);
        return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `Resend ${res.status}: ${msg}` };
      }
      const data = (await res.json()) as { id?: string };
      return { ok: true, providerMessageId: data.id };
    } catch (error) {
      return { ok: false, retryable: true, error: error instanceof Error ? error.message : 'Email network error' };
    }
  }
}

export class UnconfiguredProvider implements NotificationProvider {
  readonly channel: NotificationProvider['channel'];
  readonly configured = false;

  constructor(channel: NotificationProvider['channel']) {
    this.channel = channel;
  }

  async send(): Promise<DeliveryResult> {
    return { ok: false, retryable: false, error: `${this.channel} provider is not configured` };
  }
}
