-- Paridhi Track A & F hardening + non-camera product readiness migration.
-- Every table enables RLS with zero grants to anon/authenticated (API connects as owner/service role).

-- 1. Persistent WhatsApp verification OTPs (replaces in-memory Map so multi-replica/serverless works).
create table public.whatsapp_otps (
  user_id uuid not null references auth.users (id) on delete cascade,
  property_id text not null references public.properties (id) on delete cascade,
  phone_e164 text not null,
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts int not null default 0 check (attempts >= 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (user_id, property_id)
);

alter table public.whatsapp_otps enable row level security;
revoke all on table public.whatsapp_otps from anon, authenticated;

-- 2. Shared Postgres sliding-window rate limiter buckets (safe across multiple API replicas).
create table public.rate_limit_buckets (
  bucket_key text not null,
  hit_at timestamptz not null default now()
);

create index rate_limit_buckets_key_hit_idx on public.rate_limit_buckets (bucket_key, hit_at desc);

alter table public.rate_limit_buckets enable row level security;
revoke all on table public.rate_limit_buckets from anon, authenticated;

-- 3. Email hard-bounce / spam-complaint suppression registry.
create table public.email_suppressions (
  email text primary key,
  reason text not null check (reason in ('bounced', 'complained', 'manual')),
  provider_event_id text,
  suppressed_at timestamptz not null default now()
);

alter table public.email_suppressions enable row level security;
revoke all on table public.email_suppressions from anon, authenticated;

-- 4. Web Push subscription store (ready for VAPID rollout).
create table public.push_subscriptions (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_secret text not null,
  created_at timestamptz not null default now()
);

create index push_subscriptions_user_idx on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;
revoke all on table public.push_subscriptions from anon, authenticated;

-- 5. Plot requests onboarding workflow (new -> contacted -> surveyed -> converted -> closed).
do $$
declare
  c record;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'public.plot_requests'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%status%'
       and pg_get_constraintdef(oid) like '%contacted%'
  loop
    execute format('alter table public.plot_requests drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.plot_requests
  add constraint plot_requests_status_check
    check (status in ('new', 'contacted', 'surveyed', 'converted', 'closed')),
  add column ops_note text check (char_length(ops_note) <= 1000),
  add column converted_property_id text references public.properties (id) on delete set null,
  add column updated_at timestamptz not null default now();

-- 6. Owner document vault metadata (bytes live in private R2 documents/ prefix).
create table public.property_documents (
  id text primary key,
  property_id text not null references public.properties (id) on delete cascade,
  category text not null check (category in ('sale_deed', 'encumbrance_certificate', 'land_record_extract', 'caveat_filing', 'poa', 'other')),
  title text not null check (char_length(title) between 1 and 160),
  storage_key text not null,
  content_type text not null,
  size_bytes int not null check (size_bytes > 0 and size_bytes <= 20971520),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index property_documents_property_idx on public.property_documents (property_id, created_at desc);

alter table public.property_documents enable row level security;
revoke all on table public.property_documents from anon, authenticated;

-- 7. Full inspection visit history & manual registry check history (beyond latestVisit).
create table public.inspection_visit_history (
  id text primary key,
  property_id text not null references public.properties (id) on delete cascade,
  inspected_at timestamptz not null,
  inspector_name text not null,
  record jsonb not null,
  evidence_record_id text references public.evidence_records (id) on delete set null,
  created_at timestamptz not null default now()
);

create index inspection_visit_history_prop_idx on public.inspection_visit_history (property_id, inspected_at desc);

alter table public.inspection_visit_history enable row level security;
revoke all on table public.inspection_visit_history from anon, authenticated;

create table public.registry_check_history (
  id text primary key,
  property_id text not null references public.properties (id) on delete cascade,
  checked_at timestamptz not null,
  checked_by uuid references auth.users (id) on delete set null,
  portal_name text not null,
  note text not null,
  ec_valid_until date,
  proof_document_id text references public.property_documents (id) on delete set null,
  created_at timestamptz not null default now()
);

create index registry_check_history_prop_idx on public.registry_check_history (property_id, checked_at desc);

alter table public.registry_check_history enable row level security;
revoke all on table public.registry_check_history from anon, authenticated;
