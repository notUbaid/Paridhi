"""End-to-end 5-stage screening pipeline orchestrator (pure & unit-testable)."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

import cv2
import numpy as np

from .budget import VlmBudgetGuard
from .contact_sheet import build_contact_sheet_jpeg
from .cv_gate import evaluate_dual_timescale_cv, update_ema_reference
from .detector import ObjectDetector, SimpleIoUTracker, route_stage2
from .liveness import check_liveness
from .masking import apply_dpdp_privacy_mask, encode_jpeg, safe_decode_bgr, sha256_hex
from .schemas import CvMetrics, PipelineOutcome, ZonePolygon
from .solar import get_lighting_regime
from .vlm import FailoverVisionScreener, fail_open_verdict


@dataclass
class CameraRuntimeState:
    ema_short_bgr: dict[str, np.ndarray] = field(default_factory=dict)
    baseline_long_bgr: dict[str, np.ndarray] = field(default_factory=dict)
    baseline_blur: dict[str, float] = field(default_factory=dict)
    prev_gray: np.ndarray | None = None
    recent_raw_hashes: list[str] = field(default_factory=list)
    recent_burst_tiles: list[np.ndarray] = field(default_factory=list)
    tracker: SimpleIoUTracker = field(default_factory=SimpleIoUTracker)


class ScreeningPipeline:
    def __init__(
        self,
        detector: ObjectDetector,
        screener: FailoverVisionScreener,
        budget: VlmBudgetGuard | None = None,
        shadow_sample_rate: float = 0.01,
    ):
        self.detector = detector
        self.screener = screener
        self.budget = budget or VlmBudgetGuard()
        self.shadow_sample_rate = shadow_sample_rate

    def process_frame(
        self,
        *,
        camera_id: str,
        lat: float,
        lng: float,
        raw_bytes: bytes,
        zones: list[ZonePolygon],
        state: CameraRuntimeState,
        captured_at: datetime | None = None,
        burst_bytes: bytes | None = None,
        is_authorized_window: bool = False,
        hourly_vlm_limit: int = 15,
        daily_vlm_budget: int = 40,
        db_daily_vlm_calls: int = 0,
        fast_threshold: float = 0.16,
        slow_threshold: float = 0.15,
        plot_context: dict | None = None,
        has_open_incident: bool = False,
    ) -> PipelineOutcome:
        started = time.perf_counter()
        at = captured_at or datetime.now(timezone.utc)
        regime = get_lighting_regime(lat, lng, at)

        # Safe decode with magic-byte + decompression-bomb guard
        raw_bgr, sha_raw = safe_decode_bgr(raw_bytes)
        # Apply DPDP Act 2023 exclusion mask in volatile RAM BEFORE persistence or AI!
        masked_bgr = apply_dpdp_privacy_mask(raw_bgr, zones)
        masked_jpeg = encode_jpeg(masked_bgr, quality=84)
        sha_masked = sha256_hex(masked_jpeg)

        work_gray = cv2.cvtColor(cv2.resize(masked_bgr, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        baseline_bgr = state.baseline_long_bgr.get(regime)
        baseline_gray = (
            cv2.cvtColor(cv2.resize(baseline_bgr, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
            if baseline_bgr is not None
            else None
        )

        # STAGE 0: Liveness & anti-tamper
        live = check_liveness(
            masked_bgr,
            regime=regime,
            raw_sha256=sha_raw,
            recent_hashes=state.recent_raw_hashes,
            prev_gray=state.prev_gray,
            baseline_gray=baseline_gray,
            baseline_blur=state.baseline_blur.get(regime),
        )
        state.recent_raw_hashes = (state.recent_raw_hashes + [sha_raw])[-5:]
        state.prev_gray = work_gray

        metrics = CvMetrics(
            alignment_shift_px=live.alignment_shift_px,
            alignment_angle_deg=live.alignment_angle_deg,
            mean_luma=live.mean_luma,
            blur_score=live.blur_score,
            blackout=live.blackout,
            occluded=live.occluded,
            frozen=live.frozen,
            shifted=live.shifted,
            low_visibility=live.low_visibility,
            lighting_regime=regime,
        )

        if not live.ok:
            elapsed = int((time.perf_counter() - started) * 1000)
            if live.low_visibility:
                return PipelineOutcome(
                    stage_reached="0_liveness",
                    decision="suppressed",
                    suppress_reason=live.reason,
                    sha256_raw=sha_raw,
                    sha256_masked=sha_masked,
                    lighting_regime=regime,
                    cv_metrics=metrics,
                    latency_ms_total=elapsed,
                    masked_frame_jpeg=masked_jpeg,
                    event_tier="routine_log",
                    log_title="Low visibility (fog or rain)",
                    log_summary="Uniform blur detected across the lens. Screening paused automatically until visibility clears.",
                )
            # Blackout / occlusion / camera shift / frozen replay -> CAMERA_TAMPER!
            return PipelineOutcome(
                stage_reached="0_liveness",
                decision="incident",
                suppress_reason=live.reason,
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                latency_ms_total=elapsed,
                incident_type="CAMERA_TAMPER",
                incident_severity="CRITICAL" if (live.blackout or live.occluded or live.frozen) else "HIGH",
                incident_title=f"Camera tamper check failed ({(live.reason or 'unknown').replace('_', ' ')})",
                incident_summary=f"Stage 0 liveness check flagged {(live.reason or 'anomaly').replace('_', ' ')}.",
                masked_frame_jpeg=masked_jpeg,
                request_burst=True,
                event_tier="immediate_alert",
            )

        # Initialize regime baseline & blur anchor on very first clean frame
        if regime not in state.baseline_long_bgr:
            state.baseline_long_bgr[regime] = masked_bgr.copy()
            state.baseline_blur[regime] = live.blur_score
            state.ema_short_bgr[regime] = masked_bgr.copy()
            return PipelineOutcome(
                stage_reached="1_cv",
                decision="suppressed",
                suppress_reason="baseline_initialized",
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                masked_frame_jpeg=masked_jpeg,
            )

        # STAGE 1: Dual-timescale CV gate
        cv_res = evaluate_dual_timescale_cv(
            masked_bgr,
            ema_short_bgr=state.ema_short_bgr.get(regime),
            baseline_long_bgr=baseline_bgr,
            zones=zones,
            regime=regime,
            burst_prev_tiles=state.recent_burst_tiles if burst_bytes is not None else None,
            fast_threshold=fast_threshold,
            slow_threshold=slow_threshold,
        )
        if cv_res.tile_mask is not None:
            state.recent_burst_tiles = (state.recent_burst_tiles + [cv_res.tile_mask])[-3:]

        metrics.fast_score = cv_res.fast_score
        metrics.slow_score = cv_res.slow_score
        metrics.changed_area_pct = cv_res.changed_area_pct
        metrics.changed_tile_count = cv_res.changed_tile_count
        metrics.luma_delta = cv_res.luma_delta
        metrics.alignment_shift_px = cv_res.alignment_shift_px
        metrics.burst_confirmed = cv_res.burst_confirmed
        metrics.changed_zones = cv_res.changed_zones
        metrics.roi_bbox_norm = cv_res.roi_bbox_norm

        if not cv_res.triggered:
            # Update ONLY fast transient EMA on clear frames; baseline_long stays immutable!
            if not has_open_incident:
                state.ema_short_bgr[regime] = update_ema_reference(state.ema_short_bgr.get(regime), masked_bgr)
            return PipelineOutcome(
                stage_reached="1_cv",
                decision="suppressed",
                suppress_reason="no_significant_change" if cv_res.trigger_channel is None else "awaiting_burst_confirmation",
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                masked_frame_jpeg=masked_jpeg,
                request_burst=cv_res.trigger_channel is not None,
            )

        # STAGE 2: Lightweight ONNX object detection + dwell tracking
        raw_dets = self.detector.detect(masked_bgr)
        dets = state.tracker.update(raw_dets, at.timestamp())
        slow_hit = cv_res.trigger_channel in ("slow", "both")
        routing = route_stage2(dets, slow_hit, sha_masked, shadow_sample_rate=self.shadow_sample_rate)

        if not routing.escalate_to_vlm:
            is_benign_animal = routing.reason == "benign_animal_suppressed" and bool(dets)
            labels = ", ".join(sorted({d.label for d in dets})) if dets else ""
            return PipelineOutcome(
                stage_reached="2_onnx",
                decision="suppressed",
                suppress_reason=routing.reason,
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                detections=dets,
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                masked_frame_jpeg=masked_jpeg,
                event_tier="routine_log" if is_benign_animal else "none",
                log_title=f"Animal detected on plot ({labels})" if is_benign_animal else None,
                log_summary=(
                    f"Routine log: {labels} crossed the plot with no structural change or threat detected."
                    if is_benign_animal
                    else None
                ),
            )

        # Authorized window: log & hash footage cleanly without alarming the owner
        if is_authorized_window and not routing.is_shadow_audit:
            labels = ", ".join(sorted({d.label for d in dets})) if dets else "activity"
            return PipelineOutcome(
                stage_reached="2_onnx",
                decision="audit_only",
                suppress_reason="authorized_window_active",
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                detections=dets,
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                masked_frame_jpeg=masked_jpeg,
                event_tier="routine_log",
                log_title="Authorized visit activity logged",
                log_summary=f"Routine log: {labels} observed during an active authorized check-in window.",
            )

        # STAGE 3: Compact 2x2 contact sheet + VLM deep screening with hard budget circuit breaker
        burst_masked = None
        if burst_bytes is not None:
            b_raw, _ = safe_decode_bgr(burst_bytes)
            burst_masked = apply_dpdp_privacy_mask(b_raw, zones)

        contact_jpeg = build_contact_sheet_jpeg(
            current_masked_bgr=masked_bgr,
            baseline_masked_bgr=baseline_bgr,
            burst_masked_bgr=burst_masked,
            zones=zones,
            detections=dets,
            roi_bbox_norm=cv_res.roi_bbox_norm,
            timestamp_label=at.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        )

        allowed, cap_reason = self.budget.allow(
            camera_id,
            hourly_limit=hourly_vlm_limit,
            daily_budget=daily_vlm_budget,
            db_daily_calls=db_daily_vlm_calls,
        )
        if not allowed:
            verdict = fail_open_verdict(cap_reason or "budget_cap")
            return PipelineOutcome(
                stage_reached="3_vlm",
                decision="incident",
                suppress_reason=cap_reason,
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                detections=dets,
                vlm_verdict=verdict,
                vlm_provider="budget_guard",
                vlm_model="none",
                prompt_version="v1.0",
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                is_shadow_audit=routing.is_shadow_audit,
                incident_type="INCONCLUSIVE",
                incident_severity="MEDIUM",
                incident_title="Manual review needed (VLM budget cap reached)",
                incident_summary=verdict.summary,
                contact_sheet_jpeg=contact_jpeg,
                masked_frame_jpeg=masked_jpeg,
                request_burst=False,
                event_tier="immediate_alert",
            )

        ctx = {
            "cameraId": camera_id,
            "capturedAtUtc": at.isoformat(),
            "lightingRegime": regime,
            "changedZones": cv_res.changed_zones,
            "stage2Reason": routing.reason,
            "stage2Detections": [d.model_dump() for d in dets],
            "authorizedWindowActive": is_authorized_window,
            **(plot_context or {}),
        }
        vlm_res = self.screener.screen(contact_jpeg, ctx)
        self.budget.record(camera_id, vlm_res.estimated_cost_usd)
        v = vlm_res.verdict

        benign_verdicts = {"LIVESTOCK_BENIGN", "VEGETATION_OR_WEATHER", "SHADOW_OR_LIGHTING", "AUTHORIZED_INSPECTION"}
        is_routine_passing = (
            v.classification in ("TRESPASS_PERSON", "VEHICLE_ON_PLOT")
            and v.threatLevel in ("NONE", "LOW")
            and v.recommendedAction in ("LOG_ONLY", "MONITOR_NEXT_WINDOW")
        )
        if v.threatLevel == "NONE" or v.classification in benign_verdicts or is_routine_passing:
            routine_titles = {
                "LIVESTOCK_BENIGN": "Livestock detected on plot",
                "VEGETATION_OR_WEATHER": "Weather or vegetation movement",
                "SHADOW_OR_LIGHTING": "Shadow or lighting shift",
                "AUTHORIZED_INSPECTION": "Authorized inspection logged",
                "TRESPASS_PERSON": "Person briefly entered plot (logged)",
                "VEHICLE_ON_PLOT": "Vehicle briefly near plot (logged)",
            }
            return PipelineOutcome(
                stage_reached="3_vlm",
                decision="audit_only" if routing.is_shadow_audit else "suppressed",
                suppress_reason=f"vlm_benign:{v.classification}" if not is_routine_passing else f"vlm_routine_log:{v.classification}",
                sha256_raw=sha_raw,
                sha256_masked=sha_masked,
                lighting_regime=regime,
                cv_metrics=metrics,
                detections=dets,
                vlm_verdict=v,
                vlm_provider=vlm_res.provider,
                vlm_model=vlm_res.model,
                prompt_version=vlm_res.prompt_version,
                input_tokens=vlm_res.input_tokens,
                output_tokens=vlm_res.output_tokens,
                estimated_cost_usd=vlm_res.estimated_cost_usd,
                latency_ms_total=int((time.perf_counter() - started) * 1000),
                is_shadow_audit=routing.is_shadow_audit,
                contact_sheet_jpeg=contact_jpeg,
                masked_frame_jpeg=masked_jpeg,
                event_tier="routine_log",
                log_title=routine_titles.get(v.classification, f"Routine camera log ({v.classification.replace('_', ' ').title()})"),
                log_summary=v.summary,
            )

        inc_type = v.classification if v.classification not in benign_verdicts else "INCONCLUSIVE"
        return PipelineOutcome(
            stage_reached="3_vlm",
            decision="incident",
            sha256_raw=sha_raw,
            sha256_masked=sha_masked,
            lighting_regime=regime,
            cv_metrics=metrics,
            detections=dets,
            vlm_verdict=v,
            vlm_provider=vlm_res.provider,
            vlm_model=vlm_res.model,
            prompt_version=vlm_res.prompt_version,
            input_tokens=vlm_res.input_tokens,
            output_tokens=vlm_res.output_tokens,
            estimated_cost_usd=vlm_res.estimated_cost_usd,
            latency_ms_total=int((time.perf_counter() - started) * 1000),
            is_shadow_audit=routing.is_shadow_audit,
            incident_type=inc_type,
            incident_severity=v.threatLevel,
            incident_title=f"{inc_type.replace('_', ' ').title()} spotted on plot",
            incident_summary=v.summary,
            contact_sheet_jpeg=contact_jpeg,
            masked_frame_jpeg=masked_jpeg,
            request_burst=True,
            event_tier="immediate_alert",
        )
