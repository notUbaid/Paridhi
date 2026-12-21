-- Local-only bootstrap for vanilla postgres:16-alpine (docker-compose.yml).
-- Creates minimal Supabase-compatible auth schema & public API roles before supabase/migrations/*.sql run.

create schema if not exists auth;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  created_at timestamptz not null default now()
);
