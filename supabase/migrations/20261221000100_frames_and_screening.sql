-- Frame metadata (object storage keys only, zero bytea blobs), durable SKIP LOCKED
-- screening queue, per-stage screening audit/cost runs, and daily usage rollups.

create table public.camera_frames (
  id text primary key,
  camera_id text not null references public.cameras (id) on delete restrict,
  property_id text not null references public.properties (id) on delete restrict,
  idempotency_key text not null unique check (char_length(idempotency_key) between 8 and 160),
  tier text not null check (tier in ('probe', 'keyframe', 'burst', 'evidence', 'crop')),
  storage_bucket text not null check (char_length(storage_bucket) between 1 and 120),
  storage_key text not null check (char_length(storage_key) between 1 and 512),
  content_type text not null check (content_type in ('image/jpeg', 'image/webp', 'image/png', 'video/mp4')),
  width integer check (width is null or width between 16 and 8192),
  height integer check (height is null or height between 16 and 8192),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 20971520),
  sha256_raw text not null check (sha256_raw ~ '^[0-9a-f]{64}$'),
  sha256_masked text check (sha256_masked is null or sha256_masked ~ '^[0-9a-f]{64}$'),
  privacy_mask_version integer not null default 1 check (privacy_mask_version >= 1),
  lighting_regime text check (lighting_regime is null or lighting_regime in ('day_clear', 'day_overcast', 'dusk_dawn', 'night_ir')),
  device_captured_at timestamptz,
  server_received_at timestamptz not null default now(),
  clock_skew_ms bigint,
  backfilled boolean not null default false,
  is_authorized_window boolean not null default false,
  retention_lock boolean not null default false,
  expires_at timestamptz,
  deleted_from_storage_at timestamptz,
  burst_group_id text,
  check (not retention_lock or expires_at is null)
);

create index camera_frames_cam_time_idx on public.camera_frames (camera_id, server_received_at desc);
create index camera_frames_burst_idx on public.camera_frames (camera_id, burst_group_id)
  where burst_group_id is not null;
create index camera_frames_gc_idx on public.camera_frames (expires_at)
  where not retention_lock and deleted_from_storage_at is null and expires_at is not null;

alter table public.camera_baselines
  add constraint camera_baselines_frame_fk
  foreign key (frame_id) references public.camera_frames (id) on delete set null;

create table public.screening_jobs (
  id bigserial primary key,
  frame_id text not null references public.camera_frames (id) on delete cascade,
  camera_id text not null references public.cameras (id) on delete cascade,
  property_id text not null references public.properties (id) on delete cascade,
  job_type text not null check (job_type in ('screen_probe', 'screen_burst', 'deep_vlm', 'shadow_audit')),
  priority smallint not null default 50 check (priority between 0 and 100),
  status text not null default 'pending' check (status in ('pending', 'leased', 'done', 'dlq')),
  attempt smallint not null default 0 check (attempt >= 0),
  max_attempts smallint not null default 3 check (max_attempts between 1 and 10),
  run_after timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index screening_jobs_claim_idx on public.screening_jobs (priority, run_after, id)
  where status = 'pending';
create index screening_jobs_lease_idx on public.screening_jobs (lease_expires_at)
  where status = 'leased';
create index screening_jobs_dlq_idx on public.screening_jobs (updated_at desc)
  where status = 'dlq';

create table public.screening_runs (
  id text primary key,
  frame_id text not null references public.camera_frames (id) on delete restrict,
  camera_id text not null references public.cameras (id) on delete restrict,
  property_id text not null references public.properties (id) on delete restrict,
  stage_reached text not null check (stage_reached in ('0_liveness', '1_cv', '2_onnx', '3_vlm')),
  decision text not null check (decision in ('suppressed', 'escalated', 'incident', 'audit_only', 'error')),
  suppress_reason text,
  cv_metrics jsonb,
  detections jsonb,
  vlm_verdict jsonb,
  vlm_provider text,
  vlm_model text,
  prompt_version text,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  estimated_cost_usd numeric(10,6) not null default 0 check (estimated_cost_usd >= 0),
  latency_ms_total integer not null default 0 check (latency_ms_total >= 0),
  is_shadow_audit boolean not null default false,
  created_at timestamptz not null default now()
);

create index screening_runs_cam_time_idx on public.screening_runs (camera_id, created_at desc);
create index screening_runs_frame_idx on public.screening_runs (frame_id);

create table public.camera_daily_usage (
  camera_id text not null references public.cameras (id) on delete cascade,
  day_ist date not null,
  probes_count integer not null default 0 check (probes_count >= 0),
  bursts_count integer not null default 0 check (bursts_count >= 0),
  bytes_ingested bigint not null default 0 check (bytes_ingested >= 0),
  stage1_hits integer not null default 0 check (stage1_hits >= 0),
  stage2_hits integer not null default 0 check (stage2_hits >= 0),
  vlm_calls integer not null default 0 check (vlm_calls >= 0),
  vlm_input_tokens bigint not null default 0 check (vlm_input_tokens >= 0),
  vlm_output_tokens bigint not null default 0 check (vlm_output_tokens >= 0),
  vlm_cost_usd numeric(10,5) not null default 0 check (vlm_cost_usd >= 0),
  incidents_opened integer not null default 0 check (incidents_opened >= 0),
  false_positives integer not null default 0 check (false_positives >= 0),
  heartbeats_received integer not null default 0 check (heartbeats_received >= 0),
  heartbeats_expected integer not null default 0 check (heartbeats_expected >= 0),
  primary key (camera_id, day_ist)
);

alter table public.camera_frames enable row level security;
alter table public.screening_jobs enable row level security;
alter table public.screening_runs enable row level security;
alter table public.camera_daily_usage enable row level security;

revoke all on table
  public.camera_frames,
  public.screening_jobs,
  public.screening_runs,
  public.camera_daily_usage
from anon, authenticated;
