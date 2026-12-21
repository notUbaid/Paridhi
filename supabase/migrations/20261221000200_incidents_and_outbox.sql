-- Stateful deduplicated incidents, frame links, append-only transition audit trail,
-- owner notification preferences, and transactional notification outbox.

create table public.incidents (
  id text primary key,
  property_id text not null references public.properties (id) on delete restrict,
  camera_id text not null references public.cameras (id) on delete restrict,
  incident_type text not null check (incident_type in (
    'MATERIAL_DUMPING', 'VEHICLE_ON_PLOT', 'EXCAVATION_OR_GRADING', 'NEW_STRUCTURE',
    'BOUNDARY_PEG_MOVED', 'FENCE_OR_SIGN_DAMAGE', 'TRESPASS_PERSON',
    'CAMERA_TAMPER', 'HEARTBEAT_OFFLINE', 'LENS_OBSCURED', 'INCONCLUSIVE'
  )),
  severity text not null check (severity in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  status text not null default 'DETECTED' check (status in (
    'DETECTED', 'SCREENING', 'OPEN', 'OPS_TRIAGE', 'CONFIRMED',
    'FALSE_POSITIVE', 'AUTHORIZED', 'INSPECTOR_DISPATCHED', 'RESOLVED'
  )),
  title text not null check (char_length(title) between 1 and 200),
  summary text not null check (char_length(summary) between 1 and 1000),
  confidence numeric(4,3) check (confidence is null or confidence between 0 and 1),
  first_frame_id text references public.camera_frames (id) on delete restrict,
  latest_frame_id text references public.camera_frames (id) on delete restrict,
  baseline_id text references public.camera_baselines (id) on delete set null,
  zone_id text references public.camera_zones (id) on delete set null,
  dedupe_bucket text not null check (char_length(dedupe_bucket) between 1 and 160),
  frame_count integer not null default 1 check (frame_count >= 1),
  evidence_record_id text references public.evidence_records (id) on delete restrict,
  review_verdict text check (review_verdict is null or review_verdict in ('confirmed', 'false_positive', 'authorized', 'inconclusive')),
  false_positive_reason text check (false_positive_reason is null or char_length(false_positive_reason) <= 80),
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  acknowledged_by uuid references auth.users (id) on delete set null,
  acknowledged_at timestamptz,
  owner_response text check (owner_response is null or owner_response in ('authorized', 'not_me', 'acknowledged')),
  owner_responded_at timestamptz,
  sla_due_at timestamptz,
  resolved_at timestamptz,
  resolution_note text check (resolution_note is null or char_length(resolution_note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index incidents_property_status_idx on public.incidents (property_id, status, created_at desc);
create index incidents_triage_idx on public.incidents (status, severity, created_at asc)
  where status in ('OPS_TRIAGE', 'OPEN', 'DETECTED', 'SCREENING');
create index incidents_open_dedupe_idx on public.incidents (camera_id, incident_type, dedupe_bucket)
  where status in ('DETECTED', 'SCREENING', 'OPEN', 'OPS_TRIAGE', 'CONFIRMED', 'INSPECTOR_DISPATCHED');

create table public.incident_frames (
  incident_id text not null references public.incidents (id) on delete cascade,
  frame_id text not null references public.camera_frames (id) on delete restrict,
  role text not null check (role in ('trigger', 'burst', 'crop', 'contact_sheet', 'pre_offline')),
  boxes jsonb,
  added_at timestamptz not null default now(),
  primary key (incident_id, frame_id)
);

create index incident_frames_frame_idx on public.incident_frames (frame_id);

create table public.incident_events (
  id bigserial primary key,
  incident_id text not null references public.incidents (id) on delete restrict,
  from_status text,
  to_status text not null,
  actor_kind text not null check (actor_kind in ('system', 'worker', 'ops', 'inspector', 'advocate', 'owner')),
  actor_user_id uuid references auth.users (id) on delete set null,
  reason text not null default '' check (char_length(reason) <= 500),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index incident_events_incident_idx on public.incident_events (incident_id, id);

create function public.reject_incident_event_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'incident_events is append-only';
end;
$$;

create trigger incident_events_append_only
  before update or delete on public.incident_events
  for each row execute function public.reject_incident_event_change();

create table public.notification_preferences (
  user_id uuid not null references auth.users (id) on delete cascade,
  property_id text not null references public.properties (id) on delete cascade,
  email_enabled boolean not null default true,
  whatsapp_enabled boolean not null default false,
  whatsapp_phone_e164 text check (whatsapp_phone_e164 is null or whatsapp_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  whatsapp_verified_at timestamptz,
  sms_fallback_enabled boolean not null default false,
  sms_phone_e164 text check (sms_phone_e164 is null or sms_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  push_enabled boolean not null default false,
  quiet_hours_start time,
  quiet_hours_end time,
  bypass_quiet_for_critical boolean not null default true,
  digest_cadence text not null default 'weekly' check (digest_cadence in ('off', 'daily', 'weekly')),
  updated_at timestamptz not null default now(),
  primary key (user_id, property_id)
);

create table public.notification_outbox (
  id bigserial primary key,
  incident_id text references public.incidents (id) on delete restrict,
  property_id text not null references public.properties (id) on delete restrict,
  recipient_user_id uuid references auth.users (id) on delete set null,
  recipient_address text not null check (char_length(recipient_address) between 1 and 254),
  channel text not null check (channel in ('email', 'whatsapp', 'sms', 'push', 'ops_webhook')),
  template_key text not null check (char_length(template_key) between 1 and 80),
  payload jsonb not null,
  dedupe_key text not null unique check (char_length(dedupe_key) between 1 and 240),
  priority smallint not null default 50 check (priority between 0 and 100),
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'delivered', 'suppressed', 'failed', 'dlq')),
  provider_message_id text,
  attempt smallint not null default 0 check (attempt >= 0),
  max_attempts smallint not null default 5 check (max_attempts between 1 and 10),
  next_attempt_at timestamptz not null default now(),
  last_error text,
  sent_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now()
);

create index notification_outbox_claim_idx on public.notification_outbox (priority, next_attempt_at, id)
  where status = 'pending';
create index notification_outbox_incident_idx on public.notification_outbox (incident_id)
  where incident_id is not null;
create index notification_outbox_dlq_idx on public.notification_outbox (created_at desc)
  where status = 'dlq';

alter table public.incidents enable row level security;
alter table public.incident_frames enable row level security;
alter table public.incident_events enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.notification_outbox enable row level security;

revoke all on table
  public.incidents,
  public.incident_frames,
  public.incident_events,
  public.notification_preferences,
  public.notification_outbox
from anon, authenticated;
revoke execute on function public.reject_incident_event_change() from public, anon, authenticated;
