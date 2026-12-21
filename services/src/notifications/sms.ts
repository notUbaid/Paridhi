/**
 * India TRAI DLT-compliant SMS provider using MSG91 Flow API (used as fallback when WhatsApp
 * fails or goes undelivered past the escalation window on HIGH/CRITICAL incidents).
 */
import type { OutboxEntry } from '../../../shared/camera.js';
import type { DeliveryResult, NotificationProvider } from './types.js';

export interface Msg91Config {
  authKey: string;
  senderId: string;
  dltTemplateMap: Record<string, string>;
}

export class Msg91SmsProvider implements NotificationProvider {
  readonly channel = 'sms' as const;
  readonly configured = true;
  private readonly config: Msg91Config;

  constructor(config: Msg91Config) {
    this.config = config;
  }

  async send(entry: OutboxEntry): Promise<DeliveryResult> {
    const templateId = this.config.dltTemplateMap[entry.templateKey];
    if (!templateId) {
      return { ok: false, retryable: false, error: `No TRAI DLT template mapped for "${entry.templateKey}"` };
    }
    const mobile = entry.recipientAddress.replace(/\D/g, '');
    const vars =
      entry.payload.variables && typeof entry.payload.variables === 'object'
        ? (entry.payload.variables as Record<string, string>)
        : { var1: String(entry.payload.summary ?? 'Check Paridhi dashboard').slice(0, 120) };

    try {
      const res = await fetch('https://control.msg91.com/api/v5/flow', {
        method: 'POST',
        headers: {
          authkey: this.config.authKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          template_id: templateId,
          sender: this.config.senderId,
          short_url: '0',
          recipients: [{ mobiles: mobile, ...vars }]
        }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) {
        const msg = (await res.text()).slice(0, 240);
        return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `MSG91 ${res.status}: ${msg}` };
      }
      const data = (await res.json()) as { request_id?: string; message?: string };
      return { ok: true, providerMessageId: data.request_id ?? data.message };
    } catch (error) {
      return { ok: false, retryable: true, error: error instanceof Error ? error.message : 'SMS network error' };
    }
  }
}
