# ADR-002: Cloudflare R2 Object Storage vs Postgres `bytea`

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
Inspection photos currently store bytes in Postgres `public.photos.bytes`. Continuous camera probes (2,640/day/camera), hourly keyframes, burst frames, crops, and sealed evidence frames would rapidly bloat Postgres WAL, backups, disk, and pool latency.

## Decision
Store all camera media in a private S3-compatible object store (**Cloudflare R2** in production, **MinIO** locally) using short-lived presigned PUT/GET URLs signed with pure Node `crypto` AWS SigV4. Store only metadata, object keys, and raw/masked SHA-256 hashes in Postgres.

## Consequences
- **Positive:** \$0 egress fees for NRI dashboards, ops triage, and VLM fetches. Prefix-based lifecycle TTLs (`staging/` 24 h, `probes/` 72 h, `keyframes/` 30–90 d) and immutable Object Lock / WORM on `evidence/`. Express API never proxies multi-MB image bodies.
- **Negative:** Requires two-step upload (`upload-url` → `PUT` → `finalize`) and a GC job for unreferenced expired metadata.
