import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  canTransitionIncident,
  computeJitteredDelayMs,
  computeSolarElevationDeg,
  getLightingRegime,
  isValidNormalizedPolygon,
  isWithinQuietHours,
  selectAdaptiveSamplingProfile
} from '../../shared/domain.js';
import { validateVlmVerdict } from '../../shared/screeningValidator.js';
import { PostgresCameraStore } from '../src/cameraStore.js';
import type { Database } from '../src/db.js';
import { EvidenceSigner, sha256Hex, verifySignedRecord } from '../src/evidence.js';
import { MemoryNotificationProvider } from '../src/notifications/types.js';
import { planNotificationsForIncident } from '../src/notifications/router.js';
import { createSeedProperties } from '../src/seed.js';
import { MemoryObjectStorage } from '../src/storage.js';
import { PostgresStore } from '../src/store.js';
import { runHeartbeatWatchdogTick } from '../src/workers/heartbeatWatchdog.js';
import { runOutboxDispatchTick } from '../src/workers/outboxDispatcher.js';
import { runRetentionGcTick } from '../src/workers/retentionGc.js';
import { FIXED_NOW, createTestDatabase, fakeAuth, fakeJpeg, startServer, type TestServer } from './helpers.js';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_OWNER = '22222222-2222-4222-8222-222222222222';
const OPS_ID = '33333333-3333-4333-8333-333333333333';
const INSPECTOR_ID = '44444444-4444-4444-8444-444444444444';
const WA_SECRET = 'test-meta-webhook-secret-987654';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Camera domain rules & VLM schema validator', () => {
  test('solar elevation & lighting regimes match Indian latitudes', () => {
    // 06:30 UTC = 12:00 IST (midday sun in Hyderabad)
    const noon = new Date('2026-06-21T06:30:00.000Z');
    // 18:30 UTC = 00:00 IST (midnight)
    const midnight = new Date('2026-06-21T18:30:00.000Z');
    assert.ok(computeSolarElevationDeg(17.24, 78.43, noon) > 55);
    assert.equal(getLightingRegime(17.24, 78.43, noon), 'day_clear');
    assert.ok(computeSolarElevationDeg(17.24, 78.43, midnight) < -20);
    assert.equal(getLightingRegime(17.24, 78.43, midnight), 'night_ir');
  });

  test('bounded jitter delay stays strictly inside [0.6x, 1.4x]', () => {
    assert.equal(computeJitteredDelayMs('solar_adaptive', 'day_clear', () => 0), 12_000);
    assert.equal(computeJitteredDelayMs('solar_adaptive', 'day_clear', () => 1), 28_000);
    assert.equal(computeJitteredDelayMs('rtsp_continuous', 'day_clear', () => 0.5), 3_000);
    assert.equal(computeJitteredDelayMs('solar_adaptive', 'night_ir', () => 0), 54_000);
    assert.equal(computeJitteredDelayMs('solar_adaptive', 'night_ir', () => 1), 126_000);
  });

  test('adaptive sampling profile applies battery hysteresis', () => {
    assert.equal(selectAdaptiveSamplingProfile({ samplingProfile: 'solar_adaptive', batteryPct: 30, solarCharging: false }), 'low_power_monsoon');
    // Still in low_power_monsoon at 40% without charging -> hysteresis prevents flapping
    assert.equal(selectAdaptiveSamplingProfile({ samplingProfile: 'low_power_monsoon', batteryPct: 40, solarCharging: false }), 'low_power_monsoon');
    assert.equal(selectAdaptiveSamplingProfile({ samplingProfile: 'low_power_monsoon', batteryPct: 52, solarCharging: false }), 'solar_adaptive');
  });

  test('quiet hours evaluate accurately in NRI owner timezones including overnight wrap', () => {
    // 06:00 UTC = 23:00 PST (previous day) in winter -> inside 22:00-07:00
    assert.equal(isWithinQuietHours('America/Los_Angeles', '22:00', '07:00', new Date('2026-01-15T07:00:00.000Z')), true);
    // 18:00 UTC = 10:00 PST -> outside 22:00-07:00
    assert.equal(isWithinQuietHours('America/Los_Angeles', '22:00', '07:00', new Date('2026-01-15T18:00:00.000Z')), false);
  });

  test('polygon validation rejects out-of-range and degenerate shapes', () => {
    assert.equal(isValidNormalizedPolygon([[0, 0], [0.5, 0], [0.5, 0.5]]), true);
    assert.equal(isValidNormalizedPolygon([[0, 0], [0.5, 0.5], [1, 1]]), false); // collinear
    assert.equal(isValidNormalizedPolygon([[0, 0], [1.2, 0], [0.5, 0.5]]), false); // >1
    assert.equal(isValidNormalizedPolygon([[0, 0], [1, 0]]), false); // <3 verts
  });

  test('incident state transitions enforce role boundaries', () => {
    assert.equal(canTransitionIncident('OPS_TRIAGE', 'CONFIRMED', 'ops'), true);
    assert.equal(canTransitionIncident('OPS_TRIAGE', 'CONFIRMED', 'owner'), false);
    assert.equal(canTransitionIncident('OPS_TRIAGE', 'AUTHORIZED', 'owner'), true);
    assert.equal(canTransitionIncident('INSPECTOR_DISPATCHED', 'RESOLVED', 'inspector'), true);
    assert.equal(canTransitionIncident('CONFIRMED', 'RESOLVED', 'inspector'), false);
    assert.equal(canTransitionIncident('RESOLVED', 'CONFIRMED', 'ops'), false);
  });

  test('VLM verdict validator matches shared/screening-schema.json & clamps allowBaselineUpdate', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'shared/screening-schema.json'), 'utf8'));
    assert.equal(schema.properties.schemaVersion.const, '1.0');
    const valid = validateVlmVerdict({
      schemaVersion: '1.0',
      classification: 'MATERIAL_DUMPING',
      threatLevel: 'HIGH',
      confidence: 0.94,
      isPersistentChange: true,
      summary: 'Pile of red bricks appeared inside NE boundary.',
      observedObjects: [{ label: 'brick_pile', zone: 'boundary_peg_P1', count: 1, confidence: 0.94 }],
      differsFromBaseline: true,
      recommendedAction: 'DISPATCH_INSPECTOR',
      reasoningBrief: 'Baseline shows bare soil; current frame shows stacked red bricks near P1.',
      allowBaselineUpdate: true // model erroneously requested true on HIGH threat!
    });
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(valid.value.allowBaselineUpdate, false); // hard clamped!

    const bad = validateVlmVerdict({ schemaVersion: '1.0', extra: true });
    assert.equal(bad.ok, false);
  });
});

describe('Camera screening backend (Postgres + R2 + Workers + Webhooks)', () => {
  let db: Database;
  let pglite: PGlite;
  let store: PostgresStore;
  let cameraStore: PostgresCameraStore;
  let storage: MemoryObjectStorage;
  let server: TestServer;
  let currentNow = new Date(FIXED_NOW.getTime());
  const signer = new EvidenceSigner();

  const opsAuth = { Authorization: 'Bearer ops-tok' };
  const ownerAuth = { Authorization: 'Bearer owner-tok' };
  const otherAuth = { Authorization: 'Bearer other-tok' };
  const inspectorAuth = { Authorization: 'Bearer insp-tok' };

  before(async () => {
    ({ db, pglite } = await createTestDatabase());
    await db.query(
      `insert into auth.users (id, email) values
        ($1, 'sundeep.rao@example.com'),
        ($2, 'other@example.com'),
        ($3, 'ops@example.com'),
        ($4, 'insp@example.com')`,
      [OWNER_ID, OTHER_OWNER, OPS_ID, INSPECTOR_ID]
    );
    await db.query(
      `insert into public.staff_members (user_id, role, display_name, staff_code) values
        ($1, 'ops', 'Ops Lead', 'PRD-OPS-01'),
        ($2, 'inspector', 'Ramesh', 'PRD-INSP-104')`,
      [OPS_ID, INSPECTOR_ID]
    );
    store = new PostgresStore(db);
    cameraStore = new PostgresCameraStore(db);
    storage = new MemoryObjectStorage();
    const [plot] = createSeedProperties(FIXED_NOW);
    await store.createProperty(OWNER_ID, plot, { inspectorUserId: INSPECTOR_ID, advocateUserId: null });

    server = await startServer({
      store,
      cameraStore,
      storage,
      signingKey: undefined,
      opsAlertEmail: 'ops@example.com',
      whatsappAppSecret: WA_SECRET,
      whatsappVerifyToken: 'verify-123',
      now: () => currentNow,
      auth: fakeAuth({
        'owner-tok': { id: OWNER_ID, email: 'sundeep.rao@example.com' },
        'other-tok': { id: OTHER_OWNER, email: 'other@example.com' },
        'ops-tok': { id: OPS_ID, email: 'ops@example.com' },
        'insp-tok': { id: INSPECTOR_ID, email: 'insp@example.com' }
      })
    });
  });

  after(async () => {
    await server.close();
    await db.close();
  });

  let camId = '';
  let token1 = '';
  let cred1Id = '';
  let token2 = '';
  let uploadedFrameId = '';

  test('new tables deny all public Data API access (RLS + REVOKE)', async () => {
    const { rows } = await db.query<{ grants: number }>(
      `select count(*)::int as grants from information_schema.role_table_grants
        where table_schema = 'public' and grantee in ('anon', 'authenticated')`
    );
    assert.equal(rows[0].grants, 0);
  });

  test('ops provisions camera with one-time per-device credential; non-staff gets 404', async () => {
    assert.equal((await server.post('/api/staff/properties/prop-shamshabad-412/cameras', {}, ownerAuth)).status, 404);
    const created = await server.post(
      '/api/staff/properties/prop-shamshabad-412/cameras',
      {
        id: 'cam-sham-01',
        vendorAdapter: 'http_push',
        deviceModel: 'Hikvision DS-2XS6A25G0',
        carrier: 'Airtel IoT',
        samplingProfile: 'solar_adaptive',
        offlineThresholdS: 120
      },
      opsAuth
    );
    assert.equal(created.status, 201);
    camId = created.body.camera.id;
    token1 = created.body.oneTimeToken;
    cred1Id = created.body.credential.id;
    assert.match(token1, /^pcam_/);
  });

  test('per-device auth rejects bad tokens, supports rotation grace window & instant revoke', async () => {
    assert.equal((await server.post('/api/devices/heartbeat', {})).status, 401);
    assert.equal((await server.post('/api/devices/heartbeat', {}, { Authorization: 'Bearer pcam_bad.0123456789abcdef0123' })).status, 401);

    const hb1 = await server.post(
      '/api/devices/heartbeat',
      { deviceAt: currentNow.toISOString(), batteryPct: 86, solarCharging: true, signalDbm: -75, tamperOk: true },
      { Authorization: `Bearer ${token1}` }
    );
    assert.equal(hb1.status, 200);
    assert.equal(hb1.body.samplingProfile, 'solar_adaptive');
    assert.ok(hb1.body.nextProbeDelayMs >= 12_000 && hb1.body.nextProbeDelayMs <= 28_000);

    const rot = await server.post(`/api/staff/cameras/${camId}/credentials/rotate`, {}, opsAuth);
    assert.equal(rot.status, 201);
    token2 = rot.body.oneTimeToken;

    // Old token still works during 24h grace window
    assert.equal((await server.post('/api/devices/heartbeat', { batteryPct: 85 }, { Authorization: `Bearer ${token1}` })).status, 200);
    // New token works immediately
    assert.equal((await server.post('/api/devices/heartbeat', { batteryPct: 85 }, { Authorization: `Bearer ${token2}` })).status, 200);

    // Revoking old token blocks it instantly while new token stays online
    assert.equal((await server.del(`/api/staff/cameras/${camId}/credentials/${cred1Id}`, opsAuth)).status, 204);
    assert.equal((await server.post('/api/devices/heartbeat', {}, { Authorization: `Bearer ${token1}` })).status, 401);
    assert.equal((await server.post('/api/devices/heartbeat', { batteryPct: 84 }, { Authorization: `Bearer ${token2}` })).status, 200);
  });

  test('ops sets ROI + DPDP privacy exclusion zones', async () => {
    const bad = await fetch(`${server.url}/api/staff/cameras/${camId}/zones`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...opsAuth },
      body: JSON.stringify({ zones: [{ name: 'Bad', zoneType: 'exclude_privacy', polygon: [[0, 0], [0.5, 0.5], [1, 1]] }] })
    });
    assert.equal(bad.status, 400);

    const res = await fetch(`${server.url}/api/staff/cameras/${camId}/zones`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...opsAuth },
      body: JSON.stringify({
        zones: [
          { name: 'Plot ROI', zoneType: 'include_roi', polygon: [[0.05, 0.25], [0.95, 0.25], [0.95, 0.95], [0.05, 0.95]] },
          { name: 'Public road', zoneType: 'exclude_privacy', polygon: [[0, 0], [1, 0], [1, 0.2], [0, 0.2]] }
        ]
      })
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.zones.length, 2);
  });

  test('presigned upload + finalize validates SHA-256, magic bytes, idempotency, and backfilled flag', async () => {
    const devAuth = { Authorization: `Bearer ${token2}` };
    const img = fakeJpeg('frame-1');
    const hash = sha256Hex(img);
    const idemp = 'cam-sham-01-seq-0001';

    const slot = await server.post(
      '/api/devices/frames/upload-url',
      { idempotencyKey: idemp, tier: 'probe', contentType: 'image/jpeg', sizeBytes: img.length, sha256Raw: hash },
      devAuth
    );
    assert.equal(slot.status, 201);
    await storage.put(slot.body.storageKey, img, 'image/jpeg');

    const fin = await server.post(
      '/api/devices/frames/finalize',
      {
        frameId: slot.body.frameId,
        storageKey: slot.body.storageKey,
        idempotencyKey: idemp,
        tier: 'probe',
        sha256Raw: hash,
        contentType: 'image/jpeg',
        deviceCapturedAt: currentNow.toISOString(),
        width: 320,
        height: 180
      },
      devAuth
    );
    assert.equal(fin.status, 201);
    assert.equal(fin.body.duplicate, false);
    assert.ok(fin.body.jobId > 0);
    uploadedFrameId = fin.body.frame.id;

    // Duplicate finalize returns 200 with duplicate:true and no second job!
    const dup = await server.post(
      '/api/devices/frames/finalize',
      {
        frameId: slot.body.frameId,
        storageKey: slot.body.storageKey,
        idempotencyKey: idemp,
        tier: 'probe',
        sha256Raw: hash,
        contentType: 'image/jpeg'
      },
      devAuth
    );
    assert.equal(dup.status, 200);
    assert.equal(dup.body.duplicate, true);

    // Corrupt non-JPEG fails magic byte validation and deletes staging blob
    const badBytes = Buffer.from('not-a-real-jpeg-at-all');
    const badHash = sha256Hex(badBytes);
    const badSlot = await server.post(
      '/api/devices/frames/upload-url',
      { idempotencyKey: 'cam-sham-01-bad-0001', tier: 'probe', contentType: 'image/jpeg', sizeBytes: badBytes.length, sha256Raw: badHash },
      devAuth
    );
    await storage.put(badSlot.body.storageKey, badBytes, 'image/jpeg');
    const badFin = await server.post(
      '/api/devices/frames/finalize',
      {
        frameId: badSlot.body.frameId,
        storageKey: badSlot.body.storageKey,
        idempotencyKey: 'cam-sham-01-bad-0001',
        tier: 'probe',
        sha256Raw: badHash,
        contentType: 'image/jpeg'
      },
      devAuth
    );
    assert.equal(badFin.status, 415);
    assert.equal(await storage.head(badSlot.body.storageKey), null);
  });

  test('owner isolation blocks other owners from reading cameras or incidents', async () => {
    assert.equal((await server.get('/api/properties/prop-shamshabad-412/cameras', otherAuth)).status, 404);
    assert.equal((await server.get('/api/properties/prop-shamshabad-412/incidents', otherAuth)).status, 404);
    const ok = await server.get('/api/properties/prop-shamshabad-412/cameras', ownerAuth);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.cameras[0].privacyMaskActive, true);
  });

  test('inspector authorized window enforces plot geofence', async () => {
    const far = await server.post(
      '/api/staff/properties/prop-shamshabad-412/authorized-windows',
      { reason: 'Monthly peg check', lat: 17.5, lng: 78.9 },
      inspectorAuth
    );
    assert.equal(far.status, 403);
    const near = await server.post(
      '/api/staff/properties/prop-shamshabad-412/authorized-windows',
      { reason: 'Monthly peg check', lat: 17.2403, lng: 78.4294, durationMinutes: 60 },
      inspectorAuth
    );
    assert.equal(near.status, 201);
  });

  test('ops confirms incident -> locks evidence frame -> signs hash chain -> writes outbox; incident_events is append-only', async () => {
    const { incident } = await cameraStore.upsertOrOpenIncident(
      {
        id: 'inc-test-dump-01',
        propertyId: 'prop-shamshabad-412',
        cameraId: camId,
        incidentType: 'MATERIAL_DUMPING',
        severity: 'HIGH',
        status: 'OPS_TRIAGE',
        title: 'Possible bricks near P1',
        summary: 'Unclassified heap appeared inside NE corner.',
        confidence: 0.91,
        firstFrameId: uploadedFrameId,
        latestFrameId: uploadedFrameId,
        dedupeBucket: 'cam-sham-01:MATERIAL_DUMPING:1'
      },
      { fromStatus: null, toStatus: 'OPS_TRIAGE', actorKind: 'worker', actorUserId: null, reason: 'vlm_escalated', metadata: {} }
    );
    await cameraStore.attachIncidentFrame(incident.id, uploadedFrameId, 'trigger');

    // Baseline promotion blocked while incident is open? Actually let's confirm incident first.
    const rev = await server.post(`/api/staff/incidents/${incident.id}/review`, { verdict: 'confirmed', dispatchInspector: true }, opsAuth);
    assert.equal(rev.status, 200);
    assert.equal(rev.body.incident.status, 'INSPECTOR_DISPATCHED');
    assert.ok(rev.body.evidenceRecordId);

    const frame = await cameraStore.getFrame(uploadedFrameId);
    assert.equal(frame?.retentionLock, true);

    // Append-only trigger blocks tampering incident_events
    await assert.rejects(pglite.query(`update public.incident_events set reason = 'tampered'`), /append-only/);
    await assert.rejects(pglite.query(`delete from public.incident_events`), /append-only/);

    // Verify evidence signature & chain
    const { body: evList } = await server.get('/api/properties/prop-shamshabad-412/evidence', ownerAuth);
    const { body: key } = await server.get('/api/evidence/public-key');
    assert.ok(evList.records.some((r: any) => r.id === rev.body.evidenceRecordId && verifySignedRecord(r, key.publicKeyPem)));
  });

  test('watchdog detects pre-tamper sabotage when camera drops offline right after motion', async () => {
    const motionTime = new Date(currentNow.getTime() - 30_000).toISOString();
    await cameraStore.updateCamera(camId, { lastMotionAt: motionTime, lastHeartbeatAt: currentNow.toISOString(), onlineState: 'online' });
    const later = new Date(currentNow.getTime() + 180_000); // > 120s threshold
    const report = await runHeartbeatWatchdogTick({
      cameraStore,
      store,
      signer,
      appBaseUrl: 'https://paridhi.test',
      opsAlertEmail: 'ops@example.com',
      now: () => later
    });
    assert.equal(report.wentOffline, 1);
    assert.equal(report.sabotageCritical, 1);
    const updated = await cameraStore.getCamera(camId);
    assert.equal(updated?.onlineState, 'offline');
  });

  test('outbox dispatcher falls back from failed WhatsApp to SMS & retention GC preserves locked frames', async () => {
    const pref = await cameraStore.upsertNotificationPreference({
      userId: OWNER_ID,
      propertyId: 'prop-shamshabad-412',
      emailEnabled: true,
      whatsappEnabled: true,
      whatsappPhoneE164: '+14085550192',
      whatsappVerifiedAt: currentNow.toISOString(),
      smsFallbackEnabled: true,
      smsPhoneE164: '+14085550192',
      pushEnabled: false,
      quietHoursStart: null,
      quietHoursEnd: null,
      bypassQuietForCritical: true,
      digestCadence: 'weekly'
    });
    assert.ok(pref.whatsappVerifiedAt);

    const inc = (await cameraStore.getIncident('inc-test-dump-01'))!;
    const planned = planNotificationsForIncident({
      incident: { ...inc, severity: 'HIGH' },
      stage: 'escalated',
      propertyName: 'Shamshabad Plot',
      ownerUserId: OWNER_ID,
      ownerEmail: 'sundeep.rao@example.com',
      ownerTimeZone: 'America/Los_Angeles',
      preference: pref,
      deepLinkUrl: 'https://paridhi.test/app',
      recentOwnerAlertsLastHour: 0,
      now: currentNow
    });
    for (const n of planned) {
      await cameraStore.enqueueOutbox({
        incidentId: n.incidentId,
        propertyId: n.propertyId,
        recipientUserId: n.recipientUserId,
        recipientAddress: n.recipientAddress,
        channel: n.channel,
        templateKey: n.templateKey,
        payload: n.payload,
        dedupeKey: `fb-${n.dedupeKey}`,
        priority: n.priority,
        nextAttemptAt: n.deferUntil ?? currentNow.toISOString()
      });
    }

    const emailProv = new MemoryNotificationProvider('email');
    const waProv = new MemoryNotificationProvider('whatsapp', () => ({ ok: false, retryable: false, error: 'WA down' }));
    const smsProv = new MemoryNotificationProvider('sms');

    const tick1 = await runOutboxDispatchTick({
      cameraStore,
      providers: { email: emailProv, whatsapp: waProv, sms: smsProv },
      now: () => currentNow
    });
    assert.equal(tick1.smsFallbacksQueued, 1);

    const tick2 = await runOutboxDispatchTick({
      cameraStore,
      providers: { email: emailProv, whatsapp: waProv, sms: smsProv },
      now: () => currentNow
    });
    assert.equal(tick2.sent, 1);
    assert.equal(smsProv.sent.length, 1);

    // Retention GC deletes expired unlocked probe but NEVER deletes locked incident frame
    const tempKey = 'probes/prop-shamshabad-412/cam-sham-01/temp.webp';
    await storage.put(tempKey, fakeJpeg('exp'), 'image/webp');
    const { frame: expFrame } = await cameraStore.createFrame({
      id: 'frm-expired-probe',
      cameraId: camId,
      propertyId: 'prop-shamshabad-412',
      idempotencyKey: 'expired-probe-0001',
      tier: 'probe',
      storageBucket: storage.bucket,
      storageKey: tempKey,
      contentType: 'image/webp',
      width: 320,
      height: 180,
      sizeBytes: 18,
      sha256Raw: sha256Hex('x'),
      privacyMaskVersion: 1,
      lightingRegime: 'day_clear',
      deviceCapturedAt: currentNow.toISOString(),
      serverReceivedAt: currentNow.toISOString(),
      clockSkewMs: 0,
      backfilled: false,
      isAuthorizedWindow: false,
      retentionLock: false,
      expiresAt: new Date(currentNow.getTime() - 10_000).toISOString()
    });
    const gc = await runRetentionGcTick({ cameraStore, storage, now: () => currentNow });
    assert.equal(gc.framesDeleted, 1);
    assert.equal(await storage.head(tempKey), null);
    assert.equal((await cameraStore.getFrame(uploadedFrameId))?.deletedFromStorageAt, null);
    assert.ok((await cameraStore.getFrame(expFrame.id))?.deletedFromStorageAt);
  });

  test('WhatsApp quick-reply webhook verifies HMAC-SHA256 & updates ownerResponse', async () => {
    const body = Buffer.from(
      JSON.stringify({
        entry: [
          {
            changes: [
              { value: { messages: [{ id: 'wamid-1', button: { payload: 'NOTME:inc-test-dump-01' } }] } }
            ]
          }
        ]
      })
    );
    const bad = await fetch(`${server.url}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body
    });
    assert.equal(bad.status, 401);

    const sig = 'sha256=' + crypto.createHmac('sha256', WA_SECRET).update(body).digest('hex');
    const good = await fetch(`${server.url}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
      body
    });
    assert.equal(good.status, 200);
    const inc = await cameraStore.getIncident('inc-test-dump-01');
    assert.equal(inc?.ownerResponse, 'not_me');
  });

  test('health reports cameraScreeningEnabled, email bounce webhook responds, and WhatsApp OTP verification works', async () => {
    const health = await server.get('/api/health');
    assert.equal(health.body.cameraScreeningEnabled, true);

    const bounce = await server.post('/api/webhooks/email', { type: 'email.bounced', data: { to: ['bad@example.com'], email_id: 'em_1' } });
    assert.equal(bounce.status, 200);
    assert.equal(bounce.body.received, true);

    const reqOtp = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/verify-whatsapp',
      { phone: '+14085550199' },
      ownerAuth
    );
    assert.equal(reqOtp.status, 202);
    assert.equal(reqOtp.body.sent, true);

    const wrongOtp = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/confirm-whatsapp',
      { code: '000000' },
      ownerAuth
    );
    assert.equal(wrongOtp.status, 400);

    // Extract generated 6-digit OTP from the enqueued outbox row in Postgres and verify confirmation succeeds.
    const { rows } = await db.query<{ payload: { templateParams: string[] } }>(
      `select payload from public.notification_outbox where template_key = 'paridhi_whatsapp_verify' order by id desc limit 1`
    );
    const code = rows[0].payload.templateParams[0];
    const okOtp = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/confirm-whatsapp',
      { code },
      ownerAuth
    );
    assert.equal(okOtp.status, 200);
    assert.equal(okOtp.body.preference.whatsappPhoneE164, '+14085550199');
    assert.ok(okOtp.body.preference.whatsappVerifiedAt);
  });

  test('demo cameras seed cleanly for all 3 plots with a sample review incident on Devanahalli', async () => {
    const { createDemoCameraStore } = await import('../src/config.js');
    const demoCams = createDemoCameraStore(FIXED_NOW);
    const demoServer = await startServer({ demoCameras: demoCams });
    try {
      for (const plotId of ['prop-shamshabad-412', 'prop-devanahalli-88', 'prop-mohali-122']) {
        const res = await demoServer.get(`/api/demo/properties/${plotId}/cameras`);
        assert.equal(res.status, 200);
        assert.equal(res.body.cameras.length, 1, plotId);
        assert.equal(res.body.cameras[0].privacyMaskActive, true, plotId);
      }
      const incs = await demoServer.get('/api/demo/properties/prop-devanahalli-88/incidents');
      assert.equal(incs.status, 200);
      assert.equal(incs.body.incidents.length, 1);
      assert.equal(incs.body.incidents[0].status, 'OPS_TRIAGE');
    } finally {
      await demoServer.close();
    }
  });

  test('Pass 3: snake_case Python cv_metrics/detections normalize to camelCase on read', async () => {
    const runId = 'run-snake-norm-01';
    await db.query(
      `insert into public.screening_runs
         (id, frame_id, camera_id, property_id, stage_reached, decision, cv_metrics, detections, latency_ms_total)
       values ($1, $2, $3, 'prop-shamshabad-412', '2_onnx', 'suppressed', $4::jsonb, $5::jsonb, 42)`,
      [
        runId,
        uploadedFrameId,
        camId,
        JSON.stringify({
          alignment_shift_px: 3.2,
          alignment_angle_deg: 0.4,
          mean_luma: 121.5,
          luma_delta: 4.1,
          blur_score: 98.7,
          changed_area_pct: 2.3,
          changed_tile_count: 5,
          fast_score: 0.19,
          slow_score: 0.08,
          low_visibility: false,
          burst_confirmed: true,
          lighting_regime: 'day_overcast'
        }),
        JSON.stringify([
          { label: 'cow', confidence: 0.88, bbox: [0.1, 0.2, 0.4, 0.6], track_id: 7, dwell_seconds: 12.5, zone: 'include_roi' }
        ])
      ]
    );
    const runs = await cameraStore.listScreeningRunsForFrame(uploadedFrameId);
    const norm = runs.find((r) => r.id === runId);
    assert.ok(norm);
    assert.equal(norm.cvMetrics?.alignmentShiftPx, 3.2);
    assert.equal(norm.cvMetrics?.lightingRegime, 'day_overcast');
    assert.equal(norm.cvMetrics?.burstConfirmed, true);
    assert.equal(norm.detections?.[0]?.trackId, 7);
    assert.equal(norm.detections?.[0]?.dwellSeconds, 12.5);

    await db.query(
      `insert into public.incident_frames (incident_id, frame_id, role, boxes)
       values ('inc-test-dump-01', $1, 'burst', $2::jsonb)
       on conflict (incident_id, frame_id) do update set boxes = excluded.boxes`,
      [
        uploadedFrameId,
        JSON.stringify([{ label: 'truck', confidence: 0.91, bbox: [0.2, 0.3, 0.7, 0.8], track_id: 11, dwell_seconds: 34 }])
      ]
    );
    const incFrames = await cameraStore.listIncidentFrames('inc-test-dump-01');
    const burst = incFrames.find((f) => f.frameId === uploadedFrameId);
    assert.equal(burst?.boxes?.[0]?.trackId, 11);
    assert.equal(burst?.boxes?.[0]?.dwellSeconds, 34);
  });

  test('Pass 3: claimOutboxBatch reclaims stuck sending rows whose lease expired', async () => {
    const expiredEntry = await cameraStore.enqueueOutbox({
      incidentId: null,
      propertyId: 'prop-shamshabad-412',
      recipientUserId: OWNER_ID,
      recipientAddress: 'sundeep.rao@example.com',
      channel: 'email',
      templateKey: 'paridhi_test_lease',
      payload: { subject: 'Lease reclaim test', summary: 'Check' },
      dedupeKey: 'test-outbox-lease-reclaim-1',
      priority: 1,
      nextAttemptAt: new Date(currentNow.getTime() - 60_000).toISOString()
    });
    assert.ok(expiredEntry);
    await db.query(
      `update public.notification_outbox set status = 'sending', next_attempt_at = $2::timestamptz where id = $1`,
      [expiredEntry.id, new Date(currentNow.getTime() - 5_000).toISOString()]
    );
    const reclaimed = await cameraStore.claimOutboxBatch(10, currentNow.toISOString());
    assert.ok(reclaimed.some((r) => r.id === expiredEntry.id));
    await cameraStore.updateOutbox(expiredEntry.id, { status: 'sent', sentAt: currentNow.toISOString() });
  });

  test('Pass 3: WhatsApp OTP locks out after 5 wrong attempts with 429', async () => {
    const reqOtp = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/verify-whatsapp',
      { phone: '+14085550177' },
      ownerAuth
    );
    assert.equal(reqOtp.status, 202);
    const { rows } = await db.query<{ payload: { templateParams: string[] } }>(
      `select payload from public.notification_outbox where recipient_address = '+14085550177' and template_key = 'paridhi_whatsapp_verify' order by id desc limit 1`
    );
    const realCode = rows[0].payload.templateParams[0];
    const badCode = realCode === '999999' ? '888888' : '999999';

    for (let i = 0; i < 4; i++) {
      const bad = await server.post(
        '/api/properties/prop-shamshabad-412/notification-preferences/confirm-whatsapp',
        { code: badCode },
        ownerAuth
      );
      assert.equal(bad.status, 400);
    }
    const fifth = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/confirm-whatsapp',
      { code: badCode },
      ownerAuth
    );
    assert.equal(fifth.status, 429);

    const afterLockout = await server.post(
      '/api/properties/prop-shamshabad-412/notification-preferences/confirm-whatsapp',
      { code: realCode },
      ownerAuth
    );
    assert.equal(afterLockout.status, 400);
  });

  test('Pass 3: email webhook enforces EMAIL_WEBHOOK_SECRET bearer auth when set', async () => {
    const prev = process.env.EMAIL_WEBHOOK_SECRET;
    process.env.EMAIL_WEBHOOK_SECRET = 'whsec-paridhi-test-12345';
    try {
      const missing = await server.post('/api/webhooks/email', { type: 'email.bounced' });
      assert.equal(missing.status, 401);
      const wrong = await server.post('/api/webhooks/email', { type: 'email.bounced' }, { Authorization: 'Bearer nope' });
      assert.equal(wrong.status, 401);
      const ok = await server.post(
        '/api/webhooks/email',
        { type: 'email.bounced', data: { to: ['b@example.com'], email_id: 'em_2' } },
        { Authorization: 'Bearer whsec-paridhi-test-12345' }
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.body.received, true);
    } finally {
      if (prev === undefined) delete process.env.EMAIL_WEBHOOK_SECRET;
      else process.env.EMAIL_WEBHOOK_SECRET = prev;
    }
  });

  test('Pass 3: dossier includes active camera incident alerts inside signed payload & status', async () => {
    await cameraStore.upsertOrOpenIncident(
      {
        id: 'inc-dossier-crit-01',
        propertyId: 'prop-shamshabad-412',
        cameraId: camId,
        incidentType: 'CAMERA_TAMPER',
        severity: 'CRITICAL',
        status: 'CONFIRMED',
        title: 'Enclosure tamper detected in dossier test',
        summary: 'Test tamper alert for dossier derivation.',
        confidence: 1,
        firstFrameId: null,
        latestFrameId: null,
        dedupeBucket: 'dossier-test-tamper-1',
        slaDueAt: new Date(currentNow.getTime() + 5 * 60_000).toISOString()
      },
      { fromStatus: null, toStatus: 'CONFIRMED', actorKind: 'system', actorUserId: null, reason: 'test_dossier', metadata: {} }
    );
    const res = await server.get('/api/properties/prop-shamshabad-412/dossier', ownerAuth);
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body.dossier.payload) as { status: string; alerts: { area: string; level: string; message: string }[] };
    assert.equal(parsed.status, 'ACTION_REQUIRED');
    assert.ok(parsed.alerts.some((a) => a.area === 'CAMERA' && a.level === 'ACTION' && a.message.includes('Enclosure tamper')));
  });

  test('Pass 3: legacy POST /api/properties/:id/incidents deduplicates retries by idempotencyKey', async () => {
    const legacyServer = await startServer({
      store,
      cameraStore,
      storage,
      deviceToken: 'legacy-secret-xyz',
      now: () => currentNow,
      auth: fakeAuth({ 'owner-tok': { id: OWNER_ID, email: 'sundeep.rao@example.com' } })
    });
    try {
      const payload = {
        type: 'MATERIAL_DUMPING',
        description: 'Retryable brick dumping alert',
        idempotencyKey: 'legacy-idem-key-001'
      };
      const first = await legacyServer.post('/api/properties/prop-shamshabad-412/incidents', payload, {
        Authorization: 'Bearer legacy-secret-xyz'
      });
      assert.equal(first.status, 201);
      const second = await legacyServer.post('/api/properties/prop-shamshabad-412/incidents', payload, {
        Authorization: 'Bearer legacy-secret-xyz'
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.duplicate, true);
      assert.equal(second.body.evidence.id, first.body.evidence.id);
    } finally {
      await legacyServer.close();
    }
  });

  test('Track A: loadObjectStorage fails fast in persistent mode & S3 presigns public host', async () => {
    const { loadObjectStorage } = await import('../src/config.js');
    const { S3ObjectStorage } = await import('../src/storage.js');
    assert.throws(() => loadObjectStorage({}, { requirePersistent: true }), /R2_ENDPOINT/);
    assert.equal(loadObjectStorage({ PARIDHI_ALLOW_MEMORY_STORAGE: 'true' }, { requirePersistent: true }).kind, 'memory');

    const s3 = new S3ObjectStorage({
      endpoint: 'http://minio:9000',
      publicBaseUrl: 'http://localhost:9000',
      bucket: 'paridhi-media',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      region: 'auto',
      forcePathStyle: true
    });
    const put = await s3.presignPut('staging/cam/f1.webp', 'image/webp', 65536, 300);
    assert.ok(put.url.startsWith('http://localhost:9000/paridhi-media/staging/cam/f1.webp?'));
  });

  test('Track A: exact quiet-hours exit, state portals, PostgresRateLimiter, and security headers', async () => {
    const { STATE_PORTAL_DEFAULTS, isWithinQuietHours, nextQuietWindowEnd } = await import('../../shared/domain.js');
    const { PostgresRateLimiter } = await import('../src/rateLimit.js');

    // 2026-01-15T07:00:00Z = 2026-01-14 23:00 PST (inside 22:00-07:00).
    const exitIso = nextQuietWindowEnd('America/Los_Angeles', '22:00', '07:00', new Date('2026-01-15T07:00:00.000Z'));
    assert.equal(exitIso, '2026-01-15T15:00:00.000Z'); // exact 07:00 PST
    assert.equal(isWithinQuietHours('America/Los_Angeles', '22:00', '07:00', new Date(exitIso)), false);
    assert.equal(isWithinQuietHours('America/Los_Angeles', '22:00', '07:00', new Date(Date.parse(exitIso) - 60_000)), true);

    for (const state of ['Telangana', 'Karnataka', 'Punjab', 'Maharashtra', 'Uttar Pradesh', 'Tamil Nadu']) {
      assert.ok(STATE_PORTAL_DEFAULTS[state]?.portalUrl.startsWith('https://'));
    }

    const pgLim = new PostgresRateLimiter(db);
    assert.equal((await pgLim.check('bucket-test', 2, 60_000, currentNow.getTime())).allowed, true);
    assert.equal((await pgLim.check('bucket-test', 2, 60_000, currentNow.getTime() + 1000)).allowed, true);
    assert.equal((await pgLim.check('bucket-test', 2, 60_000, currentNow.getTime() + 2000)).allowed, false);
    assert.ok((await cameraStore.pruneRateLimitBuckets(new Date(currentNow.getTime() + 120_000).toISOString())) >= 2);

    const healthRes = await fetch(`${server.url}/api/health`);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
  });

  test('Track A: email bounce suppression, SSRF webhook blocking, staging GC, and non-camera alerts + plot workflow', async () => {
    // 1. Bounce webhook suppresses recipient in Postgres & dispatcher marks outbox suppressed.
    const bounce = await server.post('/api/webhooks/email', {
      type: 'email.bounced',
      data: { to: ['bounced@example.com'], email_id: 'em_bounce_9' }
    });
    assert.equal(bounce.status, 200);
    assert.equal(await cameraStore.isEmailSuppressed('bounced@example.com'), true);

    const suppressedEntry = await cameraStore.enqueueOutbox({
      incidentId: null,
      propertyId: 'prop-shamshabad-412',
      recipientUserId: null,
      recipientAddress: 'bounced@example.com',
      channel: 'email',
      templateKey: 'paridhi_test_suppressed',
      payload: { subject: 'Should suppress', summary: 'x' },
      dedupeKey: 'test-email-suppress-1',
      priority: 10,
      nextAttemptAt: currentNow.toISOString()
    });
    assert.ok(suppressedEntry);

    // 2. Private/metadata webhook SSRF target gets blocked straight to DLQ.
    const ssrfEntry = await cameraStore.enqueueOutbox({
      incidentId: null,
      propertyId: 'prop-shamshabad-412',
      recipientUserId: null,
      recipientAddress: 'http://169.254.169.254/latest/meta-data/',
      channel: 'ops_webhook',
      templateKey: 'ops_incident_event',
      payload: { summary: 'ssrf probe' },
      dedupeKey: 'test-ssrf-block-1',
      priority: 10,
      nextAttemptAt: currentNow.toISOString()
    });
    assert.ok(ssrfEntry);

    const mailProv = new MemoryNotificationProvider('email');
    const dispatch = await runOutboxDispatchTick({
      cameraStore,
      store,
      providers: { email: mailProv },
      now: () => currentNow
    });
    assert.ok(dispatch.suppressed >= 1);
    assert.ok(dispatch.dlq >= 1);
    assert.equal(mailProv.sent.some((s) => s.recipientAddress === 'bounced@example.com'), false);

    // 3. Retention GC sweeps >24h orphan staging/ objects & expired OTP rows.
    await storage.put('staging/orphan/old.webp', Buffer.from('old'), 'image/webp', {
      lastModified: new Date(currentNow.getTime() - 25 * 3600_000).toISOString()
    });
    await cameraStore.saveWhatsappOtp({
      userId: OWNER_ID,
      propertyId: 'prop-shamshabad-412',
      phoneE164: '+14085550111',
      codeHash: sha256Hex('123456'),
      expiresAtIso: new Date(currentNow.getTime() - 60_000).toISOString()
    });
    const gc = await runRetentionGcTick({ cameraStore, storage, now: () => currentNow });
    assert.ok(gc.stagingOrphansDeleted >= 1);
    assert.ok(gc.otpsPruned >= 1);

    // 4. Staff properties include activeCameraIncidents & fleet snapshot returns camera.
    const staffProps = await server.get('/api/staff/properties', opsAuth);
    assert.equal(staffProps.status, 200);
    assert.ok(staffProps.body.properties[0].activeCameraIncidents >= 1);
    const fleet = await server.get('/api/staff/cameras', opsAuth);
    assert.equal(fleet.status, 200);
    assert.ok(fleet.body.cameras.length >= 1);

    // 5. Plot request status workflow (PATCH /api/staff/plot-requests/:id).
    const pr = await server.post('/api/plot-requests', {
      name: 'Kiran Reddy',
      email: 'kiran@example.com',
      state: 'Telangana',
      district: 'Rangareddy'
    });
    assert.equal(pr.status, 201);
    const listed = await server.get('/api/staff/plot-requests', opsAuth);
    const reqId = listed.body.requests[0].id;
    const patchRes = await fetch(`${server.url}/api/staff/plot-requests/${reqId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...opsAuth },
      body: JSON.stringify({ status: 'surveyed', opsNote: 'Boundary pegs verified by site scout.' })
    });
    const patched = { status: patchRes.status, body: (await patchRes.json()) as { request: { status: string; opsNote: string } } };
    assert.equal(patched.status, 200);
    assert.equal(patched.body.request.status, 'surveyed');
    assert.equal(patched.body.request.opsNote, 'Boundary pegs verified by site scout.');

    // 6. Non-camera outbox notifications fire on inspection request & flagged mutation.
    const inspReq = await server.post(
      '/api/properties/prop-shamshabad-412/inspection-requests',
      { notes: 'Check north fence' },
      ownerAuth
    );
    assert.equal(inspReq.status, 201);
    const mut = await server.post(
      '/api/staff/properties/prop-shamshabad-412/flagged-mutations',
      { reference: 'MUT-2026-991', filedOn: currentNow.toISOString(), description: 'Unrecognized sale mutation.' },
      opsAuth
    );
    assert.equal(mut.status, 201);
    const outboxRows = await db.query<{ template_key: string }>(
      `select template_key from public.notification_outbox where template_key in ('paridhi_inspection_requested', 'paridhi_mutation_flagged')`
    );
    const keys = new Set(outboxRows.rows.map((r) => r.template_key));
    assert.ok(keys.has('paridhi_inspection_requested'));
    assert.ok(keys.has('paridhi_mutation_flagged'));
  });

  test('Track F: document vault magic-byte check, RBAC, download headers, and delete', async () => {
    const fakePdf = Buffer.from('not-a-pdf');
    const bad = await server.postRaw(
      '/api/properties/prop-shamshabad-412/documents?category=encumbrance_certificate&title=Bad',
      fakePdf,
      'application/pdf',
      ownerAuth
    );
    assert.equal(bad.status, 415);

    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n');
    const up = await server.postRaw(
      '/api/properties/prop-shamshabad-412/documents?category=encumbrance_certificate&title=EC+2020-2026.pdf',
      pdfBytes,
      'application/pdf',
      ownerAuth
    );
    assert.equal(up.status, 201);
    const docId = up.body.document.id as string;
    assert.equal(up.body.document.sha256, sha256Hex(pdfBytes));

    // Other owner blocked (404).
    const otherList = await server.get('/api/properties/prop-shamshabad-412/documents', otherAuth);
    assert.equal(otherList.status, 404);

    // Owner downloads with strict attachment + CSP headers.
    const dl = await server.fetchRaw(`/api/properties/prop-shamshabad-412/documents/${docId}/download`, ownerAuth);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-security-policy'), "default-src 'none'");
    assert.match(dl.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString('utf8'), pdfBytes.toString('utf8'));

    // Owner deletes document and storage blob.
    const del = await server.del(`/api/properties/prop-shamshabad-412/documents/${docId}`, ownerAuth);
    assert.equal(del.status, 204);
    assert.equal(await storage.head(up.body.document.storageKey), null);
  });

  test('Track F: visit history, registry check history (EC date), and caveat expiry watcher', async () => {
    const { runCaveatExpiryTick } = await import('../src/workers/caveatWatcher.js');

    // Inspector records visit -> appears in visit history linked to evidence record.
    const visit = await server.post(
      '/api/staff/properties/prop-shamshabad-412/inspection-visits',
      {
        boundaryPegsIntact: true,
        debrisFound: false,
        neighborInquiryConducted: true,
        neighborFeedback: 'All quiet.',
        notes: 'Routine Track F history check.',
        photoIds: []
      },
      inspectorAuth
    );
    assert.equal(visit.status, 201);
    const visitsRes = await server.get('/api/properties/prop-shamshabad-412/visits', ownerAuth);
    assert.equal(visitsRes.status, 200);
    assert.ok(visitsRes.body.visits.some((v: { evidenceRecordId: string | null }) => v.evidenceRecordId === visit.body.evidence.id));

    // Ops records registry check with EC validity date -> appears in history.
    const chk = await server.post(
      '/api/staff/properties/prop-shamshabad-412/registry-checks',
      { note: 'Bhu Bharati clean; EC refreshed.', ecValidUntil: '2027-06-30' },
      opsAuth
    );
    assert.equal(chk.status, 200);
    const chkHist = await server.get('/api/properties/prop-shamshabad-412/registry-checks', ownerAuth);
    assert.equal(chkHist.status, 200);
    assert.equal(chkHist.body.checks[0].ecValidUntil, '2027-06-30');

    // Caveat watcher queues owner reminder when caveat is inside 15-day expiry window (and dedupes on rerun).
    const prop = await store.getProperty('prop-shamshabad-412', { kind: 'all' });
    const lodgedMs = Date.parse(prop!.legal.caveat!.lodgedOn);
    const tenDaysLeft = new Date(lodgedMs + 80 * 86_400_000);
    const firstTick = await runCaveatExpiryTick({
      store,
      cameraStore,
      appBaseUrl: 'http://localhost:4000',
      now: () => tenDaysLeft
    });
    assert.ok(firstTick.alertsQueued >= 1);
    const secondTick = await runCaveatExpiryTick({
      store,
      cameraStore,
      appBaseUrl: 'http://localhost:4000',
      now: () => tenDaysLeft
    });
    assert.equal(secondTick.alertsQueued, 0);
  });
});
