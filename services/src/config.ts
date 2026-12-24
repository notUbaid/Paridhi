import type { ContactInfo } from '../../shared/types.js';
import { MemoryLoginLimiter, PostgresLoginLimiter, isHosted, readDoorConfig, type DoorConfig } from './admin/auth.js';
import { LoginVault, MemoryLinkRows, PostgresLinkRows, type CameraLinksDeps } from './admin/cameraLinks.js';
import type { AdminConfig } from './admin/router.js';
import { listServices } from './admin/services.js';
import { LocalAdminStore, PostgresAdminStore, type AdminStore } from './admin/store.js';
import { createSupabaseVerifier, type TokenVerifier } from './auth.js';
import { MemoryCameraStore, PostgresCameraStore, type CameraStore } from './cameraStore.js';
import { createPgDatabase, type Database } from './db.js';
import { MemoryPlotRequestSink, SupabasePlotRequestSink, type PlotRequestSink } from './plotRequests.js';
import { SAMPLE_ASSIGNMENTS, SAMPLE_STAFF, createSeedProperties } from './seed.js';
import { MemoryObjectStorage, S3ObjectStorage, type ObjectStorage } from './storage.js';
import { MemoryStore, PostgresStore, type Store } from './store.js';

export interface AuthConfig {
  verify: TokenVerifier;
  /** Public values the web app needs to show the sign-in form. */
  supabaseUrl: string;
  publishableKey: string;
}

export interface AppConfig {
  /** Sample plots served at /api/demo to anyone. Null turns the demo off. */
  demo: Store | null;
  /** Sample camera network store for /api/demo. */
  demoCameras?: CameraStore | null;
  /** Customer data. Null until a database is configured; then `auth` is required. */
  store: Store | null;
  /** Normalized camera/screening/incident/outbox repository (Postgres in prod, memory in tests). */
  cameraStore?: CameraStore | null;
  /** Private object storage (Cloudflare R2 / MinIO in prod, memory in tests/demo). */
  storage?: ObjectStorage | null;
  /** Sign-in for owners and staff. Required whenever `store` is set. */
  auth: AuthConfig | null;
  /** Where website plot requests go when there is no `store`. */
  plotRequests: PlotRequestSink;
  contact: ContactInfo;
  /** Shared secret camera devices send as "Authorization: Bearer <token>". Device ingest is off without it. */
  deviceToken: string | null;
  /** Ed25519 private key for signing evidence. Without it a throwaway key is generated at startup. */
  signingKey: string | null;
  appBaseUrl?: string;
  opsAlertEmail?: string | null;
  opsWebhookUrl?: string | null;
  opsWebhookSecret?: string | null;
  emailWebhookSecret?: string | null;
  allowPrivateWebhooks?: boolean;
  whatsappAppSecret?: string | null;
  whatsappVerifyToken?: string | null;
  /** The private admin panel. Null keeps it off, and its address looks like any other missing page. */
  admin?: AdminConfig | null;
  /** Where content saved in the admin panel is kept. The website shows it even while the panel is off. */
  siteStore?: AdminStore | null;
  /** For cameras connected by their IP address. */
  cameraLinks?: Omit<CameraLinksDeps, 'cameraStore' | 'storage'> | null;
  /** Clock override, used by tests. */
  now?: () => Date;
}

const value = (env: NodeJS.ProcessEnv, name: string) => env[name]?.trim() || null;

export function createDemoStore(now = new Date()): MemoryStore {
  return new MemoryStore({ properties: () => createSeedProperties(now), staff: SAMPLE_STAFF, assignments: SAMPLE_ASSIGNMENTS });
}

export function createDemoCameraStore(now = new Date()): MemoryCameraStore {
  const store = new MemoryCameraStore();
  // Seed synchronously via cached initial data? Keep async helper exported and also attach ready promise.
  const ready = seedDemoCameras(store, now);
  (store as MemoryCameraStore & { ready?: Promise<void> }).ready = ready;
  return store;
}

export async function seedDemoCameras(store: MemoryCameraStore, now = new Date()): Promise<void> {
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const dayIst = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const demoConfigs = [
    {
      id: 'cam-shamshabad-01',
      propertyId: 'prop-shamshabad-412',
      deviceModel: 'Hikvision DS-2XS6A25G0 4G Solar',
      carrier: 'Airtel IoT 4G',
      poleHeightMeters: 4.8,
      lat: 17.2403,
      lng: 78.4294,
      headingDeg: 135,
      batteryPct: 94,
      signalDbm: -74,
      probesCount: 1420,
      vlmCalls: 2,
      vlmCostUsd: 0.0009
    },
    {
      id: 'cam-devanahalli-01',
      propertyId: 'prop-devanahalli-88',
      deviceModel: 'CP Plus Orange+ Solar 4G',
      carrier: 'Jio IoT 4G',
      poleHeightMeters: 4.6,
      lat: 13.2483,
      lng: 77.7126,
      headingDeg: 210,
      batteryPct: 88,
      signalDbm: -78,
      probesCount: 1180,
      vlmCalls: 3,
      vlmCostUsd: 0.0014
    },
    {
      id: 'cam-mohali-01',
      propertyId: 'prop-mohali-122',
      deviceModel: 'Reolink Go PT Plus 4G Solar',
      carrier: 'Airtel IoT 4G',
      poleHeightMeters: 4.8,
      lat: 30.6425,
      lng: 76.7865,
      headingDeg: 90,
      batteryPct: 96,
      signalDbm: -71,
      probesCount: 1290,
      vlmCalls: 1,
      vlmCostUsd: 0.0004
    }
  ];

  for (const cfg of demoConfigs) {
    await store.createCamera({
      id: cfg.id,
      propertyId: cfg.propertyId,
      vendorAdapter: 'http_push',
      deviceModel: cfg.deviceModel,
      carrier: cfg.carrier,
      poleHeightMeters: cfg.poleHeightMeters,
      lat: cfg.lat,
      lng: cfg.lng,
      headingDeg: cfg.headingDeg,
      samplingProfile: 'solar_adaptive',
      heartbeatIntervalS: 60,
      offlineThresholdS: 120,
      dailyVlmBudget: 40,
      hourlyVlmLimit: 15
    });
    await store.updateCamera(cfg.id, {
      status: 'active',
      onlineState: 'online',
      batteryPct: cfg.batteryPct,
      solarCharging: true,
      signalDbm: cfg.signalDbm,
      tempC: 32.8,
      tamperSwitchNormal: true,
      lastHeartbeatAt: ago(1),
      lastFrameAt: ago(14),
      lastOnlineTransitionAt: ago(1440)
    });
    await store.replaceZones(
      cfg.id,
      [
        { name: 'Plot interior', zoneType: 'include_roi', polygon: [[0.08, 0.25], [0.92, 0.25], [0.95, 0.92], [0.05, 0.92]], minAreaPct: 1.8, ssimDeltaThreshold: 0.18 },
        { name: 'Peg P1 (NE corner)', zoneType: 'boundary_peg', polygon: [[0.68, 0.3], [0.88, 0.3], [0.88, 0.52], [0.68, 0.52]], minAreaPct: 0.5, ssimDeltaThreshold: 0.14 },
        { name: 'Public approach road (masked)', zoneType: 'exclude_privacy', polygon: [[0, 0], [1, 0], [1, 0.2], [0, 0.2]], minAreaPct: 100, ssimDeltaThreshold: 0.9 }
      ],
      null
    );
    await store.incrementDailyUsage(cfg.id, dayIst, {
      probesCount: cfg.probesCount,
      burstsCount: cfg.vlmCalls,
      bytesIngested: cfg.probesCount * 6144,
      stage1Hits: cfg.vlmCalls * 5,
      stage2Hits: cfg.vlmCalls,
      vlmCalls: cfg.vlmCalls,
      vlmInputTokens: cfg.vlmCalls * 1500,
      vlmOutputTokens: cfg.vlmCalls * 220,
      vlmCostUsd: cfg.vlmCostUsd,
      heartbeatsReceived: 712
    });
  }

  // Seed one realistic sample pending review incident on Devanahalli so owners can explore quick-respond in /demo.
  await store.upsertOrOpenIncident(
    {
      id: 'inc-demo-dev-01',
      propertyId: 'prop-devanahalli-88',
      cameraId: 'cam-devanahalli-01',
      incidentType: 'VEHICLE_ON_PLOT',
      severity: 'MEDIUM',
      status: 'OPS_TRIAGE',
      title: 'Utility vehicle paused near east road boundary (sample)',
      summary: 'A parked pickup appeared inside the east layout boundary for 4 minutes. Ops is reviewing before escalating.',
      confidence: 0.86,
      firstFrameId: null,
      latestFrameId: null,
      dedupeBucket: 'demo:dev:vehicle:1'
    },
    {
      fromStatus: null,
      toStatus: 'OPS_TRIAGE',
      actorKind: 'worker',
      actorUserId: null,
      reason: 'sample_demo_event',
      metadata: { demo: true }
    }
  );
}

export function loadObjectStorage(env: NodeJS.ProcessEnv, { requirePersistent = false } = {}): ObjectStorage {
  const endpoint = value(env, 'R2_ENDPOINT');
  const bucket = value(env, 'R2_BUCKET');
  const accessKeyId = value(env, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = value(env, 'R2_SECRET_ACCESS_KEY');
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return new S3ObjectStorage({
      endpoint,
      publicBaseUrl: value(env, 'R2_PUBLIC_ENDPOINT'),
      bucket,
      accessKeyId,
      secretAccessKey,
      region: value(env, 'R2_REGION') ?? 'auto',
      forcePathStyle: value(env, 'R2_FORCE_PATH_STYLE') !== 'false'
    });
  }
  if (requirePersistent && value(env, 'PARIDHI_ALLOW_MEMORY_STORAGE') !== 'true') {
    throw new Error(
      'DATABASE_URL is set, so R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are required ' +
        '(set PARIDHI_ALLOW_MEMORY_STORAGE=true only for ephemeral local runs).'
    );
  }
  return new MemoryObjectStorage();
}

/** "+91 98000 00000" becomes "919800000000", the form wa.me links need. */
function whatsappNumber(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) throw new Error('PARIDHI_CONTACT_WHATSAPP must be a phone number with its country code');
  return digits;
}

/**
 * The admin panel's settings. A mistake in them turns the panel off, never the website.
 * Without a database it runs on your own computer only, where nobody else can reach it.
 */
function loadAdmin(env: NodeJS.ProcessEnv, db: Database | null, localFile?: string): Pick<AppConfig, 'admin' | 'siteStore' | 'cameraLinks'> {
  const siteStore = db ? new PostgresAdminStore(db) : isHosted(env) ? null : new LocalAdminStore(localFile);
  let door: DoorConfig | null = null;
  let vault: LoginVault | null = null;
  try {
    door = readDoorConfig(env);
    const key = value(env, 'PARIDHI_CAMERA_KEY');
    vault = key ? new LoginVault(key) : null;
  } catch (error) {
    console.error(`[paridhi] The admin panel is off: ${(error as Error).message}`);
    return { admin: null, siteStore, cameraLinks: null };
  }
  if (!door) return { admin: null, siteStore, cameraLinks: null };
  if (!siteStore) {
    console.error('[paridhi] The admin panel is off: on a hosted server it needs DATABASE_URL.');
    return { admin: null, siteStore, cameraLinks: null };
  }
  return {
    siteStore,
    admin: { door, store: siteStore, limiter: db ? new PostgresLoginLimiter(db) : new MemoryLoginLimiter(), services: listServices(env) },
    cameraLinks: vault && {
      vault,
      rows: db ? new PostgresLinkRows(db) : new MemoryLinkRows(),
      // Your own computer may reach cameras on its own network; a hosted server only public addresses.
      policy: door.hosted ? 'public' : 'site',
      ffmpeg: value(env, 'FFMPEG_PATH')
    }
  };
}

/**
 * The sample plots at /demo are always available (set PARIDHI_DEMO=off to remove them).
 * Customer accounts need DATABASE_URL plus SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY for sign-in.
 * Without a database, website plot requests are still saved through Supabase when SUPABASE_URL
 * and SUPABASE_PUBLISHABLE_KEY are set.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, { localFile }: { localFile?: string } = {}): AppConfig {
  const databaseUrl = value(env, 'DATABASE_URL');
  const supabaseUrl = value(env, 'SUPABASE_URL');
  const publishableKey = value(env, 'SUPABASE_PUBLISHABLE_KEY');
  const storage = loadObjectStorage(env, { requirePersistent: Boolean(databaseUrl) });

  const base = {
    demo: value(env, 'PARIDHI_DEMO') === 'off' ? null : createDemoStore(),
    demoCameras: value(env, 'PARIDHI_DEMO') === 'off' ? null : createDemoCameraStore(),
    storage,
    contact: { whatsapp: whatsappNumber(value(env, 'PARIDHI_CONTACT_WHATSAPP')), email: value(env, 'PARIDHI_CONTACT_EMAIL') },
    deviceToken: value(env, 'PARIDHI_DEVICE_TOKEN'),
    signingKey: value(env, 'PARIDHI_SIGNING_KEY'),
    appBaseUrl: value(env, 'PARIDHI_APP_URL') ?? 'http://localhost:4000',
    opsAlertEmail: value(env, 'OPS_ALERT_EMAIL'),
    opsWebhookUrl: value(env, 'OPS_WEBHOOK_URL'),
    opsWebhookSecret: value(env, 'OPS_WEBHOOK_SECRET'),
    emailWebhookSecret: value(env, 'EMAIL_WEBHOOK_SECRET'),
    allowPrivateWebhooks: value(env, 'ALLOW_PRIVATE_WEBHOOKS') === 'true',
    whatsappAppSecret: value(env, 'WHATSAPP_APP_SECRET'),
    whatsappVerifyToken: value(env, 'WHATSAPP_VERIFY_TOKEN')
  };

  if (!databaseUrl) {
    return {
      ...base,
      ...loadAdmin(env, null, localFile),
      store: null,
      cameraStore: null,
      auth: null,
      plotRequests:
        supabaseUrl && publishableKey ? new SupabasePlotRequestSink(supabaseUrl, publishableKey) : new MemoryPlotRequestSink()
    };
  }

  if (!supabaseUrl || !publishableKey) {
    // Never serve real data without sign-in.
    throw new Error('DATABASE_URL is set, so SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are required for sign-in.');
  }

  const db = createPgDatabase(databaseUrl);
  const store = new PostgresStore(db);
  const cameraStore = new PostgresCameraStore(db);
  return {
    ...base,
    ...loadAdmin(env, db),
    store,
    cameraStore,
    plotRequests: store,
    auth: {
      verify: createSupabaseVerifier(supabaseUrl, value(env, 'SUPABASE_JWT_SECRET')),
      supabaseUrl,
      publishableKey
    }
  };
}
