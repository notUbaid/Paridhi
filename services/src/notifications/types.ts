/**
 * Notification provider interfaces and delivery result contracts.
 */
import type { NotificationChannel, OutboxEntry } from '../../../shared/camera.js';

export interface DeliveryResult {
  ok: boolean;
  providerMessageId?: string;
  retryable?: boolean;
  error?: string;
}

export interface NotificationProvider {
  readonly channel: NotificationChannel;
  readonly configured: boolean;
  send(entry: OutboxEntry): Promise<DeliveryResult>;
}

/** Captures sent notifications in memory for tests, demos, and local development. */
export class MemoryNotificationProvider implements NotificationProvider {
  readonly channel: NotificationChannel;
  readonly configured = true;
  readonly sent: OutboxEntry[] = [];
  private readonly failFn?: (entry: OutboxEntry) => DeliveryResult | null;

  constructor(channel: NotificationChannel, failFn?: (entry: OutboxEntry) => DeliveryResult | null) {
    this.channel = channel;
    this.failFn = failFn;
  }

  async send(entry: OutboxEntry): Promise<DeliveryResult> {
    const custom = this.failFn?.(entry);
    if (custom) return custom;
    this.sent.push(entry);
    return { ok: true, providerMessageId: `mem-${this.channel}-${entry.id}-${Date.now()}` };
  }
}
