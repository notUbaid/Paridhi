/**
 * Per-device camera credentials (`pcam_<keyId>.<secret>`).
 *
 * Only the SHA-256 hash of the high-entropy secret is persisted in Postgres. Lookup is by
 * public `keyIdentifier`, then constant-time digest comparison. Supports zero-downtime key
 * rotation via a `grace` status window and instant single-camera revocation.
 */
import crypto from 'node:crypto';
import { sha256Hex } from './evidence.js';
import { safeEqual } from './http.js';

export const CREDENTIAL_PREFIX = 'pcam_';
export const DEFAULT_ROTATION_GRACE_MS = 24 * 60 * 60_000;

export interface GeneratedDeviceCredential {
  id: string;
  keyIdentifier: string;
  /** Shown once at provisioning/rotation time; never stored in plaintext. */
  plaintextToken: string;
  secretHash: string;
}

export function generateDeviceCredential(prefix = CREDENTIAL_PREFIX): GeneratedDeviceCredential {
  const keyIdentifier = `${prefix}${crypto.randomBytes(6).toString('hex')}`;
  const secret = crypto.randomBytes(32).toString('base64url');
  return {
    id: `cred-${crypto.randomUUID()}`,
    keyIdentifier,
    plaintextToken: `${keyIdentifier}.${secret}`,
    secretHash: sha256Hex(secret)
  };
}

export function parseDeviceToken(token: string): { keyIdentifier: string; secret: string } | null {
  const trimmed = token.trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0 || dot >= trimmed.length - 1) return null;
  const keyIdentifier = trimmed.slice(0, dot);
  const secret = trimmed.slice(dot + 1);
  if (keyIdentifier.length < 4 || keyIdentifier.length > 64 || secret.length < 16 || secret.length > 256) {
    return null;
  }
  return { keyIdentifier, secret };
}

export function verifyDeviceSecret(secret: string, storedHash: string): boolean {
  return safeEqual(sha256Hex(secret), storedHash);
}
