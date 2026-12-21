import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { encryptWebPushPayload, generateVapidKeyPair, signVapidJwt } from '../src/notifications/push.js';
import { verifySignedRecord } from '../src/evidence.js';
import { PostgresStore } from '../src/store.js';
import { FIXED_NOW, createTestDatabase, fakeAuth, sampleStore, startServer } from './helpers.js';

function b64u(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64u(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function decryptWebPushPayload(packet: Buffer, uaEcdh: crypto.ECDH, authSecret: Buffer): string {
  const salt = packet.subarray(0, 16);
  const idLen = packet[20];
  const senderPub = packet.subarray(21, 21 + idLen);
  const body = packet.subarray(21 + idLen);
  const ciphertext = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);

  const sharedSecret = uaEcdh.computeSecret(senderPub);
  const prkKey = crypto.createHmac('sha256', authSecret).update(sharedSecret).digest();
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaEcdh.getPublicKey(), senderPub, Buffer.from([1])]);
  const ikm = crypto.createHmac('sha256', prkKey).update(keyInfo).digest();
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek = crypto.createHmac('sha256', prk).update(Buffer.from('Content-Encoding: aes128gcm\0\x01')).digest().subarray(0, 16);
  const nonce = crypto.createHmac('sha256', prk).update(Buffer.from('Content-Encoding: nonce\0\x01')).digest().subarray(0, 12);

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(plain[plain.length - 1], 0x02);
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

describe('Web Push VAPID (A8) & Delegates / Share Links (F9)', () => {
  it('signs verifiable ES256 VAPID JWTs and round-trip encrypts/decrypts RFC 8291 aes128gcm payloads', () => {
    const keys = generateVapidKeyPair();
    const jwt = signVapidJwt('https://fcm.googleapis.com', { ...keys, subject: 'mailto:ops@paridhi.test' }, 1_700_000_000);
    const [h, p, s] = jwt.split('.');
    const pubRaw = unb64u(keys.publicKey);
    const verifyKey = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: b64u(pubRaw.subarray(1, 33)), y: b64u(pubRaw.subarray(33, 65)) },
      format: 'jwk'
    });
    assert.equal(
      crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: verifyKey, dsaEncoding: 'ieee-p1363' }, unb64u(s)),
      true
    );

    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();
    const authSecret = crypto.randomBytes(16);
    const msg = JSON.stringify({ title: 'Boundary peg moved', urgent: true });
    const encrypted = encryptWebPushPayload(msg, b64u(ua.getPublicKey()), b64u(authSecret));
    assert.equal(decryptWebPushPayload(encrypted, ua, authSecret), msg);
  });

  it('applies 20261222010000_delegates_and_shares migration cleanly with zero public grants & enforces RBAC', async () => {
    const { db, pglite } = await createTestDatabase();
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const familyId = '22222222-2222-4222-8222-222222222222';
    await db.query(`insert into auth.users (id, email) values ($1, 'owner@paridhi.test'), ($2, 'family@paridhi.test')`, [ownerId, familyId]);

    const grants = await db.query<{ tbl: string }>(
      `select table_name as tbl from information_schema.role_table_grants
        where grantee in ('anon', 'authenticated') and table_name in ('property_members', 'dossier_share_links')`
    );
    assert.equal(grants.rows.length, 0);

    const pgStore = new PostgresStore(db);
    const seedProp = (await sampleStore().listProperties({ kind: 'all' }))[0];
    await pgStore.createProperty(ownerId, seedProp, { inspectorUserId: null, advocateUserId: null });

    const server = await startServer({
      store: pgStore,
      auth: fakeAuth({
        'tok-owner': { id: ownerId, email: 'owner@paridhi.test' },
        'tok-family': { id: familyId, email: 'family@paridhi.test' }
      })
    });
    const ownerHdr = { Authorization: 'Bearer tok-owner' };
    const familyHdr = { Authorization: 'Bearer tok-family' };

    try {
      // Family user cannot view plot before being added.
      const before = await server.get('/api/properties', familyHdr);
      assert.equal((before.body as { properties: unknown[] }).properties.length, 0);

      // Owner adds family viewer delegate.
      const added = await server.post(
        `/api/properties/${seedProp.id}/members`,
        { email: 'family@paridhi.test', role: 'family_viewer' },
        ownerHdr
      );
      assert.equal(added.status, 201);

      // Family user can now view the plot, but cannot manage members or share links (403).
      const after = await server.get('/api/properties', familyHdr);
      assert.equal((after.body as { properties: unknown[] }).properties.length, 1);
      const blocked = await server.post(
        `/api/properties/${seedProp.id}/shares`,
        { label: 'Bad', expiresInDays: 7 },
        familyHdr
      );
      assert.equal(blocked.status, 403);

      // Owner mints an expiring dossier share link.
      const shareRes = await server.post(
        `/api/properties/${seedProp.id}/shares`,
        { label: 'Lawyer review', expiresInDays: 7 },
        ownerHdr
      );
      assert.equal(shareRes.status, 201);
      const { token, share } = shareRes.body as { token: string; share: { id: string } };
      assert.ok(token.length >= 24);

      // Public read-only share endpoint serves verifiable signed dossier and increments viewCount.
      const pubRes = await server.fetchRaw(`/api/shares/${encodeURIComponent(token)}`);
      assert.equal(pubRes.status, 200);
      assert.match(pubRes.headers.get('x-robots-tag') ?? '', /noindex/);
      const pubBody = (await pubRes.json()) as {
        share: { viewCount: number };
        dossier: { algorithm: 'Ed25519'; payload: string; sha256: string; signature: string; keyId: string };
      };
      const keyRes = await server.get('/api/evidence/public-key');
      const { publicKeyPem } = keyRes.body as { publicKeyPem: string };
      assert.equal(pubBody.share.viewCount, 1);
      assert.equal(verifySignedRecord(pubBody.dossier, publicKeyPem), true);

      // Revoking immediately invalidates the link (404).
      const rev = await server.del(`/api/properties/${seedProp.id}/shares/${share.id}`, ownerHdr);
      assert.equal(rev.status, 204);
      const gone = await server.get(`/api/shares/${encodeURIComponent(token)}`);
      assert.equal(gone.status, 404);
      void FIXED_NOW;
    } finally {
      await server.close();
      await pglite.close();
    }
  });
});
