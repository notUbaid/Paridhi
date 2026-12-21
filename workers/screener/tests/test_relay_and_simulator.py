"""End-to-end integration tests for ingest-relay auth/thumbnailing and simulator v2 frames."""

from __future__ import annotations

import base64
import importlib.util
from datetime import datetime, timezone
from pathlib import Path

from screener.detector import NoOpFallbackDetector
from screener.pipeline import CameraRuntimeState, ScreeningPipeline
from screener.schemas import VlmVerdict
from screener.vlm import FailoverVisionScreener, VlmCallResult

REPO_ROOT = Path(__file__).resolve().parents[3]


def _load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


relay = _load_module("paridhi_relay", REPO_ROOT / "workers" / "ingest-relay" / "relay.py")
sim = _load_module("paridhi_sim", REPO_ROOT / "services" / "device-simulator" / "device_simulator.py")


class MockVlm:
    def screen(self, _sheet: bytes, _ctx: dict) -> VlmCallResult:
        return VlmCallResult(
            VlmVerdict(
                classification="MATERIAL_DUMPING",
                threatLevel="HIGH",
                confidence=0.90,
                isPersistentChange=True,
                summary="New patch detected in simulated frame.",
                differsFromBaseline=True,
                recommendedAction="OPS_REVIEW",
                reasoningBrief="End-to-end simulator test.",
                allowBaselineUpdate=False,
            ),
            "mock",
            "mock-1",
            "v1.0",
            1000,
            180,
            0.0004,
        )


def test_relay_extracts_bearer_and_basic_auth():
    assert relay.extract_device_token("Bearer pcam_abc123.secretXYZ") == "pcam_abc123.secretXYZ"
    basic = base64.b64encode(b"pcam_abc123:secretXYZ").decode("ascii")
    assert relay.extract_device_token(f"Basic {basic}") == "pcam_abc123.secretXYZ"
    assert relay.extract_device_token("") is None
    assert relay.extract_device_token("Basic !!!notbase64") is None


def test_relay_builds_webp_probe_thumbnail():
    png = sim._make_solid_png(640, 360, (110, 145, 92), noise_seed=1)
    probe, orig_w, orig_h = relay.make_probe_webp(png)
    assert orig_w == 640 and orig_h == 360
    assert probe[:4] == b"RIFF" and probe[8:12] == b"WEBP"
    assert len(probe) < len(png)


def test_simulator_v2_frames_run_cleanly_through_screening_pipeline():
    midday = datetime(2026, 6, 21, 6, 30, tzinfo=timezone.utc)
    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(MockVlm()), shadow_sample_rate=0.0)
    state = CameraRuntimeState()
    base = sim._make_solid_png(160, 90, (110, 145, 92), noise_seed=0)
    r0 = pipe.process_frame(camera_id="sim-1", lat=17.24, lng=78.43, raw_bytes=base, zones=[], state=state, captured_at=midday)
    assert r0.suppress_reason == "baseline_initialized"

    # Unchanged noise frame suppressed
    clear = sim._make_solid_png(160, 90, (110, 145, 92), noise_seed=1)
    assert pipe.process_frame(camera_id="sim-1", lat=17.24, lng=78.43, raw_bytes=clear, zones=[], state=state, captured_at=midday).decision == "suppressed"

    # Brick dump escalated to VLM -> incident
    dump = sim._make_solid_png(160, 90, (110, 145, 92), patch=(100, 35, 138, 72, (175, 62, 42)), noise_seed=2)
    out = pipe.process_frame(camera_id="sim-1", lat=17.24, lng=78.43, raw_bytes=dump, zones=[], state=state, captured_at=midday)
    assert out.decision == "incident"
    assert out.incident_type == "MATERIAL_DUMPING"

    # Blackout -> CRITICAL CAMERA_TAMPER
    blk = sim._make_solid_png(160, 90, (2, 2, 2), noise_seed=-1)
    out_blk = pipe.process_frame(camera_id="sim-1", lat=17.24, lng=78.43, raw_bytes=blk, zones=[], state=state, captured_at=midday)
    assert out_blk.decision == "incident"
    assert out_blk.incident_type == "CAMERA_TAMPER"
    assert out_blk.incident_severity == "CRITICAL"
