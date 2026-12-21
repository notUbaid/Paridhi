"""Comprehensive pytest suite for the Paridhi 5-stage AI camera screening pipeline."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import cv2
import jsonschema
import numpy as np
import pytest

from screener.budget import VlmBudgetGuard
from screener.contact_sheet import build_contact_sheet_jpeg
from screener.detector import DetectionBox, NoOpFallbackDetector, route_stage2
from screener.masking import InvalidFrameError, apply_dpdp_privacy_mask, encode_jpeg, safe_decode_bgr
from screener.pipeline import CameraRuntimeState, ScreeningPipeline
from screener.schemas import VlmVerdict, ZonePolygon
from screener.solar import compute_jittered_delay_s, compute_solar_elevation_deg, get_lighting_regime
from screener.vlm import FailoverVisionScreener, VlmCallResult

MIDDAY_UTC = datetime(2026, 6, 21, 6, 30, tzinfo=timezone.utc)
MIDNIGHT_UTC = datetime(2026, 6, 21, 18, 30, tzinfo=timezone.utc)
LAT, LNG = 17.2403, 78.4294

SCHEMA_PATH = Path(__file__).resolve().parents[3] / "shared" / "screening-schema.json"


def make_plot_frame(
    seed: int = 1,
    brightness: int = 0,
    shift_xy: tuple[int, int] = (0, 0),
    brick_pile: bool = False,
    road_car: bool = False,
    blackout: bool = False,
    blur_ksize: int = 0,
) -> bytes:
    """Render a deterministic textured 640x360 vacant-plot frame (grass, pegs, road strip)."""
    rng = np.random.default_rng(seed)
    img = np.zeros((360, 640, 3), dtype=np.uint8)
    # Top band (0..70): public road (DPDP masked in tests)
    img[:70, :] = (128, 128, 132)
    cv2.line(img, (0, 35), (640, 35), (210, 210, 190), 2)
    # Plot ground: textured soil + dry grass
    base = np.array([72, 118, 92], dtype=np.int16)
    noise = rng.integers(-18, 19, size=(290, 640, 3), dtype=np.int16)
    img[70:, :] = np.clip(base + noise, 0, 255).astype(np.uint8)
    # Fixed boundary pegs (strong structural anchors)
    for px, py in [(90, 110), (540, 110), (560, 310), (70, 310)]:
        cv2.rectangle(img, (px - 6, py - 14), (px + 6, py + 14), (235, 232, 224), -1)
        cv2.rectangle(img, (px - 6, py - 14), (px + 6, py + 14), (40, 40, 40), 1)
    # Textured distant tree row along east side
    for tx in range(580, 635, 16):
        cv2.circle(img, (tx, 160), 18, (40, 95, 52), -1)

    if road_car:
        cv2.rectangle(img, (210, 12), (340, 58), (220, 40, 40), -1)
    if brick_pile:
        cv2.rectangle(img, (400, 130), (510, 225), (38, 66, 178), -1)
        for by in range(138, 220, 12):
            cv2.line(img, (402, by), (508, by), (20, 30, 90), 2)
        for bx in range(410, 505, 18):
            cv2.line(img, (bx, 130), (bx, 225), (20, 30, 90), 2)

    if shift_xy != (0, 0):
        m = np.float32([[1, 0, shift_xy[0]], [0, 1, shift_xy[1]]])
        img = cv2.warpAffine(img, m, (640, 360), borderMode=cv2.BORDER_REPLICATE)

    if brightness != 0:
        img = np.clip(img.astype(np.int16) + brightness, 0, 255).astype(np.uint8)

    if blur_ksize > 0:
        img = cv2.GaussianBlur(img, (blur_ksize, blur_ksize), 0)

    if blackout:
        img[:] = (2, 2, 2)

    return encode_jpeg(img, quality=88)


DEFAULT_ZONES = [
    ZonePolygon(id="z-roi", name="Plot ROI", zone_type="include_roi", polygon=[(0.05, 0.22), (0.95, 0.22), (0.95, 0.96), (0.05, 0.96)]),
    ZonePolygon(id="z-peg", name="NE Peg P1", zone_type="boundary_peg", polygon=[(0.62, 0.24), (0.88, 0.24), (0.88, 0.68), (0.62, 0.68)], min_area_pct=0.5),
    ZonePolygon(id="z-road", name="Public Road", zone_type="exclude_privacy", polygon=[(0.0, 0.0), (1.0, 0.0), (1.0, 0.20), (0.0, 0.20)]),
]


class StubVlm:
    def __init__(self, verdict: VlmVerdict | None = None, fail: bool = False):
        self.verdict = verdict
        self.fail = fail
        self.calls = 0

    def screen(self, contact_sheet_jpeg: bytes, context: dict) -> VlmCallResult:
        self.calls += 1
        assert len(contact_sheet_jpeg) > 500
        if self.fail:
            raise RuntimeError("HTTP 503 provider outage")
        assert self.verdict is not None
        return VlmCallResult(self.verdict, "stub", "stub-v1", "v1.0", 1200, 220, 0.0005)


class StaticDetector:
    def __init__(self, boxes: list[DetectionBox]):
        self.boxes = boxes

    def detect(self, _bgr: np.ndarray) -> list[DetectionBox]:
        return list(self.boxes)


def test_cross_language_schema_parity():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    verdict = VlmVerdict(
        classification="MATERIAL_DUMPING",
        threatLevel="HIGH",
        confidence=0.93,
        isPersistentChange=True,
        summary="New stack of red bricks inside NE corner near P1.",
        observedObjects=[{"label": "brick_pile", "zone": "NE Peg P1", "count": 1, "confidence": 0.93}],
        differsFromBaseline=True,
        recommendedAction="DISPATCH_INSPECTOR",
        reasoningBrief="Baseline shows clear soil; current frame shows rectangular stack of bricks.",
        allowBaselineUpdate=True,  # MUST be clamped false!
    )
    assert verdict.allowBaselineUpdate is False
    jsonschema.validate(instance=verdict.model_dump(), schema=schema)


def test_solar_elevation_and_jitter():
    assert compute_solar_elevation_deg(LAT, LNG, MIDDAY_UTC) > 55.0
    assert get_lighting_regime(LAT, LNG, MIDDAY_UTC) == "day_clear"
    assert compute_solar_elevation_deg(LAT, LNG, MIDNIGHT_UTC) < -20.0
    assert get_lighting_regime(LAT, LNG, MIDNIGHT_UTC) == "night_ir"
    for _ in range(50):
        d = compute_jittered_delay_s("solar_adaptive", "day_clear")
        assert 12.0 <= d <= 28.0


def test_dpdp_privacy_mask_zeros_road_and_prevents_alerts():
    vlm = StubVlm(fail=True)
    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(vlm), shadow_sample_rate=0.0)
    state = CameraRuntimeState()
    base = make_plot_frame(seed=1, road_car=False)
    res0 = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert res0.suppress_reason == "baseline_initialized"

    # Verify masked frame literally blacked out the road strip!
    assert res0.masked_frame_jpeg is not None
    bgr, _ = safe_decode_bgr(res0.masked_frame_jpeg)
    assert float(np.mean(bgr[:55, :])) < 2.0

    # A bright red car driving on the masked public road MUST NOT trigger Stage 1/2/3!
    car = make_plot_frame(seed=2, road_car=True)
    res1 = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=car, zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert res1.decision == "suppressed"
    assert res1.stage_reached == "1_cv"
    assert vlm.calls == 0


def test_cloud_shadow_and_pole_wind_sway_are_suppressed():
    vlm = StubVlm(fail=True)
    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(vlm), shadow_sample_rate=0.0)
    state = CameraRuntimeState()
    pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=1), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)

    # Cloud shadow (-45 brightness)
    shadow = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=2, brightness=-45), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert shadow.decision == "suppressed"

    # Pole wind-sway (5 px horizontal vibration)
    sway = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=3, shift_xy=(5, 2)), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert sway.decision == "suppressed"
    assert vlm.calls == 0


def test_slow_brick_dump_bypasses_empty_onnx_straight_to_vlm():
    brick_verdict = VlmVerdict(
        classification="MATERIAL_DUMPING",
        threatLevel="HIGH",
        confidence=0.92,
        isPersistentChange=True,
        summary="Brick stack appeared near peg P1.",
        observedObjects=[{"label": "brick_pile", "zone": "NE Peg P1", "count": 1, "confidence": 0.92}],
        differsFromBaseline=True,
        recommendedAction="DISPATCH_INSPECTOR",
        reasoningBrief="Not present in baseline.",
        allowBaselineUpdate=False,
    )
    vlm = StubVlm(verdict=brick_verdict)
    # NoOpFallbackDetector simulates YOLO returning ZERO boxes because COCO has no brick_pile class!
    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(vlm), shadow_sample_rate=0.0)
    state = CameraRuntimeState()
    pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=10), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)

    dump = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=11, brick_pile=True), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert dump.decision == "incident"
    assert dump.stage_reached == "3_vlm"
    assert dump.incident_type == "MATERIAL_DUMPING"
    assert dump.incident_severity == "HIGH"
    assert dump.contact_sheet_jpeg is not None
    assert vlm.calls == 1


def test_stage0_catches_blackout_frozen_shift_and_suppresses_fog():
    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(StubVlm(fail=True)), shadow_sample_rate=0.0)
    state = CameraRuntimeState()
    base = make_plot_frame(seed=20)
    pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)

    # Daylight blackout -> CRITICAL tamper!
    blk = pipe.process_frame(camera_id="c1", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=21, blackout=True), zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
    assert blk.decision == "incident"
    assert blk.incident_type == "CAMERA_TAMPER"
    assert blk.incident_severity == "CRITICAL"

    # Physical camera shift (>18 px at 320px width = >36 px at 640px)
    state2 = CameraRuntimeState()
    pipe.process_frame(camera_id="c2", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state2, captured_at=MIDDAY_UTC)
    shf = pipe.process_frame(camera_id="c2", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=22, shift_xy=(70, 30)), zones=DEFAULT_ZONES, state=state2, captured_at=MIDDAY_UTC)
    assert shf.decision == "incident"
    assert shf.cv_metrics.shifted is True

    # Frozen identical frame repeated 3x -> CAMERA_TAMPER!
    state3 = CameraRuntimeState()
    pipe.process_frame(camera_id="c3", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state3, captured_at=MIDDAY_UTC)
    frz = pipe.process_frame(camera_id="c3", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state3, captured_at=MIDDAY_UTC)
    assert frz.decision == "incident"
    assert frz.cv_metrics.frozen is True

    # Uniform monsoon fog blur -> suppressed (not false dumping spam!)
    state4 = CameraRuntimeState()
    pipe.process_frame(camera_id="c4", lat=LAT, lng=LNG, raw_bytes=base, zones=DEFAULT_ZONES, state=state4, captured_at=MIDDAY_UTC)
    fog = pipe.process_frame(camera_id="c4", lat=LAT, lng=LNG, raw_bytes=make_plot_frame(seed=23, blur_ksize=31), zones=DEFAULT_ZONES, state=state4, captured_at=MIDDAY_UTC)
    assert fog.decision == "suppressed"
    assert fog.cv_metrics.low_visibility is True


def test_vlm_failover_and_fail_open_never_drops_threats():
    ok_verdict = VlmVerdict(
        classification="VEHICLE_ON_PLOT",
        threatLevel="MEDIUM",
        confidence=0.88,
        isPersistentChange=True,
        summary="Pickup parked inside ROI.",
        differsFromBaseline=True,
        recommendedAction="OPS_REVIEW",
        reasoningBrief="Vehicle visible in center.",
        allowBaselineUpdate=False,
    )
    primary_down = StubVlm(fail=True)
    fallback_ok = StubVlm(verdict=ok_verdict)
    res = FailoverVisionScreener(primary_down, fallback_ok).screen(b"x" * 600, {})
    assert res.verdict.classification == "VEHICLE_ON_PLOT"
    assert primary_down.calls == 1 and fallback_ok.calls == 1

    # Both fail -> fail-open INCONCLUSIVE for human ops triage!
    res2 = FailoverVisionScreener(StubVlm(fail=True), StubVlm(fail=True)).screen(b"x" * 600, {})
    assert res2.provider == "fail_open"
    assert res2.verdict.classification == "INCONCLUSIVE"
    assert res2.verdict.recommendedAction == "OPS_REVIEW"


def test_budget_circuit_breaker_and_benign_animal_routing():
    guard = VlmBudgetGuard(global_daily_spend_cap_usd=0.01)
    assert guard.allow("cam1", hourly_limit=2, daily_budget=5, now_s=1000.0)[0] is True
    guard.record("cam1", 0.002, now_s=1001.0)
    guard.record("cam1", 0.002, now_s=1002.0)
    allowed, reason = guard.allow("cam1", hourly_limit=2, daily_budget=5, now_s=1003.0)
    assert allowed is False and reason == "camera_hourly_vlm_limit_reached"

    cow = [DetectionBox(label="cow", confidence=0.9, bbox=(0.2, 0.3, 0.4, 0.5))]
    r = route_stage2(cow, slow_structural_hit=False, frame_sha256="abc", shadow_sample_rate=0.0)
    assert r.escalate_to_vlm is False and r.reason == "benign_animal_suppressed"
    # Same cow, BUT slow structural change also present -> MUST escalate!
    r2 = route_stage2(cow, slow_structural_hit=True, frame_sha256="abc", shadow_sample_rate=0.0)
    assert r2.escalate_to_vlm is True and r2.reason == "unclassified_structural_change"


def test_corrupt_bytes_rejected_safely():
    with pytest.raises(InvalidFrameError):
        safe_decode_bgr(b"totally-not-an-image")
    with pytest.raises(InvalidFrameError):
        safe_decode_bgr(b"")


def test_contact_sheet_dimensions():
    bgr, _ = safe_decode_bgr(make_plot_frame(seed=1))
    masked = apply_dpdp_privacy_mask(bgr, DEFAULT_ZONES)
    sheet = build_contact_sheet_jpeg(masked, masked, masked, DEFAULT_ZONES, [], (0.5, 0.3, 0.8, 0.7), "test")
    decoded, _ = safe_decode_bgr(sheet)
    assert decoded.shape[:2] == (720, 1280)
