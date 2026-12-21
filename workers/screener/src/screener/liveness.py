"""Stage 0: Liveness, anti-tamper, camera-shift, frozen-replay, and weather-blur checks."""

from __future__ import annotations

import cv2
import numpy as np

from .schemas import LightingRegime, LivenessResult


def estimate_translation_shift(ref_gray: np.ndarray, cur_gray: np.ndarray) -> tuple[float, float, float]:
    """Estimate (dx, dy, magnitude_px) via Hanning-windowed phase correlation."""
    h, w = ref_gray.shape[:2]
    win = cv2.createHanningWindow((w, h), cv2.CV_32F)
    (dx, dy), _resp = cv2.phaseCorrelate(ref_gray.astype(np.float32), cur_gray.astype(np.float32), win)
    mag = float((dx * dx + dy * dy) ** 0.5)
    return float(dx), float(dy), mag


def estimate_rotation_deg(ref_gray: np.ndarray, cur_gray: np.ndarray) -> float:
    """Fast ORB homography rotation estimate; returns 0.0 if insufficient texture."""
    orb = cv2.ORB_create(nfeatures=200)
    kp1, des1 = orb.detectAndCompute(ref_gray, None)
    kp2, des2 = orb.detectAndCompute(cur_gray, None)
    if des1 is None or des2 is None or len(kp1) < 12 or len(kp2) < 12:
        return 0.0
    matcher = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)
    matches = sorted(matcher.match(des1, des2), key=lambda m: m.distance)[:40]
    if len(matches) < 10:
        return 0.0
    pts1 = np.float32([kp1[m.queryIdx].pt for m in matches])
    pts2 = np.float32([kp2[m.trainIdx].pt for m in matches])
    affine, inliers = cv2.estimateAffinePartial2D(pts1, pts2, method=cv2.RANSAC, ransacReprojThreshold=4.0)
    if affine is None or inliers is None or int(inliers.sum()) < 8:
        return 0.0
    return float(abs(np.degrees(np.arctan2(affine[1, 0], affine[0, 0]))))


def check_liveness(
    cur_bgr: np.ndarray,
    regime: LightingRegime,
    raw_sha256: str,
    recent_hashes: list[str] | None = None,
    prev_gray: np.ndarray | None = None,
    baseline_gray: np.ndarray | None = None,
    baseline_blur: float | None = None,
    shift_threshold_px: float = 18.0,
    angle_threshold_deg: float = 6.0,
) -> LivenessResult:
    """Run every frame BEFORE ROI diffing to catch sabotage, fog, and replayed streams."""
    work = cv2.resize(cur_bgr, (320, 180), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
    mean_luma = float(np.mean(gray))
    std_luma = float(np.std(gray))
    blur_score = float(cv2.Laplacian(gray, cv2.CV_64F).var())

    # 1. Frozen / replayed stream detection (identical SHA-256 or zero CMOS thermal grain)
    if recent_hashes and len(recent_hashes) >= 2 and all(h == raw_sha256 for h in recent_hashes[-2:]):
        return LivenessResult(
            ok=False,
            frozen=True,
            mean_luma=mean_luma,
            blur_score=blur_score,
            reason="frozen_identical_hash_3x",
        )
    if prev_gray is not None and prev_gray.shape == gray.shape:
        if float(np.mean(cv2.absdiff(prev_gray, gray))) == 0.0:
            return LivenessResult(
                ok=False,
                frozen=True,
                mean_luma=mean_luma,
                blur_score=blur_score,
                reason="frozen_zero_sensor_noise",
            )

    # 2. Daylight lens blackout / tape / cloth cover
    if regime == "day_clear" and (mean_luma < 8.0 or std_luma < 4.0):
        return LivenessResult(
            ok=False,
            blackout=True,
            mean_luma=mean_luma,
            blur_score=blur_score,
            reason="daylight_lens_blackout",
        )

    # 3. Partial / localized occlusion (spray paint, mud, tape over half the lens) vs uniform fog/rain.
    #    Check unmasked tiles against baseline variance & brightness BEFORE phaseCorrelate shift,
    #    because a hard black paint edge creates fake Laplacian sharpness and huge fake shift_px.
    if baseline_blur and baseline_blur > 40.0:
        grid_h, grid_w = 6, 8
        th, tw = gray.shape[0] // grid_h, gray.shape[1] // grid_w
        valid_tiles = 0
        flat_tiles = 0
        low_var_tiles = 0
        occluded_tiles = 0
        unmasked_pixels = gray[gray > 2]
        unmasked_std = float(np.std(unmasked_pixels)) if unmasked_pixels.size > 100 else std_luma
        for r in range(grid_h):
            for c in range(grid_w):
                tile = gray[r * th : (r + 1) * th, c * tw : (c + 1) * tw]
                # Skip fully or partially privacy-masked tiles to avoid synthetic mask-edge artifacts.
                if int(np.count_nonzero(tile <= 1)) > 0:
                    continue
                valid_tiles += 1
                lv = float(cv2.Laplacian(tile, cv2.CV_64F).var())
                t_std = float(np.std(tile))
                t_mean = float(np.mean(tile))
                if lv < baseline_blur * 0.2:
                    flat_tiles += 1
                if t_std < 10.0:
                    low_var_tiles += 1
                if baseline_gray is not None and baseline_gray.shape == gray.shape:
                    btile = baseline_gray[r * th : (r + 1) * th, c * tw : (c + 1) * tw]
                    b_std = float(np.std(btile))
                    b_mean = float(np.mean(btile))
                    # Paint/cloth/mud flattens a textured tile OR creates a stark solid dark/opaque patch.
                    if (t_std < 6.0 and b_std > 10.0 and abs(t_mean - b_mean) > 25.0) or (
                        t_std < 2.0 and abs(t_mean - b_mean) > 40.0
                    ):
                        occluded_tiles += 1
        denom = max(1, valid_tiles)
        frac_flat = flat_tiles / denom
        frac_opaque = low_var_tiles / denom
        frac_occluded = occluded_tiles / denom
        if blur_score < baseline_blur * 0.25 and valid_tiles > 0 and frac_flat >= 0.85 and unmasked_std >= 6.0:
            return LivenessResult(
                ok=False,
                low_visibility=True,
                mean_luma=mean_luma,
                blur_score=blur_score,
                reason="uniform_fog_rain_blur",
            )
        if regime in ("day_clear", "day_overcast") and (
            (blur_score < baseline_blur * 0.25 and (unmasked_std < 6.0 or (valid_tiles > 0 and frac_opaque >= 0.55)))
            or (valid_tiles > 0 and frac_occluded >= 0.35)
        ):
            return LivenessResult(
                ok=False,
                occluded=True,
                mean_luma=mean_luma,
                blur_score=blur_score,
                reason="lens_spray_or_opaque_occlusion",
            )

    # 4. Physical camera tilt / pole bent / rotated bracket
    shift_px = 0.0
    angle_deg = 0.0
    if baseline_gray is not None and baseline_gray.shape == gray.shape:
        _, _, shift_px = estimate_translation_shift(baseline_gray, gray)
        if shift_px > shift_threshold_px * 0.6:
            angle_deg = estimate_rotation_deg(baseline_gray, gray)
        if shift_px > shift_threshold_px or angle_deg > angle_threshold_deg:
            return LivenessResult(
                ok=False,
                shifted=True,
                mean_luma=mean_luma,
                blur_score=blur_score,
                alignment_shift_px=shift_px,
                alignment_angle_deg=angle_deg,
                reason="camera_physically_shifted_or_tilted",
            )

    return LivenessResult(
        ok=True,
        mean_luma=mean_luma,
        blur_score=blur_score,
        alignment_shift_px=shift_px,
        alignment_angle_deg=angle_deg,
    )
