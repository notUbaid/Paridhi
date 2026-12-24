import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import type { AdminMessage, AdminOverview, AdminService, CameraMethod } from '../../../shared/admin.js';
import type { CameraStore } from '../cameraStore.js';
import { DEFAULT_SITE, readSiteContent } from '../../../shared/site.js';
import type { ActivityCategory, ActivitySeverity, Viewer } from '../../../shared/types.js';
import { HttpError, handle, notFound, readBool, readDate, readNumber, readText, requireText, type AddActivity } from '../http.js';
import { assertPath } from '../ipcamera/connect.js';
import { CameraError, assertPort, normaliseHost } from '../ipcamera/network.js';
import type { SiteSettings } from '../site.js';
import { readPlotDetails } from '../staff.js';
import type { ObjectStorage } from '../storage.js';
import { ALL, type Store } from '../store.js';
import {
  DECOY_HASH,
  clearSession,
  clientAddress,
  createSession,
  hasSession,
  hashPassword,
  loginProblem,
  onThisComputer,
  sameText,
  verifyPassword,
  type AdminLogin,
  type DoorConfig,
  type LoginLimiter
} from './auth.js';
import type { CameraAccess, CameraLinks, LinkSettings } from './cameraLinks.js';
import { describeChange } from './changes.js';
import type { AdminStore } from './store.js';

/** The admin panel's own settings and storage. */
export interface AdminConfig {
  door: DoorConfig;
  store: AdminStore;
  limiter: LoginLimiter;
  services: AdminService[];
}

export interface AdminRouterDeps {
  admin: AdminConfig;
  /** "practice": the sample plots, because no database is connected. */
  mode: 'live' | 'practice';
  store: Store;
  cameraStore: CameraStore;
  storage: ObjectStorage;
  site: SiteSettings;
  /** Null until the server has a key to encrypt camera logins with. */
  links: CameraLinks | null;
  now: () => Date;
  addActivity: AddActivity;
  /** The staff console's and owners' own routes, reused so there is one way to do each thing. */
  staffRoutes: Router[];
  ownerRoutes: Router;
  ownerCameraRoutes: Router;
}

const METHODS: CameraMethod[] = ['onvif', 'http', 'rtsp'];
const CATEGORIES: ActivityCategory[] = ['CAMERA', 'INSPECTION', 'REGISTRY', 'LEGAL', 'SYSTEM'];
const SEVERITIES: ActivitySeverity[] = ['INFO', 'SUCCESS', 'WARNING', 'ALERT'];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hidden = () => new HttpError(404, 'Not found');

/** Acts with the operations role. There is no staff account behind it, so records say who did it in words. */
const ADMIN_VIEWER: Viewer = { demo: false, userId: null, email: 'admin panel', staffRole: 'ops' };

/** Connection problems become plain messages; anything else is a real fault. */
function explain<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof CameraError) throw new HttpError(400, error.message);
    throw error;
  }
}

function readLink(body: unknown): LinkSettings {
  const port = (body as Record<string, unknown> | undefined)?.port;
  const method = readText(body, 'method', { max: 10 }) as CameraMethod | undefined;
  if (method && !METHODS.includes(method)) throw new HttpError(400, '"method" must be onvif, http or rtsp');
  const settings: LinkSettings = {
    host: explain(() => normaliseHost(requireText(body, 'host', 253))),
    port: port === undefined || port === null || port === '' ? null : readNumber(port, 'port', { min: 1, max: 65_535 }),
    method: method ?? null,
    path: readText(body, 'path', { max: 300 }) ?? null,
    tls: readBool(body, 'tls')
  };
  explain(() => {
    if (settings.port !== null) assertPort(settings.port);
    if (settings.path !== null) assertPath(settings.path);
  });
  return settings;
}

function readAccess(body: unknown): CameraAccess | null {
  const username = readText(body, 'username', { max: 64 });
  // Not trimmed: a password may start or end with a space.
  const password = (body as Record<string, unknown> | undefined)?.password;
  if (password !== undefined && password !== null && (typeof password !== 'string' || password.length > 128)) {
    throw new HttpError(400, 'The camera’s password can have at most 128 characters');
  }
  if (!username) {
    if (password) throw new HttpError(400, 'Enter the camera’s username too');
    return null;
  }
  return { username, password: password ?? '' };
}

/** The private admin panel. Answers "not found" to everyone who is not signed in to it. */
export function createAdminRouter(deps: AdminRouterDeps): Router {
  const { admin, store, cameraStore, storage, site, links, now, addActivity } = deps;
  const { door, limiter } = admin;
  const router = express.Router();

  // A header another site's form or link cannot send.
  const fromPanel: RequestHandler = (req, _res, next) => next(req.get('x-paridhi-admin') === '1' ? undefined : hidden());

  const loginOf = (res: Response) => res.locals.adminLogin as AdminLogin;
  const signedIn: RequestHandler = (req, res, next) => {
    admin.store.getLogin().then((login) => {
      if (!hasSession(door, login, req, now())) return next(hidden());
      res.locals.adminLogin = login;
      res.locals.viewer = ADMIN_VIEWER;
      next();
    }, next);
  };
  const assertDoor = (body: unknown) => {
    const given = (body as { door?: unknown } | undefined)?.door;
    if (typeof given !== 'string' || !sameText(given, door.door)) throw hidden();
  };

  router.use(fromPanel);

  /* ---------- Getting in ---------- */

  // Is this the secret address? Only then does the page show the sign-in form.
  router.post(
    '/door',
    handle(async (req, res) => {
      assertDoor(req.body);
      const login = await admin.store.getLogin();
      res.json({ signedIn: hasSession(door, login, req, now()), needsLogin: login === null, canCreate: login === null && onThisComputer(door, req) });
    })
  );

  // The first login is chosen on the computer the server runs on, so nobody else can claim a new panel.
  router.post(
    '/first-login',
    handle(async (req, res) => {
      assertDoor(req.body);
      if (!onThisComputer(door, req) || (await admin.store.getLogin())) throw hidden();
      const { username, passwordHash } = await readNewLogin(req.body);
      const login = { username, passwordHash };
      if (!(await admin.store.setLogin(login, { first: true }))) throw hidden();
      await admin.store.addChange({ at: now().toISOString(), who: username, action: 'Created the admin login', target: '' });
      res.set('Set-Cookie', createSession(door, login, now())).status(201).json({ signedIn: true });
    })
  );

  router.post(
    '/session',
    handle(async (req, res) => {
      assertDoor(req.body);
      const { username, password } = req.body as { username?: unknown; password?: unknown };
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > 200 || password.length > 200) {
        throw new HttpError(400, 'Enter your username and password');
      }
      const address = clientAddress(door, req);
      if (!(await limiter.attempt(address, now()))) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
      const login = await admin.store.getLogin();
      const known = login !== null && sameText(username.trim(), login.username);
      const matches = await verifyPassword(password, known ? login.passwordHash : DECOY_HASH);
      if (!known || !matches) throw new HttpError(401, 'Wrong username or password');
      await limiter.clear(address);
      res.set('Set-Cookie', createSession(door, login, now())).json({ signedIn: true });
    })
  );

  router.use(signedIn);

  router.delete('/session', (_req, res) => {
    res.set('Set-Cookie', clearSession(door)).status(204).end();
  });

  // Every change that goes through is written down before the panel hears that it worked.
  router.use((req, res, next) => {
    if (req.method === 'GET') return next();
    const { path } = req;
    const plotName = async (id: string) => (await store.getProperty(id, ALL))?.name ?? (await store.listArchivedProperties()).find((p) => p.property.id === id)?.property.name;
    const described = describeChange(req.method, path, req.body);
    if (!described) return next();
    const before = described.plotId && req.method === 'DELETE' ? plotName(described.plotId).catch(() => undefined) : undefined;
    const end = res.end.bind(res) as (...args: unknown[]) => Response;
    res.end = ((...args: unknown[]) => {
      res.end = end as Response['end'];
      if (res.statusCode >= 400) return end(...args);
      void (async () => {
        try {
          const target = described.plotId ? ((await before) ?? (await plotName(described.plotId)) ?? described.plotId) : (described.cameraId ?? '');
          await admin.store.addChange({ at: now().toISOString(), who: loginOf(res).username, action: described.action.slice(0, 200), target: target.slice(0, 200) });
        } catch (error) {
          console.error('[paridhi] Could not record an admin change', error instanceof Error ? error.message : error);
        } finally {
          end(...args);
        }
      })();
      return res;
    }) as Response['end'];
    next();
  });

  /* ---------- Overview, login and record of changes ---------- */

  router.get(
    '/overview',
    handle(async (_req, res) => {
      const [requests, plots, archived, staff, health, alerts, changes] = await Promise.all([
        store.listPlotRequests(),
        store.listStaffProperties(ALL),
        store.listArchivedProperties(),
        store.listStaff(),
        cameraStore.getScreeningHealth(now()),
        cameraStore.countActiveIncidentsByProperty(),
        admin.store.listChanges(8)
      ]);
      const body: AdminOverview = {
        mode: deps.mode,
        username: loginOf(res).username,
        alertsWaiting: plots.reduce((sum, { property }) => sum + (alerts[property.id] ?? 0), 0),
        requests,
        plots: plots.map((plot) => ({ ...plot, activeCameraIncidents: alerts[plot.property.id] ?? 0 })),
        archived,
        staff,
        health,
        changes,
        services: admin.services
      };
      res.json(body);
    })
  );

  router.get(
    '/changes',
    handle(async (_req, res) => {
      res.json({ changes: await admin.store.listChanges(200) });
    })
  );

  router.put(
    '/login',
    handle(async (req, res) => {
      const current = (req.body as { currentPassword?: unknown } | undefined)?.currentPassword;
      if (typeof current !== 'string' || current.length > 200) throw new HttpError(400, 'Enter your current password');
      // Guesses count here too: someone at an unlocked computer should not get unlimited tries.
      const address = clientAddress(door, req);
      if (!(await limiter.attempt(address, now()))) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
      if (!(await verifyPassword(current, loginOf(res).passwordHash))) throw new HttpError(400, 'Your current password isn’t right');
      await limiter.clear(address);
      const login = await readNewLogin(req.body);
      await admin.store.setLogin(login);
      res.set('Set-Cookie', createSession(door, login, now())).json({ username: login.username });
    })
  );

  /* ---------- The website ---------- */

  const siteState = async () => ({ site: await site.get(), versions: await admin.store.listSiteVersions() });

  router.get(
    '/site',
    handle(async (_req, res) => {
      res.json(await siteState());
    })
  );

  router.put(
    '/site',
    handle(async (req, res) => {
      const { site: content, problems } = readSiteContent((req.body as { site?: unknown } | undefined)?.site);
      if (problems.length > 0) throw new HttpError(400, problems.slice(0, 3).join('. '));
      await site.save(content, now());
      res.json(await siteState());
    })
  );

  // An earlier version, or (id 0) the original wording.
  router.post(
    '/site/restore',
    handle(async (req, res) => {
      const id = readNumber((req.body as { id?: unknown } | undefined)?.id, 'id', { min: 0 });
      const saved = id === 0 ? DEFAULT_SITE : await admin.store.getSiteVersion(id);
      if (!saved) throw new HttpError(404, 'That version is no longer kept');
      await site.save(readSiteContent(saved).site, now());
      res.json(await siteState());
    })
  );

  /* ---------- Plots ---------- */

  router.put(
    '/plots/:id',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const current = await store.getProperty(id, ALL);
      if (!current) throw notFound();
      const details = readPlotDetails(req.body, current.location.boundaryPegs);
      const moved = details.owner.email.toLowerCase() !== current.owner.email.toLowerCase();
      const ownerId = moved ? await store.findUserIdByEmail(details.owner.email) : undefined;
      if (moved && !ownerId) throw new HttpError(400, 'No account with that email. The new owner needs to sign up first.');
      const nextVisitDue = readDate((req.body as Record<string, unknown>).nextVisitDue, 'nextVisitDue');

      const updated = await store.updateProperty(id, ALL, (p, ctx) => {
        const { revenue, courts, ...rest } = details;
        Object.assign(p, rest);
        Object.assign(p.revenue, revenue);
        p.legal.courts = courts;
        p.inspection.nextVisitDue = nextVisitDue;
        if (ownerId) {
          ctx.setOwner(ownerId);
          addActivity(p, { category: 'SYSTEM', title: 'Plot moved to another account', description: `It is now under ${details.owner.name}’s account.`, severity: 'INFO' });
        }
      });
      if (!updated) throw notFound();
      res.json({ property: updated.property });
    })
  );

  router.post(
    '/plots/:id/notes',
    handle(async (req, res) => {
      const category = requireText(req.body, 'category', 20) as ActivityCategory;
      const severity = requireText(req.body, 'severity', 20) as ActivitySeverity;
      if (!CATEGORIES.includes(category) || !SEVERITIES.includes(severity)) throw new HttpError(400, 'Choose a type and an importance from the lists');
      const title = requireText(req.body, 'title', 120);
      const description = requireText(req.body, 'description', 800);
      const updated = await store.updateProperty(String(req.params.id), ALL, (p) => addActivity(p, { category, severity, title, description }));
      if (!updated) throw notFound();
      res.status(201).json({ property: updated.property });
    })
  );

  router.post(
    '/plots/:id/clear',
    handle(async (req, res) => {
      const what = requireText(req.body, 'what', 30);
      const updated = await store.updateProperty(String(req.params.id), ALL, (p) => {
        if (what === 'caveat') p.legal.caveat = null;
        else if (what === 'renewal-request') p.legal.renewalRequestedAt = null;
        else if (what === 'visit-request') p.inspection.onDemandRequest = null;
        else if (what === 'camera-change' && p.camera) Object.assign(p.camera, { changeDetected: false, changeNotes: '' });
        else throw new HttpError(400, 'There is nothing like that to clear');
      });
      if (!updated) throw notFound();
      res.json({ property: updated.property });
    })
  );

  router.post(
    '/plots/:id/archive',
    handle(async (req, res) => {
      const id = String(req.params.id);
      if (!(await store.setArchived(id, now().toISOString()))) throw notFound();
      for (const camera of await cameraStore.listCamerasForProperty(id)) {
        if (camera.status === 'active') await cameraStore.updateCamera(camera.id, { status: 'paused' });
      }
      res.status(204).end();
    })
  );

  router.post(
    '/plots/:id/restore',
    handle(async (req, res) => {
      if (!(await store.setArchived(String(req.params.id), null))) throw notFound();
      res.status(204).end();
    })
  );

  router.delete(
    '/plots/:id',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const hasCameras = (await cameraStore.listCamerasForProperty(id)).length > 0;
      const documents = await store.listDocuments(id);
      const outcome = hasCameras ? 'has-records' : await store.deleteArchivedProperty(id);
      if (outcome === 'missing') throw notFound();
      if (outcome === 'has-records') {
        throw new HttpError(409, 'This plot has signed records, photos or cameras, which are kept as evidence. It can stay archived, but it can’t be deleted.');
      }
      for (const document of documents) {
        await storage.delete(document.storageKey).catch((error: unknown) => console.error('[paridhi] Could not delete a document file', error));
      }
      res.status(204).end();
    })
  );

  router.delete(
    '/requests/:id',
    handle(async (req, res) => {
      const id = String(req.params.id);
      if (!UUID.test(id) || !(await store.deletePlotRequest(id))) throw new HttpError(404, 'Plot request not found');
      res.status(204).end();
    })
  );

  /* ---------- Messages ---------- */

  router.get(
    '/messages',
    handle(async (_req, res) => {
      const messages: AdminMessage[] = (await cameraStore.listOutbox(200)).map((entry) => {
        const payload = entry.payload as { subject?: unknown; summary?: unknown };
        // Codes people type in to prove a phone number is theirs are never shown.
        const isCode = entry.templateKey === 'paridhi_whatsapp_verify';
        return {
          id: entry.id,
          createdAt: entry.createdAt,
          channel: entry.channel,
          to: entry.recipientAddress ?? '',
          propertyId: entry.propertyId,
          subject: isCode ? 'WhatsApp verification code' : String(payload.subject ?? payload.summary ?? entry.templateKey).slice(0, 200),
          status: entry.status,
          error: entry.lastError,
          sentAt: entry.deliveredAt ?? entry.sentAt
        };
      });
      res.json({ messages });
    })
  );

  router.post(
    '/messages/:id/cancel',
    handle(async (req, res) => {
      if (!(await cameraStore.cancelOutbox(readNumber(req.params.id, 'id', { min: 1 })))) throw new HttpError(409, 'That message has already gone out or been stopped');
      res.status(204).end();
    })
  );

  /* ---------- Cameras ---------- */

  async function cameraId(req: Request): Promise<string> {
    const id = String(req.params.id);
    if (!(await cameraStore.getCamera(id))) throw new HttpError(404, 'Camera not found');
    return id;
  }
  function theLinks(): CameraLinks {
    if (!links) throw new HttpError(503, 'Connecting cameras by address needs PARIDHI_CAMERA_KEY in the server’s settings. Run "npm run admin:setup".');
    return links;
  }

  router.get(
    '/camera-links',
    handle(async (_req, res) => {
      res.json({ available: links !== null, links: links ? await links.list() : [] });
    })
  );

  router.put(
    '/cameras/:id',
    handle(async (req, res) => {
      const heading = (req.body as Record<string, unknown> | undefined)?.headingDeg;
      const camera = await cameraStore.updateCamera(await cameraId(req), {
        deviceModel: requireText(req.body, 'deviceModel', 120),
        carrier: readText(req.body, 'carrier', { max: 60 }) ?? '',
        poleHeightMeters: readNumber((req.body as Record<string, unknown>).poleHeightMeters, 'poleHeightMeters', { min: 1, max: 20 }),
        headingDeg: heading === undefined || heading === null || heading === '' ? null : readNumber(heading, 'headingDeg', { min: 0, max: 360 })
      });
      res.json({ camera });
    })
  );

  router.put(
    '/cameras/:id/link',
    handle(async (req, res) => {
      const id = await cameraId(req);
      const settings = readLink(req.body);
      const current = await theLinks().get(id);
      const keepLogin = readBool(req.body, 'keepLogin');
      // A saved login is only ever sent to the address it was entered for.
      const moved = current !== null && (settings.host !== current.host || settings.port !== current.port || settings.tls !== current.tls);
      if (keepLogin && current?.hasLogin && moved) throw new HttpError(400, 'The address changed, so enter the camera’s username and password again');
      res.json({ link: await theLinks().save(id, settings, keepLogin ? undefined : readAccess(req.body)) });
    })
  );

  router.delete(
    '/cameras/:id/link',
    handle(async (req, res) => {
      if (!(await theLinks().remove(await cameraId(req)))) throw new HttpError(404, 'This camera has no address');
      res.status(204).end();
    })
  );

  router.post(
    '/cameras/:id/check',
    handle(async (req, res) => {
      const link = await theLinks().check(await cameraId(req), now());
      if (!link) throw new HttpError(404, 'This camera has no address');
      res.json({ link });
    })
  );

  router.get(
    '/cameras/:id/picture',
    handle(async (req, res) => {
      const picture = await theLinks().picture(await cameraId(req));
      if (!picture) throw new HttpError(404, 'No picture yet');
      res.set({ 'Content-Type': picture.contentType, 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'" });
      res.send(picture.data);
    })
  );

  /* ---------- What staff and owners can do ---------- */

  router.use('/staff', ...deps.staffRoutes);
  router.use('/owner', deps.ownerRoutes);

  // An owner's own notification settings, read and saved as that owner. Nothing else is done in their name.
  router.use('/as-owner', (req, res, next) => {
    const match = /^\/properties\/([^/]+)\/notification-preferences$/.exec(req.path);
    if (!match || !['GET', 'PUT'].includes(req.method)) return next(hidden());
    store.getOwnerId(decodeURIComponent(match[1])).then((userId) => {
      if (!userId) return next(notFound());
      res.locals.viewer = { demo: false, userId, email: null, staffRole: null } satisfies Viewer;
      deps.ownerCameraRoutes(req, res, next);
    }, next);
  });

  router.use((_req, _res, next) => next(hidden()));
  return router;
}

async function readNewLogin(body: unknown): Promise<AdminLogin> {
  const username = readText(body, 'username', { required: true, max: 80 })!;
  const password = (body as { password?: unknown } | undefined)?.password;
  if (typeof password !== 'string') throw new HttpError(400, 'Enter a password');
  const problem = loginProblem(username, password);
  if (problem) throw new HttpError(400, problem);
  return { username, passwordHash: await hashPassword(password) };
}

