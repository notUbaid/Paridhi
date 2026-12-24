/**
 * Repository interface and dual implementations (MemoryCameraStore + PostgresCameraStore)
 * for cameras, per-device credentials, ROI/DPDP privacy zones, baselines, heartbeats, frames,
 * SKIP LOCKED screening jobs, screening runs, deduplicated incidents, authorized windows,
 * notification preferences, transactional outbox, and daily usage rollups.
 */
import crypto from 'node:crypto';
import type {
  AuthorizedWindow,
  CameraBaseline,
  CameraConfig,
  CameraCredentialMeta,
  CameraDailyUsage,
  CameraFrame,
  CameraHeartbeat,
  CameraIncident,
  CameraOnlineState,
  CameraRecord,
  CameraStatus,
  CameraVendorAdapter,
  CameraZone,
  CredentialKind,
  CredentialStatus,
  DetectionBox,
  IncidentEvent,
  IncidentFrameRef,
  IncidentSeverity,
  IncidentStatus,
  IncidentType,
  LightingRegime,
  NotificationChannel,
  NotificationPreference,
  NormalizedPoint,
  OutboxEntry,
  OutboxStatus,
  SamplingProfile,
  ScreeningDecision,
  ScreeningHealthSummary,
  ScreeningRun,
  ZoneType
} from '../../shared/camera.js';
import { OPEN_INCIDENT_STATUSES } from '../../shared/camera.js';
import { getLightingRegime, istDayNumber } from '../../shared/domain.js';
import type { EvidenceRecord } from '../../shared/types.js';
import type { Database, Queryable } from './db.js';
import { DEFAULT_ROTATION_GRACE_MS } from './deviceAuth.js';
import type { Scope } from './store.js';

export interface NewCameraInput {
  id: string;
  propertyId: string;
  vendorAdapter: CameraVendorAdapter;
  deviceModel: string;
  firmwareVersion?: string;
  carrier?: string;
  poleHeightMeters?: number;
  lat: number;
  lng: number;
  headingDeg?: number | null;
  samplingProfile?: SamplingProfile;
  heartbeatIntervalS?: number;
  offlineThresholdS?: number;
  dailyVlmBudget?: number;
  hourlyVlmLimit?: number;
  dailyByteBudget?: number;
  config?: CameraConfig;
}

export interface CredentialRecord extends CameraCredentialMeta {
  secretHash: string;
}

export interface NewZoneInput {
  name: string;
  zoneType: ZoneType;
  polygon: NormalizedPoint[];
  minAreaPct: number;
  ssimDeltaThreshold: number;
}

export interface NewFrameInput {
  id: string;
  cameraId: string;
  propertyId: string;
  idempotencyKey: string;
  tier: CameraFrame['tier'];
  storageBucket: string;
  storageKey: string;
  contentType: CameraFrame['contentType'];
  width: number | null;
  height: number | null;
  sizeBytes: number;
  sha256Raw: string;
  sha256Masked?: string | null;
  privacyMaskVersion: number;
  lightingRegime: LightingRegime | null;
  deviceCapturedAt: string | null;
  serverReceivedAt: string;
  clockSkewMs: number | null;
  backfilled: boolean;
  isAuthorizedWindow: boolean;
  retentionLock: boolean;
  expiresAt: string | null;
  burstGroupId?: string | null;
}

export interface NewIncidentInput {
  id: string;
  propertyId: string;
  cameraId: string;
  incidentType: IncidentType;
  severity: IncidentSeverity;
  status: IncidentStatus;
  title: string;
  summary: string;
  confidence: number | null;
  firstFrameId: string | null;
  latestFrameId: string | null;
  baselineId?: string | null;
  zoneId?: string | null;
  dedupeBucket: string;
  slaDueAt?: string | null;
}

export interface NewOutboxInput {
  incidentId: string | null;
  propertyId: string;
  recipientUserId: string | null;
  recipientAddress: string;
  channel: NotificationChannel;
  templateKey: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  priority: number;
  nextAttemptAt?: string;
}

export interface CameraStore {
  createCamera(input: NewCameraInput): Promise<CameraRecord>;
  getCamera(cameraId: string): Promise<CameraRecord | undefined>;
  listCamerasForProperty(propertyId: string): Promise<CameraRecord[]>;
  listAllCameras(): Promise<CameraRecord[]>;
  updateCamera(cameraId: string, patch: Partial<Pick<
    CameraRecord,
    | 'status'
    | 'deviceModel'
    | 'carrier'
    | 'poleHeightMeters'
    | 'headingDeg'
    | 'samplingProfile'
    | 'onlineState'
    | 'batteryPct'
    | 'solarCharging'
    | 'signalDbm'
    | 'tempC'
    | 'tamperSwitchNormal'
    | 'lensObscured'
    | 'cameraShifted'
    | 'heartbeatIntervalS'
    | 'offlineThresholdS'
    | 'lastHeartbeatAt'
    | 'lastFrameAt'
    | 'lastMotionAt'
    | 'lastOnlineTransitionAt'
    | 'dailyVlmBudget'
    | 'hourlyVlmLimit'
    | 'dailyByteBudget'
    | 'firmwareVersion'
    | 'config'
  >>): Promise<CameraRecord | undefined>;

  addCredential(cred: {
    id: string;
    cameraId: string;
    kind: CredentialKind;
    keyIdentifier: string;
    secretHash: string;
    createdBy: string | null;
  }): Promise<CameraCredentialMeta>;
  findCredentialByKeyIdentifier(keyIdentifier: string): Promise<CredentialRecord | undefined>;
  listCredentials(cameraId: string): Promise<CameraCredentialMeta[]>;
  rotateCredentials(cameraId: string, next: {
    id: string;
    cameraId: string;
    kind: CredentialKind;
    keyIdentifier: string;
    secretHash: string;
    createdBy: string | null;
  }, now: Date): Promise<CameraCredentialMeta>;
  revokeCredential(cameraId: string, credId: string, now: Date): Promise<boolean>;
  touchCredential(credId: string, now: Date): Promise<void>;

  replaceZones(cameraId: string, zones: NewZoneInput[], updatedBy: string | null): Promise<CameraZone[]>;
  listActiveZones(cameraId: string): Promise<CameraZone[]>;

  setActiveBaseline(input: {
    id: string;
    cameraId: string;
    lightingRegime: LightingRegime;
    frameId: string | null;
    storageKey: string;
    sha256Masked: string;
    approvedSource: CameraBaseline['approvedSource'];
    approvedBy: string | null;
  }): Promise<CameraBaseline>;
  listBaselines(cameraId: string): Promise<CameraBaseline[]>;
  getActiveBaseline(cameraId: string, regime: LightingRegime): Promise<CameraBaseline | undefined>;

  recordHeartbeat(hb: CameraHeartbeat): Promise<void>;
  listRecentHeartbeats(cameraId: string, limit?: number): Promise<CameraHeartbeat[]>;
  pruneHeartbeatsBefore(cutoffIso: string): Promise<number>;

  createFrame(input: NewFrameInput): Promise<{ frame: CameraFrame; duplicate: boolean }>;
  getFrame(frameId: string): Promise<CameraFrame | undefined>;
  getFrameByIdempotencyKey(key: string): Promise<CameraFrame | undefined>;
  listLatestFrames(cameraId: string, limit?: number): Promise<CameraFrame[]>;
  lockFrames(frameIds: string[]): Promise<void>;
  listExpiredUnlockedFrames(nowIso: string, limit?: number): Promise<CameraFrame[]>;
  markFrameStorageDeleted(frameId: string, deletedAtIso: string): Promise<void>;
  isFrameReferenced(frameId: string): Promise<boolean>;

  enqueueScreeningJob(input: {
    frameId: string;
    cameraId: string;
    propertyId: string;
    jobType: 'screen_probe' | 'screen_burst' | 'deep_vlm' | 'shadow_audit';
    priority: number;
  }): Promise<number>;
  retryDlqScreeningJob(jobId: number): Promise<boolean>;

  recordScreeningRun(run: ScreeningRun): Promise<void>;
  listScreeningRunsForFrame(frameId: string): Promise<ScreeningRun[]>;

  upsertOrOpenIncident(input: NewIncidentInput, event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>): Promise<{
    incident: CameraIncident;
    created: boolean;
  }>;
  getIncident(incidentId: string): Promise<CameraIncident | undefined>;
  listIncidentsForProperty(propertyId: string, options?: { status?: IncidentStatus; limit?: number }): Promise<CameraIncident[]>;
  listTriageQueue(options?: { statuses?: IncidentStatus[]; limit?: number }): Promise<CameraIncident[]>;
  attachIncidentFrame(incidentId: string, frameId: string, role: IncidentFrameRef['role'], boxes?: DetectionBox[] | null): Promise<void>;
  listIncidentFrames(incidentId: string): Promise<{ frameId: string; role: IncidentFrameRef['role']; boxes: DetectionBox[] | null; frame: CameraFrame }[]>;
  transitionIncident(
    incidentId: string,
    patch: Partial<Pick<
      CameraIncident,
      | 'status'
      | 'severity'
      | 'summary'
      | 'evidenceRecordId'
      | 'reviewVerdict'
      | 'falsePositiveReason'
      | 'reviewedBy'
      | 'reviewedAt'
      | 'acknowledgedBy'
      | 'acknowledgedAt'
      | 'ownerResponse'
      | 'ownerRespondedAt'
      | 'resolvedAt'
      | 'resolutionNote'
    >>,
    event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>
  ): Promise<CameraIncident | undefined>;
  listIncidentEvents(incidentId: string): Promise<IncidentEvent[]>;

  addAuthorizedWindow(window: Omit<AuthorizedWindow, 'createdAt'>): Promise<AuthorizedWindow>;
  getActiveAuthorizedWindow(propertyId: string, atIso: string): Promise<AuthorizedWindow | undefined>;

  getNotificationPreference(userId: string, propertyId: string): Promise<NotificationPreference | undefined>;
  upsertNotificationPreference(pref: Omit<NotificationPreference, 'updatedAt'>): Promise<NotificationPreference>;

  enqueueOutbox(input: NewOutboxInput): Promise<OutboxEntry | null>;
  claimOutboxBatch(limit: number, nowIso: string): Promise<OutboxEntry[]>;
  /** The latest messages, newest first (admin panel). */
  listOutbox(limit: number): Promise<OutboxEntry[]>;
  /** Stops a message that has not gone out yet. */
  cancelOutbox(id: number): Promise<boolean>;
  updateOutbox(id: number, patch: Partial<Pick<
    OutboxEntry,
    'status' | 'providerMessageId' | 'attempt' | 'nextAttemptAt' | 'lastError' | 'sentAt' | 'deliveredAt'
  >>): Promise<void>;
  countRecentOwnerAlerts(propertyId: string, sinceIso: string): Promise<number>;
  retryDlqOutbox(outboxId: number): Promise<boolean>;

  getDailyUsage(cameraId: string, dayIst: string): Promise<CameraDailyUsage>;
  incrementDailyUsage(cameraId: string, dayIst: string, deltas: Partial<Omit<CameraDailyUsage, 'cameraId' | 'dayIst'>>): Promise<void>;
  getScreeningHealth(now: Date): Promise<ScreeningHealthSummary>;

  recordEvidence(record: EvidenceRecord & { incidentId?: string | null; prevSha256?: string | null; mediaSha256?: string | null }): Promise<void>;
  getLatestEvidenceSha256(propertyId: string): Promise<string | null>;

  // Persistent WhatsApp OTP store (multi-replica / serverless safe).
  saveWhatsappOtp(otp: { userId: string; propertyId: string; phoneE164: string; codeHash: string; expiresAtIso: string }): Promise<void>;
  getWhatsappOtp(userId: string, propertyId: string): Promise<{ phoneE164: string; codeHash: string; attempts: number; expiresAtIso: string } | undefined>;
  incrementWhatsappOtpAttempt(userId: string, propertyId: string): Promise<number>;
  deleteWhatsappOtp(userId: string, propertyId: string): Promise<void>;
  pruneExpiredOtps(nowIso: string): Promise<number>;

  // Email bounce/complaint suppression list.
  suppressEmail(email: string, reason: 'bounced' | 'complained' | 'manual', providerEventId?: string | null): Promise<void>;
  isEmailSuppressed(email: string): Promise<boolean>;

  // Web Push VAPID subscription registry (Track A8).
  upsertPushSubscription(sub: { id: string; userId: string; endpoint: string; p256dh: string; authSecret: string }): Promise<void>;
  listPushSubscriptions(userId: string): Promise<{ id: string; userId: string; endpoint: string; p256dh: string; authSecret: string; createdAt: string }[]>;
  deletePushSubscription(endpoint: string, userId?: string): Promise<boolean>;

  // Shared rate-limiter cleanup + batched fleet/staff summaries.
  pruneRateLimitBuckets(cutoffIso: string): Promise<number>;
  countActiveIncidentsByProperty(propertyIds?: string[]): Promise<Record<string, number>>;
  listFleetSnapshot(includeCredentials: boolean): Promise<{
    camera: CameraRecord;
    credentials: CameraCredentialMeta[];
    zones: CameraZone[];
    latestFrame: CameraFrame | null;
    baseline: CameraBaseline | null;
  }[]>;
  resetDemoProperty?(propertyId: string): Promise<void>;
}

/** Formats current UTC instant into `YYYY-MM-DD` in India Standard Time. */
export function istDateString(at: Date): string {
  const istMs = istDayNumber(at) * 86_400_000;
  return new Date(istMs).toISOString().slice(0, 10);
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };

function emptyUsage(cameraId: string, dayIst: string): CameraDailyUsage {
  return {
    cameraId,
    dayIst,
    probesCount: 0,
    burstsCount: 0,
    bytesIngested: 0,
    stage1Hits: 0,
    stage2Hits: 0,
    vlmCalls: 0,
    vlmInputTokens: 0,
    vlmOutputTokens: 0,
    vlmCostUsd: 0,
    incidentsOpened: 0,
    falsePositives: 0,
    heartbeatsReceived: 0,
    heartbeatsExpected: 0
  };
}

/** Helper to check if a camera belongs to a scoped property set. */
export function canAccessScope(scope: Scope, ownerId: string, inspectorId: string | null, advocateId: string | null): boolean {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'owner') return scope.userId === ownerId;
  if (scope.kind === 'inspector') return scope.userId === inspectorId;
  return scope.userId === advocateId;
}

/* ---------------------------------------------------------------------------------------- */
/* In-memory implementation (demo & unit tests)                                             */
/* ---------------------------------------------------------------------------------------- */

export class MemoryCameraStore implements CameraStore {
  private cameras = new Map<string, CameraRecord>();
  private credentials = new Map<string, CredentialRecord>();
  private zones = new Map<string, CameraZone[]>();
  private baselines = new Map<string, CameraBaseline[]>();
  private heartbeats = new Map<string, CameraHeartbeat[]>();
  private frames = new Map<string, CameraFrame>();
  private frameByIdemp = new Map<string, string>();
  private jobs: { id: number; frameId: string; cameraId: string; propertyId: string; jobType: string; priority: number; status: string; attempt: number; lastError: string | null; createdAt: string; updatedAt: string }[] = [];
  private nextJobId = 1;
  private screeningRuns = new Map<string, ScreeningRun[]>();
  private incidents = new Map<string, CameraIncident>();
  private incidentFrames = new Map<string, { frameId: string; role: IncidentFrameRef['role']; boxes: DetectionBox[] | null }[]>();
  private incidentEvents = new Map<string, IncidentEvent[]>();
  private nextEventId = 1;
  private windows: AuthorizedWindow[] = [];
  private prefs = new Map<string, NotificationPreference>();
  private outbox = new Map<number, OutboxEntry>();
  private outboxByDedupe = new Map<string, number>();
  private nextOutboxId = 1;
  private usage = new Map<string, CameraDailyUsage>();
  private evidenceLatest = new Map<string, string>();
  private whatsappOtps = new Map<string, { phoneE164: string; codeHash: string; attempts: number; expiresAtIso: string }>();
  private suppressedEmails = new Set<string>();
  private pushSubs = new Map<string, { id: string; userId: string; endpoint: string; p256dh: string; authSecret: string; createdAt: string }>();

  async createCamera(input: NewCameraInput): Promise<CameraRecord> {
    if (this.cameras.has(input.id)) throw new Error(`Camera ${input.id} already exists`);
    const now = new Date().toISOString();
    const record: CameraRecord = {
      id: input.id,
      propertyId: input.propertyId,
      status: 'provisioning',
      vendorAdapter: input.vendorAdapter,
      deviceModel: input.deviceModel,
      firmwareVersion: input.firmwareVersion ?? '',
      carrier: input.carrier ?? '',
      poleHeightMeters: input.poleHeightMeters ?? 4.5,
      lat: input.lat,
      lng: input.lng,
      headingDeg: input.headingDeg ?? null,
      samplingProfile: input.samplingProfile ?? 'solar_adaptive',
      onlineState: 'offline',
      batteryPct: null,
      solarCharging: false,
      signalDbm: null,
      tempC: null,
      tamperSwitchNormal: true,
      lensObscured: false,
      cameraShifted: false,
      heartbeatIntervalS: input.heartbeatIntervalS ?? 60,
      offlineThresholdS: input.offlineThresholdS ?? 120,
      lastHeartbeatAt: null,
      lastFrameAt: null,
      lastMotionAt: null,
      lastOnlineTransitionAt: null,
      dailyVlmBudget: input.dailyVlmBudget ?? 40,
      hourlyVlmLimit: input.hourlyVlmLimit ?? 15,
      dailyByteBudget: input.dailyByteBudget ?? 209_715_200,
      config: input.config ?? {},
      createdAt: now,
      updatedAt: now
    };
    this.cameras.set(record.id, record);
    return structuredClone(record);
  }

  async getCamera(cameraId: string) {
    const cam = this.cameras.get(cameraId);
    return cam ? structuredClone(cam) : undefined;
  }

  async listCamerasForProperty(propertyId: string) {
    return [...this.cameras.values()].filter((c) => c.propertyId === propertyId).map((c) => structuredClone(c));
  }

  async listAllCameras() {
    return [...this.cameras.values()].map((c) => structuredClone(c));
  }

  async updateCamera(cameraId: string, patch: Parameters<CameraStore['updateCamera']>[1]) {
    const existing = this.cameras.get(cameraId);
    if (!existing) return undefined;
    const updated: CameraRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.cameras.set(cameraId, updated);
    return structuredClone(updated);
  }

  async addCredential(cred: Parameters<CameraStore['addCredential']>[0]): Promise<CameraCredentialMeta> {
    const record: CredentialRecord = {
      id: cred.id,
      cameraId: cred.cameraId,
      kind: cred.kind,
      keyIdentifier: cred.keyIdentifier,
      secretHash: cred.secretHash,
      status: 'active',
      expiresAt: null,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: new Date().toISOString()
    };
    this.credentials.set(record.id, record);
    const { secretHash: _secretHash, ...meta } = record;
    return meta;
  }

  async findCredentialByKeyIdentifier(keyIdentifier: string) {
    for (const c of this.credentials.values()) {
      if (c.keyIdentifier === keyIdentifier) return { ...c };
    }
    return undefined;
  }

  async listCredentials(cameraId: string): Promise<CameraCredentialMeta[]> {
    return [...this.credentials.values()]
      .filter((c) => c.cameraId === cameraId)
      .map(({ secretHash: _s, ...meta }) => meta);
  }

  async rotateCredentials(cameraId: string, next: Parameters<CameraStore['rotateCredentials']>[1], now: Date) {
    const graceUntil = new Date(now.getTime() + DEFAULT_ROTATION_GRACE_MS).toISOString();
    for (const [id, c] of this.credentials.entries()) {
      if (c.cameraId === cameraId && c.status === 'active') {
        this.credentials.set(id, { ...c, status: 'grace', expiresAt: graceUntil });
      }
    }
    return this.addCredential(next);
  }

  async revokeCredential(cameraId: string, credId: string, now: Date) {
    const existing = this.credentials.get(credId);
    if (!existing || existing.cameraId !== cameraId) return false;
    this.credentials.set(credId, { ...existing, status: 'revoked', revokedAt: now.toISOString() });
    return true;
  }

  async touchCredential(credId: string, now: Date) {
    const existing = this.credentials.get(credId);
    if (existing) this.credentials.set(credId, { ...existing, lastUsedAt: now.toISOString() });
  }

  async replaceZones(cameraId: string, zones: NewZoneInput[], _updatedBy: string | null) {
    const prev = this.zones.get(cameraId) ?? [];
    const nextVersion = (prev.reduce((max, z) => Math.max(max, z.version), 0) || 0) + 1;
    const now = new Date().toISOString();
    const created: CameraZone[] = zones.map((z) => ({
      id: `zone-${crypto.randomUUID().slice(0, 12)}`,
      cameraId,
      version: nextVersion,
      name: z.name,
      zoneType: z.zoneType,
      polygon: z.polygon,
      minAreaPct: z.minAreaPct,
      ssimDeltaThreshold: z.ssimDeltaThreshold,
      active: true,
      createdAt: now
    }));
    this.zones.set(cameraId, created);
    return structuredClone(created);
  }

  async listActiveZones(cameraId: string) {
    return (this.zones.get(cameraId) ?? []).filter((z) => z.active).map((z) => structuredClone(z));
  }

  async setActiveBaseline(input: Parameters<CameraStore['setActiveBaseline']>[0]): Promise<CameraBaseline> {
    const list = this.baselines.get(input.cameraId) ?? [];
    for (const b of list) {
      if (b.lightingRegime === input.lightingRegime && b.isActive) b.isActive = false;
    }
    const created: CameraBaseline = {
      id: input.id,
      cameraId: input.cameraId,
      lightingRegime: input.lightingRegime,
      frameId: input.frameId,
      storageKey: input.storageKey,
      sha256Masked: input.sha256Masked,
      isActive: true,
      approvedSource: input.approvedSource,
      createdAt: new Date().toISOString()
    };
    list.unshift(created);
    this.baselines.set(input.cameraId, list);
    return { ...created };
  }

  async listBaselines(cameraId: string) {
    return (this.baselines.get(cameraId) ?? []).map((b) => ({ ...b }));
  }

  async getActiveBaseline(cameraId: string, regime: LightingRegime) {
    return (this.baselines.get(cameraId) ?? []).find((b) => b.lightingRegime === regime && b.isActive);
  }

  async recordHeartbeat(hb: CameraHeartbeat) {
    const list = this.heartbeats.get(hb.cameraId) ?? [];
    list.unshift({ ...hb });
    this.heartbeats.set(hb.cameraId, list.slice(0, 200));
  }

  async listRecentHeartbeats(cameraId: string, limit = 24) {
    return (this.heartbeats.get(cameraId) ?? []).slice(0, limit).map((h) => ({ ...h }));
  }

  async pruneHeartbeatsBefore(cutoffIso: string) {
    const cutoff = Date.parse(cutoffIso);
    let removed = 0;
    for (const [camId, list] of this.heartbeats.entries()) {
      const kept = list.filter((h) => Date.parse(h.serverReceivedAt) >= cutoff);
      removed += list.length - kept.length;
      this.heartbeats.set(camId, kept);
    }
    return removed;
  }

  async createFrame(input: NewFrameInput) {
    const existingId = this.frameByIdemp.get(input.idempotencyKey);
    if (existingId) {
      return { frame: structuredClone(this.frames.get(existingId)!), duplicate: true };
    }
    const frame: CameraFrame = {
      id: input.id,
      cameraId: input.cameraId,
      propertyId: input.propertyId,
      idempotencyKey: input.idempotencyKey,
      tier: input.tier,
      storageBucket: input.storageBucket,
      storageKey: input.storageKey,
      contentType: input.contentType,
      width: input.width,
      height: input.height,
      sizeBytes: input.sizeBytes,
      sha256Raw: input.sha256Raw,
      sha256Masked: input.sha256Masked ?? null,
      privacyMaskVersion: input.privacyMaskVersion,
      lightingRegime: input.lightingRegime,
      deviceCapturedAt: input.deviceCapturedAt,
      serverReceivedAt: input.serverReceivedAt,
      clockSkewMs: input.clockSkewMs,
      backfilled: input.backfilled,
      isAuthorizedWindow: input.isAuthorizedWindow,
      retentionLock: input.retentionLock,
      expiresAt: input.retentionLock ? null : input.expiresAt,
      deletedFromStorageAt: null,
      burstGroupId: input.burstGroupId ?? null
    };
    this.frames.set(frame.id, frame);
    this.frameByIdemp.set(frame.idempotencyKey, frame.id);
    return { frame: structuredClone(frame), duplicate: false };
  }

  async getFrame(frameId: string) {
    const f = this.frames.get(frameId);
    return f ? structuredClone(f) : undefined;
  }

  async getFrameByIdempotencyKey(key: string) {
    const id = this.frameByIdemp.get(key);
    return id ? structuredClone(this.frames.get(id)!) : undefined;
  }

  async listLatestFrames(cameraId: string, limit = 10) {
    return [...this.frames.values()]
      .filter((f) => f.cameraId === cameraId)
      .sort((a, b) => Date.parse(b.serverReceivedAt) - Date.parse(a.serverReceivedAt))
      .slice(0, limit)
      .map((f) => structuredClone(f));
  }

  async lockFrames(frameIds: string[]) {
    for (const id of frameIds) {
      const f = this.frames.get(id);
      if (f) {
        f.retentionLock = true;
        f.expiresAt = null;
      }
    }
  }

  async listExpiredUnlockedFrames(nowIso: string, limit = 100) {
    const nowMs = Date.parse(nowIso);
    return [...this.frames.values()]
      .filter((f) => !f.retentionLock && !f.deletedFromStorageAt && f.expiresAt !== null && Date.parse(f.expiresAt) < nowMs)
      .slice(0, limit)
      .map((f) => structuredClone(f));
  }

  async markFrameStorageDeleted(frameId: string, deletedAtIso: string) {
    const f = this.frames.get(frameId);
    if (f) f.deletedFromStorageAt = deletedAtIso;
  }

  async isFrameReferenced(frameId: string) {
    for (const refs of this.incidentFrames.values()) {
      if (refs.some((r) => r.frameId === frameId)) return true;
    }
    for (const list of this.baselines.values()) {
      if (list.some((b) => b.frameId === frameId)) return true;
    }
    return false;
  }

  async enqueueScreeningJob(input: Parameters<CameraStore['enqueueScreeningJob']>[0]) {
    const id = this.nextJobId++;
    const now = new Date().toISOString();
    this.jobs.push({ id, ...input, status: 'pending', attempt: 0, lastError: null, createdAt: now, updatedAt: now });
    return id;
  }

  async retryDlqScreeningJob(jobId: number) {
    const job = this.jobs.find((j) => j.id === jobId && j.status === 'dlq');
    if (!job) return false;
    job.status = 'pending';
    job.attempt = 0;
    job.lastError = null;
    job.updatedAt = new Date().toISOString();
    return true;
  }

  async recordScreeningRun(run: ScreeningRun) {
    const list = this.screeningRuns.get(run.frameId) ?? [];
    list.unshift(structuredClone(run));
    this.screeningRuns.set(run.frameId, list);
  }

  async listScreeningRunsForFrame(frameId: string) {
    return (this.screeningRuns.get(frameId) ?? []).map((r) => structuredClone(r));
  }

  async upsertOrOpenIncident(input: NewIncidentInput, event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>) {
    const existing = [...this.incidents.values()].find(
      (i) =>
        i.cameraId === input.cameraId &&
        i.incidentType === input.incidentType &&
        i.dedupeBucket === input.dedupeBucket &&
        OPEN_INCIDENT_STATUSES.includes(i.status)
    );
    const now = new Date().toISOString();
    if (existing) {
      existing.frameCount += 1;
      existing.latestFrameId = input.latestFrameId ?? existing.latestFrameId;
      if (SEVERITY_RANK[input.severity] > SEVERITY_RANK[existing.severity]) {
        existing.severity = input.severity;
      }
      existing.updatedAt = now;
      return { incident: structuredClone(existing), created: false };
    }
    const created: CameraIncident = {
      id: input.id,
      propertyId: input.propertyId,
      cameraId: input.cameraId,
      incidentType: input.incidentType,
      severity: input.severity,
      status: input.status,
      title: input.title,
      summary: input.summary,
      confidence: input.confidence,
      firstFrameId: input.firstFrameId,
      latestFrameId: input.latestFrameId,
      baselineId: input.baselineId ?? null,
      zoneId: input.zoneId ?? null,
      dedupeBucket: input.dedupeBucket,
      frameCount: 1,
      evidenceRecordId: null,
      reviewVerdict: null,
      falsePositiveReason: null,
      reviewedBy: null,
      reviewedAt: null,
      acknowledgedBy: null,
      acknowledgedAt: null,
      ownerResponse: null,
      ownerRespondedAt: null,
      slaDueAt: input.slaDueAt ?? null,
      resolvedAt: null,
      resolutionNote: null,
      createdAt: now,
      updatedAt: now
    };
    this.incidents.set(created.id, created);
    this.incidentEvents.set(created.id, [
      { id: this.nextEventId++, incidentId: created.id, ...event, createdAt: now }
    ]);
    return { incident: structuredClone(created), created: true };
  }

  async getIncident(incidentId: string) {
    const inc = this.incidents.get(incidentId);
    return inc ? structuredClone(inc) : undefined;
  }

  async listIncidentsForProperty(propertyId: string, options: { status?: IncidentStatus; limit?: number } = {}) {
    return [...this.incidents.values()]
      .filter((i) => i.propertyId === propertyId && (!options.status || i.status === options.status))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, options.limit ?? 50)
      .map((i) => structuredClone(i));
  }

  async listTriageQueue(options: { statuses?: IncidentStatus[]; limit?: number } = {}) {
    const wanted = options.statuses ?? ['OPS_TRIAGE', 'OPEN', 'DETECTED', 'SCREENING'];
    return [...this.incidents.values()]
      .filter((i) => wanted.includes(i.status))
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .slice(0, options.limit ?? 100)
      .map((i) => structuredClone(i));
  }

  async attachIncidentFrame(incidentId: string, frameId: string, role: IncidentFrameRef['role'], boxes: DetectionBox[] | null = null) {
    const list = this.incidentFrames.get(incidentId) ?? [];
    if (!list.some((r) => r.frameId === frameId)) list.push({ frameId, role, boxes });
    this.incidentFrames.set(incidentId, list);
  }

  async listIncidentFrames(incidentId: string) {
    const refs = this.incidentFrames.get(incidentId) ?? [];
    return refs
      .map((r) => {
        const frame = this.frames.get(r.frameId);
        return frame ? { ...r, frame: structuredClone(frame) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  async transitionIncident(
    incidentId: string,
    patch: Parameters<CameraStore['transitionIncident']>[1],
    event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>
  ) {
    const inc = this.incidents.get(incidentId);
    if (!inc) return undefined;
    const now = new Date().toISOString();
    Object.assign(inc, patch, { updatedAt: now });
    const list = this.incidentEvents.get(incidentId) ?? [];
    list.push({ id: this.nextEventId++, incidentId, ...event, createdAt: now });
    this.incidentEvents.set(incidentId, list);
    return structuredClone(inc);
  }

  async listIncidentEvents(incidentId: string) {
    return (this.incidentEvents.get(incidentId) ?? []).map((e) => structuredClone(e));
  }

  async addAuthorizedWindow(window: Omit<AuthorizedWindow, 'createdAt'>): Promise<AuthorizedWindow> {
    const created: AuthorizedWindow = { ...window, createdAt: new Date().toISOString() };
    this.windows.push(created);
    return { ...created };
  }

  async getActiveAuthorizedWindow(propertyId: string, atIso: string) {
    const t = Date.parse(atIso);
    return this.windows.find((w) => w.propertyId === propertyId && Date.parse(w.startsAt) <= t && Date.parse(w.endsAt) > t);
  }

  async getNotificationPreference(userId: string, propertyId: string) {
    const pref = this.prefs.get(`${userId}:${propertyId}`);
    return pref ? { ...pref } : undefined;
  }

  async upsertNotificationPreference(pref: Omit<NotificationPreference, 'updatedAt'>): Promise<NotificationPreference> {
    const saved: NotificationPreference = { ...pref, updatedAt: new Date().toISOString() };
    this.prefs.set(`${pref.userId}:${pref.propertyId}`, saved);
    return { ...saved };
  }

  async enqueueOutbox(input: NewOutboxInput): Promise<OutboxEntry | null> {
    if (this.outboxByDedupe.has(input.dedupeKey)) return null;
    const now = new Date().toISOString();
    const entry: OutboxEntry = {
      id: this.nextOutboxId++,
      incidentId: input.incidentId,
      propertyId: input.propertyId,
      recipientUserId: input.recipientUserId,
      recipientAddress: input.recipientAddress,
      channel: input.channel,
      templateKey: input.templateKey,
      payload: input.payload,
      dedupeKey: input.dedupeKey,
      priority: input.priority,
      status: 'pending',
      providerMessageId: null,
      attempt: 0,
      maxAttempts: 5,
      nextAttemptAt: input.nextAttemptAt ?? now,
      lastError: null,
      sentAt: null,
      deliveredAt: null,
      createdAt: now
    };
    this.outbox.set(entry.id, entry);
    this.outboxByDedupe.set(entry.dedupeKey, entry.id);
    return structuredClone(entry);
  }

  async claimOutboxBatch(limit: number, nowIso: string): Promise<OutboxEntry[]> {
    const nowMs = Date.parse(nowIso);
    const leaseUntil = new Date(nowMs + 5 * 60_000).toISOString();
    const eligible = [...this.outbox.values()]
      .filter(
        (e) =>
          (e.status === 'pending' && Date.parse(e.nextAttemptAt) <= nowMs) ||
          (e.status === 'sending' && Date.parse(e.nextAttemptAt) <= nowMs)
      )
      .sort((a, b) => a.priority - b.priority || a.id - b.id)
      .slice(0, limit);
    for (const e of eligible) {
      e.status = 'sending';
      e.nextAttemptAt = leaseUntil;
    }
    return eligible.map((e) => structuredClone(e));
  }

  async listOutbox(limit: number): Promise<OutboxEntry[]> {
    return [...this.outbox.values()].sort((a, b) => b.id - a.id).slice(0, limit).map((e) => structuredClone(e));
  }

  async cancelOutbox(id: number): Promise<boolean> {
    const entry = this.outbox.get(id);
    if (entry?.status !== 'pending') return false;
    entry.status = 'suppressed';
    entry.lastError = 'Stopped from the admin panel';
    return true;
  }

  async updateOutbox(id: number, patch: Parameters<CameraStore['updateOutbox']>[1]) {
    const existing = this.outbox.get(id);
    if (existing) Object.assign(existing, patch);
  }

  async countRecentOwnerAlerts(propertyId: string, sinceIso: string) {
    const since = Date.parse(sinceIso);
    return [...this.outbox.values()].filter(
      (e) =>
        e.propertyId === propertyId &&
        e.recipientUserId !== null &&
        Date.parse(e.createdAt) >= since &&
        e.status !== 'suppressed'
    ).length;
  }

  async retryDlqOutbox(outboxId: number) {
    const existing = this.outbox.get(outboxId);
    if (!existing || existing.status !== 'dlq') return false;
    existing.status = 'pending';
    existing.attempt = 0;
    existing.lastError = null;
    existing.nextAttemptAt = new Date().toISOString();
    return true;
  }

  async getDailyUsage(cameraId: string, dayIst: string): Promise<CameraDailyUsage> {
    return { ...(this.usage.get(`${cameraId}:${dayIst}`) ?? emptyUsage(cameraId, dayIst)) };
  }

  async incrementDailyUsage(cameraId: string, dayIst: string, deltas: Partial<Omit<CameraDailyUsage, 'cameraId' | 'dayIst'>>) {
    const key = `${cameraId}:${dayIst}`;
    const cur = this.usage.get(key) ?? emptyUsage(cameraId, dayIst);
    for (const [k, v] of Object.entries(deltas)) {
      if (typeof v === 'number') (cur as unknown as Record<string, number>)[k] = ((cur as unknown as Record<string, number>)[k] ?? 0) + v;
    }
    this.usage.set(key, cur);
  }

  async getScreeningHealth(now: Date): Promise<ScreeningHealthSummary> {
    const day = istDateString(now);
    const cams = [...this.cameras.values()];
    const perCamera = cams.map((c) => {
      const u = this.usage.get(`${c.id}:${day}`) ?? emptyUsage(c.id, day);
      const totalReviewable = u.incidentsOpened + u.falsePositives;
      return {
        cameraId: c.id,
        propertyId: c.propertyId,
        onlineState: c.onlineState,
        batteryPct: c.batteryPct,
        todayVlmCalls: u.vlmCalls,
        todayVlmCostUsd: Number(u.vlmCostUsd.toFixed(5)),
        todayFalsePositives: u.falsePositives,
        falsePositiveRate: totalReviewable > 0 ? Number((u.falsePositives / totalReviewable).toFixed(3)) : 0,
        lastHeartbeatAt: c.lastHeartbeatAt
      };
    });
    const pendingJobs = this.jobs.filter((j) => j.status === 'pending');
    const oldest = pendingJobs.reduce<number | null>((min, j) => {
      const age = Math.max(0, Math.round((now.getTime() - Date.parse(j.createdAt)) / 1000));
      return min === null ? age : Math.max(min, age);
    }, null);
    return {
      pendingJobs: pendingJobs.length,
      leasedJobs: this.jobs.filter((j) => j.status === 'leased').length,
      dlqScreeningJobs: this.jobs.filter((j) => j.status === 'dlq').length,
      oldestPendingJobAgeS: oldest,
      pendingOutbox: [...this.outbox.values()].filter((e) => e.status === 'pending').length,
      dlqOutbox: [...this.outbox.values()].filter((e) => e.status === 'dlq').length,
      camerasTotal: cams.length,
      camerasOnline: cams.filter((c) => c.onlineState === 'online').length,
      camerasOffline: cams.filter((c) => c.onlineState === 'offline').length,
      camerasDegraded: cams.filter((c) => c.onlineState === 'degraded').length,
      camerasObscured: cams.filter((c) => c.lensObscured).length,
      camerasLowBattery: cams.filter((c) => c.batteryPct !== null && c.batteryPct < 35).length,
      todayVlmCalls: perCamera.reduce((s, c) => s + c.todayVlmCalls, 0),
      todayVlmCostUsd: Number(perCamera.reduce((s, c) => s + c.todayVlmCostUsd, 0).toFixed(5)),
      todayFalsePositives: perCamera.reduce((s, c) => s + c.todayFalsePositives, 0),
      todayIncidentsOpened: cams.reduce((s, c) => s + (this.usage.get(`${c.id}:${day}`)?.incidentsOpened ?? 0), 0),
      perCamera,
      dlqJobs: [
        ...this.jobs.filter((j) => j.status === 'dlq').map((j) => ({ id: j.id, kind: 'screening' as const, targetId: j.frameId, error: j.lastError, attempts: j.attempt, updatedAt: j.updatedAt })),
        ...[...this.outbox.values()].filter((e) => e.status === 'dlq').map((e) => ({ id: e.id, kind: 'outbox' as const, targetId: e.channel, error: e.lastError, attempts: e.attempt, updatedAt: e.createdAt }))
      ]
    };
  }

  async recordEvidence(record: EvidenceRecord & { incidentId?: string | null; prevSha256?: string | null; mediaSha256?: string | null }) {
    this.evidenceLatest.set(record.propertyId, record.sha256);
  }

  async getLatestEvidenceSha256(propertyId: string) {
    return this.evidenceLatest.get(propertyId) ?? null;
  }

  async saveWhatsappOtp(otp: { userId: string; propertyId: string; phoneE164: string; codeHash: string; expiresAtIso: string }) {
    this.whatsappOtps.set(`${otp.userId}:${otp.propertyId}`, {
      phoneE164: otp.phoneE164,
      codeHash: otp.codeHash,
      attempts: 0,
      expiresAtIso: otp.expiresAtIso
    });
  }

  async getWhatsappOtp(userId: string, propertyId: string) {
    const row = this.whatsappOtps.get(`${userId}:${propertyId}`);
    return row ? { ...row } : undefined;
  }

  async incrementWhatsappOtpAttempt(userId: string, propertyId: string) {
    const key = `${userId}:${propertyId}`;
    const row = this.whatsappOtps.get(key);
    if (!row) return 0;
    row.attempts += 1;
    return row.attempts;
  }

  async deleteWhatsappOtp(userId: string, propertyId: string) {
    this.whatsappOtps.delete(`${userId}:${propertyId}`);
  }

  async pruneExpiredOtps(nowIso: string) {
    const nowMs = Date.parse(nowIso);
    let removed = 0;
    for (const [key, row] of this.whatsappOtps.entries()) {
      if (Date.parse(row.expiresAtIso) <= nowMs) {
        this.whatsappOtps.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async suppressEmail(email: string) {
    this.suppressedEmails.add(email.trim().toLowerCase());
  }

  async isEmailSuppressed(email: string) {
    return this.suppressedEmails.has(email.trim().toLowerCase());
  }

  async upsertPushSubscription(sub: { id: string; userId: string; endpoint: string; p256dh: string; authSecret: string }) {
    this.pushSubs.set(sub.endpoint, { ...sub, createdAt: new Date().toISOString() });
  }

  async listPushSubscriptions(userId: string) {
    return [...this.pushSubs.values()].filter((s) => s.userId === userId).map((s) => ({ ...s }));
  }

  async deletePushSubscription(endpoint: string, userId?: string) {
    const existing = this.pushSubs.get(endpoint);
    if (!existing) return false;
    if (userId && existing.userId !== userId) return false;
    return this.pushSubs.delete(endpoint);
  }

  async pruneRateLimitBuckets(_cutoffIso: string) {
    return 0;
  }

  async countActiveIncidentsByProperty(propertyIds?: string[]) {
    const counts: Record<string, number> = {};
    const allow = propertyIds ? new Set(propertyIds) : null;
    for (const inc of this.incidents.values()) {
      if (!OPEN_INCIDENT_STATUSES.includes(inc.status)) continue;
      if (allow && !allow.has(inc.propertyId)) continue;
      counts[inc.propertyId] = (counts[inc.propertyId] ?? 0) + 1;
    }
    return counts;
  }

  async listFleetSnapshot(includeCredentials: boolean) {
    const cams = await this.listAllCameras();
    return Promise.all(
      cams.map(async (camera) => {
        const latest = (await this.listLatestFrames(camera.id, 1))[0] ?? null;
        const baseline = (await this.listBaselines(camera.id)).find((b) => b.isActive) ?? null;
        return {
          camera,
          credentials: includeCredentials ? await this.listCredentials(camera.id) : [],
          zones: await this.listActiveZones(camera.id),
          latestFrame: latest,
          baseline
        };
      })
    );
  }

  async resetDemoProperty(propertyId: string) {
    for (const inc of this.incidents.values()) {
      if (inc.propertyId === propertyId && inc.dedupeBucket.startsWith('demo:')) {
        inc.status = 'OPS_TRIAGE';
        inc.ownerResponse = null;
        inc.ownerRespondedAt = null;
      }
    }
  }
}

/* ---------------------------------------------------------------------------------------- */
/* Postgres implementation (Supabase Postgres / PGlite)                                     */
/* ---------------------------------------------------------------------------------------- */

const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);

interface CameraRow {
  id: string;
  property_id: string;
  status: CameraStatus;
  vendor_adapter: CameraVendorAdapter;
  device_model: string;
  firmware_version: string;
  carrier: string;
  pole_height_meters: string | number;
  lat: number;
  lng: number;
  heading_deg: string | number | null;
  sampling_profile: SamplingProfile;
  online_state: CameraOnlineState;
  battery_pct: number | null;
  solar_charging: boolean;
  signal_dbm: number | null;
  temp_c: string | number | null;
  tamper_switch_normal: boolean;
  lens_obscured: boolean;
  camera_shifted: boolean;
  heartbeat_interval_s: number;
  offline_threshold_s: number;
  last_heartbeat_at: Date | string | null;
  last_frame_at: Date | string | null;
  last_motion_at: Date | string | null;
  last_online_transition_at: Date | string | null;
  daily_vlm_budget: number;
  hourly_vlm_limit: number;
  daily_byte_budget: string | number;
  config: CameraConfig;
  created_at: Date | string;
  updated_at: Date | string;
}

const toCamera = (r: CameraRow): CameraRecord => ({
  id: r.id,
  propertyId: r.property_id,
  status: r.status,
  vendorAdapter: r.vendor_adapter,
  deviceModel: r.device_model,
  firmwareVersion: r.firmware_version,
  carrier: r.carrier,
  poleHeightMeters: Number(r.pole_height_meters),
  lat: Number(r.lat),
  lng: Number(r.lng),
  headingDeg: r.heading_deg !== null ? Number(r.heading_deg) : null,
  samplingProfile: r.sampling_profile,
  onlineState: r.online_state,
  batteryPct: r.battery_pct,
  solarCharging: r.solar_charging,
  signalDbm: r.signal_dbm,
  tempC: r.temp_c !== null ? Number(r.temp_c) : null,
  tamperSwitchNormal: r.tamper_switch_normal,
  lensObscured: r.lens_obscured,
  cameraShifted: r.camera_shifted,
  heartbeatIntervalS: Number(r.heartbeat_interval_s),
  offlineThresholdS: Number(r.offline_threshold_s),
  lastHeartbeatAt: iso(r.last_heartbeat_at),
  lastFrameAt: iso(r.last_frame_at),
  lastMotionAt: iso(r.last_motion_at),
  lastOnlineTransitionAt: iso(r.last_online_transition_at),
  dailyVlmBudget: Number(r.daily_vlm_budget),
  hourlyVlmLimit: Number(r.hourly_vlm_limit),
  dailyByteBudget: Number(r.daily_byte_budget),
  config: r.config ?? {},
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!
});

const toFrame = (r: Record<string, any>): CameraFrame => ({
  id: r.id,
  cameraId: r.camera_id,
  propertyId: r.property_id,
  idempotencyKey: r.idempotency_key,
  tier: r.tier,
  storageBucket: r.storage_bucket,
  storageKey: r.storage_key,
  contentType: r.content_type,
  width: r.width,
  height: r.height,
  sizeBytes: Number(r.size_bytes),
  sha256Raw: r.sha256_raw,
  sha256Masked: r.sha256_masked,
  privacyMaskVersion: Number(r.privacy_mask_version),
  lightingRegime: r.lighting_regime,
  deviceCapturedAt: iso(r.device_captured_at),
  serverReceivedAt: iso(r.server_received_at)!,
  clockSkewMs: r.clock_skew_ms !== null ? Number(r.clock_skew_ms) : null,
  backfilled: Boolean(r.backfilled),
  isAuthorizedWindow: Boolean(r.is_authorized_window),
  retentionLock: Boolean(r.retention_lock),
  expiresAt: iso(r.expires_at),
  deletedFromStorageAt: iso(r.deleted_from_storage_at),
  burstGroupId: r.burst_group_id
});

/**
 * Normalizes snake_case JSON written by the Python screening worker (`workers/screener/`)
 * into camelCase TypeScript contracts so zero telemetry fields drop silently across languages.
 */
function normalizeCvMetrics(raw: Record<string, any> | null | undefined): ScreeningRun['cvMetrics'] {
  if (!raw || typeof raw !== 'object') return null;
  return {
    alignmentShiftPx: raw.alignmentShiftPx ?? raw.alignment_shift_px,
    alignmentAngleDeg: raw.alignmentAngleDeg ?? raw.alignment_angle_deg,
    meanLuma: raw.meanLuma ?? raw.mean_luma,
    lumaDelta: raw.lumaDelta ?? raw.luma_delta,
    blurScore: raw.blurScore ?? raw.blur_score,
    changedAreaPct: raw.changedAreaPct ?? raw.changed_area_pct,
    changedTileCount: raw.changedTileCount ?? raw.changed_tile_count,
    fastScore: raw.fastScore ?? raw.fast_score,
    slowScore: raw.slowScore ?? raw.slow_score,
    blackout: raw.blackout,
    occluded: raw.occluded,
    frozen: raw.frozen,
    shifted: raw.shifted,
    lowVisibility: raw.lowVisibility ?? raw.low_visibility,
    burstConfirmed: raw.burstConfirmed ?? raw.burst_confirmed,
    lightingRegime: raw.lightingRegime ?? raw.lighting_regime
  };
}

function normalizeDetections(raw: unknown): DetectionBox[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map((d: any) => ({
    label: String(d.label ?? ''),
    confidence: Number(d.confidence ?? 0),
    bbox: d.bbox as [number, number, number, number],
    trackId: d.trackId ?? d.track_id ?? undefined,
    dwellSeconds: d.dwellSeconds ?? d.dwell_seconds ?? undefined,
    zone: d.zone ?? undefined
  }));
}

const toIncident = (r: Record<string, any>): CameraIncident => ({
  id: r.id,
  propertyId: r.property_id,
  cameraId: r.camera_id,
  incidentType: r.incident_type,
  severity: r.severity,
  status: r.status,
  title: r.title,
  summary: r.summary,
  confidence: r.confidence !== null ? Number(r.confidence) : null,
  firstFrameId: r.first_frame_id,
  latestFrameId: r.latest_frame_id,
  baselineId: r.baseline_id,
  zoneId: r.zone_id,
  dedupeBucket: r.dedupe_bucket,
  frameCount: Number(r.frame_count),
  evidenceRecordId: r.evidence_record_id,
  reviewVerdict: r.review_verdict,
  falsePositiveReason: r.false_positive_reason,
  reviewedBy: r.reviewed_by,
  reviewedAt: iso(r.reviewed_at),
  acknowledgedBy: r.acknowledged_by,
  acknowledgedAt: iso(r.acknowledged_at),
  ownerResponse: r.owner_response,
  ownerRespondedAt: iso(r.owner_responded_at),
  slaDueAt: iso(r.sla_due_at),
  resolvedAt: iso(r.resolved_at),
  resolutionNote: r.resolution_note,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!
});

const toOutbox = (r: Record<string, any>): OutboxEntry => ({
  id: Number(r.id),
  incidentId: r.incident_id,
  propertyId: r.property_id,
  recipientUserId: r.recipient_user_id,
  recipientAddress: r.recipient_address,
  channel: r.channel,
  templateKey: r.template_key,
  payload: r.payload ?? {},
  dedupeKey: r.dedupe_key,
  priority: Number(r.priority),
  status: r.status as OutboxStatus,
  providerMessageId: r.provider_message_id,
  attempt: Number(r.attempt),
  maxAttempts: Number(r.max_attempts),
  nextAttemptAt: iso(r.next_attempt_at)!,
  lastError: r.last_error,
  sentAt: iso(r.sent_at),
  deliveredAt: iso(r.delivered_at),
  createdAt: iso(r.created_at)!
});

const CAMERA_PATCH_MAP: Record<string, string> = {
  status: 'status',
  deviceModel: 'device_model',
  carrier: 'carrier',
  poleHeightMeters: 'pole_height_meters',
  headingDeg: 'heading_deg',
  samplingProfile: 'sampling_profile',
  onlineState: 'online_state',
  batteryPct: 'battery_pct',
  solarCharging: 'solar_charging',
  signalDbm: 'signal_dbm',
  tempC: 'temp_c',
  tamperSwitchNormal: 'tamper_switch_normal',
  lensObscured: 'lens_obscured',
  cameraShifted: 'camera_shifted',
  heartbeatIntervalS: 'heartbeat_interval_s',
  offlineThresholdS: 'offline_threshold_s',
  lastHeartbeatAt: 'last_heartbeat_at',
  lastFrameAt: 'last_frame_at',
  lastMotionAt: 'last_motion_at',
  lastOnlineTransitionAt: 'last_online_transition_at',
  dailyVlmBudget: 'daily_vlm_budget',
  hourlyVlmLimit: 'hourly_vlm_limit',
  dailyByteBudget: 'daily_byte_budget',
  firmwareVersion: 'firmware_version',
  config: 'config'
};

export class PostgresCameraStore implements CameraStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async createCamera(input: NewCameraInput): Promise<CameraRecord> {
    const { rows } = await this.db.query<CameraRow>(
      `insert into public.cameras
         (id, property_id, vendor_adapter, device_model, firmware_version, carrier,
          pole_height_meters, lat, lng, heading_deg, sampling_profile,
          heartbeat_interval_s, offline_threshold_s, daily_vlm_budget, hourly_vlm_limit, daily_byte_budget, config)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
       returning *`,
      [
        input.id,
        input.propertyId,
        input.vendorAdapter,
        input.deviceModel,
        input.firmwareVersion ?? '',
        input.carrier ?? '',
        input.poleHeightMeters ?? 4.5,
        input.lat,
        input.lng,
        input.headingDeg ?? null,
        input.samplingProfile ?? 'solar_adaptive',
        input.heartbeatIntervalS ?? 60,
        input.offlineThresholdS ?? 120,
        input.dailyVlmBudget ?? 40,
        input.hourlyVlmLimit ?? 15,
        input.dailyByteBudget ?? 209_715_200,
        JSON.stringify(input.config ?? {})
      ]
    );
    return toCamera(rows[0]);
  }

  async getCamera(cameraId: string) {
    const { rows } = await this.db.query<CameraRow>(`select * from public.cameras where id = $1`, [cameraId]);
    return rows[0] ? toCamera(rows[0]) : undefined;
  }

  async listCamerasForProperty(propertyId: string) {
    const { rows } = await this.db.query<CameraRow>(
      `select * from public.cameras where property_id = $1 order by created_at, id`,
      [propertyId]
    );
    return rows.map(toCamera);
  }

  async listAllCameras() {
    const { rows } = await this.db.query<CameraRow>(`select * from public.cameras order by created_at, id`);
    return rows.map(toCamera);
  }

  async updateCamera(cameraId: string, patch: Parameters<CameraStore['updateCamera']>[1]) {
    const sets: string[] = [];
    const params: unknown[] = [cameraId];
    for (const [k, v] of Object.entries(patch)) {
      const col = CAMERA_PATCH_MAP[k];
      if (!col || v === undefined) continue;
      params.push(k === 'config' ? JSON.stringify(v) : v);
      sets.push(`${col} = $${params.length}${k === 'config' ? '::jsonb' : ''}`);
    }
    if (sets.length === 0) return this.getCamera(cameraId);
    sets.push('updated_at = now()');
    const { rows } = await this.db.query<CameraRow>(
      `update public.cameras set ${sets.join(', ')} where id = $1 returning *`,
      params
    );
    return rows[0] ? toCamera(rows[0]) : undefined;
  }

  async addCredential(cred: Parameters<CameraStore['addCredential']>[0]): Promise<CameraCredentialMeta> {
    const { rows } = await this.db.query<any>(
      `insert into public.camera_credentials (id, camera_id, kind, key_identifier, secret_hash, status, created_by)
       values ($1,$2,$3,$4,$5,'active',$6::uuid)
       returning id, camera_id, kind, key_identifier, status, expires_at, revoked_at, last_used_at, created_at`,
      [cred.id, cred.cameraId, cred.kind, cred.keyIdentifier, cred.secretHash, cred.createdBy]
    );
    const r = rows[0];
    return {
      id: r.id,
      cameraId: r.camera_id,
      kind: r.kind,
      keyIdentifier: r.key_identifier,
      status: r.status,
      expiresAt: iso(r.expires_at),
      revokedAt: iso(r.revoked_at),
      lastUsedAt: iso(r.last_used_at),
      createdAt: iso(r.created_at)!
    };
  }

  async findCredentialByKeyIdentifier(keyIdentifier: string): Promise<CredentialRecord | undefined> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_credentials where key_identifier = $1`,
      [keyIdentifier]
    );
    if (!rows[0]) return undefined;
    const r = rows[0];
    return {
      id: r.id,
      cameraId: r.camera_id,
      kind: r.kind,
      keyIdentifier: r.key_identifier,
      secretHash: r.secret_hash,
      status: r.status as CredentialStatus,
      expiresAt: iso(r.expires_at),
      revokedAt: iso(r.revoked_at),
      lastUsedAt: iso(r.last_used_at),
      createdAt: iso(r.created_at)!
    };
  }

  async listCredentials(cameraId: string): Promise<CameraCredentialMeta[]> {
    const { rows } = await this.db.query<any>(
      `select id, camera_id, kind, key_identifier, status, expires_at, revoked_at, last_used_at, created_at
         from public.camera_credentials where camera_id = $1 order by created_at desc`,
      [cameraId]
    );
    return rows.map((r) => ({
      id: r.id,
      cameraId: r.camera_id,
      kind: r.kind,
      keyIdentifier: r.key_identifier,
      status: r.status,
      expiresAt: iso(r.expires_at),
      revokedAt: iso(r.revoked_at),
      lastUsedAt: iso(r.last_used_at),
      createdAt: iso(r.created_at)!
    }));
  }

  async rotateCredentials(cameraId: string, next: Parameters<CameraStore['rotateCredentials']>[1], now: Date) {
    const graceUntil = new Date(now.getTime() + DEFAULT_ROTATION_GRACE_MS).toISOString();
    return this.db.transaction(async (tx) => {
      await tx.query(
        `update public.camera_credentials set status = 'grace', expires_at = $2
          where camera_id = $1 and status = 'active'`,
        [cameraId, graceUntil]
      );
      const { rows } = await tx.query<any>(
        `insert into public.camera_credentials (id, camera_id, kind, key_identifier, secret_hash, status, created_by)
         values ($1,$2,$3,$4,$5,'active',$6::uuid)
         returning id, camera_id, kind, key_identifier, status, expires_at, revoked_at, last_used_at, created_at`,
        [next.id, next.cameraId, next.kind, next.keyIdentifier, next.secretHash, next.createdBy]
      );
      const r = rows[0];
      return {
        id: r.id,
        cameraId: r.camera_id,
        kind: r.kind,
        keyIdentifier: r.key_identifier,
        status: r.status,
        expiresAt: iso(r.expires_at),
        revokedAt: iso(r.revoked_at),
        lastUsedAt: iso(r.last_used_at),
        createdAt: iso(r.created_at)!
      };
    });
  }

  async revokeCredential(cameraId: string, credId: string, now: Date) {
    const { rows } = await this.db.query(
      `update public.camera_credentials set status = 'revoked', revoked_at = $3
        where id = $2 and camera_id = $1 returning id`,
      [cameraId, credId, now.toISOString()]
    );
    return rows.length > 0;
  }

  async touchCredential(credId: string, now: Date) {
    await this.db.query(`update public.camera_credentials set last_used_at = $2 where id = $1`, [credId, now.toISOString()]);
  }

  async replaceZones(cameraId: string, zones: NewZoneInput[], updatedBy: string | null) {
    return this.db.transaction(async (tx) => {
      const { rows: maxRows } = await tx.query<{ max_ver: number | null }>(
        `select max(version)::int as max_ver from public.camera_zones where camera_id = $1`,
        [cameraId]
      );
      const nextVersion = (maxRows[0]?.max_ver ?? 0) + 1;
      await tx.query(`update public.camera_zones set active = false where camera_id = $1 and active`, [cameraId]);
      const created: CameraZone[] = [];
      for (const z of zones) {
        const id = `zone-${crypto.randomUUID().slice(0, 12)}`;
        const { rows } = await tx.query<any>(
          `insert into public.camera_zones (id, camera_id, version, name, zone_type, polygon, min_area_pct, ssim_delta_threshold, active, updated_by)
           values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,true,$9::uuid) returning *`,
          [id, cameraId, nextVersion, z.name, z.zoneType, JSON.stringify(z.polygon), z.minAreaPct, z.ssimDeltaThreshold, updatedBy]
        );
        const r = rows[0];
        created.push({
          id: r.id,
          cameraId: r.camera_id,
          version: Number(r.version),
          name: r.name,
          zoneType: r.zone_type,
          polygon: r.polygon,
          minAreaPct: Number(r.min_area_pct),
          ssimDeltaThreshold: Number(r.ssim_delta_threshold),
          active: Boolean(r.active),
          createdAt: iso(r.created_at)!
        });
      }
      return created;
    });
  }

  async listActiveZones(cameraId: string): Promise<CameraZone[]> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_zones where camera_id = $1 and active order by created_at, id`,
      [cameraId]
    );
    return rows.map((r) => ({
      id: r.id,
      cameraId: r.camera_id,
      version: Number(r.version),
      name: r.name,
      zoneType: r.zone_type,
      polygon: r.polygon,
      minAreaPct: Number(r.min_area_pct),
      ssimDeltaThreshold: Number(r.ssim_delta_threshold),
      active: Boolean(r.active),
      createdAt: iso(r.created_at)!
    }));
  }

  async setActiveBaseline(input: Parameters<CameraStore['setActiveBaseline']>[0]): Promise<CameraBaseline> {
    return this.db.transaction(async (tx) => {
      await tx.query(
        `update public.camera_baselines set is_active = false where camera_id = $1 and lighting_regime = $2 and is_active`,
        [input.cameraId, input.lightingRegime]
      );
      const { rows } = await tx.query<any>(
        `insert into public.camera_baselines (id, camera_id, lighting_regime, frame_id, storage_key, sha256_masked, is_active, approved_source, approved_by)
         values ($1,$2,$3,$4,$5,$6,true,$7,$8::uuid) returning *`,
        [input.id, input.cameraId, input.lightingRegime, input.frameId, input.storageKey, input.sha256Masked, input.approvedSource, input.approvedBy]
      );
      const r = rows[0];
      return {
        id: r.id,
        cameraId: r.camera_id,
        lightingRegime: r.lighting_regime,
        frameId: r.frame_id,
        storageKey: r.storage_key,
        sha256Masked: r.sha256_masked,
        isActive: Boolean(r.is_active),
        approvedSource: r.approved_source,
        createdAt: iso(r.created_at)!
      };
    });
  }

  async listBaselines(cameraId: string): Promise<CameraBaseline[]> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_baselines where camera_id = $1 order by created_at desc`,
      [cameraId]
    );
    return rows.map((r) => ({
      id: r.id,
      cameraId: r.camera_id,
      lightingRegime: r.lighting_regime,
      frameId: r.frame_id,
      storageKey: r.storage_key,
      sha256Masked: r.sha256_masked,
      isActive: Boolean(r.is_active),
      approvedSource: r.approved_source,
      createdAt: iso(r.created_at)!
    }));
  }

  async getActiveBaseline(cameraId: string, regime: LightingRegime): Promise<CameraBaseline | undefined> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_baselines where camera_id = $1 and lighting_regime = $2 and is_active limit 1`,
      [cameraId, regime]
    );
    if (!rows[0]) return undefined;
    const r = rows[0];
    return {
      id: r.id,
      cameraId: r.camera_id,
      lightingRegime: r.lighting_regime,
      frameId: r.frame_id,
      storageKey: r.storage_key,
      sha256Masked: r.sha256_masked,
      isActive: true,
      approvedSource: r.approved_source,
      createdAt: iso(r.created_at)!
    };
  }

  async recordHeartbeat(hb: CameraHeartbeat) {
    await this.db.query(
      `insert into public.camera_heartbeats
         (camera_id, server_received_at, device_at, clock_skew_ms, battery_pct, solar_charging, signal_dbm, temp_c, tamper_ok, sampling_profile, upload_queue_depth)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        hb.cameraId,
        hb.serverReceivedAt,
        hb.deviceAt,
        hb.clockSkewMs,
        hb.batteryPct,
        hb.solarCharging,
        hb.signalDbm,
        hb.tempC,
        hb.tamperOk,
        hb.samplingProfile,
        hb.uploadQueueDepth
      ]
    );
  }

  async listRecentHeartbeats(cameraId: string, limit = 24): Promise<CameraHeartbeat[]> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_heartbeats where camera_id = $1 order by server_received_at desc limit $2`,
      [cameraId, limit]
    );
    return rows.map((r) => ({
      cameraId: r.camera_id,
      serverReceivedAt: iso(r.server_received_at)!,
      deviceAt: iso(r.device_at),
      clockSkewMs: r.clock_skew_ms !== null ? Number(r.clock_skew_ms) : null,
      batteryPct: r.battery_pct,
      solarCharging: Boolean(r.solar_charging),
      signalDbm: r.signal_dbm,
      tempC: r.temp_c !== null ? Number(r.temp_c) : null,
      tamperOk: Boolean(r.tamper_ok),
      samplingProfile: r.sampling_profile,
      uploadQueueDepth: Number(r.upload_queue_depth)
    }));
  }

  async pruneHeartbeatsBefore(cutoffIso: string) {
    const { rows } = await this.db.query<{ id: string }>(
      `delete from public.camera_heartbeats where server_received_at < $1 returning id`,
      [cutoffIso]
    );
    return rows.length;
  }

  async createFrame(input: NewFrameInput) {
    const { rows } = await this.db.query<any>(
      `insert into public.camera_frames
         (id, camera_id, property_id, idempotency_key, tier, storage_bucket, storage_key,
          content_type, width, height, size_bytes, sha256_raw, sha256_masked,
          privacy_mask_version, lighting_regime, device_captured_at, server_received_at,
          clock_skew_ms, backfilled, is_authorized_window, retention_lock, expires_at, burst_group_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       on conflict (idempotency_key) do nothing
       returning *`,
      [
        input.id,
        input.cameraId,
        input.propertyId,
        input.idempotencyKey,
        input.tier,
        input.storageBucket,
        input.storageKey,
        input.contentType,
        input.width,
        input.height,
        input.sizeBytes,
        input.sha256Raw,
        input.sha256Masked ?? null,
        input.privacyMaskVersion,
        input.lightingRegime,
        input.deviceCapturedAt,
        input.serverReceivedAt,
        input.clockSkewMs,
        input.backfilled,
        input.isAuthorizedWindow,
        input.retentionLock,
        input.retentionLock ? null : input.expiresAt,
        input.burstGroupId ?? null
      ]
    );
    if (rows[0]) return { frame: toFrame(rows[0]), duplicate: false };
    const existing = await this.getFrameByIdempotencyKey(input.idempotencyKey);
    return { frame: existing!, duplicate: true };
  }

  async getFrame(frameId: string) {
    const { rows } = await this.db.query<any>(`select * from public.camera_frames where id = $1`, [frameId]);
    return rows[0] ? toFrame(rows[0]) : undefined;
  }

  async getFrameByIdempotencyKey(key: string) {
    const { rows } = await this.db.query<any>(`select * from public.camera_frames where idempotency_key = $1`, [key]);
    return rows[0] ? toFrame(rows[0]) : undefined;
  }

  async listLatestFrames(cameraId: string, limit = 10) {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_frames where camera_id = $1 order by server_received_at desc limit $2`,
      [cameraId, limit]
    );
    return rows.map(toFrame);
  }

  async lockFrames(frameIds: string[]) {
    if (frameIds.length === 0) return;
    await this.db.query(
      `update public.camera_frames set retention_lock = true, expires_at = null where id = any($1::text[])`,
      [frameIds]
    );
  }

  async listExpiredUnlockedFrames(nowIso: string, limit = 100) {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_frames
        where not retention_lock and deleted_from_storage_at is null and expires_at is not null and expires_at < $1
        order by expires_at asc limit $2`,
      [nowIso, limit]
    );
    return rows.map(toFrame);
  }

  async markFrameStorageDeleted(frameId: string, deletedAtIso: string) {
    await this.db.query(`update public.camera_frames set deleted_from_storage_at = $2 where id = $1`, [frameId, deletedAtIso]);
  }

  async isFrameReferenced(frameId: string) {
    const { rows } = await this.db.query<{ found: boolean }>(
      `select (
         exists(select 1 from public.incident_frames where frame_id = $1)
         or exists(select 1 from public.camera_baselines where frame_id = $1)
       ) as found`,
      [frameId]
    );
    return Boolean(rows[0]?.found);
  }

  async enqueueScreeningJob(input: Parameters<CameraStore['enqueueScreeningJob']>[0]) {
    const { rows } = await this.db.query<{ id: string }>(
      `insert into public.screening_jobs (frame_id, camera_id, property_id, job_type, priority)
       values ($1,$2,$3,$4,$5) returning id`,
      [input.frameId, input.cameraId, input.propertyId, input.jobType, input.priority]
    );
    return Number(rows[0].id);
  }

  async retryDlqScreeningJob(jobId: number) {
    const { rows } = await this.db.query(
      `update public.screening_jobs
          set status = 'pending', attempt = 0, last_error = null, run_after = now(), updated_at = now()
        where id = $1 and status = 'dlq' returning id`,
      [jobId]
    );
    return rows.length > 0;
  }

  async recordScreeningRun(run: ScreeningRun) {
    await this.db.query(
      `insert into public.screening_runs
         (id, frame_id, camera_id, property_id, stage_reached, decision, suppress_reason,
          cv_metrics, detections, vlm_verdict, vlm_provider, vlm_model, prompt_version,
          input_tokens, output_tokens, estimated_cost_usd, latency_ms_total, is_shadow_audit, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        run.id,
        run.frameId,
        run.cameraId,
        run.propertyId,
        run.stageReached,
        run.decision,
        run.suppressReason,
        run.cvMetrics ? JSON.stringify(run.cvMetrics) : null,
        run.detections ? JSON.stringify(run.detections) : null,
        run.vlmVerdict ? JSON.stringify(run.vlmVerdict) : null,
        run.vlmProvider,
        run.vlmModel,
        run.promptVersion,
        run.inputTokens,
        run.outputTokens,
        run.estimatedCostUsd,
        run.latencyMsTotal,
        run.isShadowAudit,
        run.createdAt
      ]
    );
  }

  async listScreeningRunsForFrame(frameId: string): Promise<ScreeningRun[]> {
    const { rows } = await this.db.query<any>(
      `select * from public.screening_runs where frame_id = $1 order by created_at desc`,
      [frameId]
    );
    return rows.map((r) => ({
      id: r.id,
      frameId: r.frame_id,
      cameraId: r.camera_id,
      propertyId: r.property_id,
      stageReached: r.stage_reached,
      decision: r.decision as ScreeningDecision,
      suppressReason: r.suppress_reason,
      cvMetrics: normalizeCvMetrics(r.cv_metrics),
      detections: normalizeDetections(r.detections),
      vlmVerdict: r.vlm_verdict,
      vlmProvider: r.vlm_provider,
      vlmModel: r.vlm_model,
      promptVersion: r.prompt_version,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      estimatedCostUsd: Number(r.estimated_cost_usd),
      latencyMsTotal: Number(r.latency_ms_total),
      isShadowAudit: Boolean(r.is_shadow_audit),
      createdAt: iso(r.created_at)!
    }));
  }

  async upsertOrOpenIncident(input: NewIncidentInput, event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>) {
    return this.db.transaction(async (tx) => {
      const { rows: existing } = await tx.query<any>(
        `select * from public.incidents
          where camera_id = $1 and incident_type = $2 and dedupe_bucket = $3
            and status = any($4::text[])
          limit 1 for update`,
        [input.cameraId, input.incidentType, input.dedupeBucket, OPEN_INCIDENT_STATUSES]
      );
      if (existing[0]) {
        const cur = existing[0];
        const nextSeverity =
          SEVERITY_RANK[input.severity] > SEVERITY_RANK[cur.severity as IncidentSeverity]
            ? input.severity
            : cur.severity;
        const { rows: updated } = await tx.query<any>(
          `update public.incidents
              set frame_count = frame_count + 1,
                  latest_frame_id = coalesce($2, latest_frame_id),
                  severity = $3,
                  updated_at = now()
            where id = $1 returning *`,
          [cur.id, input.latestFrameId, nextSeverity]
        );
        return { incident: toIncident(updated[0]), created: false };
      }

      const { rows: inserted } = await tx.query<any>(
        `insert into public.incidents
           (id, property_id, camera_id, incident_type, severity, status, title, summary, confidence,
            first_frame_id, latest_frame_id, baseline_id, zone_id, dedupe_bucket, sla_due_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning *`,
        [
          input.id,
          input.propertyId,
          input.cameraId,
          input.incidentType,
          input.severity,
          input.status,
          input.title,
          input.summary,
          input.confidence,
          input.firstFrameId,
          input.latestFrameId,
          input.baselineId ?? null,
          input.zoneId ?? null,
          input.dedupeBucket,
          input.slaDueAt ?? null
        ]
      );
      await tx.query(
        `insert into public.incident_events (incident_id, from_status, to_status, actor_kind, actor_user_id, reason, metadata)
         values ($1,$2,$3,$4,$5::uuid,$6,$7::jsonb)`,
        [input.id, event.fromStatus, event.toStatus, event.actorKind, event.actorUserId, event.reason, JSON.stringify(event.metadata)]
      );
      return { incident: toIncident(inserted[0]), created: true };
    });
  }

  async getIncident(incidentId: string) {
    const { rows } = await this.db.query<any>(`select * from public.incidents where id = $1`, [incidentId]);
    return rows[0] ? toIncident(rows[0]) : undefined;
  }

  async listIncidentsForProperty(propertyId: string, options: { status?: IncidentStatus; limit?: number } = {}) {
    const params: unknown[] = [propertyId];
    let filter = 'property_id = $1';
    if (options.status) {
      params.push(options.status);
      filter += ` and status = $${params.length}`;
    }
    params.push(options.limit ?? 50);
    const { rows } = await this.db.query<any>(
      `select * from public.incidents where ${filter} order by created_at desc limit $${params.length}`,
      params
    );
    return rows.map(toIncident);
  }

  async listTriageQueue(options: { statuses?: IncidentStatus[]; limit?: number } = {}) {
    const wanted = options.statuses ?? ['OPS_TRIAGE', 'OPEN', 'DETECTED', 'SCREENING'];
    const { rows } = await this.db.query<any>(
      `select * from public.incidents
        where status = any($1::text[])
        order by case severity when 'CRITICAL' then 0 when 'HIGH' then 1 when 'MEDIUM' then 2 else 3 end,
                 created_at asc
        limit $2`,
      [wanted, options.limit ?? 100]
    );
    return rows.map(toIncident);
  }

  async attachIncidentFrame(incidentId: string, frameId: string, role: IncidentFrameRef['role'], boxes: DetectionBox[] | null = null) {
    await this.db.query(
      `insert into public.incident_frames (incident_id, frame_id, role, boxes)
       values ($1,$2,$3,$4::jsonb) on conflict (incident_id, frame_id) do nothing`,
      [incidentId, frameId, role, boxes ? JSON.stringify(boxes) : null]
    );
  }

  async listIncidentFrames(incidentId: string) {
    const { rows } = await this.db.query<any>(
      `select inf.role, inf.boxes, f.*
         from public.incident_frames inf
         join public.camera_frames f on f.id = inf.frame_id
        where inf.incident_id = $1
        order by inf.added_at asc`,
      [incidentId]
    );
    return rows.map((r) => ({ frameId: r.id, role: r.role as IncidentFrameRef['role'], boxes: normalizeDetections(r.boxes), frame: toFrame(r) }));
  }

  async transitionIncident(
    incidentId: string,
    patch: Parameters<CameraStore['transitionIncident']>[1],
    event: Omit<IncidentEvent, 'id' | 'incidentId' | 'createdAt'>
  ) {
    const colMap: Record<string, string> = {
      status: 'status',
      severity: 'severity',
      summary: 'summary',
      evidenceRecordId: 'evidence_record_id',
      reviewVerdict: 'review_verdict',
      falsePositiveReason: 'false_positive_reason',
      reviewedBy: 'reviewed_by',
      reviewedAt: 'reviewed_at',
      acknowledgedBy: 'acknowledged_by',
      acknowledgedAt: 'acknowledged_at',
      ownerResponse: 'owner_response',
      ownerRespondedAt: 'owner_responded_at',
      resolvedAt: 'resolved_at',
      resolutionNote: 'resolution_note'
    };
    return this.db.transaction(async (tx) => {
      const sets: string[] = [];
      const params: unknown[] = [incidentId];
      for (const [k, v] of Object.entries(patch)) {
        const col = colMap[k];
        if (!col || v === undefined) continue;
        params.push(v);
        sets.push(`${col} = $${params.length}`);
      }
      sets.push('updated_at = now()');
      const { rows } = await tx.query<any>(
        `update public.incidents set ${sets.join(', ')} where id = $1 returning *`,
        params
      );
      if (!rows[0]) return undefined;
      await tx.query(
        `insert into public.incident_events (incident_id, from_status, to_status, actor_kind, actor_user_id, reason, metadata)
         values ($1,$2,$3,$4,$5::uuid,$6,$7::jsonb)`,
        [incidentId, event.fromStatus, event.toStatus, event.actorKind, event.actorUserId, event.reason, JSON.stringify(event.metadata)]
      );
      return toIncident(rows[0]);
    });
  }

  async listIncidentEvents(incidentId: string): Promise<IncidentEvent[]> {
    const { rows } = await this.db.query<any>(
      `select * from public.incident_events where incident_id = $1 order by id asc`,
      [incidentId]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      incidentId: r.incident_id,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      actorKind: r.actor_kind,
      actorUserId: r.actor_user_id,
      reason: r.reason,
      metadata: r.metadata ?? {},
      createdAt: iso(r.created_at)!
    }));
  }

  async addAuthorizedWindow(window: Omit<AuthorizedWindow, 'createdAt'>): Promise<AuthorizedWindow> {
    const { rows } = await this.db.query<any>(
      `insert into public.authorized_windows (id, property_id, actor_user_id, reason, starts_at, ends_at)
       values ($1,$2,$3::uuid,$4,$5,$6) returning *`,
      [window.id, window.propertyId, window.actorUserId, window.reason, window.startsAt, window.endsAt]
    );
    const r = rows[0];
    return {
      id: r.id,
      propertyId: r.property_id,
      actorUserId: r.actor_user_id,
      reason: r.reason,
      startsAt: iso(r.starts_at)!,
      endsAt: iso(r.ends_at)!,
      createdAt: iso(r.created_at)!
    };
  }

  async getActiveAuthorizedWindow(propertyId: string, atIso: string): Promise<AuthorizedWindow | undefined> {
    const { rows } = await this.db.query<any>(
      `select * from public.authorized_windows
        where property_id = $1 and starts_at <= $2 and ends_at > $2
        order by ends_at desc limit 1`,
      [propertyId, atIso]
    );
    if (!rows[0]) return undefined;
    const r = rows[0];
    return {
      id: r.id,
      propertyId: r.property_id,
      actorUserId: r.actor_user_id,
      reason: r.reason,
      startsAt: iso(r.starts_at)!,
      endsAt: iso(r.ends_at)!,
      createdAt: iso(r.created_at)!
    };
  }

  async getNotificationPreference(userId: string, propertyId: string): Promise<NotificationPreference | undefined> {
    const { rows } = await this.db.query<any>(
      `select * from public.notification_preferences where user_id = $1::uuid and property_id = $2`,
      [userId, propertyId]
    );
    if (!rows[0]) return undefined;
    const r = rows[0];
    return {
      userId: r.user_id,
      propertyId: r.property_id,
      emailEnabled: Boolean(r.email_enabled),
      whatsappEnabled: Boolean(r.whatsapp_enabled),
      whatsappPhoneE164: r.whatsapp_phone_e164,
      whatsappVerifiedAt: iso(r.whatsapp_verified_at),
      smsFallbackEnabled: Boolean(r.sms_fallback_enabled),
      smsPhoneE164: r.sms_phone_e164,
      pushEnabled: Boolean(r.push_enabled),
      quietHoursStart: r.quiet_hours_start ? String(r.quiet_hours_start).slice(0, 5) : null,
      quietHoursEnd: r.quiet_hours_end ? String(r.quiet_hours_end).slice(0, 5) : null,
      bypassQuietForCritical: Boolean(r.bypass_quiet_for_critical),
      digestCadence: r.digest_cadence,
      updatedAt: iso(r.updated_at)!
    };
  }

  async upsertNotificationPreference(pref: Omit<NotificationPreference, 'updatedAt'>): Promise<NotificationPreference> {
    const { rows } = await this.db.query<any>(
      `insert into public.notification_preferences
         (user_id, property_id, email_enabled, whatsapp_enabled, whatsapp_phone_e164, whatsapp_verified_at,
          sms_fallback_enabled, sms_phone_e164, push_enabled, quiet_hours_start, quiet_hours_end,
          bypass_quiet_for_critical, digest_cadence, updated_at)
       values ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
       on conflict (user_id, property_id) do update set
         email_enabled = excluded.email_enabled,
         whatsapp_enabled = excluded.whatsapp_enabled,
         whatsapp_phone_e164 = excluded.whatsapp_phone_e164,
         whatsapp_verified_at = excluded.whatsapp_verified_at,
         sms_fallback_enabled = excluded.sms_fallback_enabled,
         sms_phone_e164 = excluded.sms_phone_e164,
         push_enabled = excluded.push_enabled,
         quiet_hours_start = excluded.quiet_hours_start,
         quiet_hours_end = excluded.quiet_hours_end,
         bypass_quiet_for_critical = excluded.bypass_quiet_for_critical,
         digest_cadence = excluded.digest_cadence,
         updated_at = now()
       returning *`,
      [
        pref.userId,
        pref.propertyId,
        pref.emailEnabled,
        pref.whatsappEnabled,
        pref.whatsappPhoneE164,
        pref.whatsappVerifiedAt,
        pref.smsFallbackEnabled,
        pref.smsPhoneE164,
        pref.pushEnabled,
        pref.quietHoursStart,
        pref.quietHoursEnd,
        pref.bypassQuietForCritical,
        pref.digestCadence
      ]
    );
    const r = rows[0];
    return {
      userId: r.user_id,
      propertyId: r.property_id,
      emailEnabled: Boolean(r.email_enabled),
      whatsappEnabled: Boolean(r.whatsapp_enabled),
      whatsappPhoneE164: r.whatsapp_phone_e164,
      whatsappVerifiedAt: iso(r.whatsapp_verified_at),
      smsFallbackEnabled: Boolean(r.sms_fallback_enabled),
      smsPhoneE164: r.sms_phone_e164,
      pushEnabled: Boolean(r.push_enabled),
      quietHoursStart: r.quiet_hours_start ? String(r.quiet_hours_start).slice(0, 5) : null,
      quietHoursEnd: r.quiet_hours_end ? String(r.quiet_hours_end).slice(0, 5) : null,
      bypassQuietForCritical: Boolean(r.bypass_quiet_for_critical),
      digestCadence: r.digest_cadence,
      updatedAt: iso(r.updated_at)!
    };
  }

  async enqueueOutbox(input: NewOutboxInput): Promise<OutboxEntry | null> {
    const { rows } = await this.db.query<any>(
      `insert into public.notification_outbox
         (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
       values ($1,$2,$3::uuid,$4,$5,$6,$7::jsonb,$8,$9,coalesce($10::timestamptz, now()))
       on conflict (dedupe_key) do nothing
       returning *`,
      [
        input.incidentId,
        input.propertyId,
        input.recipientUserId,
        input.recipientAddress,
        input.channel,
        input.templateKey,
        JSON.stringify(input.payload),
        input.dedupeKey,
        input.priority,
        input.nextAttemptAt ?? null
      ]
    );
    return rows[0] ? toOutbox(rows[0]) : null;
  }

  async claimOutboxBatch(limit: number, nowIso: string): Promise<OutboxEntry[]> {
    // Also reclaim rows stuck in 'sending' past their 5-minute visibility lease (crash-proof!).
    return this.db.transaction(async (tx: Queryable) => {
      const { rows } = await tx.query<any>(
        `with picked as (
           select id from public.notification_outbox
            where (status = 'pending' or status = 'sending') and next_attempt_at <= $1
            order by priority asc, next_attempt_at asc, id asc
            limit $2
            for update skip locked
         )
         update public.notification_outbox o
            set status = 'sending',
                next_attempt_at = $1::timestamptz + interval '5 minutes'
           from picked
          where o.id = picked.id
          returning o.*`,
        [nowIso, limit]
      );
      return rows.map(toOutbox);
    });
  }

  async listOutbox(limit: number): Promise<OutboxEntry[]> {
    const { rows } = await this.db.query<any>(`select * from public.notification_outbox order by id desc limit $1`, [limit]);
    return rows.map(toOutbox);
  }

  async cancelOutbox(id: number): Promise<boolean> {
    const { rows } = await this.db.query(
      `update public.notification_outbox set status = 'suppressed', last_error = 'Stopped from the admin panel'
        where id = $1 and status = 'pending' returning id`,
      [id]
    );
    return rows.length > 0;
  }

  async updateOutbox(id: number, patch: Parameters<CameraStore['updateOutbox']>[1]) {
    const map: Record<string, string> = {
      status: 'status',
      providerMessageId: 'provider_message_id',
      attempt: 'attempt',
      nextAttemptAt: 'next_attempt_at',
      lastError: 'last_error',
      sentAt: 'sent_at',
      deliveredAt: 'delivered_at'
    };
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(patch)) {
      const col = map[k];
      if (!col || v === undefined) continue;
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    }
    if (sets.length === 0) return;
    await this.db.query(`update public.notification_outbox set ${sets.join(', ')} where id = $1`, params);
  }

  async countRecentOwnerAlerts(propertyId: string, sinceIso: string) {
    const { rows } = await this.db.query<{ count: number }>(
      `select count(*)::int as count from public.notification_outbox
        where property_id = $1 and recipient_user_id is not null and created_at >= $2 and status <> 'suppressed'`,
      [propertyId, sinceIso]
    );
    return rows[0]?.count ?? 0;
  }

  async retryDlqOutbox(outboxId: number) {
    const { rows } = await this.db.query(
      `update public.notification_outbox
          set status = 'pending', attempt = 0, last_error = null, next_attempt_at = now()
        where id = $1 and status = 'dlq' returning id`,
      [outboxId]
    );
    return rows.length > 0;
  }

  async getDailyUsage(cameraId: string, dayIst: string): Promise<CameraDailyUsage> {
    const { rows } = await this.db.query<any>(
      `select * from public.camera_daily_usage where camera_id = $1 and day_ist = $2::date`,
      [cameraId, dayIst]
    );
    if (!rows[0]) return emptyUsage(cameraId, dayIst);
    const r = rows[0];
    return {
      cameraId: r.camera_id,
      dayIst: String(r.day_ist).slice(0, 10),
      probesCount: Number(r.probes_count),
      burstsCount: Number(r.bursts_count),
      bytesIngested: Number(r.bytes_ingested),
      stage1Hits: Number(r.stage1_hits),
      stage2Hits: Number(r.stage2_hits),
      vlmCalls: Number(r.vlm_calls),
      vlmInputTokens: Number(r.vlm_input_tokens),
      vlmOutputTokens: Number(r.vlm_output_tokens),
      vlmCostUsd: Number(r.vlm_cost_usd),
      incidentsOpened: Number(r.incidents_opened),
      falsePositives: Number(r.false_positives),
      heartbeatsReceived: Number(r.heartbeats_received),
      heartbeatsExpected: Number(r.heartbeats_expected)
    };
  }

  async incrementDailyUsage(cameraId: string, dayIst: string, deltas: Partial<Omit<CameraDailyUsage, 'cameraId' | 'dayIst'>>) {
    await this.db.query(
      `insert into public.camera_daily_usage
         (camera_id, day_ist, probes_count, bursts_count, bytes_ingested, stage1_hits, stage2_hits,
          vlm_calls, vlm_input_tokens, vlm_output_tokens, vlm_cost_usd, incidents_opened, false_positives,
          heartbeats_received, heartbeats_expected)
       values ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       on conflict (camera_id, day_ist) do update set
         probes_count = public.camera_daily_usage.probes_count + excluded.probes_count,
         bursts_count = public.camera_daily_usage.bursts_count + excluded.bursts_count,
         bytes_ingested = public.camera_daily_usage.bytes_ingested + excluded.bytes_ingested,
         stage1_hits = public.camera_daily_usage.stage1_hits + excluded.stage1_hits,
         stage2_hits = public.camera_daily_usage.stage2_hits + excluded.stage2_hits,
         vlm_calls = public.camera_daily_usage.vlm_calls + excluded.vlm_calls,
         vlm_input_tokens = public.camera_daily_usage.vlm_input_tokens + excluded.vlm_input_tokens,
         vlm_output_tokens = public.camera_daily_usage.vlm_output_tokens + excluded.vlm_output_tokens,
         vlm_cost_usd = public.camera_daily_usage.vlm_cost_usd + excluded.vlm_cost_usd,
         incidents_opened = public.camera_daily_usage.incidents_opened + excluded.incidents_opened,
         false_positives = public.camera_daily_usage.false_positives + excluded.false_positives,
         heartbeats_received = public.camera_daily_usage.heartbeats_received + excluded.heartbeats_received,
         heartbeats_expected = public.camera_daily_usage.heartbeats_expected + excluded.heartbeats_expected`,
      [
        cameraId,
        dayIst,
        deltas.probesCount ?? 0,
        deltas.burstsCount ?? 0,
        deltas.bytesIngested ?? 0,
        deltas.stage1Hits ?? 0,
        deltas.stage2Hits ?? 0,
        deltas.vlmCalls ?? 0,
        deltas.vlmInputTokens ?? 0,
        deltas.vlmOutputTokens ?? 0,
        deltas.vlmCostUsd ?? 0,
        deltas.incidentsOpened ?? 0,
        deltas.falsePositives ?? 0,
        deltas.heartbeatsReceived ?? 0,
        deltas.heartbeatsExpected ?? 0
      ]
    );
  }

  async getScreeningHealth(now: Date): Promise<ScreeningHealthSummary> {
    const day = istDateString(now);
    const [cams, jobStats, outboxStats, usageRows, dlqScr, dlqOut] = await Promise.all([
      this.listAllCameras(),
      this.db.query<any>(
        `select
           count(*) filter (where status = 'pending')::int as pending,
           count(*) filter (where status = 'leased')::int as leased,
           count(*) filter (where status = 'dlq')::int as dlq,
           extract(epoch from (now() - min(created_at) filter (where status = 'pending')))::int as oldest_age
         from public.screening_jobs`
      ),
      this.db.query<any>(
        `select
           count(*) filter (where status = 'pending')::int as pending,
           count(*) filter (where status = 'dlq')::int as dlq
         from public.notification_outbox`
      ),
      this.db.query<any>(`select * from public.camera_daily_usage where day_ist = $1::date`, [day]),
      this.db.query<any>(
        `select id, frame_id, last_error, attempt, updated_at from public.screening_jobs where status = 'dlq' order by updated_at desc limit 50`
      ),
      this.db.query<any>(
        `select id, channel, last_error, attempt, created_at from public.notification_outbox where status = 'dlq' order by created_at desc limit 50`
      )
    ]);
    const usageMap = new Map(usageRows.rows.map((r) => [r.camera_id as string, r]));
    const perCamera = cams.map((c) => {
      const u = usageMap.get(c.id);
      const fp = Number(u?.false_positives ?? 0);
      const opened = Number(u?.incidents_opened ?? 0);
      return {
        cameraId: c.id,
        propertyId: c.propertyId,
        onlineState: c.onlineState,
        batteryPct: c.batteryPct,
        todayVlmCalls: Number(u?.vlm_calls ?? 0),
        todayVlmCostUsd: Number(Number(u?.vlm_cost_usd ?? 0).toFixed(5)),
        todayFalsePositives: fp,
        falsePositiveRate: fp + opened > 0 ? Number((fp / (fp + opened)).toFixed(3)) : 0,
        lastHeartbeatAt: c.lastHeartbeatAt
      };
    });
    return {
      pendingJobs: Number(jobStats.rows[0]?.pending ?? 0),
      leasedJobs: Number(jobStats.rows[0]?.leased ?? 0),
      dlqScreeningJobs: Number(jobStats.rows[0]?.dlq ?? 0),
      oldestPendingJobAgeS: jobStats.rows[0]?.oldest_age ?? null,
      pendingOutbox: Number(outboxStats.rows[0]?.pending ?? 0),
      dlqOutbox: Number(outboxStats.rows[0]?.dlq ?? 0),
      camerasTotal: cams.length,
      camerasOnline: cams.filter((c) => c.onlineState === 'online').length,
      camerasOffline: cams.filter((c) => c.onlineState === 'offline').length,
      camerasDegraded: cams.filter((c) => c.onlineState === 'degraded').length,
      camerasObscured: cams.filter((c) => c.lensObscured).length,
      camerasLowBattery: cams.filter((c) => c.batteryPct !== null && c.batteryPct < 35).length,
      todayVlmCalls: perCamera.reduce((s, c) => s + c.todayVlmCalls, 0),
      todayVlmCostUsd: Number(perCamera.reduce((s, c) => s + c.todayVlmCostUsd, 0).toFixed(5)),
      todayFalsePositives: perCamera.reduce((s, c) => s + c.todayFalsePositives, 0),
      todayIncidentsOpened: usageRows.rows.reduce((s, r) => s + Number(r.incidents_opened ?? 0), 0),
      perCamera,
      dlqJobs: [
        ...dlqScr.rows.map((r) => ({ id: Number(r.id), kind: 'screening' as const, targetId: r.frame_id, error: r.last_error, attempts: Number(r.attempt), updatedAt: iso(r.updated_at)! })),
        ...dlqOut.rows.map((r) => ({ id: Number(r.id), kind: 'outbox' as const, targetId: r.channel, error: r.last_error, attempts: Number(r.attempt), updatedAt: iso(r.created_at)! }))
      ]
    };
  }

  async recordEvidence(record: EvidenceRecord & { incidentId?: string | null; prevSha256?: string | null; mediaSha256?: string | null }) {
    await this.db.query(
      `insert into public.evidence_records
         (id, property_id, kind, received_at, payload, sha256, signature, key_id, algorithm, incident_id, prev_sha256, media_sha256)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        record.id,
        record.propertyId,
        record.kind,
        record.receivedAt,
        record.payload,
        record.sha256,
        record.signature,
        record.keyId,
        record.algorithm,
        record.incidentId ?? null,
        record.prevSha256 ?? null,
        record.mediaSha256 ?? null
      ]
    );
  }

  async getLatestEvidenceSha256(propertyId: string) {
    const { rows } = await this.db.query<{ sha256: string }>(
      `select sha256 from public.evidence_records where property_id = $1 order by received_at desc, id desc limit 1`,
      [propertyId]
    );
    return rows[0]?.sha256 ?? null;
  }

  async saveWhatsappOtp(otp: { userId: string; propertyId: string; phoneE164: string; codeHash: string; expiresAtIso: string }) {
    await this.db.query(
      `insert into public.whatsapp_otps (user_id, property_id, phone_e164, code_hash, attempts, expires_at)
       values ($1::uuid, $2, $3, $4, 0, $5::timestamptz)
       on conflict (user_id, property_id) do update set
         phone_e164 = excluded.phone_e164,
         code_hash = excluded.code_hash,
         attempts = 0,
         expires_at = excluded.expires_at,
         created_at = now()`,
      [otp.userId, otp.propertyId, otp.phoneE164, otp.codeHash, otp.expiresAtIso]
    );
  }

  async getWhatsappOtp(userId: string, propertyId: string) {
    const { rows } = await this.db.query<{
      phone_e164: string;
      code_hash: string;
      attempts: number;
      expires_at: Date | string;
    }>(
      `select phone_e164, code_hash, attempts, expires_at from public.whatsapp_otps where user_id = $1::uuid and property_id = $2`,
      [userId, propertyId]
    );
    if (!rows[0]) return undefined;
    return {
      phoneE164: rows[0].phone_e164,
      codeHash: rows[0].code_hash,
      attempts: Number(rows[0].attempts),
      expiresAtIso: iso(rows[0].expires_at)!
    };
  }

  async incrementWhatsappOtpAttempt(userId: string, propertyId: string) {
    const { rows } = await this.db.query<{ attempts: number }>(
      `update public.whatsapp_otps set attempts = attempts + 1 where user_id = $1::uuid and property_id = $2 returning attempts`,
      [userId, propertyId]
    );
    return Number(rows[0]?.attempts ?? 0);
  }

  async deleteWhatsappOtp(userId: string, propertyId: string) {
    await this.db.query(`delete from public.whatsapp_otps where user_id = $1::uuid and property_id = $2`, [userId, propertyId]);
  }

  async pruneExpiredOtps(nowIso: string) {
    const res = await this.db.query(`delete from public.whatsapp_otps where expires_at <= $1::timestamptz returning 1`, [nowIso]);
    return res.rows.length;
  }

  async suppressEmail(email: string, reason: 'bounced' | 'complained' | 'manual', providerEventId: string | null = null) {
    await this.db.query(
      `insert into public.email_suppressions (email, reason, provider_event_id, suppressed_at)
       values ($1, $2, $3, now())
       on conflict (email) do update set reason = excluded.reason, provider_event_id = excluded.provider_event_id, suppressed_at = now()`,
      [email.trim().toLowerCase(), reason, providerEventId]
    );
  }

  async isEmailSuppressed(email: string) {
    const { rows } = await this.db.query<{ exists: boolean }>(
      `select exists(select 1 from public.email_suppressions where email = $1) as exists`,
      [email.trim().toLowerCase()]
    );
    return Boolean(rows[0]?.exists);
  }

  async upsertPushSubscription(sub: { id: string; userId: string; endpoint: string; p256dh: string; authSecret: string }) {
    await this.db.query(
      `insert into public.push_subscriptions (id, user_id, endpoint, p256dh, auth_secret)
       values ($1, $2::uuid, $3, $4, $5)
       on conflict (endpoint) do update set
         user_id = excluded.user_id,
         p256dh = excluded.p256dh,
         auth_secret = excluded.auth_secret`,
      [sub.id, sub.userId, sub.endpoint, sub.p256dh, sub.authSecret]
    );
  }

  async listPushSubscriptions(userId: string) {
    const { rows } = await this.db.query<{
      id: string;
      user_id: string;
      endpoint: string;
      p256dh: string;
      auth_secret: string;
      created_at: Date | string;
    }>(
      `select id, user_id, endpoint, p256dh, auth_secret, created_at
         from public.push_subscriptions
        where user_id = $1::uuid
        order by created_at desc`,
      [userId]
    );
    return resMapPush(rows);
  }

  async deletePushSubscription(endpoint: string, userId?: string) {
    const { rows } = userId
      ? await this.db.query<{ id: string }>(
          `delete from public.push_subscriptions where endpoint = $1 and user_id = $2::uuid returning id`,
          [endpoint, userId]
        )
      : await this.db.query<{ id: string }>(
          `delete from public.push_subscriptions where endpoint = $1 returning id`,
          [endpoint]
        );
    return rows.length > 0;
  }

  async pruneRateLimitBuckets(cutoffIso: string) {
    const res = await this.db.query(`delete from public.rate_limit_buckets where hit_at <= $1::timestamptz returning 1`, [cutoffIso]);
    return res.rows.length;
  }

  async countActiveIncidentsByProperty(propertyIds?: string[]) {
    const params: unknown[] = [OPEN_INCIDENT_STATUSES];
    const filter = propertyIds?.length ? (params.push(propertyIds), `and property_id = any($2::text[])`) : '';
    const { rows } = await this.db.query<{ property_id: string; cnt: number }>(
      `select property_id, count(*)::int as cnt from public.incidents
        where status = any($1::text[]) ${filter}
        group by property_id`,
      params
    );
    const out: Record<string, number> = {};
    for (const r of rows) out[r.property_id] = Number(r.cnt);
    return out;
  }

  async listFleetSnapshot(includeCredentials: boolean) {
    const cameras = await this.listAllCameras();
    if (cameras.length === 0) return [];
    const camIds = cameras.map((c) => c.id);

    const [credRes, zoneRes, frameRes, baseRes] = await Promise.all([
      includeCredentials
        ? this.db.query<{
            id: string; camera_id: string; kind: CredentialKind; key_identifier: string; status: CredentialStatus;
            expires_at: Date | string | null; revoked_at: Date | string | null; last_used_at: Date | string | null; created_at: Date | string;
          }>(
            `select id, camera_id, kind, key_identifier, status, expires_at, revoked_at, last_used_at, created_at
               from public.camera_credentials where camera_id = any($1::text[]) order by created_at desc`,
            [camIds]
          )
        : Promise.resolve({ rows: [] as never[] }),
      this.db.query<any>(
        `select * from public.camera_zones where camera_id = any($1::text[]) and active = true order by id`,
        [camIds]
      ),
      this.db.query<any>(
        `select distinct on (camera_id) * from public.camera_frames
          where camera_id = any($1::text[]) order by camera_id, server_received_at desc`,
        [camIds]
      ),
      this.db.query<any>(
        `select distinct on (camera_id) * from public.camera_baselines
          where camera_id = any($1::text[]) and is_active = true order by camera_id, created_at desc`,
        [camIds]
      )
    ]);

    const credsByCam = new Map<string, CameraCredentialMeta[]>();
    for (const r of credRes.rows as any[]) {
      const list = credsByCam.get(r.camera_id) ?? [];
      list.push({
        id: r.id,
        cameraId: r.camera_id,
        kind: r.kind,
        keyIdentifier: r.key_identifier,
        status: r.status,
        expiresAt: iso(r.expires_at),
        revokedAt: iso(r.revoked_at),
        lastUsedAt: iso(r.last_used_at),
        createdAt: iso(r.created_at)!
      });
      credsByCam.set(r.camera_id, list);
    }
    const zonesByCam = new Map<string, CameraZone[]>();
    for (const r of zoneRes.rows) {
      const list = zonesByCam.get(r.camera_id) ?? [];
      list.push({
        id: r.id,
        cameraId: r.camera_id,
        version: Number(r.version),
        name: r.name,
        zoneType: r.zone_type,
        polygon: r.polygon,
        minAreaPct: Number(r.min_area_pct),
        ssimDeltaThreshold: Number(r.ssim_delta_threshold),
        active: Boolean(r.active),
        createdAt: iso(r.created_at)!
      });
      zonesByCam.set(r.camera_id, list);
    }
    const frameByCam = new Map<string, CameraFrame>();
    for (const r of frameRes.rows) frameByCam.set(r.camera_id, toFrame(r));
    const baseByCam = new Map<string, CameraBaseline>();
    for (const r of baseRes.rows) {
      baseByCam.set(r.camera_id, {
        id: r.id,
        cameraId: r.camera_id,
        lightingRegime: r.lighting_regime,
        frameId: r.frame_id,
        storageKey: r.storage_key,
        sha256Masked: r.sha256_masked,
        isActive: Boolean(r.is_active),
        approvedSource: r.approved_source,
        createdAt: iso(r.created_at)!
      });
    }

    return cameras.map((camera) => ({
      camera,
      credentials: credsByCam.get(camera.id) ?? [],
      zones: zonesByCam.get(camera.id) ?? [],
      latestFrame: frameByCam.get(camera.id) ?? null,
      baseline: baseByCam.get(camera.id) ?? null
    }));
  }
}

export { getLightingRegime };

function resMapPush(
  rows: { id: string; user_id: string; endpoint: string; p256dh: string; auth_secret: string; created_at: Date | string }[]
) {
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    authSecret: r.auth_secret,
    createdAt: iso(r.created_at)!
  }));
}
