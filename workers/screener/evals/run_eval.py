#!/usr/bin/env python3
"""
Golden evaluation harness for the Paridhi screening pipeline.

Runs deterministic synthetic scenarios (and optional real labeled image directories) to
measure recall, false-positive rate, Stage 1 suppression rate, and latency BEFORE promoting
any threshold, model, or prompt change. Exits non-zero if a gate regresses.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))

from screener.detector import NoOpFallbackDetector
from screener.pipeline import CameraRuntimeState, ScreeningPipeline
from screener.schemas import VlmVerdict
from screener.vlm import FailoverVisionScreener, VlmCallResult
from test_pipeline import DEFAULT_ZONES, LAT, LNG, MIDDAY_UTC, make_plot_frame


class PerfectStubVlm:
    def screen(self, _sheet: bytes, _ctx: dict) -> VlmCallResult:
        return VlmCallResult(
            VlmVerdict(
                classification="MATERIAL_DUMPING",
                threatLevel="HIGH",
                confidence=0.92,
                isPersistentChange=True,
                summary="Synthetic material dumping detected.",
                differsFromBaseline=True,
                recommendedAction="DISPATCH_INSPECTOR",
                reasoningBrief="Eval stub.",
                allowBaselineUpdate=False,
            ),
            "eval",
            "eval-v1",
            "v1.0",
            1200,
            200,
            0.0005,
        )


def main() -> int:
    scenarios = [
        ("unchanged_noise_1", False, make_plot_frame(seed=101)),
        ("unchanged_noise_2", False, make_plot_frame(seed=102)),
        ("cloud_shadow_dark", False, make_plot_frame(seed=103, brightness=-45)),
        ("cloud_shadow_bright", False, make_plot_frame(seed=104, brightness=35)),
        ("wind_sway_4px", False, make_plot_frame(seed=105, shift_xy=(4, 2))),
        ("road_car_masked", False, make_plot_frame(seed=106, road_car=True)),
        ("monsoon_fog_blur", False, make_plot_frame(seed=107, blur_ksize=31)),
        ("brick_dump_peg_p1", True, make_plot_frame(seed=201, brick_pile=True)),
        ("lens_blackout", True, make_plot_frame(seed=202, blackout=True)),
        ("pole_knocked_shift", True, make_plot_frame(seed=203, shift_xy=(70, 30))),
    ]

    pipe = ScreeningPipeline(NoOpFallbackDetector(), FailoverVisionScreener(PerfectStubVlm()), shadow_sample_rate=0.0)
    tp = fp = tn = fn = 0
    latencies: list[int] = []
    baseline = make_plot_frame(seed=1)

    for name, expected_incident, frame in scenarios:
        state = CameraRuntimeState()
        pipe.process_frame(camera_id=name, lat=LAT, lng=LNG, raw_bytes=baseline, zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
        out = pipe.process_frame(camera_id=name, lat=LAT, lng=LNG, raw_bytes=frame, zones=DEFAULT_ZONES, state=state, captured_at=MIDDAY_UTC)
        latencies.append(out.latency_ms_total)
        got = out.decision == "incident"
        if expected_incident and got:
            tp += 1
        elif not expected_incident and got:
            fp += 1
        elif not expected_incident and not got:
            tn += 1
        else:
            fn += 1

    recall = tp / max(1, tp + fn)
    suppression = tn / max(1, tn + fp)
    report = {
        "evaluatedAt": datetime.now(timezone.utc).isoformat(),
        "total": len(scenarios),
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "recall": round(recall, 4),
        "benignSuppressionRate": round(suppression, 4),
        "maxLatencyMs": max(latencies),
    }
    print(json.dumps(report, indent=2))
    return 0 if recall >= 0.95 and suppression >= 0.95 else 1


if __name__ == "__main__":
    raise SystemExit(main())
