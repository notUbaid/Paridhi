import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { DEFAULT_SITE, readSiteContent } from '../../shared/site.js';
import type { AdminOverview } from '../../shared/admin.js';
import { MemoryLoginLimiter, PostgresLoginLimiter, hashPassword, loginProblem, readDoorConfig, verifyPassword } from '../src/admin/auth.js';
import { LoginVault, MemoryLinkRows, PostgresLinkRows } from '../src/admin/cameraLinks.js';
import { listServices } from '../src/admin/services.js';
import { LocalAdminStore, PostgresAdminStore, type AdminStore } from '../src/admin/store.js';
import { MemoryCameraStore, PostgresCameraStore, type CameraStore } from '../src/cameraStore.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import type { Database } from '../src/db.js';
import { createSeedProperties } from '../src/seed.js';
import { PostgresStore, type Store } from '../src/store.js';
import { httpCamera } from './fakeCameras.js';
import { FIXED_NOW, createTestDatabase, fakeAuth, fakeJpeg, sampleStore, startServer, type TestServer } from './helpers.js';

const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';
const INSPECTOR = '33333333-3333-4333-8333-333333333333';
const DOOR = 'test-door-4f9a1c77';
const USERNAME = 'office-lead';
const PASSWORD = crypto.randomBytes(12).toString('hex');
const PLOT = 'prop-shamshabad-412';
const doorConfig = { door: DOOR, sessionSecret: crypto.randomBytes(32).toString('base64url'), hosted: false };
const passwordHash = hashPassword(PASSWORD);
const PDF = Buffer.from('%PDF-1.4 test document');

interface Reply {
  status: number;
  body: any;
  cookie: string | null;
}

/** Talks to the admin API the way the panel does: with its header, and its cookie once signed in. */
class Panel {
  cookie = '';
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async call(method: string, address: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`${this.url}/api/admin${address}`, {
      method,
      headers: { 'X-Paridhi-Admin': '1', ...(this.cookie ? { Cookie: this.cookie } : {}), ...(body && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body)
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: a picture, a document or an empty reply.
    }
    return { status: res.status, body: parsed, cookie: res.headers.get('set-cookie') };
  }

  get = (address: string) => this.call('GET', address);
  post = (address: string, body: unknown = {}) => this.call('POST', address, body);
  put = (address: string, body: unknown = {}) => this.call('PUT', address, body);
  del = (address: string) => this.call('DELETE', address);

  async signIn(username = USERNAME, password = PASSWORD): Promise<Reply> {
    const reply = await this.call('POST', '/session', { door: DOOR, username, password });
    if (reply.cookie) this.cookie = reply.cookie.split(';')[0];
    return reply;
  }
}

const plotInput = (overrides: Record<string, unknown> = {}) => {
  const p = createSeedProperties(FIXED_NOW).find((plot) => plot.id === PLOT)!;
  return {
    ownerEmail: p.owner.email,
    owner: p.owner,
    name: p.name,
    surveyNumber: p.surveyNumber,
    plotSizeDisplay: p.plotSizeDisplay,
    marketValuationINR: p.marketValuationINR,
    location: { ...p.location, pegs: p.location.boundaryPegs.map((peg) => peg.position) },
    revenue: p.revenue,
    legal: { courts: p.legal.courts },
    nextVisitDue: '2026-12-20',
    ...overrides
  };
};

describe('Admin login and settings', () => {
  test('passwords are stored as salted hashes', async () => {
    const [one, two] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    assert.notEqual(one, two);
    assert.ok(!one.includes(PASSWORD));
    assert.equal(await verifyPassword(PASSWORD, one), true);
    assert.equal(await verifyPassword(`${PASSWORD}x`, one), false);
    await assert.rejects(verifyPassword(PASSWORD, 'plain text'));
  });

  test('easy passwords are refused with a reason', () => {
    for (const password of ['short', 'my-Paridhi-site', 'office-lead-2026', 'aaaaaaaaaaaaaaaa', 'x'.repeat(201)]) assert.ok(loginProblem(USERNAME, password), password);
    assert.ok(loginProblem('a b', 'four unrelated words here'));
    assert.equal(loginProblem('paridhi@admin', 'four unrelated words here'), null);
  });

  test('a mistake in the settings turns the panel off, never the website', () => {
    assert.equal(readDoorConfig({}), null);
    const full = { PARIDHI_ADMIN_DOOR: DOOR, PARIDHI_ADMIN_SESSION_SECRET: 'x'.repeat(40), PARIDHI_CAMERA_KEY: crypto.randomBytes(32).toString('base64') };
    assert.ok(readDoorConfig(full));
    const original = [console.error, console.warn];
    console.error = console.warn = () => {};
    try {
      assert.ok(loadConfig(full).admin);
      assert.equal(loadConfig({}).admin, null);
      for (const broken of [{ PARIDHI_ADMIN_DOOR: 'admin' }, { PARIDHI_ADMIN_SESSION_SECRET: 'short' }, { PARIDHI_CAMERA_KEY: 'short' }]) assert.equal(loadConfig({ ...full, ...broken }).admin, null);
      assert.equal(loadConfig({ ...full, VERCEL: '1' }).admin, null, 'a hosted server needs a database');
    } finally {
      [console.error, console.warn] = original;
    }
  });

  test('the list of services never contains a key', () => {
    const services = listServices({ RESEND_API_KEY: 'secret-value', NOTIFICATION_EMAIL_FROM: 'a@example.com' });
    assert.equal(services.find((s) => s.id === 'email')?.on, true);
    assert.equal(services.find((s) => s.id === 'database')?.on, false);
    assert.ok(!JSON.stringify(services).includes('secret-value'));
  });

  test('without a database, the login and website are kept in a local file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paridhi-admin-'));
    const file = path.join(dir, 'nested', 'admin.json');
    const store = new LocalAdminStore(file);
    assert.equal(await store.setLogin({ username: 'a', passwordHash: 'h' }, { first: true }), true);
    assert.equal(await store.setLogin({ username: 'b', passwordHash: 'h' }, { first: true }), false);
    await Promise.all([store.saveSite({ v: 1 }, FIXED_NOW), store.addChange({ at: FIXED_NOW.toISOString(), who: 'a', action: 'x', target: '' })]);
    const again = new LocalAdminStore(file);
    assert.equal((await again.getLogin())?.username, 'a');
    assert.deepEqual(await again.getSite(), { v: 1 });
    assert.equal((await again.listChanges(5)).length, 1);
    fs.writeFileSync(file, '{ damaged');
    await assert.rejects(new LocalAdminStore(file).getLogin());
    fs.rmSync(dir, { recursive: true });
  });
});

describe('Website content', () => {
  test('gaps are filled with the original wording, and unknown fields are dropped', () => {
    const { site, problems } = readSiteContent({ pricing: { price: '₹5,499' }, extra: 'x' });
    assert.deepEqual(problems, []);
    assert.equal(site.pricing.price, '₹5,499');
    assert.equal(site.hero.title, DEFAULT_SITE.hero.title);
    assert.ok(!('extra' in site));
    assert.deepEqual(readSiteContent(null).site, DEFAULT_SITE);
    assert.deepEqual(readSiteContent(DEFAULT_SITE), { site: DEFAULT_SITE, problems: [] });
  });

  test('says what is wrong in words', () => {
    const problems = (change: (site: any) => void) => {
      const site = structuredClone(DEFAULT_SITE) as any;
      change(site);
      return readSiteContent(site).problems.join(' ');
    };
    assert.match(problems((s) => (s.hero.title = ' ')), /Main message, heading can’t be empty/);
    assert.match(problems((s) => (s.faq.items[1].a = 'x'.repeat(901))), /Questions, no\. 2, answer is too long/);
    assert.match(problems((s) => s.layers.items.pop()), /exactly 4/);
    assert.match(problems((s) => (s.switches.demo = 'yes')), /on or off/);
    assert.match(problems((s) => (s.contact.whatsapp = '123')), /country code/);
    assert.match(problems((s) => Object.assign(s.announcement, { show: true, text: '' })), /Announcement/);
  });

  test('links can only go to the site itself or a secure address', () => {
    for (const linkUrl of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', 'http://example.com', 'https://a b', '/\\evil.example']) {
      const { site, problems } = readSiteContent({ announcement: { linkUrl } });
      assert.equal(problems.length, 1, linkUrl);
      assert.equal(site.announcement.linkUrl, '');
    }
    for (const linkUrl of ['/demo', '#book', 'https://example.com/a?b=c']) assert.deepEqual(readSiteContent({ announcement: { linkUrl } }).problems, []);
  });
});

/* ---------------------------------------------------------------------------------------- */

interface Setup {
  config: Partial<AppConfig>;
  adminStore: AdminStore;
  store: Store;
  cameraStore: CameraStore;
}

function practice(): Setup {
  const store = sampleStore();
  const cameraStore = new MemoryCameraStore();
  const adminStore = new LocalAdminStore();
  const limiter = new MemoryLoginLimiter();
  return {
    adminStore,
    store,
    cameraStore,
    config: {
      demo: store,
      demoCameras: cameraStore,
      siteStore: adminStore,
      admin: { door: doorConfig, store: adminStore, limiter, services: [] },
      cameraLinks: { rows: new MemoryLinkRows(), vault: new LoginVault(crypto.randomBytes(32).toString('base64')), policy: 'loopback', ffmpeg: null }
    }
  };
}

let shared: { db: Database; close: () => Promise<void> };

async function live(): Promise<Setup> {
  const { db } = shared;
  await db.query('truncate public.admin_login, public.site_versions, public.admin_changes, public.camera_links, public.rate_limit_buckets, public.plot_requests, public.notification_outbox cascade');
  await db.query('truncate public.photos, public.evidence_records, public.cameras, public.properties, public.staff_members cascade');
  const store = new PostgresStore(db);
  for (const property of createSeedProperties(FIXED_NOW)) await store.insertProperty(OWNER_A, { ...property, owner: { ...property.owner, email: 'owner-a@example.com' } });
  await store.upsertStaff({ email: 'inspector@example.com', role: 'inspector', displayName: 'Test Inspector', staffCode: 'INS-1' });
  const cameraStore = new PostgresCameraStore(db);
  const adminStore = new PostgresAdminStore(db);
  return {
    adminStore,
    store,
    cameraStore,
    config: {
      store,
      cameraStore,
      auth: fakeAuth({ 'token-a': { id: OWNER_A, email: 'owner-a@example.com' }, 'token-b': { id: OWNER_B, email: 'owner-b@example.com' } }),
      siteStore: adminStore,
      admin: { door: doorConfig, store: adminStore, limiter: new PostgresLoginLimiter(db), services: [] },
      cameraLinks: { rows: new PostgresLinkRows(db), vault: new LoginVault(crypto.randomBytes(32).toString('base64')), policy: 'loopback', ffmpeg: null }
    }
  };
}

for (const [name, setUp] of [
  ['practice, with sample plots', async () => practice()],
  ['live, with a database', live]
] as const) {
  describe(`The admin panel (${name})`, () => {
    const isLive = setUp === live;
    let setup: Setup;
    let server: TestServer;
    let panel: Panel;
    let clock = FIXED_NOW;

    before(async () => {
      if (!isLive) return;
      const { db, pglite } = await createTestDatabase();
      shared = { db, close: () => pglite.close() };
      await db.query(`insert into auth.users (id, email) values ($1, 'owner-a@example.com'), ($2, 'owner-b@example.com'), ($3, 'inspector@example.com')`, [OWNER_A, OWNER_B, INSPECTOR]);
    });
    after(async () => {
      if (isLive) await shared.close();
    });

    beforeEach(async () => {
      await server?.close();
      clock = FIXED_NOW;
      setup = await setUp();
      server = await startServer({ ...setup.config, now: () => clock });
      panel = new Panel(server.url);
      await setup.adminStore.setLogin({ username: USERNAME, passwordHash: await passwordHash });
    });
    after(() => server.close());

    const ownerEmail = () => (isLive ? 'owner-a@example.com' : plotInput().ownerEmail);

    test('is invisible: every address answers exactly like one that does not exist', async () => {
      const without = await startServer({ ...setup.config, admin: null });
      const missing = await without.get('/api/admin/overview');
      await without.close();
      assert.deepEqual(missing, { status: 404, body: { error: 'Not found' } });
      for (const address of ['/overview', '/site', '/staff/properties', '/owner/properties', '/changes', '/camera-links', '/nothing']) {
        assert.deepEqual(await server.get(`/api/admin${address}`), missing, `${address} without the header`);
        const { status, body } = await panel.get(address);
        assert.deepEqual({ status, body }, missing, address);
      }
      for (const [method, address, body] of [
        ['POST', '/door', { door: 'wrong-door-0000' }],
        ['POST', '/session', { door: 'wrong-door-0000', username: USERNAME, password: PASSWORD }],
        ['POST', '/first-login', { door: DOOR, username: 'intruder', password: 'four unrelated words here' }],
        ['PUT', '/site', { site: DEFAULT_SITE }],
        ['PUT', '/login', { currentPassword: PASSWORD, username: 'x', password: 'y' }],
        ['DELETE', `/plots/${PLOT}`, undefined]
      ] as const) {
        const reply = await panel.call(method, address, body);
        assert.deepEqual({ status: reply.status, body: reply.body }, missing, `${method} ${address}`);
      }
      // The right door, but sent without the panel's header, as another website's form would.
      assert.equal((await server.post('/api/admin/session', { door: DOOR, username: USERNAME, password: PASSWORD })).status, 404);
    });

    test('the first login can only be made on the server’s own computer, and only once', async () => {
      const fresh = isLive ? new PostgresAdminStore(shared.db) : new LocalAdminStore();
      if (isLive) await shared.db.query('delete from public.admin_login');
      const start = (hosted: boolean) =>
        startServer({ ...setup.config, siteStore: fresh, admin: { ...setup.config.admin!, store: fresh, door: { ...doorConfig, hosted } } });
      const login = { door: DOOR, username: 'paridhi@admin', password: 'four unrelated words here' };

      const hosted = await start(true);
      assert.deepEqual((await new Panel(hosted.url).post('/door', { door: DOOR })).body, { signedIn: false, needsLogin: true, canCreate: false });
      assert.equal((await new Panel(hosted.url).post('/first-login', login)).status, 404);
      await hosted.close();

      const local = await start(false);
      const browser = new Panel(local.url);
      assert.equal((await browser.call('POST', '/first-login', login, { 'X-Forwarded-For': '1.2.3.4' })).status, 404, 'through a proxy');
      assert.equal((await browser.post('/door', { door: DOOR })).body.canCreate, true);
      assert.equal((await browser.post('/first-login', { ...login, password: 'password' })).status, 400);
      assert.equal((await browser.post('/first-login', login)).status, 201);
      assert.equal((await browser.post('/first-login', { ...login, username: 'second' })).status, 404);
      assert.equal((await browser.signIn(login.username, login.password)).status, 200);
      await local.close();
    });

    test('the session cookie is out of reach of scripts and other sites, cannot be forged, and ends', async () => {
      const { cookie } = await panel.signIn();
      assert.match(cookie!, /HttpOnly; SameSite=Strict/);
      assert.match(cookie!, /Path=\/api\/admin/);
      assert.equal((await panel.get('/overview')).status, 200);

      const good = panel.cookie;
      const [body, signature] = good.split('=')[1].split('.');
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), exp: 9e15 })).toString('base64url');
      for (const cookie of [`paridhi_admin=${forged}.${signature}`, `${good}x`, `paridhi_admin=${body}`, 'paridhi_admin=']) {
        panel.cookie = cookie;
        assert.equal((await panel.get('/overview')).status, 404, cookie);
      }
      panel.cookie = good;
      clock = new Date(FIXED_NOW.getTime() + 8 * 3_600_000 + 1);
      assert.equal((await panel.get('/overview')).status, 404);
    });

    test('guessing is cut off after five tries, even in parallel, and wrong names and passwords look the same', async () => {
      const wrongName = await new Panel(server.url).signIn('someone', PASSWORD);
      const wrongPassword = await new Panel(server.url).signIn(USERNAME, 'wrong');
      assert.deepEqual([wrongName.status, wrongName.body], [wrongPassword.status, wrongPassword.body]);
      assert.equal(wrongName.status, 401);
      const tries = await Promise.all(Array.from({ length: 6 }, () => new Panel(server.url).signIn(USERNAME, 'wrong')));
      assert.equal(tries.filter((t) => t.status === 401).length, 3);
      assert.equal((await panel.signIn()).status, 429, 'the right password no longer helps');
      clock = new Date(FIXED_NOW.getTime() + 16 * 60_000);
      assert.equal((await panel.signIn()).status, 200);
    });

    test('the login can be changed, which signs everyone else out', async () => {
      await panel.signIn();
      const other = new Panel(server.url);
      await other.signIn();
      const next = 'copper lantern river maple';
      assert.equal((await panel.put('/login', { currentPassword: 'wrong', username: 'new-lead', password: next })).status, 400);
      const changed = await panel.put('/login', { currentPassword: PASSWORD, username: 'new-lead', password: next });
      assert.equal(changed.status, 200);
      assert.equal((await other.get('/overview')).status, 404);
      assert.equal((await new Panel(server.url).signIn()).status, 401);
      assert.equal((await new Panel(server.url).signIn('new-lead', next)).status, 200);
      panel.cookie = changed.cookie!.split(';')[0];
      const { body } = await panel.get('/changes');
      assert.equal(body.changes[0].action, 'Changed the admin login');
      assert.ok(!JSON.stringify(body).includes(next));
    });

    test('website changes go live, can be undone, and nothing invalid is saved', async () => {
      await panel.signIn();
      const { body: before } = await panel.get('/site');
      assert.deepEqual(before.site, DEFAULT_SITE);
      const site = structuredClone(DEFAULT_SITE);
      site.pricing.price = '₹5,499';
      site.contact.whatsapp = '+91 98765 43210';
      const saved = await panel.put('/site', { site });
      assert.equal(saved.status, 200);
      assert.equal((await server.get('/api/site')).body.site.pricing.price, '₹5,499');
      assert.equal((await server.get('/api/health')).body.contact.whatsapp, '919876543210');

      site.hero.title = '';
      assert.equal((await panel.put('/site', { site })).status, 400);
      assert.equal((await server.get('/api/site')).body.site.hero.title, DEFAULT_SITE.hero.title);

      assert.equal((await panel.post('/site/restore', { id: 0 })).status, 200);
      assert.equal((await server.get('/api/site')).body.site.pricing.price, '₹4,999');
      assert.equal((await panel.post('/site/restore', { id: saved.body.versions[0].id })).status, 200);
      assert.equal((await server.get('/api/site')).body.site.pricing.price, '₹5,499');
      assert.equal((await panel.post('/site/restore', { id: 9999 })).status, 404);
    });

    test('bookings and the demo can be switched off', async () => {
      await panel.signIn();
      const request = { name: 'Asha Rao', email: 'asha@example.com', state: 'Telangana', district: 'Rangareddy' };
      assert.equal((await server.post('/api/plot-requests', request)).status, 201);
      const { body } = await panel.get('/overview');
      assert.equal(body.requests.length, 1);

      await panel.put('/site', { site: { ...DEFAULT_SITE, switches: { bookings: false, demo: false } } });
      const refused = await server.post('/api/plot-requests', request);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error, DEFAULT_SITE.book.closedMessage);
      assert.equal((await server.get('/api/demo/properties')).status, 404);
      assert.equal((await server.get('/api/health')).body.demo, false);
      assert.equal((await panel.get('/overview')).status, 200, 'the panel still works');

      const id = body.requests[0].id;
      assert.equal((await panel.call('PATCH', `/staff/plot-requests/${id}`, { status: 'contacted', opsNote: 'Called' })).body.request.status, 'contacted');
      assert.equal((await panel.del(`/requests/${id}`)).status, 204);
      assert.equal((await panel.del(`/requests/${id}`)).status, 404);
      assert.equal((await panel.del('/requests/not-an-id')).status, 404);
    });

    test('the overview shows everything at a glance', async () => {
      await panel.signIn();
      const { body } = (await panel.get('/overview')) as { body: AdminOverview };
      assert.equal(body.mode, isLive ? 'live' : 'practice');
      assert.equal(body.username, USERNAME);
      assert.equal(body.plots.length, 3);
      assert.ok(body.staff.length > 0);
    });

    test('every detail of a plot can be edited, and mistakes are refused', async () => {
      await panel.signIn();
      const edit = plotInput({ ownerEmail: ownerEmail(), name: 'Renamed Plot', revenue: { ...plotInput().revenue, recordStatus: 'Verified by hand', flaggedMutations: ['x'], lastCheckedAt: 'never' } });
      const { status, body } = await panel.put(`/plots/${PLOT}`, edit);
      assert.equal(status, 200, JSON.stringify(body));
      const original = createSeedProperties(FIXED_NOW).find((p) => p.id === PLOT)!;
      assert.equal(body.property.name, 'Renamed Plot');
      assert.equal(body.property.revenue.recordStatus, 'Verified by hand');
      assert.deepEqual(body.property.revenue.flaggedMutations, original.revenue.flaggedMutations, 'only what the form has can change');
      assert.equal(body.property.revenue.lastCheckedAt, original.revenue.lastCheckedAt);
      assert.deepEqual(body.property.location.boundaryPegs.map((p: any) => p.id), original.location.boundaryPegs.map((p) => p.id));
      assert.equal(body.property.inspection.nextVisitDue, '2026-12-20T00:00:00.000Z');
      assert.deepEqual(body.property.legal.caveat, original.legal.caveat);

      for (const bad of [{ name: '' }, { ownerEmail: 'nope' }, { nextVisitDue: 'soon' }, { location: { ...edit.location, pegs: edit.location.pegs.slice(1) } }, { revenue: { ...edit.revenue, portalUrl: 'http://insecure.example' } }]) {
        assert.equal((await panel.put(`/plots/${PLOT}`, { ...edit, ...bad })).status, 400, JSON.stringify(bad).slice(0, 60));
      }
      assert.equal((await panel.put('/plots/missing', edit)).status, 404);
      const { body: log } = await panel.get('/changes');
      assert.deepEqual([log.changes[0].action, log.changes[0].target, log.changes.length], ['Edited a plot’s details', 'Renamed Plot', 1], 'refused edits are not recorded');
    });

    test('notes reach the owner’s timeline, and markers can be cleared', async () => {
      await panel.signIn();
      const note = { category: 'LEGAL', severity: 'INFO', title: 'Papers received', description: 'The sale deed arrived.' };
      const { body } = await panel.post(`/plots/${PLOT}/notes`, note);
      assert.equal(body.property.activity[0].title, 'Papers received');
      assert.equal((await panel.post(`/plots/${PLOT}/notes`, { ...note, severity: 'HUGE' })).status, 400);
      assert.equal((await panel.post(`/plots/${PLOT}/clear`, { what: 'caveat' })).body.property.legal.caveat, null);
      assert.equal((await panel.post(`/plots/${PLOT}/clear`, { what: 'everything' })).status, 400);
    });

    test('a plot can be archived, brought back, and deleted only when nothing signed would be lost', async () => {
      await panel.signIn();
      assert.equal((await panel.del(`/plots/${PLOT}`)).status, 404, 'archive it first');
      assert.equal((await panel.post(`/plots/${PLOT}/archive`)).status, 204);
      assert.equal((await panel.post(`/plots/${PLOT}/archive`)).status, 404);
      let overview = (await panel.get('/overview')).body as AdminOverview;
      assert.deepEqual([overview.plots.length, overview.archived.map((p) => p.property.id)], [2, [PLOT]]);
      const asOwner = isLive ? await server.get(`/api/properties/${PLOT}`, { Authorization: 'Bearer token-a' }) : await server.get(`/api/demo/properties/${PLOT}`);
      assert.equal(asOwner.status, 404);

      assert.equal((await panel.post(`/plots/${PLOT}/restore`)).status, 204);
      const visit = { boundaryPegsIntact: true, debrisFound: false, neighborInquiryConducted: false, notes: 'All fine', photoIds: [] };
      assert.equal((await panel.post(`/staff/properties/${PLOT}/inspection-visits`, visit)).status, 201);
      await panel.post(`/plots/${PLOT}/archive`);
      const refused = await panel.del(`/plots/${PLOT}`);
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /kept as evidence/);

      const other = overview.plots[0].property;
      await panel.post(`/plots/${other.id}/archive`);
      assert.equal((await panel.del(`/plots/${other.id}`)).status, 204);
      overview = (await panel.get('/overview')).body as AdminOverview;
      assert.deepEqual([overview.plots.length, overview.archived.length], [1, 1]);
      assert.deepEqual([overview.changes[0].action, overview.changes[0].target], ['Deleted a plot for good', other.name]);
    });

    test('everything staff and owners can do works from the panel too', async () => {
      await panel.signIn();
      const created = await panel.post('/staff/properties', { ...plotInput({ ownerEmail: ownerEmail(), name: 'Brand New Plot' }), firstVisitDue: '2026-12-01' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.property.id as string;
      const base = `/owner/properties/${id}`;

      const doc = await panel.call('POST', `${base}/documents?category=sale_deed&title=Deed`, PDF, { 'Content-Type': 'application/pdf' });
      assert.equal(doc.status, 201, JSON.stringify(doc.body));
      assert.equal((await panel.get(`${base}/documents/${doc.body.document.id}/download`)).body, PDF.toString());
      assert.equal((await panel.del(`${base}/documents/${doc.body.document.id}`)).status, 204);

      const member = await panel.post(`${base}/members`, { email: 'owner-b@example.com', role: 'family_viewer' });
      assert.equal(member.status, 201, JSON.stringify(member.body));
      if (isLive) assert.equal((await server.get(`/api/properties/${id}`, { Authorization: 'Bearer token-b' })).status, 200);
      assert.equal((await panel.del(`${base}/members/${encodeURIComponent(member.body.member.userId)}`)).status, 204);

      const share = await panel.post(`${base}/shares`, { label: 'Bank', expiresInDays: 3 });
      assert.equal(share.status, 201);
      assert.equal((await panel.del(`${base}/shares/${share.body.share.id}`)).status, 204);

      const photo = await panel.call('POST', `/staff/properties/${id}/photos?pegId=P1&lat=17.24&lng=78.43`, fakeJpeg(), { 'Content-Type': 'image/jpeg' });
      assert.equal(photo.status, 201, JSON.stringify(photo.body));
      assert.equal((await panel.get(`${base}/photos/${photo.body.photo.photoId}`)).status, 200);

      for (const address of ['visits', 'registry-checks', 'evidence', 'members', 'shares', 'documents', 'dossier']) assert.equal((await panel.get(`${base}/${address}`)).status, 200, address);
      assert.equal((await panel.post(`/staff/properties/${id}/registry-checks`, { note: 'Clear' })).status, 200);

      const settings = await panel.put(`/as-owner/properties/${id}/notification-preferences`, { emailEnabled: false, digestCadence: 'daily', quietHoursStart: '22:00', quietHoursEnd: '07:00' });
      assert.equal(settings.status, 200, JSON.stringify(settings.body));
      assert.equal((await panel.get(`/as-owner/properties/${id}/notification-preferences`)).body.preference.digestCadence, 'daily');
      assert.equal((await panel.post(`/as-owner/properties/${id}/digest/send`)).status, 404, 'nothing else can be done in the owner’s name');
      assert.equal((await panel.get(`/as-owner/properties/${id}/cameras`)).status, 404);

      const person = await panel.post('/staff/team', { email: 'owner-b@example.com', role: 'advocate', displayName: 'Meera Iyer', staffCode: 'ADV-9' });
      assert.equal(person.status, 201, JSON.stringify(person.body));
      const assigned = await panel.post(`/staff/properties/${id}/assignments`, { inspectorUserId: null, advocateUserId: person.body.member.userId });
      assert.equal(assigned.body.property.legal.advocateName, 'Meera Iyer');
      assert.equal((await panel.del(`/staff/team/${encodeURIComponent(person.body.member.userId)}`)).status, 204);

      const { body } = await panel.get('/changes');
      const actions = body.changes.map((c: { action: string }) => c.action);
      for (const action of ['Added a plot', 'Added a document', 'Deleted a document', 'Gave someone access to a plot', 'Made a share link', 'Saved a team member: Meera Iyer']) assert.ok(actions.includes(action), action);
      assert.ok(!actions.includes(undefined));
    });

    test('messages can be seen and stopped, and verification codes stay private', async () => {
      await panel.signIn();
      const message = { incidentId: null, propertyId: PLOT, recipientUserId: null, priority: 5, nextAttemptAt: FIXED_NOW.toISOString() };
      await setup.cameraStore.enqueueOutbox({ ...message, recipientAddress: 'a@example.com', channel: 'email', templateKey: 't', payload: { subject: 'Hello' }, dedupeKey: 'one' });
      await setup.cameraStore.enqueueOutbox({ ...message, recipientAddress: '+14085550192', channel: 'whatsapp', templateKey: 'paridhi_whatsapp_verify', payload: { templateParams: ['123456'], summary: 'Your Paridhi verification code is 123456' }, dedupeKey: 'two' });
      const { body } = await panel.get('/messages');
      assert.equal(body.messages.length, 2);
      assert.ok(!JSON.stringify(body).includes('123456'));
      const email = body.messages.find((m: { channel: string }) => m.channel === 'email');
      assert.equal(email.subject, 'Hello');
      assert.equal((await panel.post(`/messages/${email.id}/cancel`)).status, 204);
      assert.equal((await panel.post(`/messages/${email.id}/cancel`)).status, 409);
      const claimed = await setup.cameraStore.claimOutboxBatch(10, FIXED_NOW.toISOString());
      assert.deepEqual(claimed.map((m) => m.channel), ['whatsapp']);
    });

    test('a camera is connected by its address, and its login never leaves the server', async () => {
      await panel.signIn();
      const real = await httpCamera();
      const { body: added } = await panel.post(`/staff/properties/${PLOT}/cameras`, { vendorAdapter: 'rtsp_pull', deviceModel: 'Test camera' });
      const id = added.camera.id as string;
      const link = { host: '127.0.0.1', port: real.port, method: 'http', path: '/pic.jpg', tls: false, keepLogin: false, username: 'viewer', password: 'secret pass' };
      const saved = await panel.put(`/cameras/${id}/link`, link);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.deepEqual([saved.body.link.status, saved.body.link.hasLogin], ['untested', true]);
      assert.equal((await panel.get(`/cameras/${id}/picture`)).status, 404);

      const checked = await panel.post(`/cameras/${id}/check`);
      assert.equal(checked.body.link.status, 'connected', JSON.stringify(checked.body));
      assert.equal((await panel.get(`/cameras/${id}/picture`)).status, 200);
      const camera = (await setup.cameraStore.getCamera(id))!;
      assert.deepEqual([camera.onlineState, camera.status], ['online', 'active']);
      assert.ok(camera.offlineThresholdS > 1800, 'one missed check does not raise an alarm');

      const everything = JSON.stringify([saved.body, checked.body, (await panel.get('/camera-links')).body, (await panel.get('/changes')).body, (await panel.get('/staff/cameras')).body]);
      assert.ok(!everything.includes('secret pass') && !everything.includes('viewer'));
      if (isLive) {
        const { rows } = await shared.db.query<{ login_sealed: string }>('select login_sealed from public.camera_links');
        assert.ok(!Buffer.from(rows[0].login_sealed, 'base64').toString('latin1').includes('secret'));
      }

      // A saved login is only ever sent to the address it was entered for.
      assert.equal((await panel.put(`/cameras/${id}/link`, { ...link, keepLogin: true, port: 8080 })).status, 400);
      assert.equal((await panel.put(`/cameras/${id}/link`, { ...link, keepLogin: true })).body.link.hasLogin, true);
      for (const bad of [{ host: 'http://1.2.3.4' }, { port: 22 }, { path: 'no-slash' }, { method: 'ftp' }]) assert.equal((await panel.put(`/cameras/${id}/link`, { ...link, ...bad })).status, 400, JSON.stringify(bad));

      await panel.put(`/cameras/${id}/link`, { ...link, password: 'wrong' });
      const failed = await panel.post(`/cameras/${id}/check`);
      assert.deepEqual([failed.body.link.status, failed.body.link.statusDetail], ['failed', 'The camera rejected this username or password.']);
      real.close();

      const edited = await panel.put(`/cameras/${id}`, { deviceModel: 'Gate camera', carrier: 'Jio', poleHeightMeters: 5, headingDeg: 90 });
      assert.deepEqual([edited.body.camera.deviceModel, Number(edited.body.camera.poleHeightMeters), Number(edited.body.camera.headingDeg)], ['Gate camera', 5, 90]);
      assert.equal((await panel.del(`/cameras/${id}/link`)).status, 204);
      assert.equal((await panel.del(`/cameras/${id}/link`)).status, 404);
      assert.equal((await panel.post('/cameras/missing/check')).status, 404);
    });

    if (isLive) {
      test('a plot can be handed to another account', async () => {
        await panel.signIn();
        const input = plotInput({ ownerEmail: 'owner-b@example.com' });
        assert.equal((await panel.put(`/plots/${PLOT}`, { ...input, ownerEmail: 'nobody@example.com' })).status, 400);
        assert.equal((await panel.put(`/plots/${PLOT}`, input)).status, 200);
        assert.equal((await server.get(`/api/properties/${PLOT}`, { Authorization: 'Bearer token-a' })).status, 404);
        assert.equal((await server.get(`/api/properties/${PLOT}`, { Authorization: 'Bearer token-b' })).status, 200);
      });

      test('only the server can reach the panel’s tables', async () => {
        for (const role of ['anon', 'authenticated']) {
          for (const table of ['admin_login', 'site_versions', 'admin_changes', 'camera_links']) {
            const { rows } = await shared.db.query<{ ok: boolean }>(`select has_table_privilege($1, $2, 'select') as ok`, [role, `public.${table}`]);
            assert.equal(rows[0].ok, false, `${role} ${table}`);
          }
        }
      });

      test('the website keeps working when its saved content cannot be read', async () => {
        const original = console.error;
        console.error = () => {};
        const broken = Object.assign(new LocalAdminStore(), { getSite: () => Promise.reject(new Error('down')) });
        const other = await startServer({ siteStore: broken });
        assert.deepEqual((await other.get('/api/site')).body.site, DEFAULT_SITE);
        await other.close();
        console.error = original;
      });
    }
  });
}

test('the first panel’s tables are removed only when they are empty', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const migration = fs.readFileSync(new URL('../../supabase/migrations/20261220000000_retire_first_admin_tables.sql', import.meta.url), 'utf8');
  const old = 'create table public.camera_gateways (id int primary key); create table public.cameras (id int primary key, gateway_id int references public.camera_gateways); create table public.camera_photos (camera_id int references public.cameras);';
  const db = new PGlite();
  await db.exec(old);
  await db.exec(migration);
  assert.equal((await db.query<{ t: unknown }>(`select to_regclass('public.cameras') as t`)).rows[0].t, null);
  await db.exec(`${old} insert into public.camera_gateways values (1);`);
  await assert.rejects(db.exec(migration), /hold data/);
  await db.close();
});
