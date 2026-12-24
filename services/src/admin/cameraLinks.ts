import crypto from 'node:crypto';
import type { CameraLink, CameraMethod } from '../../../shared/admin.js';
import type { CameraRecord } from '../../../shared/camera.js';
import { getLightingRegime } from '../../../shared/domain.js';
import { istDateString, type CameraStore } from '../cameraStore.js';
import type { Database } from '../db.js';
import { connectCamera, type CameraConnection, type CameraImage, type CameraTarget } from '../ipcamera/connect.js';
import { CameraError, type NetworkPolicy } from '../ipcamera/network.js';
import type { ObjectStorage } from '../storage.js';

/** Cameras reached by address are checked this often, so they count as offline only after a few misses. */
export const CHECK_EVERY_MS = 10 * 60_000;
export const LINKED_OFFLINE_AFTER_S = 35 * 60;
const KEEP_PICTURE_HOURS = 24 * 30;

export interface CameraAccess {
  username: string;
  password: string;
}

export interface LinkSettings {
  host: string;
  port: number | null;
  method: CameraMethod | null;
  path: string | null;
  tls: boolean;
}

/** Encrypts camera logins, so a copy of the database does not reveal them. */
export class LoginVault {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('PARIDHI_CAMERA_KEY must be 32 bytes in base64. Run "npm run admin:setup".');
  }

  /** Bound to the camera's id, so a sealed login cannot be moved to another camera. */
  seal(cameraId: string, login: CameraAccess): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(cameraId));
    const data = Buffer.concat([cipher.update(JSON.stringify(login), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  open(cameraId: string, sealed: string): CameraAccess {
    const raw = Buffer.from(sealed, 'base64');
    const decipher = crypto
      .createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(cameraId))
      .setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as CameraAccess;
  }
}

/* ---------- Storage ---------- */

export interface LinkRow extends Omit<CameraLink, 'hasLogin'> {
  loginSealed: string | null;
  /** False after a login problem: trying again by itself could lock the camera. */
  retry: boolean;
}

export interface LinkRows {
  list(): Promise<LinkRow[]>;
  get(cameraId: string): Promise<LinkRow | null>;
  /** Saves everything but the picture. */
  put(row: LinkRow): Promise<void>;
  remove(cameraId: string): Promise<boolean>;
  setPicture(cameraId: string, picture: CameraImage, at: string): Promise<void>;
  getPicture(cameraId: string): Promise<CameraImage | null>;
}

export class MemoryLinkRows implements LinkRows {
  private readonly rows = new Map<string, LinkRow>();
  private readonly pictures = new Map<string, CameraImage>();

  async list() {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  async get(cameraId: string) {
    const row = this.rows.get(cameraId);
    return row ? { ...row } : null;
  }

  async put(row: LinkRow) {
    this.rows.set(row.cameraId, { ...row, pictureAt: this.rows.get(row.cameraId)?.pictureAt ?? null });
  }

  async remove(cameraId: string) {
    this.pictures.delete(cameraId);
    return this.rows.delete(cameraId);
  }

  async setPicture(cameraId: string, picture: CameraImage, at: string) {
    const row = this.rows.get(cameraId);
    if (!row) return;
    row.pictureAt = at;
    this.pictures.set(cameraId, picture);
  }

  async getPicture(cameraId: string) {
    return this.pictures.get(cameraId) ?? null;
  }
}

interface DbRow {
  camera_id: string;
  host: string;
  port: number | null;
  method: CameraMethod | null;
  path: string | null;
  tls: boolean;
  login_sealed: string | null;
  status: CameraLink['status'];
  status_detail: string;
  retry: boolean;
  last_checked_at: Date | string | null;
  last_seen_at: Date | string | null;
  picture_at: Date | string | null;
}

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
const COLUMNS = 'camera_id, host, port, method, path, tls, login_sealed, status, status_detail, retry, last_checked_at, last_seen_at, picture_at';

const toRow = (row: DbRow): LinkRow => ({
  cameraId: row.camera_id,
  host: row.host,
  port: row.port,
  method: row.method,
  path: row.path,
  tls: row.tls,
  loginSealed: row.login_sealed,
  status: row.status,
  statusDetail: row.status_detail,
  retry: row.retry,
  lastCheckedAt: iso(row.last_checked_at),
  lastSeenAt: iso(row.last_seen_at),
  pictureAt: iso(row.picture_at)
});

export class PostgresLinkRows implements LinkRows {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async list() {
    const { rows } = await this.db.query<DbRow>(`select ${COLUMNS} from public.camera_links order by created_at, camera_id`);
    return rows.map(toRow);
  }

  async get(cameraId: string) {
    const { rows } = await this.db.query<DbRow>(`select ${COLUMNS} from public.camera_links where camera_id = $1`, [cameraId]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  async put(row: LinkRow) {
    await this.db.query(
      `insert into public.camera_links
         (camera_id, host, port, method, path, tls, login_sealed, status, status_detail, retry, last_checked_at, last_seen_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)
       on conflict (camera_id) do update set
         host = excluded.host, port = excluded.port, method = excluded.method, path = excluded.path, tls = excluded.tls,
         login_sealed = excluded.login_sealed, status = excluded.status, status_detail = excluded.status_detail,
         retry = excluded.retry, last_checked_at = excluded.last_checked_at, last_seen_at = excluded.last_seen_at`,
      [
        row.cameraId, row.host, row.port, row.method, row.path, row.tls, row.loginSealed,
        row.status, row.statusDetail.slice(0, 300), row.retry, row.lastCheckedAt, row.lastSeenAt
      ]
    );
  }

  async remove(cameraId: string) {
    const { rows } = await this.db.query('delete from public.camera_links where camera_id = $1 returning camera_id', [cameraId]);
    return rows.length > 0;
  }

  async setPicture(cameraId: string, picture: CameraImage, at: string) {
    await this.db.query('update public.camera_links set picture = $2, picture_type = $3, picture_at = $4::timestamptz where camera_id = $1', [
      cameraId,
      picture.data,
      picture.contentType,
      at
    ]);
  }

  async getPicture(cameraId: string) {
    const { rows } = await this.db.query<{ picture: Uint8Array | null; picture_type: CameraImage['contentType'] }>(
      'select picture, picture_type from public.camera_links where camera_id = $1',
      [cameraId]
    );
    return rows[0]?.picture ? { data: Buffer.from(rows[0].picture), contentType: rows[0].picture_type } : null;
  }
}

/* ---------- Connecting ---------- */

export interface CameraLinksDeps {
  rows: LinkRows;
  vault: LoginVault;
  cameraStore: CameraStore;
  storage: ObjectStorage;
  /** What the server itself may connect to. */
  policy: NetworkPolicy;
  ffmpeg: string | null;
}

/** The link as the panel sees it: whether a login is saved, never the login itself. */
const toLink = ({ loginSealed, retry: _retry, ...row }: LinkRow): CameraLink => ({ ...row, hasLogin: loginSealed !== null });

/** Cameras the server fetches pictures from, by their IP address. */
export class CameraLinks {
  private readonly deps: CameraLinksDeps;

  constructor(deps: CameraLinksDeps) {
    this.deps = deps;
  }

  async list(): Promise<CameraLink[]> {
    return (await this.deps.rows.list()).map(toLink);
  }

  async get(cameraId: string): Promise<CameraLink | null> {
    const row = await this.deps.rows.get(cameraId);
    return row ? toLink(row) : null;
  }

  /** `login`: undefined keeps the saved one, null removes it. */
  async save(cameraId: string, settings: LinkSettings, login: CameraAccess | null | undefined): Promise<CameraLink> {
    const current = await this.deps.rows.get(cameraId);
    await this.deps.rows.put({
      cameraId,
      ...settings,
      loginSealed: login === undefined ? (current?.loginSealed ?? null) : login && this.deps.vault.seal(cameraId, login),
      status: 'untested',
      statusDetail: '',
      retry: true,
      lastCheckedAt: null,
      lastSeenAt: current?.lastSeenAt ?? null,
      pictureAt: null
    });
    const camera = await this.deps.cameraStore.getCamera(cameraId);
    if (camera && camera.offlineThresholdS < LINKED_OFFLINE_AFTER_S) {
      await this.deps.cameraStore.updateCamera(cameraId, { offlineThresholdS: LINKED_OFFLINE_AFTER_S });
    }
    return (await this.get(cameraId))!;
  }

  remove = (cameraId: string) => this.deps.rows.remove(cameraId);
  picture = (cameraId: string) => this.deps.rows.getPicture(cameraId);

  /** Connects to the camera now and records the outcome, good or bad. */
  async check(cameraId: string, now: Date): Promise<CameraLink | null> {
    const row = await this.deps.rows.get(cameraId);
    if (!row) return null;
    const at = now.toISOString();
    let found: CameraConnection | null = null;
    let problem = '';
    let retry = true;
    try {
      const access = row.loginSealed ? this.deps.vault.open(cameraId, row.loginSealed) : null;
      const target: CameraTarget = { ...row, username: access?.username ?? null, password: access?.password ?? null };
      found = await connectCamera(target, { policy: this.deps.policy, ffmpeg: this.deps.ffmpeg });
    } catch (error) {
      if (error instanceof CameraError) {
        problem = error.message;
        retry = !error.code.startsWith('login-');
      } else {
        console.error('[paridhi] Camera check failed', error instanceof Error ? error.message : 'unknown error');
        problem = 'The check failed. If the server’s camera key was changed, enter the camera’s login again.';
        retry = false;
      }
    }

    // It may have been edited or removed while the camera was answering.
    const latest = await this.deps.rows.get(cameraId);
    if (!latest || latest.host !== row.host || latest.loginSealed !== row.loginSealed) return latest && toLink(latest);
    await this.deps.rows.put(
      found
        ? {
            ...latest,
            // What worked is remembered, so the next check goes straight to it.
            port: found.port,
            method: found.method,
            path: found.path,
            tls: found.tls,
            status: 'connected',
            statusDetail: found.image ? 'Connected. Picture received.' : 'Connected to the video. Taking pictures from video needs ffmpeg on the server.',
            retry: true,
            lastCheckedAt: at,
            lastSeenAt: at
          }
        : { ...latest, status: 'failed', statusDetail: problem, retry, lastCheckedAt: at }
    );
    if (found) {
      if (found.image) await this.deps.rows.setPicture(cameraId, found.image, at);
      await this.report(cameraId, found.image, now);
    }
    return this.get(cameraId);
  }

  /** Checks every camera that has worked or could work without someone changing its settings. */
  async checkAll(now: () => Date): Promise<void> {
    for (const row of await this.deps.rows.list()) {
      if (row.status !== 'untested' && row.retry) await this.check(row.cameraId, now());
    }
  }

  /** Tells the camera platform the camera is up and hands it the picture, as if the camera had sent it. */
  private async report(cameraId: string, image: CameraImage | null, now: Date): Promise<void> {
    const { cameraStore, storage } = this.deps;
    const camera = await cameraStore.getCamera(cameraId);
    if (!camera || camera.status === 'decommissioned') return;
    const at = now.toISOString();
    await cameraStore.updateCamera(cameraId, {
      status: camera.status === 'provisioning' ? 'active' : camera.status,
      onlineState: 'online',
      lastHeartbeatAt: at,
      ...(camera.onlineState === 'online' ? {} : { lastOnlineTransitionAt: at })
    });
    // Without real picture storage there is nowhere the owner's dashboard could load it from.
    if (image && storage.kind === 's3' && camera.status !== 'paused') await this.file(camera, image, now);
  }

  private async file(camera: CameraRecord, image: CameraImage, now: Date): Promise<void> {
    const { cameraStore, storage } = this.deps;
    const at = now.toISOString();
    const id = `frm-${crypto.randomUUID().slice(0, 16)}`;
    const storageKey = `keyframes/${camera.propertyId}/${camera.id}/${at.slice(0, 10).replace(/-/g, '/')}/${id}.${image.contentType === 'image/png' ? 'png' : 'jpg'}`;
    const { sha256 } = await storage.put(storageKey, image.data, image.contentType);
    const zones = await cameraStore.listActiveZones(camera.id);
    const { frame } = await cameraStore.createFrame({
      id,
      cameraId: camera.id,
      propertyId: camera.propertyId,
      idempotencyKey: `link:${id}`,
      tier: 'keyframe',
      storageBucket: storage.bucket,
      storageKey,
      contentType: image.contentType,
      width: null,
      height: null,
      sizeBytes: image.data.length,
      sha256Raw: sha256,
      privacyMaskVersion: zones.reduce((max, zone) => Math.max(max, zone.version), 1),
      lightingRegime: getLightingRegime(camera.lat, camera.lng, now),
      deviceCapturedAt: null,
      serverReceivedAt: at,
      clockSkewMs: null,
      backfilled: false,
      isAuthorizedWindow: Boolean(await cameraStore.getActiveAuthorizedWindow(camera.propertyId, at)),
      retentionLock: false,
      expiresAt: new Date(now.getTime() + KEEP_PICTURE_HOURS * 3_600_000).toISOString()
    });
    await cameraStore.updateCamera(camera.id, { lastFrameAt: at });
    await cameraStore.incrementDailyUsage(camera.id, istDateString(now), { bytesIngested: image.data.length });
    await cameraStore.enqueueScreeningJob({ frameId: frame.id, cameraId: camera.id, propertyId: camera.propertyId, jobType: 'screen_probe', priority: 50 });
  }
}
