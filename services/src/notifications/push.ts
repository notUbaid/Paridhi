/**
 * Standards-compliant Web Push sender (RFC 8292 VAPID ES256 + RFC 8291 aes128gcm)
 * implemented purely with Node built-in `node:crypto` — zero external dependencies.
 */
import crypto from 'node:crypto';
import type { OutboxEntry } from '../../../shared/camera.js';
import type { DeliveryResult, NotificationProvider } from './types.js';

export interface PushSubscriptionRow {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
  createdAt: string;
}

export interface VapidConfig {
  publicKey: string; // base64url 65-byte uncompressed P-256 point
  privateKey: string; // base64url 32-byte raw P-256 scalar
  subject: string; // mailto:... or https://...
}

function b64u(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64u(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function generateVapidKeyPair(): { publicKey: string; privateKey: string } {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64u(ecdh.getPublicKey()),
    privateKey: b64u(ecdh.getPrivateKey())
  };
}

export function signVapidJwt(audienceOrigin: string, config: VapidConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  const pubRaw = unb64u(config.publicKey);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error('VAPID_PUBLIC_KEY must be a base64url-encoded 65-byte uncompressed P-256 point');
  }
  const privRaw = unb64u(config.privateKey);
  if (privRaw.length !== 32) {
    throw new Error('VAPID_PRIVATE_KEY must be a base64url-encoded 32-byte P-256 scalar');
  }
  const key = crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64u(pubRaw.subarray(1, 33)),
      y: b64u(pubRaw.subarray(33, 65)),
      d: b64u(privRaw)
    },
    format: 'jwk'
  });
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(Buffer.from(JSON.stringify({ aud: audienceOrigin, exp: nowSec + 12 * 3600, sub: config.subject })));
  const signingInput = Buffer.from(`${header}.${payload}`);
  const sig = crypto.sign('sha256', signingInput, { key, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64u(sig)}`;
}

/** Encrypts a UTF-8 push payload per RFC 8291 (aes128gcm content coding). */
export function encryptWebPushPayload(payloadUtf8: string, p256dhB64u: string, authSecretB64u: string): Buffer {
  const uaPub = unb64u(p256dhB64u);
  const authSecret = unb64u(authSecretB64u);
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('Invalid push subscription p256dh key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid push subscription auth secret');
  }

  const local = crypto.createECDH('prime256v1');
  const localPub = local.generateKeys();
  const sharedSecret = local.computeSecret(uaPub);
  const salt = crypto.randomBytes(16);

  const prkKey = hmacSha256(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, localPub, Buffer.from([1])]);
  const ikm = hmacSha256(prkKey, keyInfo);

  const prk = hmacSha256(salt, ikm);
  const cek = hmacSha256(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmacSha256(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  const plaintext = Buffer.concat([Buffer.from(payloadUtf8, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([localPub.length]), localPub]);
  return Buffer.concat([header, ciphertext]);
}

export class WebPushProvider implements NotificationProvider {
  readonly channel = 'push' as const;
  readonly configured = true;
  private readonly config: VapidConfig;
  private readonly lookupSubs: (userId: string) => Promise<PushSubscriptionRow[]>;
  private readonly deleteExpired: (endpoint: string) => Promise<void>;

  constructor(
    config: VapidConfig,
    lookupSubs: (userId: string) => Promise<PushSubscriptionRow[]>,
    deleteExpired: (endpoint: string) => Promise<void>
  ) {
    this.config = config;
    this.lookupSubs = lookupSubs;
    this.deleteExpired = deleteExpired;
  }

  async send(entry: OutboxEntry): Promise<DeliveryResult> {
    if (!entry.recipientUserId) {
      return { ok: false, retryable: false, error: 'Push alert missing recipientUserId' };
    }
    const subs = await this.lookupSubs(entry.recipientUserId);
    if (subs.length === 0) {
      return { ok: false, retryable: false, error: 'No active Web Push subscriptions for user' };
    }
    const bodyJson = JSON.stringify({
      title: String(entry.payload.subject ?? 'Paridhi plot update'),
      body: String(entry.payload.summary ?? 'Open your Paridhi dashboard for details.'),
      url: String(entry.payload.deepLinkUrl ?? '/app'),
      tag: entry.dedupeKey,
      urgent: entry.priority <= 10
    });

    let delivered = 0;
    let lastErr = '';
    for (const sub of subs) {
      try {
        const origin = new URL(sub.endpoint).origin;
        const jwt = signVapidJwt(origin, this.config);
        const encrypted = encryptWebPushPayload(bodyJson, sub.p256dh, sub.authSecret);
        const res = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `vapid t=${jwt}, k=${this.config.publicKey}`,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(encrypted.length),
            TTL: '300',
            Urgency: entry.priority <= 10 ? 'high' : 'normal'
          },
          body: new Uint8Array(encrypted),
          signal: AbortSignal.timeout(10_000)
        });
        if (res.status === 404 || res.status === 410) {
          await this.deleteExpired(sub.endpoint);
          lastErr = `Push subscription expired (${res.status})`;
          continue;
        }
        if (!res.ok) {
          lastErr = `Push service ${res.status}`;
          continue;
        }
        delivered += 1;
      } catch (error) {
        lastErr = error instanceof Error ? error.message : 'Push network error';
      }
    }
    if (delivered > 0) {
      return { ok: true, providerMessageId: `push:${delivered}/${subs.length}` };
    }
    return { ok: false, retryable: !lastErr.includes('expired'), error: lastErr || 'Push delivery failed' };
  }
}
