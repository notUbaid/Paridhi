-- Extend append-only evidence_records with incident linkage, hash chaining (prev_sha256),
-- and direct media hash binding. Existing append-only trigger remains enforced.

alter table public.evidence_records
  add column incident_id text references public.incidents (id) on delete restrict,
  add column prev_sha256 text check (prev_sha256 is null or prev_sha256 ~ '^[0-9a-f]{64}$'),
  add column media_sha256 text check (media_sha256 is null or media_sha256 ~ '^[0-9a-f]{64}$');

create index evidence_records_incident_idx on public.evidence_records (incident_id)
  where incident_id is not null;

-- Prevent unlinking/mutating existing photos table rows stays unchanged; index unattached cleanup lookups.
create index photos_unattached_uploaded_idx on public.photos (uploaded_at)
  where visit_id is null;
