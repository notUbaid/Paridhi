#!/usr/bin/env python3
"""
Paridhi Local Live Video Screening Demo Bench (Zero Docker / Zero Postgres).

Runs the exact 5-stage Paridhi screening pipeline against:
  - Built-in 13-scene realistic Indian vacant-plot synthetic MP4 (`--synthetic`)
  - Any local CCTV video file (`--source path/to/footage.mp4`)
  - Any live RTSP camera URL (`--source rtsp://...`) or webcam (`--source 0`)
  - An interactive local browser workbench (`--serve --port 8765`) where you can upload an MP4
    or trigger the 13-scene demo and inspect Routine Logs, Immediate Alerts, Property Health Report,
    and 2x2 AI contact sheets in real time.

Loads `.env` from the repository root automatically (uses live Gemini primary + Groq fallback
when configured, never printing API keys).
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import os
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import cv2
import httpx
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "workers" / "screener" / "src"))

from screener.budget import VlmBudgetGuard
from screener.detector import NoOpFallbackDetector, OnnxYoloDetector
from screener.pipeline import CameraRuntimeState, ScreeningPipeline
from screener.schemas import ZonePolygon
from screener.vlm import (
    FailoverVisionScreener,
    GeminiVisionScreener,
    OpenAICompatibleVisionScreener,
)

os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")


def _load_dotenv(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def _make_base_frame(seed: int = 7) -> np.ndarray:
    rng = np.random.default_rng(seed)
    img = np.zeros((360, 640, 3), dtype=np.uint8)
    for y in range(105):
        t = y / 105.0
        img[y, :] = (int(215 - 35 * t), int(185 - 25 * t), int(135 - 15 * t))
    # Road band (y=105..148) masked by DPDP exclude_privacy
    img[105:148, :] = (92, 94, 98)
    img[125:128, ::28] = (205, 205, 205)
    # Soil & dry grass ground
    img[148:, :] = (82, 128, 96)
    noise = rng.integers(-14, 15, size=(212, 640, 3), dtype=np.int16)
    img[148:, :] = np.clip(img[148:, :].astype(np.int16) + noise, 0, 255).astype(np.uint8)
    # Low wire fence posts
    img[142:150, :] = (120, 122, 126)
    for x in range(20, 640, 80):
        cv2.rectangle(img, (x, 122), (x + 8, 156), (145, 148, 152), -1)
    # Bush/tree right side
    cv2.rectangle(img, (578, 130), (592, 185), (42, 64, 92), -1)
    cv2.circle(img, (585, 118), 32, (46, 118, 52), -1)
    # Boundary stone peg (SW corner)
    cv2.rectangle(img, (118, 252), (138, 296), (222, 224, 228), -1)
    cv2.rectangle(img, (118, 252), (138, 266), (40, 60, 210), -1)
    for _ in range(90):
        cx = int(rng.integers(20, 620))
        cy = int(rng.integers(160, 350))
        r = int(rng.integers(2, 5))
        col = int(rng.integers(105, 155))
        cv2.circle(img, (cx, cy), r, (col - 10, col, col + 8), -1)
    return img


def _shift_image(img: np.ndarray, dx: int, dy: int = 0) -> np.ndarray:
    m = np.float32([[1, 0, dx], [0, 1, dy]])
    return cv2.warpAffine(img, m, (img.shape[1], img.shape[0]), borderMode=cv2.BORDER_REPLICATE)


def _add_sensor_grain(img: np.ndarray, seed: int) -> np.ndarray:
    """Add tiny ±2 CMOS sensor thermal noise so steady consecutive frames aren't byte-identical replays."""
    rng = np.random.default_rng(seed)
    grain = rng.integers(-2, 3, size=img.shape, dtype=np.int16)
    return np.clip(img.astype(np.int16) + grain, 0, 255).astype(np.uint8)


def build_synthetic_scenes() -> tuple[list[tuple[str, np.ndarray]], list[ZonePolygon]]:
    base = _make_base_frame()
    scenes: list[tuple[str, np.ndarray]] = [
        ("01_baseline_clear", base.copy()),
        ("02_empty_steady", _add_sensor_grain(base, 102)),
        ("03_wind_sway_3px", np.clip(_shift_image(base, 3, 1).astype(np.int16) + 2, 0, 255).astype(np.uint8)),
        ("04_cloud_shadow", np.clip(base.astype(np.int16) - 42, 0, 255).astype(np.uint8)),
    ]
    road_truck = base.copy()
    cv2.rectangle(road_truck, (210, 108), (340, 144), (30, 50, 220), -1)
    cv2.rectangle(road_truck, (340, 114), (376, 144), (240, 240, 245), -1)
    scenes.append(("05_road_truck_masked", road_truck))

    cow = base.copy()
    cv2.ellipse(cow, (360, 245), (42, 24), 0, 0, 360, (220, 218, 212), -1)
    cv2.ellipse(cow, (320, 232), (16, 12), -20, 0, 360, (205, 200, 195), -1)
    for lx in (335, 350, 372, 386):
        cv2.line(cow, (lx, 264), (lx, 294), (195, 190, 185), 5)
    scenes.append(("06_cow_grazing", cow))

    person = base.copy()
    cv2.circle(person, (280, 198), 11, (140, 175, 215), -1)
    cv2.rectangle(person, (268, 210), (292, 258), (210, 75, 45), -1)
    cv2.line(person, (274, 258), (270, 304), (55, 65, 95), 7)
    cv2.line(person, (286, 258), (290, 304), (55, 65, 95), 7)
    scenes.append(("07_person_enters", person))

    bricks = base.copy()
    cv2.ellipse(bricks, (450, 268), (58, 32), 0, 180, 360, (42, 68, 178), -1)
    rng = np.random.default_rng(19)
    for _ in range(55):
        bx = int(rng.integers(402, 498))
        by = int(rng.integers(242, 268))
        cv2.rectangle(bricks, (bx, by), (bx + 9, by + 5), (35, 58, 165), -1)
        cv2.rectangle(bricks, (bx, by), (bx + 9, by + 5), (90, 110, 200), 1)
    scenes.append(("08_brick_dump_1", bricks))
    scenes.append(("09_brick_dump_2", _add_sensor_grain(bricks, 109)))

    peg_moved = base.copy()
    cv2.rectangle(peg_moved, (116, 248), (140, 298), (82, 128, 96), -1)
    cv2.rectangle(peg_moved, (132, 282), (178, 300), (222, 224, 228), -1)
    cv2.rectangle(peg_moved, (164, 282), (178, 300), (40, 60, 210), -1)
    scenes.append(("10_peg_shifted", peg_moved))

    spray = cv2.GaussianBlur(base, (55, 55), 0)
    spray[:, :340] = (18, 20, 22)
    scenes.append(("11_lens_spray_paint", spray))
    scenes.append(("12_lens_blackout", np.full_like(base, 2)))
    scenes.append(("13_empty_recover", base.copy()))

    zones = [
        ZonePolygon(
            id="z-plot",
            name="Full Plot ROI",
            zone_type="include_roi",
            polygon=[(0.0, 0.42), (1.0, 0.42), (1.0, 1.0), (0.0, 1.0)],
        ),
        ZonePolygon(
            id="z-road",
            name="Public Road Mask",
            zone_type="exclude_privacy",
            polygon=[(0.0, 0.28), (1.0, 0.28), (1.0, 0.415), (0.0, 0.415)],
        ),
        ZonePolygon(
            id="z-peg",
            name="SW Boundary Peg",
            zone_type="boundary_peg",
            polygon=[(0.16, 0.66), (0.31, 0.66), (0.31, 0.87), (0.16, 0.87)],
            min_area_pct=0.5,
        ),
    ]
    return scenes, zones


def build_live_pipeline(use_ai: bool = True) -> tuple[ScreeningPipeline, dict[str, str]]:
    model_path = os.environ.get("ONNX_MODEL_PATH", "").strip()
    if model_path and os.path.isfile(model_path):
        detector = OnnxYoloDetector(model_path)
        det_label = Path(model_path).name
    else:
        detector = NoOpFallbackDetector()
        det_label = "NoOpFallback (Stage 1 CV + Stage 3 VLM active)"

    primary = None
    fallback = None
    primary_label = "disabled"
    fallback_label = "disabled"
    if use_ai:
        gem_key = os.environ.get("GEMINI_API_KEY", "").strip()
        oa_key = os.environ.get("OPENAI_API_KEY", "").strip()
        if gem_key:
            gem_model = os.environ.get("VLM_PRIMARY_MODEL", "gemini-3.5-flash-lite").strip()
            primary = GeminiVisionScreener(gem_key, gem_model)
            primary_label = f"gemini:{gem_model}"
        if oa_key:
            fb_model = os.environ.get("VLM_FALLBACK_MODEL", "qwen/qwen3.8-27b").strip()
            fb_url = os.environ.get("VLM_FALLBACK_BASE_URL", "https://api.groq.com/openai/v1").strip()
            fallback = OpenAICompatibleVisionScreener(oa_key, fb_model, fb_url)
            fallback_label = f"{'groq' if 'groq.com' in fb_url else 'openai_compat'}:{fb_model}"

    cap = float(os.environ.get("GLOBAL_DAILY_VLM_SPEND_CAP_USD", "10.0"))
    pipe = ScreeningPipeline(detector=detector, screener=FailoverVisionScreener(primary, fallback), budget=VlmBudgetGuard(cap), shadow_sample_rate=0.0)
    return pipe, {"detector": det_label, "primary": primary_label, "fallback": fallback_label}


def _groq_digest_summary(report: dict[str, Any]) -> tuple[str, str]:
    routine = report["routine_logs"]
    alerts = report["immediate_alerts"]
    fallback_text = (
        f"{len(alerts)} frame(s) require immediate attention and {len(routine)} routine log(s) were recorded quietly. "
        f"{report['suppressed_quiet']} unchanged/benign frame(s) were filtered before calling AI, keeping total spend at "
        f"${report['total_cost_usd']:.5f}."
    )
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    if not groq_key:
        return fallback_text, "template"
    groq_model = os.environ.get("GROQ_DIGEST_MODEL", "qwen/qwen3.8-27b").strip()
    payload = {
        "source": report["source_label"],
        "totalFrames": report["total_frames"],
        "filteredNoChange": report["suppressed_quiet"],
        "immediateAlerts": [{"title": a["title"], "severity": a["severity"], "summary": a["summary"]} for a in alerts[:8]],
        "routineLogs": [{"title": r["title"], "summary": r["summary"]} for r in routine[:8]],
        "totalCostUsd": report["total_cost_usd"],
        "vlmCalls": report["vlm_calls"],
    }
    try:
        res = httpx.post(
            "https://api.groq.com/openai/v1/chat/completions",
            headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
            json={
                "model": groq_model,
                "temperature": 0.2,
                "max_tokens": 170,
                "messages": [
                    {
                        "role": "system",
                        "content": "Write a calm 2-3 sentence Property Health Report briefing for a plot owner using ONLY the provided JSON. Separate routine logs from urgent alerts.",
                    },
                    {"role": "user", "content": json.dumps(payload)},
                ],
            },
            timeout=10.0,
        )
        res.raise_for_status()
        text = res.json()["choices"][0]["message"]["content"].strip()
        if len(text) >= 20:
            return text, f"groq:{groq_model}"
    except Exception:
        pass
    return fallback_text, "template"


def _encode_probe_webp(bgr: np.ndarray) -> bytes:
    resized = cv2.resize(bgr, (320, 180), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".webp", resized, [int(cv2.IMWRITE_WEBP_QUALITY), 72])
    if not ok:
        raise RuntimeError("WebP encode failed")
    return buf.tobytes()


def _data_uri(jpeg_bytes: bytes | None) -> str | None:
    if not jpeg_bytes:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes).decode("ascii")


def run_screening_session(
    *,
    source_label: str,
    frames: list[tuple[str, np.ndarray]],
    zones: list[ZonePolygon],
    use_ai: bool = True,
    lat: float = 13.2473,
    lng: float = 77.7116,
    on_progress: Any = None,
) -> dict[str, Any]:
    pipe, meta = build_live_pipeline(use_ai=use_ai)
    state = CameraRuntimeState()
    base_time = datetime(2026, 12, 21, 5, 30, 0, tzinfo=timezone.utc)  # clear daylight 11:00 IST

    rows: list[dict[str, Any]] = []
    routine_logs: list[dict[str, Any]] = []
    immediate_alerts: list[dict[str, Any]] = []
    suppressed_quiet = 0
    vlm_calls = 0
    total_cost = 0.0
    total_probe_kb = 0.0

    for idx, (label, bgr) in enumerate(frames):
        probe = _encode_probe_webp(bgr)
        probe_kb = round(len(probe) / 1024, 2)
        total_probe_kb += probe_kb
        out = pipe.process_frame(
            camera_id="cam-bench-01",
            lat=lat,
            lng=lng,
            raw_bytes=probe,
            zones=zones,
            state=state,
            captured_at=base_time + timedelta(seconds=idx * 20),
            plot_context={"plotName": "Demo Plot (Local Bench)", "expectedSurface": "soil/grass"},
        )
        if out.vlm_provider and out.vlm_provider not in ("fail_open", "budget_guard"):
            vlm_calls += 1
            total_cost += out.estimated_cost_usd

        thumb_uri = _data_uri(out.masked_frame_jpeg)
        sheet_uri = _data_uri(out.contact_sheet_jpeg)
        row = {
            "index": idx + 1,
            "scene": label,
            "probe_kb": probe_kb,
            "stage": out.stage_reached,
            "decision": out.decision,
            "event_tier": out.event_tier,
            "reason": out.suppress_reason,
            "classification": out.incident_type or (out.vlm_verdict.classification if out.vlm_verdict else None),
            "severity": out.incident_severity or (out.vlm_verdict.threatLevel if out.vlm_verdict else None),
            "provider": out.vlm_provider,
            "model": out.vlm_model,
            "fast": round(out.cv_metrics.fast_score, 3),
            "slow": round(out.cv_metrics.slow_score, 3),
            "area_pct": round(out.cv_metrics.changed_area_pct, 2),
            "ms": out.latency_ms_total,
            "cost_usd": round(out.estimated_cost_usd, 6),
            "thumb": thumb_uri,
            "contact_sheet": sheet_uri,
        }
        rows.append(row)

        if out.event_tier == "immediate_alert":
            immediate_alerts.append({
                "scene": label,
                "title": out.incident_title or out.incident_type or "Immediate alert",
                "summary": out.incident_summary or "Review required.",
                "severity": out.incident_severity or "MEDIUM",
                "stage": out.stage_reached,
                "provider": out.vlm_provider or "stage0_cv",
                "model": out.vlm_model or "",
                "thumb": thumb_uri,
                "contact_sheet": sheet_uri,
            })
        elif out.event_tier == "routine_log":
            routine_logs.append({
                "scene": label,
                "title": out.log_title or "Routine observation",
                "summary": out.log_summary or "Logged quietly.",
                "stage": out.stage_reached,
                "provider": out.vlm_provider or "stage2_onnx",
                "thumb": thumb_uri,
            })
        else:
            suppressed_quiet += 1

        if on_progress:
            on_progress(idx + 1, len(frames), label, out.event_tier)

    report: dict[str, Any] = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source_label": source_label,
        "pipeline_meta": meta,
        "total_frames": len(frames),
        "total_probe_kb": round(total_probe_kb, 2),
        "suppressed_quiet": suppressed_quiet,
        "vlm_calls": vlm_calls,
        "total_cost_usd": round(total_cost, 6),
        "immediate_alerts": immediate_alerts,
        "routine_logs": routine_logs,
        "frames": rows,
    }
    narrative, source = _groq_digest_summary(report)
    report["digest_narrative"] = narrative
    report["digest_source"] = source
    return report


def load_frames_from_video(source: str, interval_sec: float = 3.0, max_frames: int = 24) -> list[tuple[str, np.ndarray]]:
    is_live = source.isdigit() or source.lower().startswith(("rtsp://", "rtsps://", "http://", "https://"))
    cap = cv2.VideoCapture(int(source) if source.isdigit() else source)
    if not cap.isOpened():
        raise RuntimeError(f"Could not open video source: {source}")
    frames: list[tuple[str, np.ndarray]] = []
    try:
        if not is_live:
            fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
            total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            duration = (total / fps) if fps > 0.1 and total > 0 else 0.0
            if duration > 0.5:
                step = max(interval_sec, duration / max_frames) if duration / interval_sec > max_frames else interval_sec
                t = 0.0
                while t < duration and len(frames) < max_frames:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, min(total - 1, int(round(t * fps))))
                    ok, frame = cap.read()
                    if not ok:
                        break
                    frames.append((f"t={t:05.1f}s", frame))
                    t += step
                return frames
        for i in range(max_frames):
            ok, frame = cap.read()
            if not ok:
                break
            frames.append((f"live_{i + 1:02d}", frame))
            if is_live and i + 1 < max_frames:
                time.sleep(max(0.5, interval_sec))
        return frames
    finally:
        cap.release()


def render_report_html(report: dict[str, Any], interactive_controls: bool = False) -> str:
    def _esc(val: Any) -> str:
        return html.escape(str(val or ""))

    alert_cards = ""
    for a in report["immediate_alerts"]:
        sev = _esc(a["severity"])
        badge_bg = "#a73a35" if sev in ("CRITICAL", "HIGH") else "#9a5f14"
        sheet_html = f'<details style="margin-top:8px"><summary style="cursor:pointer;font-size:12px;color:#5c4a3e">View 2×2 AI contact sheet</summary><img src="{a["contact_sheet"]}" style="width:100%;border-radius:8px;margin-top:6px;border:1px solid #dfd7c5"/></details>' if a.get("contact_sheet") else ""
        thumb_html = f'<img src="{a["thumb"]}" style="width:140px;height:79px;object-fit:cover;border-radius:8px;border:1px solid #dfd7c5;flex-shrink:0"/>' if a.get("thumb") else ""
        alert_cards += f"""
        <div class="card alert-card">
          <div class="card-row">
            {thumb_html}
            <div style="min-width:0;flex:1">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="pill" style="background:{badge_bg};color:#fff">{sev}</span>
                <strong>{_esc(a['title'])}</strong>
                <span class="mono">{_esc(a['scene'])}</span>
              </div>
              <p class="desc">{_esc(a['summary'])}</p>
              <div class="mono">Stage {_esc(a['stage'])} · {_esc(a['provider'])} {_esc(a['model'])}</div>
            </div>
          </div>
          {sheet_html}
        </div>"""
    if not alert_cards:
        alert_cards = '<div class="card muted">No immediate alerts triggered on this video.</div>'

    routine_cards = ""
    for r in report["routine_logs"]:
        thumb_html = f'<img src="{r["thumb"]}" style="width:104px;height:59px;object-fit:cover;border-radius:6px;border:1px solid #dfd7c5;flex-shrink:0"/>' if r.get("thumb") else ""
        routine_cards += f"""
        <div class="card routine-card">
          <div class="card-row">
            {thumb_html}
            <div style="min-width:0;flex:1">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span class="pill" style="background:#e8e2d5;color:#3a2721">LOGGED</span>
                <strong>{_esc(r['title'])}</strong>
                <span class="mono">{_esc(r['scene'])}</span>
              </div>
              <p class="desc">{_esc(r['summary'])}</p>
              <div class="mono">Stage {_esc(r['stage'])} · {_esc(r['provider'])}</div>
            </div>
          </div>
        </div>"""
    if not routine_cards:
        routine_cards = '<div class="card muted">No routine logs recorded (animals, weather, shadows, brief passersby appear here).</div>'

    table_rows = ""
    for f in report["frames"]:
        tier_lbl = "IMMEDIATE" if f["event_tier"] == "immediate_alert" else ("LOG" if f["event_tier"] == "routine_log" else "filtered")
        tier_color = "#a73a35" if tier_lbl == "IMMEDIATE" else ("#2f6b45" if tier_lbl == "LOG" else "#7a6d62")
        table_rows += (
            f"<tr><td class='mono'>{f['index']}</td><td class='mono'>{_esc(f['scene'])}</td>"
            f"<td class='mono'>{f['probe_kb']} KB</td><td class='mono'>{_esc(f['stage'])}</td>"
            f"<td style='color:{tier_color};font-weight:600'>{tier_lbl}</td>"
            f"<td class='mono'>{f['fast']:.2f}/{f['slow']:.2f}</td><td class='mono'>{f['area_pct']:.1f}%</td>"
            f"<td class='mono'>{_esc(f['provider'] or '—')}</td><td class='mono'>{f['ms']} ms</td>"
            f"<td class='mono'>${f['cost_usd']:.5f}</td></tr>"
        )

    controls = ""
    if interactive_controls:
        controls = """
        <section class="panel" style="margin-bottom:24px">
          <h2 style="margin:0 0 10px;font-size:16px">Run a live screening check</h2>
          <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
            <button id="run-synth" class="btn">Run 13-scene Indian plot demo</button>
            <label class="btn-sec" style="cursor:pointer">
              Upload CCTV .mp4 <input id="mp4-input" type="file" accept="video/mp4,video/quicktime,video/*" style="display:none"/>
            </label>
            <label class="mono" style="display:flex;align-items:center;gap:6px">
              Sample every <input id="interval-sec" type="number" value="3" min="1" max="60" style="width:54px;padding:4px 6px;border:1px solid #cfc6b4;border-radius:6px"/> s
            </label>
            <span id="bench-status" class="mono"></span>
          </div>
        </section>
        <script>
        async function runJob(url, body, headers){
          const st = document.getElementById('bench-status');
          st.textContent = 'Running Stage 0→3 screening with live AI…';
          document.getElementById('run-synth').disabled = true;
          try {
            const res = await fetch(url, { method: 'POST', body, headers });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Screening failed');
            window.location.reload();
          } catch (e) {
            st.textContent = 'Error: ' + e.message;
            document.getElementById('run-synth').disabled = false;
          }
        }
        document.getElementById('run-synth').onclick = () => runJob('/api/run-synthetic', '{}', {'Content-Type':'application/json'});
        document.getElementById('mp4-input').onchange = async (ev) => {
          const file = ev.target.files[0];
          if (!file) return;
          const sec = document.getElementById('interval-sec').value || '3';
          await runJob('/api/run-upload?interval=' + encodeURIComponent(sec) + '&name=' + encodeURIComponent(file.name), file, {'Content-Type': file.type || 'video/mp4'});
        };
        </script>"""

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Paridhi Live Screening Bench</title>
<style>
  body {{ font-family: system-ui, -apple-system, sans-serif; background:#f6f2e8; color:#3a2721; margin:0; padding:28px 20px; }}
  .wrap {{ max-width:1100px; margin:0 auto; }}
  header {{ display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px; margin-bottom:20px; border-bottom:1px solid #dfd7c5; padding-bottom:14px; }}
  h1 {{ margin:0; font-size:24px; letter-spacing:-0.02em; }}
  .sub {{ font-size:13px; color:#6b5848; margin-top:4px; }}
  .mono {{ font-family: ui-monospace, SFMono-Regular, monospace; font-size:11.5px; color:#6b5848; }}
  .panel {{ background:#fff; border:1px solid #dfd7c5; border-radius:14px; padding:18px; }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:20px; }}
  .kpi {{ background:#fff; border:1px solid #dfd7c5; border-radius:12px; padding:14px; }}
  .kpi-lbl {{ font-size:11px; text-transform:uppercase; letter-spacing:0.06em; color:#6b5848; }}
  .kpi-val {{ font-size:22px; font-weight:600; margin-top:4px; }}
  .grid2 {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(360px,1fr)); gap:16px; margin-bottom:22px; }}
  .card {{ background:#fff; border:1px solid #dfd7c5; border-radius:12px; padding:14px; margin-top:10px; }}
  .alert-card {{ border-left:4px solid #a73a35; }}
  .routine-card {{ border-left:4px solid #2f6b45; }}
  .card-row {{ display:flex; gap:12px; align-items:flex-start; }}
  .pill {{ display:inline-block; font-size:10.5px; font-weight:700; padding:2px 8px; border-radius:999px; letter-spacing:0.04em; }}
  .desc {{ font-size:13px; color:#4f3e34; margin:6px 0; line-height:1.45; }}
  .muted {{ color:#6b5848; font-size:13px; }}
  .btn {{ background:#3a2721; color:#f6f2e8; border:0; border-radius:8px; padding:9px 14px; font-size:13px; font-weight:600; cursor:pointer; }}
  .btn-sec {{ background:#efe9dc; color:#3a2721; border:1px solid #cfc6b4; border-radius:8px; padding:8px 14px; font-size:13px; font-weight:600; }}
  table {{ width:100%; border-collapse:collapse; font-size:12.5px; }}
  th, td {{ text-align:left; padding:8px 10px; border-bottom:1px solid #ebe4d5; }}
  th {{ font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#6b5848; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Paridhi Live Video Screening Bench</h1>
      <div class="sub">Source: <strong>{_esc(report['source_label'])}</strong> · Primary: {_esc(report['pipeline_meta']['primary'])} · Fallback: {_esc(report['pipeline_meta']['fallback'])}</div>
    </div>
    <div class="mono">Detector: {_esc(report['pipeline_meta']['detector'])}</div>
  </header>

  {controls}

  <section class="panel" style="margin-bottom:20px">
    <div class="kpi-lbl">Piece 3 · Property Health Report ({_esc(report['digest_source'])})</div>
    <p style="font-size:14.5px;line-height:1.6;margin:8px 0 0">{_esc(report['digest_narrative'])}</p>
  </section>

  <div class="kpis">
    <div class="kpi"><div class="kpi-lbl">Immediate alerts</div><div class="kpi-val" style="color:#a73a35">{len(report['immediate_alerts'])}</div></div>
    <div class="kpi"><div class="kpi-lbl">Routine logs</div><div class="kpi-val" style="color:#2f6b45">{len(report['routine_logs'])}</div></div>
    <div class="kpi"><div class="kpi-lbl">Quiet / filtered</div><div class="kpi-val">{report['suppressed_quiet']}</div></div>
    <div class="kpi"><div class="kpi-lbl">VLM calls / spend</div><div class="kpi-val">{report['vlm_calls']} <span class="mono">(${report['total_cost_usd']:.5f})</span></div></div>
    <div class="kpi"><div class="kpi-lbl">Probe bandwidth</div><div class="kpi-val">{report['total_probe_kb']} <span class="mono">KB</span></div></div>
  </div>

  <div class="grid2">
    <section>
      <h2 style="margin:0 0 6px;font-size:16px">Piece 2 · Immediate Attention Alerts</h2>
      <div class="sub">Tampering, break-ins, boundary peg moves, material dumping, or inconclusive review items.</div>
      {alert_cards}
    </section>
    <section>
      <h2 style="margin:0 0 6px;font-size:16px">Piece 1 · Routine Logs</h2>
      <div class="sub">Stored quietly for history (livestock, weather, shadows, authorized visits, brief passersby).</div>
      {routine_cards}
    </section>
  </div>

  <section class="panel" style="overflow-x:auto">
    <h2 style="margin:0 0 10px;font-size:16px">Frame-by-Frame Stage 0→3 Telemetry</h2>
    <table>
      <thead><tr><th>#</th><th>Scene</th><th>Probe</th><th>Stage</th><th>Tier</th><th>Fast/Slow</th><th>Area</th><th>AI Provider</th><th>Time</th><th>Cost</th></tr></thead>
      <tbody>{table_rows}</tbody>
    </table>
  </section>
</div>
</body>
</html>"""


def _serve_workbench(port: int, out_dir: Path, initial_report: dict[str, Any], use_ai: bool) -> None:
    state = {"report": initial_report, "lock": threading.Lock()}
    out_dir.mkdir(parents=True, exist_ok=True)
    max_upload = 80 * 1024 * 1024  # 80 MB local video cap

    class Handler(BaseHTTPRequestHandler):
        def _send_json(self, code: int, obj: dict[str, Any]) -> None:
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/api/report":
                with state["lock"]:
                    return self._send_json(200, state["report"])
            if parsed.path == "/":
                with state["lock"]:
                    body = render_report_html(state["report"], interactive_controls=True).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/api/run-synthetic":
                scenes, zones = build_synthetic_scenes()
                rep = run_screening_session(source_label="13-scene synthetic plot", frames=scenes, zones=zones, use_ai=use_ai)
                with state["lock"]:
                    state["report"] = rep
                (out_dir / "index.html").write_text(render_report_html(rep, interactive_controls=True), encoding="utf-8")
                return self._send_json(200, {"ok": True, "alerts": len(rep["immediate_alerts"]), "logs": len(rep["routine_logs"])})

            if parsed.path == "/api/run-upload":
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > max_upload:
                    return self._send_json(400, {"error": f"Upload must be between 1 byte and {max_upload // (1024 * 1024)} MB"})
                data = self.rfile.read(length)
                qs = dict(p.split("=", 1) for p in parsed.query.split("&") if "=" in p)
                interval = max(1.0, min(60.0, float(qs.get("interval", "3"))))
                name = Path(qs.get("name", f"upload-{uuid.uuid4().hex[:6]}.mp4")).name
                with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tf:
                    tf.write(data)
                    tmp_path = Path(tf.name)
                try:
                    frames = load_frames_from_video(str(tmp_path), interval_sec=interval, max_frames=24)
                    if not frames:
                        return self._send_json(400, {"error": "Could not decode any video frames from upload."})
                    rep = run_screening_session(source_label=name, frames=frames, zones=[], use_ai=use_ai)
                    with state["lock"]:
                        state["report"] = rep
                    (out_dir / "index.html").write_text(render_report_html(rep, interactive_controls=True), encoding="utf-8")
                    return self._send_json(200, {"ok": True, "alerts": len(rep["immediate_alerts"]), "logs": len(rep["routine_logs"])})
                except Exception as exc:
                    return self._send_json(400, {"error": str(exc)[:200]})
                finally:
                    if tmp_path.exists():
                        os.unlink(tmp_path)

            return self._send_json(404, {"error": "Not found"})

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"[demo_bench] Live workbench listening on http://127.0.0.1:{port}", flush=True)
    server.serve_forever()


def main() -> None:
    _load_dotenv(REPO_ROOT / ".env")
    parser = argparse.ArgumentParser(description="Paridhi standalone live video screening demo bench.")
    parser.add_argument("--synthetic", action="store_true", help="Run built-in 13-scene realistic Indian plot demo")
    parser.add_argument("--source", default="", help="Path to MP4/video, RTSP URL, or webcam index (0)")
    parser.add_argument("--interval-sec", type=float, default=3.0, help="Sampling interval for video/RTSP/webcam")
    parser.add_argument("--max-frames", type=int, default=20, help="Maximum frames to screen")
    parser.add_argument("--out-dir", default=str(REPO_ROOT / "demo_output"), help="Directory for HTML/JSON output")
    parser.add_argument("--no-ai", action="store_true", help="Run Stage 0-2 locally without calling Gemini/Groq")
    parser.add_argument("--serve", action="store_true", help="Keep local web workbench running on loopback")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    use_ai = not args.no_ai

    if args.source:
        frames = load_frames_from_video(args.source, interval_sec=args.interval_sec, max_frames=args.max_frames)
        report = run_screening_session(source_label=args.source, frames=frames, zones=[], use_ai=use_ai)
    else:
        scenes, zones = build_synthetic_scenes()
        report = run_screening_session(source_label="13-scene synthetic plot", frames=scenes, zones=zones, use_ai=use_ai)

    (out_dir / "index.html").write_text(render_report_html(report, interactive_controls=args.serve), encoding="utf-8")
    compact = {
        k: v
        for k, v in report.items()
        if k not in ("frames", "immediate_alerts", "routine_logs")
    }
    compact["immediate_alerts"] = [{k: v for k, v in a.items() if k not in ("thumb", "contact_sheet")} for a in report["immediate_alerts"]]
    compact["routine_logs"] = [{k: v for k, v in r.items() if k != "thumb"} for r in report["routine_logs"]]
    compact["frames"] = [{k: v for k, v in f.items() if k not in ("thumb", "contact_sheet")} for f in report["frames"]]
    (out_dir / "report.json").write_text(json.dumps(compact, indent=2), encoding="utf-8")

    print(
        json.dumps(
            {
                "htmlReport": str(out_dir / "index.html"),
                "jsonReport": str(out_dir / "report.json"),
                "primary": report["pipeline_meta"]["primary"],
                "fallback": report["pipeline_meta"]["fallback"],
                "immediateAlerts": len(report["immediate_alerts"]),
                "routineLogs": len(report["routine_logs"]),
                "suppressedQuiet": report["suppressed_quiet"],
                "vlmCalls": report["vlm_calls"],
                "totalCostUsd": report["total_cost_usd"],
                "digestSource": report["digest_source"],
            },
            indent=2,
        ),
        flush=True,
    )

    if args.serve:
        _serve_workbench(args.port, out_dir, report, use_ai=use_ai)


if __name__ == "__main__":
    main()
