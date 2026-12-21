-- Paridhi F9: Co-owner / family delegates + expiring revocable read-only dossier share links.
-- RLS enabled with zero grants to anon/authenticated (API connects as owner/service role).

create table public.property_members (
  property_id text not null references public.properties (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  email text not null,
  role text not null check (role in ('co_owner', 'family_viewer', 'poa_holder')),
  added_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (property_id, user_id)
);

create index property_members_user_idx on public.property_members (user_id);

alter table public.property_members enable row level security;
revoke all on table public.property_members from anon, authenticated;

create table public.dossier_share_links (
  id text primary key,
  property_id text not null references public.properties (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  label text not null check (char_length(label) between 1 and 120),
  created_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  view_count int not null default 0 check (view_count >= 0),
  last_viewed_at timestamptz,
  created_at timestamptz not null default now()
);

create index dossier_share_links_prop_idx on public.dossier_share_links (property_id, created_at desc);

alter table public.dossier_share_links enable row level security;
revoke all on table public.dossier_share_links from anon, authenticated;
