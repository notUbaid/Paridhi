# ADR-003: Dual-Timescale CV Funnel & Pre-Persistence DPDP Masking

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
Feeding continuous camera streams directly to vision LLMs costs ~\$430–\$1,400/camera/month and exceeds Paridhi's ₹180/month SIM+cloud budget. Additionally, standard rolling background subtraction misses slow-creep encroachment (bricks dumped daily), and neighboring roads/houses raise DPDP Act 2023 privacy obligations.

## Decision
1. Run a 5-stage cascading screening funnel: **Stage 0** bounded-jitter sampler & liveness/tamper guard → **DPDP Mask** → **Stage 1** wind-sway-aligned, illumination-normalized, **dual-timescale** (`EMA_short` fast + immutable `baseline_long` slow) tile-grid CV gate with 2-of-3 burst confirmation → **Stage 2** lightweight ONNX detector + ByteTrack dwell (always bypassing unknown persistent structural diffs to Stage 3!) → **Stage 3** multi-frame VLM contact sheet with primary+fallback+fail-open-to-ops.
2. Apply `exclude_privacy` polygon masking (`0x000000`) immediately upon decode in volatile RAM **before** persisting masked imagery or calling any external AI provider, recording both `sha256_raw` and `sha256_masked`.

## Consequences
- **Positive:** ~99%+ reduction in VLM invocations, catches both live trespass and slow-creep dumping, protects neighboring privacy by construction, and keeps baseline images immutable unless approved by Ops (or 72 h verified clear drift).
- **Negative:** Requires per-camera ROI/mask setup during installation and periodic golden-dataset evaluation before threshold or prompt updates.
