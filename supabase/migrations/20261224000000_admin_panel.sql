-- The admin panel: its login, the website's content, a record of changes, camera addresses, and
-- plots that are put away. Only the API server's own database connection can reach these tables.

-- One login. Only a salted hash of the password is kept.
create table public.admin_login (
  id boolean primary key default true check (id),
  username text not null check (char_length(username) between 3 and 80),
  password_hash text not null,
  updated_at timestamptz not null default now()
);

-- Every saved version of the website's words, prices and switches. The newest is the live one.
create table public.site_versions (
  id bigint generated always as identity primary key,
  content jsonb not null,
  saved_at timestamptz not null default now()
);

create table public.admin_changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  who text not null check (char_length(who) <= 80),
  action text not null check (char_length(action) <= 200),
  target text not null default '' check (char_length(target) <= 200)
);

create index admin_changes_at_idx on public.admin_changes (at desc, id desc);

-- A camera that is reached by its IP address, and its latest picture.
create table public.camera_links (
  camera_id text primary key references public.cameras (id) on delete cascade,
  host text not null check (char_length(host) between 1 and 253),
  port integer check (port between 1 and 65535),
  method text check (method in ('onvif', 'http', 'rtsp')),
  path text check (char_length(path) <= 300),
  tls boolean not null default false,
  -- The camera's username and password, encrypted by the server (AES-256-GCM). Never sent to a browser.
  login_sealed text,
  status text not null default 'untested' check (status in ('untested', 'connected', 'failed')),
  status_detail text not null default '' check (char_length(status_detail) <= 300),
  -- False after a login problem: trying again by itself could lock the camera.
  retry boolean not null default true,
  last_checked_at timestamptz,
  last_seen_at timestamptz,
  picture bytea,
  picture_type text check (picture_type in ('image/jpeg', 'image/png')),
  picture_at timestamptz,
  created_at timestamptz not null default now()
);

-- A plot that is put away is hidden from its owner and from staff, and nothing is lost.
alter table public.properties add column archived_at timestamptz;

alter table public.admin_login enable row level security;
alter table public.site_versions enable row level security;
alter table public.admin_changes enable row level security;
alter table public.camera_links enable row level security;

revoke all on table public.admin_login, public.site_versions, public.admin_changes, public.camera_links
  from anon, authenticated;
