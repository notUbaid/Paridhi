"""Stage 1: Wind-sway-aligned, illumination-normalized, dual-timescale tile-grid CV gate."""

from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

from .liveness import estimate_translation_shift
from .masking import build_inclusion_mask
from .schemas import LightingRegime, ZonePolygon

WORK_W, WORK_H = 320, 180
GRID_COLS, GRID_ROWS = 16, 9


@dataclass
class CvGateResult:
    triggered: bool
    fast_score: float
    slow_score: float
    changed_area_pct: float
    changed_tile_count: int
    luma_delta: float
    alignment_shift_px: float
    changed_zones: list[str] = field(default_factory=list)
    roi_bbox_norm: tuple[float, float, float, float] | None = None
    tile_mask: np.ndarray | None = None
    burst_confirmed: bool = False
    trigger_channel: str | None = None  # "fast" | "slow" | "both"


def _normalize_luma_edges_and_chroma(bgr: np.ndarray, valid_mask: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Extract illumination-normalized L-channel, Sobel edge magnitude, and Lab chroma (a, b).

    Masked-out pixels are filled with the neutral interior median BEFORE GaussianBlur/Sobel
    so synthetic DPDP black-mask borders never leak edge energy into wind/cloud frames.
    """
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    luma = lab[:, :, 0]
    ch_a = lab[:, :, 1]
    ch_b = lab[:, :, 2]
    valid = valid_mask > 0
    if np.any(valid):
        median_l = float(np.median(luma[valid]))
        median_a = float(np.median(ch_a[valid]))
        median_b = float(np.median(ch_b[valid]))
        luma = np.where(valid, np.clip(luma - median_l + 128.0, 0.0, 255.0), 128.0).astype(np.float32)
        ch_a = np.where(valid, ch_a, median_a).astype(np.float32)
        ch_b = np.where(valid, ch_b, median_b).astype(np.float32)
    else:
        luma = np.full_like(luma, 128.0, dtype=np.float32)
    luma = cv2.GaussianBlur(luma, (5, 5), 0)
    ch_a = cv2.GaussianBlur(ch_a, (5, 5), 0)
    ch_b = cv2.GaussianBlur(ch_b, (5, 5), 0)
    gx = cv2.Sobel(luma, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(luma, cv2.CV_32F, 0, 1, ksize=3)
    edges = np.sqrt(gx * gx + gy * gy)
    return luma, edges, ch_a, ch_b


def _erode_score_mask(valid_mask: np.ndarray) -> np.ndarray:
    """Pull scoring slightly inside mask borders to avoid 1-3 px wind-sway seam artifacts."""
    eroded = cv2.erode(valid_mask, np.ones((9, 9), dtype=np.uint8), iterations=1)
    if np.count_nonzero(eroded) < 400:
        return valid_mask
    return eroded


def _align_to_reference(cur_bgr: np.ndarray, ref_bgr: np.ndarray, max_shift_px: float = 12.0) -> tuple[np.ndarray, float]:
    """Compensate for 4.5 m pole wind-sway using sub-pixel translation shift capped at max_shift_px."""
    ref_g = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY)
    cur_g = cv2.cvtColor(cur_bgr, cv2.COLOR_BGR2GRAY)
    dx, dy, mag = estimate_translation_shift(ref_g, cur_g)
    if mag < 0.35 or mag > max_shift_px:
        return cur_bgr, mag
    mat = np.float32([[1.0, 0.0, -dx], [0.0, 1.0, -dy]])
    aligned = cv2.warpAffine(cur_bgr, mat, (cur_bgr.shape[1], cur_bgr.shape[0]), borderMode=cv2.BORDER_REPLICATE)
    return aligned, mag


def _tile_diff_score(
    cur_l: np.ndarray,
    cur_e: np.ndarray,
    cur_a: np.ndarray,
    cur_b: np.ndarray,
    ref_l: np.ndarray,
    ref_e: np.ndarray,
    ref_a: np.ndarray,
    ref_b: np.ndarray,
    score_mask: np.ndarray,
    use_chroma: bool = True,
) -> tuple[np.ndarray, float, int, tuple[float, float, float, float] | None]:
    """Compute 16x9 tile change map blending normalized luminance, edges, and Lab chroma."""
    l_diff = np.abs(cur_l - ref_l) / 255.0
    e_diff = np.abs(cur_e - ref_e) / 255.0
    if use_chroma:
        # Chroma (a, b) is mostly invariant to cloud shadows and catches red bricks / blue tarps on soil.
        c_diff = np.sqrt((cur_a - ref_a) ** 2 + (cur_b - ref_b) ** 2) / 128.0
        combined = np.minimum(1.0, 0.36 * l_diff + 0.44 * e_diff + 0.38 * c_diff) * (score_mask > 0).astype(np.float32)
    else:
        combined = (0.42 * l_diff + 0.58 * e_diff) * (score_mask > 0).astype(np.float32)

    th, tw = WORK_H // GRID_ROWS, WORK_W // GRID_COLS
    tile_scores = np.zeros((GRID_ROWS, GRID_COLS), dtype=np.float32)
    valid_tiles = 0
    for r in range(GRID_ROWS):
        for c in range(GRID_COLS):
            patch = combined[r * th : (r + 1) * th, c * tw : (c + 1) * tw]
            vm = score_mask[r * th : (r + 1) * th, c * tw : (c + 1) * tw] > 0
            if np.count_nonzero(vm) < 20:
                continue
            valid_tiles += 1
            tile_scores[r, c] = float(np.percentile(patch[vm], 90))

    max_score = float(np.max(tile_scores)) if tile_scores.size else 0.0
    hot = tile_scores >= 0.14
    changed_tiles = int(np.count_nonzero(hot))
    area_pct = (changed_tiles / max(1, valid_tiles)) * 100.0

    bbox: tuple[float, float, float, float] | None = None
    if changed_tiles > 0:
        ys, xs = np.where(hot)
        x1 = max(0.0, float(xs.min()) / GRID_COLS)
        y1 = max(0.0, float(ys.min()) / GRID_ROWS)
        x2 = min(1.0, float(xs.max() + 1) / GRID_COLS)
        y2 = min(1.0, float(ys.max() + 1) / GRID_ROWS)
        bbox = (x1, y1, x2, y2)

    return hot, max_score, changed_tiles, bbox


def _matching_zones(hot_tiles: np.ndarray, zones: list[ZonePolygon]) -> tuple[list[str], bool]:
    """Identify which ROI/peg zones overlap hot tiles; flag if a hyper-sensitive peg zone hit."""
    if not zones or int(np.count_nonzero(hot_tiles)) == 0:
        return [], False
    hit_names: list[str] = []
    peg_hit = False
    for z in zones:
        if z.zone_type not in ("boundary_peg", "entrance_gate", "include_roi"):
            continue
        zmask = build_inclusion_mask((GRID_ROWS, GRID_COLS), [z]) > 0
        overlap = int(np.count_nonzero(hot_tiles & zmask))
        if overlap > 0:
            hit_names.append(z.name)
            if z.zone_type in ("boundary_peg", "entrance_gate"):
                peg_hit = True
    return hit_names, peg_hit


def _tile_iou(a: np.ndarray, b: np.ndarray) -> float:
    inter = int(np.count_nonzero(a & b))
    union = int(np.count_nonzero(a | b))
    return (inter / union) if union > 0 else 0.0


def evaluate_dual_timescale_cv(
    cur_bgr: np.ndarray,
    ema_short_bgr: np.ndarray | None,
    baseline_long_bgr: np.ndarray | None,
    zones: list[ZonePolygon],
    regime: LightingRegime,
    burst_prev_tiles: list[np.ndarray] | None = None,
    fast_threshold: float = 0.16,
    slow_threshold: float = 0.15,
    min_changed_area_pct: float = 1.5,
) -> CvGateResult:
    """
    Compare current frame against BOTH:
      1. Fast transient reference (`ema_short_bgr`) — catches people, trucks, brief intrusions.
      2. Slow structural reference (`baseline_long_bgr`) — catches gradual brick/shed creep
         that fools naive rolling background subtraction.
    Applies 2-of-3 temporal hysteresis when prior burst tile maps are provided.
    """
    cur_w = cv2.resize(cur_bgr, (WORK_W, WORK_H), interpolation=cv2.INTER_AREA)
    valid_mask = build_inclusion_mask((WORK_H, WORK_W), zones)
    score_mask = _erode_score_mask(valid_mask)
    use_chroma = regime != "night_ir"
    cur_raw_luma = float(np.mean(cv2.cvtColor(cur_w, cv2.COLOR_BGR2GRAY)))

    # If no references exist yet (first install frame), pass gracefully without alert.
    if ema_short_bgr is None and baseline_long_bgr is None:
        return CvGateResult(
            triggered=False,
            fast_score=0.0,
            slow_score=0.0,
            changed_area_pct=0.0,
            changed_tile_count=0,
            luma_delta=0.0,
            alignment_shift_px=0.0,
        )

    align_mag = 0.0
    luma_delta = 0.0
    fast_score = 0.0
    slow_score = 0.0
    fast_area = 0.0
    slow_area = 0.0
    fast_tiles_count = 0
    slow_tiles_count = 0
    fast_hot = np.zeros((GRID_ROWS, GRID_COLS), dtype=bool)
    slow_hot = np.zeros((GRID_ROWS, GRID_COLS), dtype=bool)
    fast_bbox = None
    slow_bbox = None

    if ema_short_bgr is not None:
        ref_f = cv2.resize(ema_short_bgr, (WORK_W, WORK_H), interpolation=cv2.INTER_AREA)
        aligned_f, mag_f = _align_to_reference(cur_w, ref_f)
        align_mag = max(align_mag, mag_f)
        luma_delta = abs(cur_raw_luma - float(np.mean(cv2.cvtColor(ref_f, cv2.COLOR_BGR2GRAY))))
        cl, ce, ca, cb = _normalize_luma_edges_and_chroma(aligned_f, valid_mask)
        rl, re, ra, rb = _normalize_luma_edges_and_chroma(ref_f, valid_mask)
        fast_hot, fast_score, fast_tiles_count, fast_bbox = _tile_diff_score(
            cl, ce, ca, cb, rl, re, ra, rb, score_mask, use_chroma=use_chroma
        )
        fast_area = (fast_tiles_count / max(1, GRID_COLS * GRID_ROWS)) * 100.0

    if baseline_long_bgr is not None:
        ref_s = cv2.resize(baseline_long_bgr, (WORK_W, WORK_H), interpolation=cv2.INTER_AREA)
        aligned_s, mag_s = _align_to_reference(cur_w, ref_s)
        align_mag = max(align_mag, mag_s)
        cl, ce, ca, cb = _normalize_luma_edges_and_chroma(aligned_s, valid_mask)
        rl, re, ra, rb = _normalize_luma_edges_and_chroma(ref_s, valid_mask)
        slow_hot, slow_score, slow_tiles_count, slow_bbox = _tile_diff_score(
            cl, ce, ca, cb, rl, re, ra, rb, score_mask, use_chroma=use_chroma
        )
        slow_area = (slow_tiles_count / max(1, GRID_COLS * GRID_ROWS)) * 100.0

    # Night IR has extra sensor noise; bump threshold slightly to suppress moth/noise spikes.
    noise_boost = 0.03 if regime == "night_ir" else 0.0
    combined_hot = fast_hot | slow_hot
    hit_zones, peg_hit = _matching_zones(combined_hot, zones)
    eff_min_area = 0.5 if peg_hit else min_changed_area_pct

    # Require either >=2 contiguous/total tiles OR peg-zone single tile hit.
    fast_hit = fast_score >= (fast_threshold + noise_boost) and (fast_area >= eff_min_area or (peg_hit and fast_tiles_count >= 1))
    slow_hit = slow_score >= (slow_threshold + noise_boost) and (slow_area >= eff_min_area or (peg_hit and slow_tiles_count >= 1))

    raw_triggered = fast_hit or slow_hit
    burst_confirmed = raw_triggered
    if raw_triggered and burst_prev_tiles is not None and len(burst_prev_tiles) >= 1:
        # 2-of-3 confirmation: current tile map must spatially agree with at least 1 prior burst frame.
        matches = sum(1 for prev in burst_prev_tiles[-2:] if _tile_iou(combined_hot, prev) >= 0.25)
        burst_confirmed = matches >= 1

    channel: str | None = None
    if fast_hit and slow_hit:
        channel = "both"
    elif fast_hit:
        channel = "fast"
    elif slow_hit:
        channel = "slow"

    return CvGateResult(
        triggered=raw_triggered and burst_confirmed,
        fast_score=round(fast_score, 4),
        slow_score=round(slow_score, 4),
        changed_area_pct=round(max(fast_area, slow_area), 3),
        changed_tile_count=max(fast_tiles_count, slow_tiles_count),
        luma_delta=round(luma_delta, 2),
        alignment_shift_px=round(align_mag, 2),
        changed_zones=hit_zones,
        roi_bbox_norm=slow_bbox if slow_hit else fast_bbox,
        tile_mask=combined_hot,
        burst_confirmed=burst_confirmed,
        trigger_channel=channel,
    )


def update_ema_reference(ema_bgr: np.ndarray | None, cur_bgr: np.ndarray, alpha: float = 0.08) -> np.ndarray:
    """Update ONLY the fast transient reference on clear suppressed frames. Never touch baseline_long."""
    if ema_bgr is None or ema_bgr.shape != cur_bgr.shape:
        return cur_bgr.copy()
    return cv2.addWeighted(cur_bgr, alpha, ema_bgr, 1.0 - alpha, 0.0)
