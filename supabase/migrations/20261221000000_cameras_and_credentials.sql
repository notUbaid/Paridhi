-- Cameras, per-device credentials, ROI & DPDP privacy zones, baselines, rolling heartbeats,
-- and authorized maintenance/inspection windows.
--
-- As with all Paridhi tables, only the API/worker database connection reads and writes these
-- tables. RLS is enabled with no policies and all grants to anon/authenticated are revoked.

create table public.cameras (
  id text primary key,
  property_id text not null references public.properties (id) on delete restrict,
  status text not null default 'provisioning'
    check (status in ('provisioning', 'active', 'paused', 'decommissioned')),
  vendor_adapter text not null
    check (vendor_adapter in ('http_push', 'ftp_relay', 'rtsp_pull')),
  device_model text not null check (char_length(device_model) between 1 and 120),
  firmware_version text not null default '' check (char_length(firmware_version) <= 60),
  carrier text not null default '' check (char_length(carrier) <= 60),
  pole_height_meters numeric(4,2) not null default 4.5 check (pole_height_meters between 1 and 20),
  lat double precision not null check (lat between 6 and 37),
  lng double precision not null check (lng between 68 and 98),
  heading_deg numeric(5,1) check (heading_deg is null or heading_deg between 0 and 360),
  sampling_profile text not null default 'solar_adaptive'
    check (sampling_profile in ('solar_adaptive', 'rtsp_continuous', 'low_power_monsoon', 'pir_only')),
  online_state text not null default 'offline'
    check (online_state in ('online', 'degraded', 'offline')),
  battery_pct smallint check (battery_pct is null or battery_pct between 0 and 100),
  solar_charging boolean not null default false,
  signal_dbm smallint check (signal_dbm is null or signal_dbm between -140 and 0),
  temp_c numeric(4,1) check (temp_c is null or temp_c between -30 and 90),
  tamper_switch_normal boolean not null default true,
  lens_obscured boolean not null default false,
  camera_shifted boolean not null default false,
  heartbeat_interval_s integer not null default 60 check (heartbeat_interval_s between 15 and 3600),
  offline_threshold_s integer not null default 120 check (offline_threshold_s between 45 and 7200),
  last_heartbeat_at timestamptz,
  last_frame_at timestamptz,
  last_motion_at timestamptz,
  last_online_transition_at timestamptz,
  daily_vlm_budget integer not null default 40 check (daily_vlm_budget between 0 and 1000),
  hourly_vlm_limit integer not null default 15 check (hourly_vlm_limit between 0 and 200),
  daily_byte_budget bigint not null default 209715200 check (daily_byte_budget >= 0),
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index cameras_property_idx on public.cameras (property_id);
create index cameras_watchdog_idx on public.cameras (status, online_state, last_heartbeat_at)
  where status = 'active';

create table public.camera_credentials (
  id text primary key,
  camera_id text not null references public.cameras (id) on delete cascade,
  kind text not null check (kind in ('bearer_sha256', 'ed25519_pubkey', 'ftp_secret_hash')),
  key_identifier text not null unique check (char_length(key_identifier) between 4 and 64),
  secret_hash text not null,
  status text not null default 'active' check (status in ('active', 'grace', 'revoked')),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index camera_credentials_camera_idx on public.camera_credentials (camera_id);

create table public.camera_zones (
  id text primary key,
  camera_id text not null references public.cameras (id) on delete cascade,
  version integer not null default 1 check (version >= 1),
  name text not null check (char_length(name) between 1 and 80),
  zone_type text not null
    check (zone_type in ('include_roi', 'exclude_privacy', 'exclude_foliage', 'boundary_peg', 'entrance_gate')),
  polygon jsonb not null,
  min_area_pct numeric(5,2) not null default 1.5 check (min_area_pct > 0 and min_area_pct <= 100),
  ssim_delta_threshold numeric(4,3) not null default 0.180 check (ssim_delta_threshold > 0 and ssim_delta_threshold <= 1),
  active boolean not null default true,
  updated_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index camera_zones_camera_active_idx on public.camera_zones (camera_id) where active;

create table public.camera_baselines (
  id text primary key,
  camera_id text not null references public.cameras (id) on delete cascade,
  lighting_regime text not null check (lighting_regime in ('day_clear', 'day_overcast', 'dusk_dawn', 'night_ir')),
  frame_id text,
  storage_key text not null,
  sha256_masked text not null check (sha256_masked ~ '^[0-9a-f]{64}$'),
  is_active boolean not null default false,
  approved_source text not null check (approved_source in ('install', 'ops_manual', 'auto_clear_72h')),
  approved_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create unique index camera_baselines_one_active_idx on public.camera_baselines (camera_id, lighting_regime)
  where is_active;

create table public.camera_heartbeats (
  id bigserial primary key,
  camera_id text not null references public.cameras (id) on delete cascade,
  server_received_at timestamptz not null default now(),
  device_at timestamptz,
  clock_skew_ms bigint,
  battery_pct smallint check (battery_pct is null or battery_pct between 0 and 100),
  solar_charging boolean not null default false,
  signal_dbm smallint check (signal_dbm is null or signal_dbm between -140 and 0),
  temp_c numeric(4,1),
  tamper_ok boolean not null default true,
  sampling_profile text not null default 'solar_adaptive',
  upload_queue_depth integer not null default 0 check (upload_queue_depth >= 0)
);

create index camera_heartbeats_cam_time_idx on public.camera_heartbeats (camera_id, server_received_at desc);

create table public.authorized_windows (
  id text primary key,
  property_id text not null references public.properties (id) on delete cascade,
  actor_user_id uuid references auth.users (id) on delete set null,
  reason text not null check (char_length(reason) between 1 and 200),
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  created_at timestamptz not null default now()
);

create index authorized_windows_active_idx on public.authorized_windows (property_id, starts_at, ends_at);

alter table public.cameras enable row level security;
alter table public.camera_credentials enable row level security;
alter table public.camera_zones enable row level security;
alter table public.camera_baselines enable row level security;
alter table public.camera_heartbeats enable row level security;
alter table public.authorized_windows enable row level security;

revoke all on table
  public.cameras,
  public.camera_credentials,
  public.camera_zones,
  public.camera_baselines,
  public.camera_heartbeats,
  public.authorized_windows
from anon, authenticated;
