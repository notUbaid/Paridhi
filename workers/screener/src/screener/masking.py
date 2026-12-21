"""Safe image decode (decompression-bomb guard) & DPDP Act 2023 pre-persistence privacy masking."""

from __future__ import annotations

import hashlib
import io

import cv2
import numpy as np
from PIL import Image

from .schemas import ZonePolygon

MAX_IMAGE_PIXELS = 12_000_000  # 12 MP hard cap protects worker RAM from zip/decompression bombs
MAX_ENCODED_BYTES = 8 * 1024 * 1024

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


class InvalidFrameError(ValueError):
    """Raised when uploaded bytes are corrupt, unsupported, or exceed safe dimensions."""


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def safe_decode_bgr(raw_bytes: bytes) -> tuple[np.ndarray, str]:
    """Validate magic bytes + header dimensions BEFORE full decode into OpenCV BGR array."""
    if not raw_bytes or len(raw_bytes) > MAX_ENCODED_BYTES:
        raise InvalidFrameError(f"Frame byte size out of bounds: {len(raw_bytes)}")
    raw_hash = sha256_hex(raw_bytes)

    is_jpeg = raw_bytes[:3] == b"\xff\xd8\xff"
    is_png = raw_bytes[:8] == b"\x89PNG\r\n\x1a\n"
    is_webp = raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP"
    if not (is_jpeg or is_png or is_webp):
        raise InvalidFrameError("Unsupported or invalid image magic bytes")

    try:
        with Image.open(io.BytesIO(raw_bytes)) as pil:
            w, h = pil.size
            if w < 16 or h < 16 or w * h > MAX_IMAGE_PIXELS:
                raise InvalidFrameError(f"Image dimensions out of safe bounds: {w}x{h}")
            rgb = pil.convert("RGB")
            bgr = cv2.cvtColor(np.asarray(rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)
    except InvalidFrameError:
        raise
    except Exception as exc:  # Pillow DecompressionBombError, UnidentifiedImageError, truncated bytes
        raise InvalidFrameError(f"Failed to decode image safely: {exc}") from exc

    return bgr, raw_hash


def _poly_to_px(poly: list[tuple[float, float]], width: int, height: int) -> np.ndarray:
    pts = np.array(
        [[int(round(max(0.0, min(1.0, x)) * (width - 1))), int(round(max(0.0, min(1.0, y)) * (height - 1)))] for x, y in poly],
        dtype=np.int32,
    )
    return pts.reshape((-1, 1, 2))


def apply_dpdp_privacy_mask(bgr: np.ndarray, zones: list[ZonePolygon]) -> np.ndarray:
    """Zero out all `exclude_privacy` polygons (public roads, neighbors) BEFORE persistence or AI."""
    masked = bgr.copy()
    h, w = masked.shape[:2]
    for z in zones:
        if z.zone_type == "exclude_privacy":
            cv2.fillPoly(masked, [_poly_to_px(z.polygon, w, h)], (0, 0, 0))
    return masked


def build_inclusion_mask(shape_hw: tuple[int, int], zones: list[ZonePolygon]) -> np.ndarray:
    """
    Binary 0/255 mask: 255 = monitor, 0 = ignore (`exclude_privacy` & `exclude_foliage`).

    Only restrict monitoring to explicit polygons when at least one `include_roi` exists.
    Drawing only `boundary_peg` / `entrance_gate` zones treats them as high-sensitivity
    overlays on top of the full unmasked plot instead of silently blinding the rest of the land.
    """
    h, w = shape_hw
    roi_includes = [z for z in zones if z.zone_type == "include_roi"]
    if roi_includes:
        mask = np.zeros((h, w), dtype=np.uint8)
        for z in roi_includes:
            cv2.fillPoly(mask, [_poly_to_px(z.polygon, w, h)], 255)
        for z in zones:
            if z.zone_type in ("boundary_peg", "entrance_gate"):
                cv2.fillPoly(mask, [_poly_to_px(z.polygon, w, h)], 255)
    else:
        mask = np.full((h, w), 255, dtype=np.uint8)

    for z in zones:
        if z.zone_type in ("exclude_privacy", "exclude_foliage"):
            cv2.fillPoly(mask, [_poly_to_px(z.polygon, w, h)], 0)
    return mask


def encode_jpeg(bgr: np.ndarray, quality: int = 82) -> bytes:
    ok, buf = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        raise RuntimeError("OpenCV JPEG encoding failed")
    return buf.tobytes()
