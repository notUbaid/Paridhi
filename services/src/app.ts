import crypto from 'node:crypto';
import path from 'node:path';
import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import { addDays, CLOCK_SKEW_WARN_MS, getCaveatStatus, getPropertyAlerts, getPropertyStatus } from '../../shared/domain.js';
import type { DocumentCategory, Dossier, EvidenceRecord, HealthResponse, PropertyDocument, PropertyMemberRole, PropertyRecord, Viewer } from '../../shared/types.js';
import { createDeviceRouter, createOwnerCameraRouter, createStaffCameraRouter, createWebhookRouter, type CameraRouterDeps } from './cameras.js';
import { CHECK_EVERY_MS, CameraLinks } from './admin/cameraLinks.js';
import { createAdminRouter } from './admin/router.js';
import type { AppConfig } from './config.js';
import { istDateString } from './cameraStore.js';
import { buildPropertyHealthDigest } from './workers/digestWorker.js';
import { EvidenceSigner, merkleRoot } from './evidence.js';
import {
  HttpError,
  bearerToken,
  handle,
  makeActivityAdder,
  notFound,
  readText,
  safeEqual,
  type AddActivity
} from './http.js';
import { readPlotRequest } from './plotRequests.js';
import { SlidingWindowRateLimiter, rateLimitMiddleware } from './rateLimit.js';
import { SiteSettings } from './site.js';
import { createStaffRouter, staffScopeOf } from './staff.js';
import { MemoryObjectStorage } from './storage.js';
import { ALL, type Scope, type Store, type UpdateContext } from './store.js';

const ON_DEMAND_VISIT_HOURS = 48;

export const INCIDENT_TYPES = [
  'MATERIAL_DUMPING',
  'VEHICLE_ON_PLOT',
  'NEW_STRUCTURE',
  'BOUNDARY_PEG_MOVED',
  'PERSON_ON_PLOT',
  'CAMERA_TAMPER',
  'OTHER'
] as const;
type IncidentType = (typeof INCIDENT_TYPES)[number];

export interface CreateAppOptions {
  /** Directory with the built web client to serve for non-API routes (standalone server only). */
  staticDir?: string;
  /** Check cameras that are connected by address every few minutes (standalone server only). */
  checkCameras?: boolean;
}

/** The signed-in viewer. Only call this behind `requireSignIn`. */
export const viewerOf = (res: Response): Viewer => res.locals.viewer as Viewer;

const DEMO_VIEWER: Viewer = { demo: true, userId: null, email: null, staffRole: null };

interface OwnerRouteDeps {
  store: Store;
  cameraStore?: import('./cameraStore.js').CameraStore | null;
  storage?: import('./storage.js').ObjectStorage | null;
  signer: EvidenceSigner;
  now: () => Date;
  addActivity: AddActivity;
  appBaseUrl?: string;
  /** The sample-data demo: everyone sees every sample plot, and a few extra demo actions exist. */
  demo: boolean;
  /** The admin panel: every plot, with everything its owner can do. */
  admin?: boolean;
}

const DOC_CATEGORIES: DocumentCategory[] = [
  'sale_deed',
  'encumbrance_certificate',
  'land_record_extract',
  'caveat_filing',
  'poa',
  'other'
];
const DOC_MAGIC: Record<string, { ext: string; ok: (b: Buffer) => boolean }> = {
  'application/pdf': { ext: 'pdf', ok: (b) => b.length >= 5 && b.toString('ascii', 0, 5) === '%PDF-' },
  'image/jpeg': { ext: 'jpg', ok: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', ok: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { ext: 'webp', ok: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' }
};
const MAX_DOC_BYTES = 20 * 1024 * 1024;

/**
 * What an owner can do with their plots. Mounted twice: at /api/demo on the sample plots for
 * everyone, and at /api for signed-in owners on their own plots. The admin panel mounts it too.
 */
function createOwnerRouter({ store, cameraStore, storage, signer, now, addActivity, appBaseUrl = 'http://localhost:4000', demo, admin = false }: OwnerRouteDeps): Router {
  const router = express.Router();
  const scopeOf = (res: Response): Scope => (demo || admin ? ALL : { kind: 'owner', userId: viewerOf(res).userId! });

  async function update<T>(
    id: string,
    scope: Scope,
    change: (property: PropertyRecord, ctx: UpdateContext) => T | Promise<T>
  ): Promise<{ property: PropertyRecord; result: T }> {
    const updated = await store.updateProperty(id, scope, change);
    if (!updated) throw notFound();
    return updated;
  }

  async function load(req: Request, res: Response): Promise<PropertyRecord> {
    const property = await store.getProperty(String(req.params.id), scopeOf(res));
    if (!property) throw notFound();
    return property;
  }

  router.get(
    '/properties',
    handle(async (_req, res) => {
      res.json({ properties: await store.listProperties(scopeOf(res)) });
    })
  );

  router.get(
    '/properties/:id',
    handle(async (req, res) => {
      res.json({ property: await load(req, res) });
    })
  );

  // Owner asks for an extra visit by the field inspector.
  router.post(
    '/properties/:id/inspection-requests',
    handle(async (req, res) => {
      const notes = readText(req.body, 'notes');
      const { property } = await update(String(req.params.id), scopeOf(res), (p) => {
        const current = now();
        const { inspection } = p;
        if (inspection.onDemandRequest && new Date(inspection.onDemandRequest.targetVisitBy) > current) {
          throw new HttpError(409, 'An on-demand visit is already scheduled for this plot');
        }
        inspection.onDemandRequest = {
          requestedAt: current.toISOString(),
          targetVisitBy: addDays(current.toISOString(), ON_DEMAND_VISIT_HOURS / 24),
          notes: notes ?? ''
        };
        addActivity(p, {
          category: 'INSPECTION',
          title: 'On-demand inspection requested',
          description: `Assigned to ${inspection.inspectorName}, with a target of a visit within ${ON_DEMAND_VISIT_HOURS} hours.${
            notes ? ` Owner's note: "${notes}"` : ''
          }`,
          severity: 'INFO'
        });
      });
      if (!demo && cameraStore) {
        const staffList = await store.listStaffProperties(ALL);
        const match = staffList.find((sp) => sp.property.id === property.id);
        const staff = match?.inspectorUserId ? await store.getStaffMember(match.inspectorUserId) : undefined;
        if (staff?.email) {
          await cameraStore.enqueueOutbox({
            incidentId: null,
            propertyId: property.id,
            recipientUserId: staff.userId,
            recipientAddress: staff.email,
            channel: 'email',
            templateKey: 'paridhi_inspection_requested',
            payload: {
              subject: `[Paridhi] On-demand visit requested: ${property.name}`,
              summary: notes ? `Owner note: "${notes}"` : 'Please schedule a visit within 48 hours.',
              deepLinkUrl: `${appBaseUrl.replace(/\/+$/, '')}/staff`
            },
            dedupeKey: `insp-req:${property.id}:${property.inspection.onDemandRequest?.requestedAt}`,
            priority: 20,
            nextAttemptAt: now().toISOString()
          });
        }
      }
      res.status(201).json({ property });
    })
  );

  // Ask the retained advocate to file (or re-file) the caveat. Filing happens offline;
  // the advocate confirms the new lodging date in the staff console.
  router.post(
    '/properties/:id/caveat-renewals',
    handle(async (req, res) => {
      const { property } = await update(String(req.params.id), scopeOf(res), (p) => {
        const { legal } = p;
        if (getCaveatStatus(legal, now()).renewalRequested) {
          throw new HttpError(409, 'A caveat renewal has already been requested');
        }
        legal.renewalRequestedAt = now().toISOString();
        addActivity(p, {
          category: 'LEGAL',
          title: legal.caveat ? 'Caveat renewal requested' : 'Caveat filing requested',
          description: legal.caveat
            ? `Sent to ${legal.advocateName}. A fresh caveat will be lodged in ${legal.caveat.court} before the current one lapses.`
            : `Sent to ${legal.advocateName} to lodge a caveat in the civil court with jurisdiction over the plot.`,
          severity: 'INFO'
        });
      });
      if (!demo && cameraStore) {
        const staffList = await store.listStaffProperties(ALL);
        const match = staffList.find((sp) => sp.property.id === property.id);
        const advocate = match?.advocateUserId ? await store.getStaffMember(match.advocateUserId) : undefined;
        if (advocate?.email) {
          await cameraStore.enqueueOutbox({
            incidentId: null,
            propertyId: property.id,
            recipientUserId: advocate.userId,
            recipientAddress: advocate.email,
            channel: 'email',
            templateKey: 'paridhi_caveat_renewal_requested',
            payload: {
              subject: `[Paridhi] Caveat ${property.legal.caveat ? 'renewal' : 'filing'} requested: ${property.name}`,
              summary: property.legal.caveat
                ? `Current caveat in ${property.legal.caveat.court} requires renewal.`
                : 'Owner requested a Section 148A CPC caveat filing.',
              deepLinkUrl: `${appBaseUrl.replace(/\/+$/, '')}/staff`
            },
            dedupeKey: `caveat-req:${property.id}:${property.legal.renewalRequestedAt}`,
            priority: 20,
            nextAttemptAt: now().toISOString()
          });
        }
      }
      res.status(201).json({ property });
    })
  );

  router.get(
    '/properties/:id/evidence',
    handle(async (req, res) => {
      const property = await load(req, res);
      const records = await store.listEvidence(property.id);
      res.json({ records, merkleRoot: merkleRoot(records.map((r) => r.sha256)) });
    })
  );

  // A signed snapshot of everything on file for the property, for the owner and their advocate.
  router.get(
    '/properties/:id/dossier',
    handle(async (req, res) => {
      const property = await load(req, res);
      const generatedAt = now().toISOString();
      const evidence = await store.listEvidence(property.id);
      const evidenceMerkleRoot = merkleRoot(evidence.map((r) => r.sha256));
      const activeIncidents = cameraStore ? await cameraStore.listIncidentsForProperty(property.id) : [];
      const alerts = getPropertyAlerts(property, now(), activeIncidents);

      const signed = signer.sign({
        kind: 'PROPERTY_DOSSIER',
        // Marked inside the signed payload, so a sample dossier can never pass for a real one.
        ...(demo ? { sampleData: true } : {}),
        generatedAt,
        status: getPropertyStatus(alerts),
        alerts,
        property,
        evidence: evidence.map((r) => ({ id: r.id, sha256: r.sha256 })),
        evidenceMerkleRoot
      });
      const dossier: Dossier = {
        id: `DOS-${property.id}-${generatedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}`,
        generatedAt,
        evidenceCount: evidence.length,
        evidenceMerkleRoot,
        signingKeyEphemeral: signer.ephemeral,
        ...signed
      };
      res.json({ dossier });
    })
  );

  // Periodic Property Health Report (daily 24h or weekly 7d) separating routine logs from immediate alerts.
  router.get(
    '/properties/:id/digest',
    handle(async (req, res) => {
      const property = await load(req, res);
      const rawCadence = String(req.query.cadence ?? 'weekly');
      const cadence: 'daily' | 'weekly' = rawCadence === 'daily' ? 'daily' : 'weekly';
      const wantAi = req.query.ai === '1' || req.query.ai === 'true';
      const current = now();
      const cams = cameraStore ? await cameraStore.listCamerasForProperty(property.id) : [];
      const dayIst = istDateString(current);
      const usages = cameraStore ? await Promise.all(cams.map((c) => cameraStore.getDailyUsage(c.id, dayIst))) : [];
      const incidents = cameraStore ? await cameraStore.listIncidentsForProperty(property.id, { limit: 50 }) : [];
      const docs = await store.listDocuments(property.id);
      const digest = await buildPropertyHealthDigest({
        property,
        cameras: cams,
        usages,
        incidents,
        documentCount: docs.length,
        cadence,
        now: current,
        groqApiKey: wantAi ? (process.env.GROQ_API_KEY?.trim() || null) : null,
        groqModel: process.env.GROQ_DIGEST_MODEL?.trim() || 'qwen/qwen3.8-27b'
      });
      res.json({ digest });
    })
  );

  // Co-owner / family delegates & expiring dossier share links (Track F9).
  if (!demo) {
    const assertPrimaryOwner = async (propertyId: string, viewer: Viewer) => {
      if (admin) return;
      if (!viewer.userId || !(await store.isPrimaryOwner(propertyId, viewer.userId))) {
        throw new HttpError(403, 'Only the primary plot owner can manage access and share links');
      }
    };

    router.get(
      '/properties/:id/members',
      handle(async (req, res) => {
        const property = await load(req, res);
        res.json({ members: await store.listPropertyMembers(property.id) });
      })
    );

    router.post(
      '/properties/:id/members',
      handle(async (req, res) => {
        const property = await load(req, res);
        const viewer = viewerOf(res);
        await assertPrimaryOwner(property.id, viewer);
        const email = (readText(req.body, 'email', { max: 200 }) ?? '').toLowerCase();
        const role = (readText(req.body, 'role', { max: 24 }) ?? 'family_viewer') as PropertyMemberRole;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid account email');
        if (!['co_owner', 'family_viewer', 'poa_holder'].includes(role)) {
          throw new HttpError(400, '"role" must be co_owner, family_viewer, or poa_holder');
        }
        const targetUserId = await store.findUserIdByEmail(email);
        if (!targetUserId) {
          throw new HttpError(404, 'No Paridhi account exists for that email yet. Ask them to sign up first.');
        }
        if (targetUserId === viewer.userId) throw new HttpError(400, 'You are already the primary owner of this plot');
        const member = await store.addPropertyMember({
          propertyId: property.id,
          userId: targetUserId,
          email,
          role,
          addedBy: viewer.userId
        });
        res.status(201).json({ member });
      })
    );

    router.delete(
      '/properties/:id/members/:userId',
      handle(async (req, res) => {
        const property = await load(req, res);
        await assertPrimaryOwner(property.id, viewerOf(res));
        const removed = await store.removePropertyMember(property.id, String(req.params.userId));
        if (!removed) throw new HttpError(404, 'Member not found');
        res.status(204).end();
      })
    );

    router.get(
      '/properties/:id/shares',
      handle(async (req, res) => {
        const property = await load(req, res);
        res.json({ shares: await store.listShareLinks(property.id) });
      })
    );

    router.post(
      '/properties/:id/shares',
      handle(async (req, res) => {
        const property = await load(req, res);
        const viewer = viewerOf(res);
        await assertPrimaryOwner(property.id, viewer);
        const label = readText(req.body, 'label', { max: 120 }) ?? 'External advocate review';
        const rawDays = Number((req.body as Record<string, unknown> | undefined)?.expiresInDays ?? 7);
        const days = Math.min(90, Math.max(1, Number.isFinite(rawDays) ? Math.floor(rawDays) : 7));
        const rawToken = crypto.randomBytes(24).toString('base64url');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(now().getTime() + days * 86_400_000).toISOString();
        const share = await store.createShareLink({
          id: `shr-${crypto.randomUUID().slice(0, 12)}`,
          propertyId: property.id,
          tokenHash,
          label,
          createdBy: viewer.userId,
          expiresAt
        });
        const shareUrl = `${appBaseUrl.replace(/\/+$/, '')}/share/${rawToken}`;
        res.status(201).json({ share, shareUrl, token: rawToken });
      })
    );

    router.delete(
      '/properties/:id/shares/:shareId',
      handle(async (req, res) => {
        const property = await load(req, res);
        await assertPrimaryOwner(property.id, viewerOf(res));
        const revoked = await store.revokeShareLink(property.id, String(req.params.shareId), now().toISOString());
        if (!revoked) throw new HttpError(404, 'Share link not found or already revoked');
        res.status(204).end();
      })
    );
  }

  // Inspection photos, for the plot's owner and for staff who can see the plot.
  router.get(
    '/properties/:id/photos/:photoId',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const viewer = demo ? DEMO_VIEWER : viewerOf(res);
      const visible =
        (await store.getProperty(id, scopeOf(res))) ??
        (viewer.staffRole ? await store.getProperty(id, staffScopeOf(viewer)) : undefined);
      if (!visible) throw notFound();
      const photo = await store.getPhoto(id, String(req.params.photoId));
      if (!photo) throw new HttpError(404, 'Photo not found');
      res.set({
        'Content-Type': photo.meta.contentType,
        'Content-Length': String(photo.data.length),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
        ETag: `"${photo.meta.sha256}"`
      });
      res.send(photo.data);
    })
  );

  // Track F5: full inspection visit history (falls back to latestVisit when no history rows exist yet).
  router.get(
    '/properties/:id/visits',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const viewer = demo ? DEMO_VIEWER : viewerOf(res);
      const property =
        (await store.getProperty(id, scopeOf(res))) ??
        (viewer.staffRole ? await store.getProperty(id, staffScopeOf(viewer)) : undefined);
      if (!property) throw notFound();
      const history = await store.listVisitHistory(id, 50);
      if (history.length === 0 && property.inspection.latestVisit) {
        res.json({
          visits: [
            {
              id: property.inspection.latestVisit.id,
              propertyId: property.id,
              inspectedAt: property.inspection.latestVisit.inspectedAt,
              inspectorName: property.inspection.latestVisit.inspectorName,
              visit: property.inspection.latestVisit,
              evidenceRecordId: null
            }
          ]
        });
        return;
      }
      res.json({ visits: history });
    })
  );

  // Track F8: manual land-record check history (with EC expiry dates and proof doc links).
  router.get(
    '/properties/:id/registry-checks',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const viewer = demo ? DEMO_VIEWER : viewerOf(res);
      const property =
        (await store.getProperty(id, scopeOf(res))) ??
        (viewer.staffRole ? await store.getProperty(id, staffScopeOf(viewer)) : undefined);
      if (!property) throw notFound();
      res.json({ checks: await store.listRegistryCheckHistory(id, 50) });
    })
  );

  // Track F3: owner/advocate document vault (metadata in Postgres, bytes in private R2/storage).
  router.get(
    '/properties/:id/documents',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const viewer = demo ? DEMO_VIEWER : viewerOf(res);
      const property =
        (await store.getProperty(id, scopeOf(res))) ??
        (viewer.staffRole ? await store.getProperty(id, staffScopeOf(viewer)) : undefined);
      if (!property) throw notFound();
      res.json({ documents: await store.listDocuments(id) });
    })
  );

  if (!demo) {
    router.post(
      '/properties/:id/documents',
      express.raw({ type: Object.keys(DOC_MAGIC), limit: MAX_DOC_BYTES }),
      handle(async (req, res) => {
        if (!storage) throw new HttpError(503, 'Document storage is not configured');
        const id = String(req.params.id);
        const viewer = viewerOf(res);
        const visible =
          (await store.getProperty(id, scopeOf(res))) ??
          (viewer.staffRole === 'ops' || viewer.staffRole === 'advocate'
            ? await store.getProperty(id, staffScopeOf(viewer))
            : undefined);
        if (!visible) throw notFound();
        const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim();
        const spec = DOC_MAGIC[contentType];
        const data = req.body;
        if (!spec || !Buffer.isBuffer(data) || data.length === 0 || !spec.ok(data)) {
          throw new HttpError(415, 'Upload a valid PDF, JPEG, PNG, or WebP document (max 20 MB)');
        }
        const category = String(req.query.category ?? 'other') as DocumentCategory;
        if (!DOC_CATEGORIES.includes(category)) {
          throw new HttpError(400, `"category" must be one of ${DOC_CATEGORIES.join(', ')}`);
        }
        const rawTitle = String(req.query.title ?? '').trim();
        if (!rawTitle || rawTitle.length > 160) {
          throw new HttpError(400, '"title" query param is required (1-160 characters)');
        }
        const docId = `doc-${crypto.randomUUID().slice(0, 14)}`;
        const storageKey = `documents/${id}/${docId}.${spec.ext}`;
        const { sha256 } = await storage.put(storageKey, data, contentType);
        const doc: PropertyDocument = {
          id: docId,
          propertyId: id,
          category,
          title: rawTitle,
          storageKey,
          contentType,
          sizeBytes: data.length,
          sha256,
          uploadedBy: viewer.userId,
          createdAt: now().toISOString()
        };
        await store.addDocument(doc);
        res.status(201).json({ document: doc });
      })
    );

    router.get(
      '/properties/:id/documents/:docId/download',
      handle(async (req, res) => {
        if (!storage) throw new HttpError(503, 'Document storage is not configured');
        const id = String(req.params.id);
        const viewer = viewerOf(res);
        const visible =
          (await store.getProperty(id, scopeOf(res))) ??
          (viewer.staffRole ? await store.getProperty(id, staffScopeOf(viewer)) : undefined);
        if (!visible) throw notFound();
        const doc = await store.getDocument(id, String(req.params.docId));
        if (!doc) throw new HttpError(404, 'Document not found');
        const obj = await storage.get(doc.storageKey);
        if (!obj) throw new HttpError(404, 'Document bytes missing from storage');
        const safeName = doc.title.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || doc.id;
        res.set({
          'Content-Type': doc.contentType,
          'Content-Length': String(obj.data.length),
          'Content-Disposition': `attachment; filename="${safeName}"`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
          'Cache-Control': 'private, no-store'
        });
        res.send(obj.data);
      })
    );

    router.delete(
      '/properties/:id/documents/:docId',
      handle(async (req, res) => {
        const id = String(req.params.id);
        const viewer = viewerOf(res);
        const allowed =
          (await store.getProperty(id, scopeOf(res))) ??
          (viewer.staffRole === 'ops' ? await store.getProperty(id, ALL) : undefined);
        if (!allowed) throw notFound();
        const doc = await store.getDocument(id, String(req.params.docId));
        if (!doc) throw new HttpError(404, 'Document not found');
        await storage?.delete(doc.storageKey).catch(() => undefined);
        await store.deleteDocument(id, doc.id);
        res.status(204).end();
      })
    );
  }

  if (!demo) return router;

  /* ---------- Demo only ---------- */

  // A simulated land record check. For customers, checks are recorded by staff.
  router.post(
    '/properties/:id/registry-checks',
    handle(async (req, res) => {
      const { property } = await update(String(req.params.id), ALL, (p) => {
        const { revenue } = p;
        revenue.lastCheckedAt = now().toISOString();
        const flagged = revenue.flaggedMutations.length;
        addActivity(
          p,
          flagged === 0
            ? {
                category: 'REGISTRY',
                title: `${revenue.portalName} checked`,
                description: `${revenue.accountLabel} ${revenue.accountNumber} still shows ${revenue.recordedOwner}. No new mutation applications.`,
                severity: 'SUCCESS'
              }
            : {
                category: 'REGISTRY',
                title: `${revenue.portalName} checked: ${flagged} application${flagged === 1 ? '' : 's'} still flagged`,
                description: revenue.flaggedMutations.map((m) => `${m.reference}: ${m.description}`).join(' · '),
                severity: 'ALERT'
              }
        );
      });
      res.json({ property });
    })
  );

  router.post(
    '/properties/:id/simulate-alert',
    handle(async (req, res) => {
      const { property } = await update(String(req.params.id), ALL, (p) => {
        if (!p.camera) throw new HttpError(409, 'This plot has no camera');
        p.camera.changeDetected = true;
        p.camera.changeNotes = 'Simulated: weekly comparison shows new gravel near the north boundary peg.';
        addActivity(p, {
          category: 'CAMERA',
          title: 'Camera comparison flagged a change (simulated)',
          description: 'Demo alert: new material near the north boundary peg. The owner and inspector would be notified.',
          severity: 'ALERT'
        });
      });
      res.json({ property });
    })
  );

  router.post(
    '/properties/:id/reset',
    handle(async (req, res) => {
      const id = String(req.params.id);
      const property = await store.reset?.(id);
      if (!property) throw notFound();
      await cameraStore?.resetDemoProperty?.(id);
      res.json({ property });
    })
  );

  return router;
}

export function createApp(config: AppConfig, options: CreateAppOptions = {}) {
  const now = config.now ?? (() => new Date());
  const { demo, store, auth } = config;
  if (store && !auth) throw new Error('Customer data needs sign-in: set auth whenever store is set.');
  const signer = new EvidenceSigner(config.signingKey);
  const addActivity = makeActivityAdder(now);

  if (signer.ephemeral && !config.now) {
    console.warn(
      '[paridhi] No PARIDHI_SIGNING_KEY set: using a throwaway signing key. Signatures will not verify after a restart.'
    );
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)'
    });
    next();
  });
  const limiter = new SlidingWindowRateLimiter();
  const storage = config.storage ?? new MemoryObjectStorage();
  const site = new SiteSettings(config.siteStore ?? null);
  // Without a database the admin panel works on the sample plots, on your own computer only.
  const practice = config.admin && !store && demo ? demo : null;

  // Mount HMAC-verified raw-body webhooks BEFORE global express.json() so raw bytes stay intact.
  if (store && config.cameraStore) {
    const webhookDeps: CameraRouterDeps = {
      store,
      cameraStore: config.cameraStore,
      storage,
      signer,
      addActivity,
      now,
      appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000',
      opsAlertEmail: config.opsAlertEmail,
      opsWebhookUrl: config.opsWebhookUrl,
      emailWebhookSecret: config.emailWebhookSecret,
      whatsappAppSecret: config.whatsappAppSecret,
      whatsappVerifyToken: config.whatsappVerifyToken,
      rateLimiter: limiter
    };
    app.use('/api/webhooks', createWebhookRouter(webhookDeps));
  }

  app.use(express.json({ limit: '64kb' }));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  /* ---------- Public ---------- */

  api.get('/health', handle(async (_req, res) => {
    const body: HealthResponse = {
      status: 'ok',
      demo: demo !== null && (await site.get()).switches.demo,
      accounts: store !== null,
      deviceIngestEnabled: store !== null && config.deviceToken !== null,
      cameraScreeningEnabled: store !== null && !!config.cameraStore,
      signingKey: { keyId: signer.keyId, ephemeral: signer.ephemeral },
      auth: auth
        ? { required: true, supabaseUrl: auth.supabaseUrl, publishableKey: auth.publishableKey }
        : { required: false },
      contact: await site.contact(config.contact)
    };
    res.json(body);
  }));

  // The website's words, prices and switches.
  api.get(
    '/site',
    handle(async (_req, res) => {
      res.json({ site: await site.get(), contact: await site.contact(config.contact) });
    })
  );

  api.get('/evidence/public-key', (_req, res) => {
    res.json({
      keyId: signer.keyId,
      algorithm: 'Ed25519',
      publicKeyPem: signer.publicKeyPem,
      ephemeral: signer.ephemeral
    });
  });

  // "Book a free plot check" on the website. Anyone can send one.
  api.post(
    '/plot-requests',
    rateLimitMiddleware(limiter, { prefix: 'plot-req', maxRequests: 15, windowMs: 15 * 60_000 }),
    handle(async (req, res) => {
      // Bots fill in every field, including this one, which people never see.
      if (readText(req.body, 'website', { max: 200 })) {
        res.status(201).json({ received: true });
        return;
      }
      const { switches, book } = await site.get();
      if (!switches.bookings) throw new HttpError(403, book.closedMessage);
      const request = readPlotRequest(req.body);
      try {
        await (store ?? practice ?? config.plotRequests).addPlotRequest({ ...request, source: 'website', userId: null });
      } catch (error) {
        console.error('[paridhi] Could not save a plot request', error);
        throw new HttpError(502, 'We could not save your request just now. Please try again in a few minutes.');
      }
      res.status(201).json({ received: true });
    })
  );

  /* ---------- Camera devices (device token) ---------- */

  api.post(
    '/properties/:id/incidents',
    rateLimitMiddleware(limiter, { prefix: 'legacy-inc', maxRequests: 60, windowMs: 60_000 }),
    handle(async (req, res) => {
      if (!store || !config.deviceToken) {
        throw new HttpError(503, 'Device ingest is disabled. It needs a database and PARIDHI_DEVICE_TOKEN.');
      }
      if (!safeEqual(bearerToken(req), config.deviceToken)) {
        throw new HttpError(401, 'Missing or invalid device token');
      }

      const type = readText(req.body, 'type', { required: true, max: 40 }) as IncidentType;
      if (!INCIDENT_TYPES.includes(type)) {
        throw new HttpError(400, `"type" must be one of ${INCIDENT_TYPES.join(', ')}`);
      }
      const description = readText(req.body, 'description', { required: true })!;
      const snapshotSha256 = readText(req.body, 'snapshotSha256', { max: 64 })?.toLowerCase();
      if (snapshotSha256 && !/^[0-9a-f]{64}$/.test(snapshotSha256)) {
        throw new HttpError(400, '"snapshotSha256" must be a 64-character hex SHA-256');
      }
      const capturedAt = readText(req.body, 'capturedAt', { max: 40 });
      if (capturedAt && Number.isNaN(Date.parse(capturedAt))) {
        throw new HttpError(400, '"capturedAt" must be an ISO 8601 timestamp');
      }
      if (capturedAt && Date.parse(capturedAt) > now().getTime() + CLOCK_SKEW_WARN_MS) {
        throw new HttpError(400, '"capturedAt" is in the future');
      }
      const idempotencyKey = readText(req.body, 'idempotencyKey', { max: 160 }) ?? null;
      const propertyId = String(req.params.id);

      // Deduplicate retries carrying an idempotencyKey by checking signed evidence payloads on file.
      if (idempotencyKey) {
        const existingProperty = await store.getProperty(propertyId, ALL);
        if (!existingProperty) throw notFound();
        const priorEvidence = await store.listEvidence(propertyId);
        const match = priorEvidence.find((rec) => {
          if (rec.kind !== 'CAMERA_INCIDENT') return false;
          try {
            return (JSON.parse(rec.payload) as { idempotencyKey?: string }).idempotencyKey === idempotencyKey;
          } catch {
            return false;
          }
        });
        if (match) {
          res.status(200).json({ duplicate: true, evidence: match, property: existingProperty });
          return;
        }
      }

      // Devices are not tied to a plot yet, so the shared token can report on any plot with a camera.
      const updated = await store.updateProperty(propertyId, ALL, (p, ctx) => {
        if (!p.camera) throw new HttpError(409, 'No camera is registered for this plot');
        const receivedAt = now().toISOString();
        const signed = signer.sign({
          kind: 'CAMERA_INCIDENT',
          propertyId: p.id,
          surveyNumber: p.surveyNumber,
          type,
          description,
          snapshotSha256: snapshotSha256 ?? null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          capturedAt: capturedAt ? new Date(capturedAt).toISOString() : null,
          receivedAt
        });
        const record: EvidenceRecord = {
          id: `EV-${crypto.randomUUID()}`,
          propertyId: p.id,
          kind: 'CAMERA_INCIDENT',
          receivedAt,
          ...signed
        };
        ctx.addEvidence(record);

        p.camera.changeDetected = true;
        p.camera.changeNotes = description;
        if (type === 'CAMERA_TAMPER') p.camera.tamperSwitchNormal = false;
        addActivity(p, {
          category: 'CAMERA',
          title: `Camera incident: ${type.replace(/_/g, ' ').toLowerCase()}`,
          description: `${description} Evidence ${record.id.slice(0, 11)}… recorded with SHA-256 ${record.sha256.slice(0, 12)}….`,
          severity: 'ALERT'
        });
        return record;
      });
      if (!updated) throw notFound();
      res.status(201).json({ evidence: updated.result, property: updated.property });
    })
  );

  /* ---------- Web Push VAPID public key (Track A8) ---------- */
  api.get('/push/vapid-public-key', (_req, res) => {
    const pub = process.env.VAPID_PUBLIC_KEY?.trim() || null;
    res.json({ configured: Boolean(pub && process.env.VAPID_PRIVATE_KEY?.trim()), publicKey: pub });
  });

  /* ---------- Public expiring dossier share links (Track F9) ---------- */
  api.get(
    '/shares/:token',
    rateLimitMiddleware(limiter, {
      prefix: 'public-share',
      maxRequests: 30,
      windowMs: 60_000
    }),
    handle(async (req, res) => {
      if (!store) throw new HttpError(404, 'Share link not found or expired');
      const token = String(req.params.token ?? '').trim();
      if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) throw new HttpError(404, 'Share link not found or expired');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const current = now();
      const share = await store.consumeShareLink(tokenHash, current.toISOString());
      if (!share) throw new HttpError(404, 'Share link not found, revoked, or expired');
      const property = await store.getProperty(share.propertyId, ALL);
      if (!property) throw new HttpError(404, 'Property not found');
      const evidence = await store.listEvidence(property.id);
      const evidenceMerkleRoot = merkleRoot(evidence.map((r) => r.sha256));
      const activeIncidents = config.cameraStore ? await config.cameraStore.listIncidentsForProperty(property.id) : [];
      const alerts = getPropertyAlerts(property, current, activeIncidents);
      const generatedAt = current.toISOString();
      const signed = signer.sign({
        kind: 'PROPERTY_DOSSIER',
        sharedReadOnly: true,
        shareLabel: share.label,
        generatedAt,
        status: getPropertyStatus(alerts),
        alerts,
        property: {
          id: property.id,
          name: property.name,
          surveyNumber: property.surveyNumber,
          areaAcres: property.areaAcres,
          location: property.location,
          revenue: property.revenue,
          legal: property.legal,
          inspection: {
            inspectorName: property.inspection.inspectorName,
            inspectorId: property.inspection.inspectorId,
            nextVisitDue: property.inspection.nextVisitDue,
            onDemandRequest: null,
            latestVisit: property.inspection.latestVisit
          }
        },
        evidence: evidence.map((r) => ({ id: r.id, sha256: r.sha256 })),
        evidenceMerkleRoot
      });
      const dossier: Dossier = {
        id: `SHR-${share.id}-${generatedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}`,
        generatedAt,
        evidenceCount: evidence.length,
        evidenceMerkleRoot,
        signingKeyEphemeral: signer.ephemeral,
        ...signed
      };
      res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
      res.json({
        share: { label: share.label, expiresAt: share.expiresAt, viewCount: share.viewCount },
        summary: {
          propertyName: property.name,
          surveyNumber: property.surveyNumber,
          village: property.location.village,
          district: property.location.district,
          state: property.location.state
        },
        dossier
      });
    })
  );

  /* ---------- The demo: sample plots, open to everyone ---------- */

  if (demo) {
    api.use('/demo', (_req, _res, next) => {
      site.get().then(({ switches }) => next(switches.demo ? undefined : new HttpError(404, 'The demo is closed at the moment.')), next);
    });
    api.use('/demo', createOwnerRouter({ store: demo, cameraStore: config.demoCameras, signer, now, addActivity, demo: true }));
    if (config.demoCameras) {
      api.use(
        '/demo',
        createOwnerCameraRouter(
          {
            store: demo,
            cameraStore: config.demoCameras,
            storage,
            signer,
            addActivity,
            now,
            appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000',
            rateLimiter: limiter
          },
          true
        )
      );
    }
  }

  /* ---------- Per-device camera API (/api/devices/*) ---------- */

  if (store && config.cameraStore) {
    const camDeps: CameraRouterDeps = {
      store,
      cameraStore: config.cameraStore,
      storage,
      signer,
      addActivity,
      now,
      appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000',
      opsAlertEmail: config.opsAlertEmail,
      opsWebhookUrl: config.opsWebhookUrl,
      whatsappAppSecret: config.whatsappAppSecret,
      whatsappVerifyToken: config.whatsappVerifyToken,
      rateLimiter: limiter
    };
    api.use('/devices', createDeviceRouter(camDeps));
  }

  /* ---------- The private admin panel ---------- */

  const adminStore = store ?? practice;
  const adminCameras = store ? config.cameraStore : config.demoCameras;
  if (config.admin && adminStore && adminCameras) {
    const appBaseUrl = config.appBaseUrl ?? 'http://localhost:4000';
    const shared = { store: adminStore, cameraStore: adminCameras, storage, signer, now, addActivity, appBaseUrl };
    const camDeps: CameraRouterDeps = { ...shared, opsAlertEmail: config.opsAlertEmail, opsWebhookUrl: config.opsWebhookUrl, rateLimiter: limiter };
    const links = config.cameraLinks ? new CameraLinks({ ...config.cameraLinks, cameraStore: adminCameras, storage }) : null;
    api.use(
      '/admin',
      createAdminRouter({
        admin: config.admin,
        mode: store ? 'live' : 'practice',
        store: adminStore,
        cameraStore: adminCameras,
        storage,
        site,
        links,
        now,
        addActivity,
        staffRoutes: [createStaffRouter(shared), createStaffCameraRouter(camDeps)],
        ownerRoutes: createOwnerRouter({ ...shared, demo: false, admin: true }),
        ownerCameraRoutes: createOwnerCameraRouter(camDeps, false)
      })
    );
    if (links && options.checkCameras) {
      const timer = setInterval(() => {
        links.checkAll(now).catch((error: unknown) => console.error('[paridhi] Camera checks failed', error instanceof Error ? error.message : error));
      }, CHECK_EVERY_MS);
      timer.unref();
    }
  } else {
    // The same answer as a panel nobody is signed in to, so nobody can tell whether there is one.
    api.use('/admin', (_req, _res, next) => next(new HttpError(404, 'Not found')));
  }

  /* ---------- Customer accounts ---------- */

  if (store && auth) {
    const accounts = express.Router();

    // Works out who is signed in. A missing or bad token is not an error yet: the staff routes
    // answer 404 to anyone who is not staff, and everything else answers 401.
    const identify: RequestHandler = (req, res, next) => {
      const token = bearerToken(req);
      if (!token) {
        next();
        return;
      }
      auth
        .verify(token)
        .then(
          async (user) => {
            const staff = await store.getStaffMember(user.id);
            res.locals.staff = staff;
            res.locals.viewer = { demo: false, userId: user.id, email: user.email, staffRole: staff?.role ?? null } satisfies Viewer;
          },
          () => {
            res.locals.authError = 'Your session has expired. Please sign in again.';
          }
        )
        .then(() => next(), next);
    };

    const requireStaff: RequestHandler = (_req, res, next) => {
      const viewer = res.locals.viewer as Viewer | undefined;
      // Hidden from everyone else: the same answer as a route that does not exist.
      next(viewer?.staffRole ? undefined : new HttpError(404, 'Not found'));
    };

    const requireSignIn: RequestHandler = (_req, res, next) => {
      next(res.locals.viewer ? undefined : new HttpError(401, (res.locals.authError as string | undefined) ?? 'Sign in required'));
    };

    accounts.use(identify);
    accounts.use(
      '/staff',
      requireStaff,
      createStaffRouter({
        store,
        cameraStore: config.cameraStore,
        storage,
        signer,
        now,
        addActivity,
        appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000'
      })
    );
    if (config.cameraStore) {
      const camDeps: CameraRouterDeps = {
        store,
        cameraStore: config.cameraStore,
        storage,
        signer,
        addActivity,
        now,
        appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000',
        opsAlertEmail: config.opsAlertEmail,
        opsWebhookUrl: config.opsWebhookUrl,
        emailWebhookSecret: config.emailWebhookSecret,
        whatsappAppSecret: config.whatsappAppSecret,
        whatsappVerifyToken: config.whatsappVerifyToken,
        rateLimiter: limiter
      };
      accounts.use('/staff', requireStaff, createStaffCameraRouter(camDeps));
    }
    accounts.use(requireSignIn);

    accounts.get('/me', (_req, res) => {
      res.json({ viewer: viewerOf(res) });
    });

    // A signed-in owner adds a plot. Staff survey it before it is monitored.
    accounts.get(
      '/me/plot-requests',
      handle(async (_req, res) => {
        res.json({ requests: await store.listPlotRequestsForUser(viewerOf(res).userId!) });
      })
    );

    accounts.post(
      '/me/plot-requests',
      handle(async (req, res) => {
        const viewer = viewerOf(res);
        const request = await store.addPlotRequest({
          ...readPlotRequest({ ...req.body, email: viewer.email ?? req.body?.email }),
          source: 'account',
          userId: viewer.userId
        });
        res.status(201).json({ request });
      })
    );

    accounts.use(createOwnerRouter({ store, cameraStore: config.cameraStore, storage, signer, now, addActivity, appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000', demo: false }));
    if (config.cameraStore) {
      accounts.use(
        createOwnerCameraRouter(
          {
            store,
            cameraStore: config.cameraStore,
            storage,
            signer,
            addActivity,
            now,
            appBaseUrl: config.appBaseUrl ?? 'http://localhost:4000',
            opsAlertEmail: config.opsAlertEmail,
            opsWebhookUrl: config.opsWebhookUrl,
            whatsappAppSecret: config.whatsappAppSecret,
            whatsappVerifyToken: config.whatsappVerifyToken,
            rateLimiter: limiter
          },
          false
        )
      );
    }
    api.use(accounts);
  } else {
    api.use('/staff', (_req, _res, next) => next(new HttpError(404, 'Not found')));
    api.use(['/me', '/properties'], (_req, _res, next) =>
      next(new HttpError(503, 'Customer accounts are not set up on this server yet.'))
    );
  }

  app.use('/api', api);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  if (options.staticDir) {
    const indexHtml = path.join(options.staticDir, 'index.html');
    app.use(express.static(options.staticDir));
    // A missing file is missing. Sending the page instead would hide that an open page is out of date.
    app.use('/assets', (_req, res) => {
      res.status(404).type('txt').send('Not found');
    });
    app.get('*', (req, res) => {
      if (/^\/(staff|app|share|preview)(\/|$)/.test(req.path)) res.set('X-Robots-Tag', 'noindex, nofollow');
      // The admin panel shows the website in a frame while it is being edited. Other sites still can't.
      if (req.path === '/preview') res.set('X-Frame-Options', 'SAMEORIGIN');
      res.sendFile(indexHtml);
    });
  }

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const bodyError = err as { type?: string };
    if (bodyError.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Request body is not valid JSON' });
      return;
    }
    if (bodyError.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request body is too large' });
      return;
    }
    console.error('[paridhi] Unhandled error', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
