"""Builds compact 1280x720 2x2 visual diff packs for Stage 3 VLM screening.

Packing baseline + current + burst + high-res 1:1 ROI crop into one image cuts vision
token cost by ~40-60% while keeping small objects (moved pegs, dumped bricks) readable.
"""

from __future__ import annotations

import cv2
import numpy as np

from .masking import encode_jpeg
from .schemas import DetectionBox, ZonePolygon

TILE_W, TILE_H = 640, 360


def _draw_roi_outline(bgr: np.ndarray, zones: list[ZonePolygon]) -> np.ndarray:
    canvas = bgr.copy()
    h, w = canvas.shape[:2]
    for z in zones:
        pts = np.array([[int(x * (w - 1)), int(y * (h - 1))] for x, y in z.polygon], dtype=np.int32).reshape((-1, 1, 2))
        if z.zone_type == "boundary_peg":
            cv2.polylines(canvas, [pts], True, (40, 180, 255), 2)
        elif z.zone_type == "include_roi":
            cv2.polylines(canvas, [pts], True, (80, 210, 120), 2)
    return canvas


def _draw_boxes(bgr: np.ndarray, boxes: list[DetectionBox]) -> np.ndarray:
    canvas = bgr.copy()
    h, w = canvas.shape[:2]
    for b in boxes:
        x1, y1, x2, y2 = int(b.bbox[0] * w), int(b.bbox[1] * h), int(b.bbox[2] * w), int(b.bbox[3] * h)
        cv2.rectangle(canvas, (x1, y1), (x2, y2), (48, 64, 220), 2)
        cv2.putText(canvas, f"{b.label} {b.confidence:.2f}", (x1, max(16, y1 - 4)), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (255, 255, 255), 1, cv2.LINE_AA)
    return canvas


def _label_tile(tile: np.ndarray, label: str) -> np.ndarray:
    out = cv2.resize(tile, (TILE_W, TILE_H), interpolation=cv2.INTER_AREA)
    cv2.rectangle(out, (0, 0), (min(TILE_W, len(label) * 9 + 20), 26), (30, 24, 20), -1)
    cv2.putText(out, label, (8, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (245, 238, 220), 1, cv2.LINE_AA)
    return out


def _crop_roi(bgr: np.ndarray, roi_bbox_norm: tuple[float, float, float, float] | None) -> np.ndarray:
    h, w = bgr.shape[:2]
    if not roi_bbox_norm:
        cx, cy = w // 2, h // 2
        cw, ch = max(64, w // 2), max(48, h // 2)
        return bgr[max(0, cy - ch // 2) : min(h, cy + ch // 2), max(0, cx - cw // 2) : min(w, cx + cw // 2)]
    x1, y1, x2, y2 = roi_bbox_norm
    pad = 0.08
    px1 = int(max(0.0, x1 - pad) * w)
    py1 = int(max(0.0, y1 - pad) * h)
    px2 = int(min(1.0, x2 + pad) * w)
    py2 = int(min(1.0, y2 + pad) * h)
    if px2 - px1 < 32 or py2 - py1 < 32:
        return bgr
    return bgr[py1:py2, px1:px2]


def build_contact_sheet_jpeg(
    current_masked_bgr: np.ndarray,
    baseline_masked_bgr: np.ndarray | None,
    burst_masked_bgr: np.ndarray | None,
    zones: list[ZonePolygon],
    detections: list[DetectionBox],
    roi_bbox_norm: tuple[float, float, float, float] | None,
    timestamp_label: str,
) -> bytes:
    """Return a privacy-masked 1280x720 JPEG contact sheet."""
    t_base = _label_tile(
        _draw_roi_outline(baseline_masked_bgr, zones) if baseline_masked_bgr is not None else np.zeros((TILE_H, TILE_W, 3), dtype=np.uint8),
        "1. BASELINE REFERENCE" if baseline_masked_bgr is not None else "1. NO BASELINE YET",
    )
    t_cur = _label_tile(_draw_boxes(_draw_roi_outline(current_masked_bgr, zones), detections), f"2. CURRENT ({timestamp_label})")
    t_burst = _label_tile(
        burst_masked_bgr if burst_masked_bgr is not None else current_masked_bgr,
        "3. BURST +dT" if burst_masked_bgr is not None else "3. CURRENT (NO BURST)",
    )
    t_crop = _label_tile(_crop_roi(current_masked_bgr, roi_bbox_norm), "4. ZOOM CROP (CHANGED ROI)")

    top = np.hstack([t_base, t_cur])
    bot = np.hstack([t_burst, t_crop])
    sheet = np.vstack([top, bot])
    return encode_jpeg(sheet, quality=85)
