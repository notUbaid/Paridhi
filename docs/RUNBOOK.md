# Paridhi AI Camera Screening Network — Production Runbook

Operational checklist for deploying, validating, monitoring, and recovering the Paridhi camera screening network and notification backend.

## 1. Deployment Topology (Recommended Defaults)
- **Web client (`web/`):** Vercel static CDN (`vercel.json`), with `X-Robots-Tag: noindex, nofollow` on `/app` and `/staff`.
- **Database:** Supabase Postgres in **Mumbai (`ap-south-1`)**. Apply all migrations in `supabase/migrations/` in chronological order. Enforce `DATABASE_CA_CERT` in production.
- **Object Storage:** Private **Cloudflare R2** bucket (`paridhi-media`) with:
  - Lifecycle rule: delete `staging/` objects after **24 hours**
  - Lifecycle rule: delete `probes/` objects after **72 hours**
  - Lifecycle rule: delete `keyframes/` objects after **30–90 days**
  - **Object Lock / WORM retention** enabled on `evidence/` prefix (never auto-deleted)
  - Public access disabled; all reads use 15-minute presigned GET URLs minted by Paridhi API
- **Containers (Mumbai / Fly `bom` / ECS `ap-south-1`):**
  1. `paridhi-api` (`infra/Dockerfile.api`, port `4000`, health `/api/health`)
  2. `control-workers` (`infra/Dockerfile.api`, cmd `npm run workers`, health `:4010`)
  3. `screening-worker` (`infra/Dockerfile.screener`, health `:4020`, horizontally scalable on `screening_jobs`)
  4. `ingest-relay` (`infra/Dockerfile.relay`, port `4030`, health `/healthz`)

## 2. Pre-Launch Hardware Bench Scorecard (Test 1 Unit per SKU Before Buying 20 Kits)
Test **Reolink Go PT Plus**, **Hikvision DS-2XS6A25G0**, and **CP Plus Orange+ Solar 4G**:
1. Can it push snapshots via FTPS/HTTP without proprietary cloud lock-in?
2. Does PIR / SMD trigger an immediate high-res upload independent of scheduled polling?
3. Measured **72-hour watt-meter draw** (mW standby + TX bursts) against the 217.6 Wh LiFePO4 battery target (~8.7 days monsoon autonomy).
4. Can outbound vendor P2P cloud be disabled so footage flows strictly to Paridhi?
5. Dual-carrier IoT M2M SIM (Airtel + Jio) signal stability & monthly GB quote verification.

## 3. India Regulatory & Messaging Approvals (Start During Phase 1!)
- **TRAI DLT SMS (MSG91):** Register Principal Entity, 6-char Header, and exact utility templates (`paridhi_plot_alert`, `paridhi_critical_alert`). Put IDs into `MSG91_DLT_TEMPLATE_MAP`.
- **Meta WhatsApp Business Cloud API:** Submit utility templates with quick-reply buttons (`Authorized` / `Not me — send inspector`):
  - Body params: `{{1}}` plot name, `{{2}}` event title, `{{3}}` factual summary, `{{4}}` dashboard URL.
  - Configure webhook URL `https://<api-host>/api/webhooks/whatsapp` with `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET`.
- **DPDP Act, 2023:** Advocate review of privacy policy + on-site notice board wording. Draw `exclude_privacy` black masks over public roads and neighboring homes in `/staff` → Cameras → Zones BEFORE activating a camera.
- **BSA 2023 Section 63:** Store `PARIDHI_SIGNING_KEY` in KMS/Secrets Manager (never ephemeral in prod); pair with RFC 3161 TSA timestamping in production milestone.

## 4. Key Rotation & Incident Response
- **Compromised camera token:** Open `/staff` → Cameras → click trash icon on compromised `pcam_...` credential (revokes immediately; blast radius = 1 plot). Rotate new key, update camera.
- **Scheduled rotation:** Click **Rotate key** — old key remains in `grace` for 24 h while the new key is pushed to the camera.
- **Signing key rotation:** Keep old public keys archived and verify historical records using `record.keyId`.
- **Flapping pole / VLM storm:** Per-camera `hourly_vlm_limit` (15) + `daily_vlm_budget` (40) + `GLOBAL_DAILY_VLM_SPEND_CAP_USD` halt automated spend and route events to `OPS_TRIAGE` fail-open. Check `/staff` → Health to spot noisy cameras by false-positive rate.

## 5. Mandatory Chaos Drills Before 10-Plot Pilot
1. **Kill screening worker mid-job (`docker kill -s SIGKILL screening-worker`):** Restart → verify expired 90 s lease is reclaimed and processed cleanly with zero duplicate incidents.
2. **Pull 4G / disconnect upload mid-PUT:** Confirm R2 `staging/` lifecycle cleans orphan and camera retry with same `idempotencyKey` succeeds without double job/evidence.
3. **Simulate both VLM providers returning HTTP 503:** Confirm `FailoverVisionScreener` routes `INCONCLUSIVE` to `/staff` triage queue (zero silently dropped threats).
4. **Drop heartbeat immediately after motion:** Confirm watchdog flags `CRITICAL` pre-tamper sabotage alert, locks `pre_offline` frame, seals Ed25519 evidence, and enqueues outbox.
5. **WhatsApp outage:** Confirm dispatcher retries with exponential backoff, parks in DLQ, and automatically queues India DLT SMS fallback.
6. **Corrupt / oversized upload injection:** Confirm magic-byte/size guard deletes staging blob and returns `415`/`413`.
7. **Golden eval gate:** Run `python workers/screener/evals/run_eval.py` before any threshold, model, or prompt change — block deploy if recall < 0.95 or benign suppression < 0.95.
