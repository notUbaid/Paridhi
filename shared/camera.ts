/**
 * Camera screening network, incident lifecycle, and notification data contracts
 * shared across services/ (API & control workers), web/ (React client), and
 * mirrored in workers/screener/ (Python Pydantic models).
 *
 * All timestamps are ISO 8601 strings in UTC.
 */

export type CameraStatus = 'provisioning' | 'active' | 'paused' | 'decommissioned';
export type CameraVendorAdapter = 'http_push' | 'ftp_relay' | 'rtsp_pull';
export type SamplingProfile = 'solar_adaptive' | 'rtsp_continuous' | 'low_power_monsoon' | 'pir_only';
export type CameraOnlineState = 'online' | 'degraded' | 'offline';
export type LightingRegime = 'day_clear' | 'day_overcast' | 'dusk_dawn' | 'night_ir';

export type CredentialKind = 'bearer_sha256' | 'ed25519_pubkey' | 'ftp_secret_hash';
export type CredentialStatus = 'active' | 'grace' | 'revoked';

export type ZoneType =
  | 'include_roi'
  | 'exclude_privacy'
  | 'exclude_foliage'
  | 'boundary_peg'
  | 'entrance_gate';

export type FrameTier = 'probe' | 'keyframe' | 'burst' | 'evidence' | 'crop';
export type ScreeningStage = '0_liveness' | '1_cv' | '2_onnx' | '3_vlm';
export type ScreeningDecision = 'suppressed' | 'escalated' | 'incident' | 'audit_only' | 'error';

export type VlmClassification =
  | 'MATERIAL_DUMPING'
  | 'VEHICLE_ON_PLOT'
  | 'EXCAVATION_OR_GRADING'
  | 'NEW_STRUCTURE'
  | 'BOUNDARY_PEG_MOVED'
  | 'FENCE_OR_SIGN_DAMAGE'
  | 'TRESPASS_PERSON'
  | 'LIVESTOCK_BENIGN'
  | 'VEGETATION_OR_WEATHER'
  | 'SHADOW_OR_LIGHTING'
  | 'AUTHORIZED_INSPECTION'
  | 'CAMERA_TAMPER'
  | 'INCONCLUSIVE';

export type ThreatLevel = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type IncidentSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type IncidentType =
  | 'MATERIAL_DUMPING'
  | 'VEHICLE_ON_PLOT'
  | 'EXCAVATION_OR_GRADING'
  | 'NEW_STRUCTURE'
  | 'BOUNDARY_PEG_MOVED'
  | 'FENCE_OR_SIGN_DAMAGE'
  | 'TRESPASS_PERSON'
  | 'CAMERA_TAMPER'
  | 'HEARTBEAT_OFFLINE'
  | 'LENS_OBSCURED'
  | 'INCONCLUSIVE';

export type IncidentStatus =
  | 'DETECTED'
  | 'SCREENING'
  | 'OPEN'
  | 'OPS_TRIAGE'
  | 'CONFIRMED'
  | 'FALSE_POSITIVE'
  | 'AUTHORIZED'
  | 'INSPECTOR_DISPATCHED'
  | 'RESOLVED';

export type RecommendedAction =
  | 'LOG_ONLY'
  | 'MONITOR_NEXT_WINDOW'
  | 'OPS_REVIEW'
  | 'DISPATCH_INSPECTOR'
  | 'URGENT_OWNER_AND_OPS';

export type ReviewVerdict = 'confirmed' | 'false_positive' | 'authorized' | 'inconclusive';
export type OwnerIncidentResponse = 'authorized' | 'not_me' | 'acknowledged';
export type NotificationChannel = 'email' | 'whatsapp' | 'sms' | 'push' | 'ops_webhook';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'delivered' | 'suppressed' | 'failed' | 'dlq';
export type DigestCadence = 'off' | 'daily' | 'weekly';

/** Normalized [x, y] coordinate in [0, 1] relative to image width/height. */
export type NormalizedPoint = [number, number];

export interface CameraConfig {
  dayProbeBaseSeconds?: number;
  nightProbeBaseSeconds?: number;
  lowPowerProbeBaseSeconds?: number;
  jitterMinFactor?: number;
  jitterMaxFactor?: number;
  fastDiffThreshold?: number;
  slowDiffThreshold?: number;
  burstFramesOnHit?: number;
  shadowAuditSampleRate?: number;
  globalDailyVlmSpendCapUsd?: number;
}

export interface CameraRecord {
  id: string;
  propertyId: string;
  status: CameraStatus;
  vendorAdapter: CameraVendorAdapter;
  deviceModel: string;
  firmwareVersion: string;
  carrier: string;
  poleHeightMeters: number;
  lat: number;
  lng: number;
  headingDeg: number | null;
  samplingProfile: SamplingProfile;
  onlineState: CameraOnlineState;
  batteryPct: number | null;
  solarCharging: boolean;
  signalDbm: number | null;
  tempC: number | null;
  tamperSwitchNormal: boolean;
  lensObscured: boolean;
  cameraShifted: boolean;
  heartbeatIntervalS: number;
  offlineThresholdS: number;
  lastHeartbeatAt: string | null;
  lastFrameAt: string | null;
  lastMotionAt: string | null;
  lastOnlineTransitionAt: string | null;
  dailyVlmBudget: number;
  hourlyVlmLimit: number;
  dailyByteBudget: number;
  config: CameraConfig;
  createdAt: string;
  updatedAt: string;
}

export interface CameraCredentialMeta {
  id: string;
  cameraId: string;
  kind: CredentialKind;
  keyIdentifier: string;
  status: CredentialStatus;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CameraZone {
  id: string;
  cameraId: string;
  version: number;
  name: string;
  zoneType: ZoneType;
  polygon: NormalizedPoint[];
  minAreaPct: number;
  ssimDeltaThreshold: number;
  active: boolean;
  createdAt: string;
}

export interface CameraBaseline {
  id: string;
  cameraId: string;
  lightingRegime: LightingRegime;
  frameId: string | null;
  storageKey: string;
  sha256Masked: string;
  isActive: boolean;
  approvedSource: 'install' | 'ops_manual' | 'auto_clear_72h';
  createdAt: string;
}

export interface CameraHeartbeat {
  cameraId: string;
  serverReceivedAt: string;
  deviceAt: string | null;
  clockSkewMs: number | null;
  batteryPct: number | null;
  solarCharging: boolean;
  signalDbm: number | null;
  tempC: number | null;
  tamperOk: boolean;
  samplingProfile: SamplingProfile;
  uploadQueueDepth: number;
}

export interface CameraFrame {
  id: string;
  cameraId: string;
  propertyId: string;
  idempotencyKey: string;
  tier: FrameTier;
  storageBucket: string;
  storageKey: string;
  contentType: 'image/jpeg' | 'image/webp' | 'image/png' | 'video/mp4';
  width: number | null;
  height: number | null;
  sizeBytes: number;
  sha256Raw: string;
  sha256Masked: string | null;
  privacyMaskVersion: number;
  lightingRegime: LightingRegime | null;
  deviceCapturedAt: string | null;
  serverReceivedAt: string;
  clockSkewMs: number | null;
  backfilled: boolean;
  isAuthorizedWindow: boolean;
  retentionLock: boolean;
  expiresAt: string | null;
  deletedFromStorageAt: string | null;
  burstGroupId: string | null;
}

export interface ObservedObject {
  label: string;
  zone: string;
  count: number;
  confidence: number;
}

export interface VlmVerdict {
  schemaVersion: '1.0';
  classification: VlmClassification;
  threatLevel: ThreatLevel;
  confidence: number;
  isPersistentChange: boolean;
  summary: string;
  observedObjects: ObservedObject[];
  differsFromBaseline: boolean;
  recommendedAction: RecommendedAction;
  reasoningBrief: string;
  allowBaselineUpdate: boolean;
}

export interface CvMetrics {
  alignmentShiftPx?: number;
  alignmentAngleDeg?: number;
  meanLuma?: number;
  lumaDelta?: number;
  blurScore?: number;
  changedAreaPct?: number;
  changedTileCount?: number;
  fastScore?: number;
  slowScore?: number;
  blackout?: boolean;
  occluded?: boolean;
  frozen?: boolean;
  shifted?: boolean;
  lowVisibility?: boolean;
  burstConfirmed?: boolean;
  lightingRegime?: LightingRegime;
}

export interface DetectionBox {
  label: string;
  confidence: number;
  bbox: [number, number, number, number];
  trackId?: number;
  dwellSeconds?: number;
  zone?: string;
}

export interface ScreeningRun {
  id: string;
  frameId: string;
  cameraId: string;
  propertyId: string;
  stageReached: ScreeningStage;
  decision: ScreeningDecision;
  suppressReason: string | null;
  cvMetrics: CvMetrics | null;
  detections: DetectionBox[] | null;
  vlmVerdict: VlmVerdict | null;
  vlmProvider: string | null;
  vlmModel: string | null;
  promptVersion: string | null;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMsTotal: number;
  isShadowAudit: boolean;
  createdAt: string;
}

export interface IncidentFrameRef {
  frameId: string;
  role: 'trigger' | 'burst' | 'crop' | 'contact_sheet' | 'pre_offline';
  boxes: DetectionBox[] | null;
  url: string | null;
  capturedAt: string;
  sha256: string | null;
}

export interface IncidentEvent {
  id: number;
  incidentId: string;
  fromStatus: IncidentStatus | null;
  toStatus: IncidentStatus;
  actorKind: 'system' | 'worker' | 'ops' | 'inspector' | 'advocate' | 'owner';
  actorUserId: string | null;
  reason: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CameraIncident {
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
  baselineId: string | null;
  zoneId: string | null;
  dedupeBucket: string;
  frameCount: number;
  evidenceRecordId: string | null;
  reviewVerdict: ReviewVerdict | null;
  falsePositiveReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  ownerResponse: OwnerIncidentResponse | null;
  ownerRespondedAt: string | null;
  slaDueAt: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnrichedCameraIncident extends CameraIncident {
  frames: IncidentFrameRef[];
  baselineUrl: string | null;
  latestScreening: ScreeningRun | null;
}

export interface AuthorizedWindow {
  id: string;
  propertyId: string;
  actorUserId: string | null;
  reason: string;
  startsAt: string;
  endsAt: string;
  createdAt: string;
}

export interface NotificationPreference {
  userId: string;
  propertyId: string;
  emailEnabled: boolean;
  whatsappEnabled: boolean;
  whatsappPhoneE164: string | null;
  whatsappVerifiedAt: string | null;
  smsFallbackEnabled: boolean;
  smsPhoneE164: string | null;
  pushEnabled: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  bypassQuietForCritical: boolean;
  digestCadence: DigestCadence;
  updatedAt: string;
}

export interface OutboxEntry {
  id: number;
  incidentId: string | null;
  propertyId: string;
  recipientUserId: string | null;
  recipientAddress: string;
  channel: NotificationChannel;
  templateKey: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  priority: number;
  status: OutboxStatus;
  providerMessageId: string | null;
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export interface CameraDailyUsage {
  cameraId: string;
  dayIst: string;
  probesCount: number;
  burstsCount: number;
  bytesIngested: number;
  stage1Hits: number;
  stage2Hits: number;
  vlmCalls: number;
  vlmInputTokens: number;
  vlmOutputTokens: number;
  vlmCostUsd: number;
  incidentsOpened: number;
  falsePositives: number;
  heartbeatsReceived: number;
  heartbeatsExpected: number;
}

export interface CameraView {
  camera: CameraRecord;
  zones: CameraZone[];
  latestFrameUrl: string | null;
  latestFrameAt: string | null;
  baselineUrl: string | null;
  baselineAt: string | null;
  privacyMaskActive: boolean;
  activeAuthorizedWindow: AuthorizedWindow | null;
  recentHeartbeats: CameraHeartbeat[];
  openIncidentCount: number;
  todayUsage: CameraDailyUsage | null;
}

export interface ScreeningHealthSummary {
  pendingJobs: number;
  leasedJobs: number;
  dlqScreeningJobs: number;
  oldestPendingJobAgeS: number | null;
  pendingOutbox: number;
  dlqOutbox: number;
  camerasTotal: number;
  camerasOnline: number;
  camerasOffline: number;
  camerasDegraded: number;
  camerasObscured: number;
  camerasLowBattery: number;
  todayVlmCalls: number;
  todayVlmCostUsd: number;
  todayFalsePositives: number;
  todayIncidentsOpened: number;
  perCamera: {
    cameraId: string;
    propertyId: string;
    onlineState: CameraOnlineState;
    batteryPct: number | null;
    todayVlmCalls: number;
    todayVlmCostUsd: number;
    todayFalsePositives: number;
    falsePositiveRate: number;
    lastHeartbeatAt: string | null;
  }[];
  dlqJobs: {
    id: number;
    kind: 'screening' | 'outbox';
    targetId: string;
    error: string | null;
    attempts: number;
    updatedAt: string;
  }[];
}

export const FALSE_POSITIVE_REASONS = [
  'swaying_foliage',
  'cloud_shadow',
  'livestock_cattle',
  'stray_animal',
  'passing_headlights',
  'rain_or_fog',
  'insect_or_spiderweb',
  'authorized_person',
  'neighbor_activity_outside_plot',
  'other'
] as const;

export type FalsePositiveReason = (typeof FALSE_POSITIVE_REASONS)[number];

export const OPEN_INCIDENT_STATUSES: IncidentStatus[] = [
  'DETECTED',
  'SCREENING',
  'OPEN',
  'OPS_TRIAGE',
  'CONFIRMED',
  'INSPECTOR_DISPATCHED'
];

export interface PropertyHealthDigest {
  propertyId: string;
  propertyName: string;
  cadence: Exclude<DigestCadence, 'off'>;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  status: 'ALL_CLEAR' | 'QUIET_ACTIVITY' | 'ATTENTION';
  headline: string;
  narrative: string;
  summarySource: 'groq' | 'template';
  routineLogs: {
    total: number;
    camera: number;
    inspections: number;
    registry: number;
    legal: number;
    items: { at: string; category: string; title: string; description: string }[];
  };
  immediateAlerts: {
    open: number;
    totalInWindow: number;
    critical: number;
    high: number;
    items: { id: string; title: string; severity: IncidentSeverity; status: IncidentStatus; createdAt: string }[];
  };
  cameras: {
    total: number;
    online: number;
    offline: number;
    obscuredOrShifted: number;
    minBatteryPct: number | null;
    vlmCallsToday: number;
    estimatedCostUsdToday: number;
  };
  legalPosture: {
    caveatState: string;
    caveatDaysRemaining: number | null;
    nextVisitDue: string;
    latestVisitAt: string | null;
    documentCount: number;
  };
}
