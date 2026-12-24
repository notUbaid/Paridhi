-- An early admin panel had its own camera tables, under names the camera platform now uses
-- (20261221000000). Where they exist, remove them so the platform's tables can be created. Nothing
-- was ever saved in them; if something was, stop here instead of losing it.
do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'cameras' and column_name = 'gateway_id'
  ) then
    if exists (select 1 from public.cameras) or exists (select 1 from public.camera_gateways) then
      raise exception 'The first admin panel''s camera tables hold data. Move it before running this migration.';
    end if;
    drop table public.camera_photos;
    drop table public.cameras;
    drop table public.camera_gateways;
    drop table if exists public.admin_login_attempts;
  end if;
end;
$$;
