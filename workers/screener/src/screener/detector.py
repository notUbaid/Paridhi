"""Stage 2: Lightweight ONNX object detector + IoU dwell tracker + unknown-structure bypass."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Protocol

import cv2
import numpy as np

from .schemas import DetectionBox

THREAT_CLASSES = frozenset({"person", "car", "truck", "bus", "motorcycle", "bicycle", "excavator"})
BENIGN_CLASSES = frozenset({"cow", "dog", "cat", "bird", "horse", "sheep", "goat"})

COCO_80_NAMES = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
    "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
    "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
    "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard",
    "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard", "cell phone",
    "microwave", "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors", "teddy bear",
    "hair drier", "toothbrush",
]


class ObjectDetector(Protocol):
    def detect(self, bgr: np.ndarray) -> list[DetectionBox]: ...


class OnnxYoloDetector:
    """Runs quantized YOLO11n / YOLOv8n ONNX models via onnxruntime (CPU or CUDA)."""

    def __init__(self, model_path: str, input_size: int = 640, conf_threshold: float = 0.30, nms_iou: float = 0.45):
        import onnxruntime as ort  # Lazy import keeps CPU-only CI lightweight

        self.session = ort.InferenceSession(model_path, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.input_size = input_size
        self.conf_threshold = conf_threshold
        self.nms_iou = nms_iou

    def detect(self, bgr: np.ndarray) -> list[DetectionBox]:
        h, w = bgr.shape[:2]
        resized = cv2.resize(bgr, (self.input_size, self.input_size), interpolation=cv2.INTER_LINEAR)
        blob = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        blob = np.transpose(blob, (2, 0, 1))[None, ...]
        preds = np.squeeze(self.session.run(None, {self.input_name: blob})[0])
        if preds.ndim == 2 and preds.shape[0] < preds.shape[1]:
            preds = preds.T

        boxes_px: list[list[float]] = []
        scores: list[float] = []
        class_ids: list[int] = []
        for row in preds:
            cls_scores = row[4:]
            cls_id = int(np.argmax(cls_scores))
            conf = float(cls_scores[cls_id])
            if conf < self.conf_threshold or cls_id >= len(COCO_80_NAMES):
                continue
            cx, cy, bw, bh = row[:4]
            x1 = (cx - bw / 2) / self.input_size * w
            y1 = (cy - bh / 2) / self.input_size * h
            boxes_px.append([float(x1), float(y1), float(bw / self.input_size * w), float(bh / self.input_size * h)])
            scores.append(conf)
            class_ids.append(cls_id)

        if not boxes_px:
            return []
        keep = cv2.dnn.NMSBoxes(boxes_px, scores, self.conf_threshold, self.nms_iou)
        results: list[DetectionBox] = []
        for idx in np.array(keep).flatten().tolist():
            x, y, bw, bh = boxes_px[idx]
            results.append(
                DetectionBox(
                    label=COCO_80_NAMES[class_ids[idx]],
                    confidence=round(scores[idx], 3),
                    bbox=(
                        max(0.0, min(1.0, x / w)),
                        max(0.0, min(1.0, y / h)),
                        max(0.0, min(1.0, (x + bw) / w)),
                        max(0.0, min(1.0, (y + bh) / h)),
                    ),
                )
            )
        return results


class NoOpFallbackDetector:
    """Used when no ONNX weights file is mounted; lets slow structural changes bypass to Stage 3."""

    def detect(self, _bgr: np.ndarray) -> list[DetectionBox]:
        return []


@dataclass
class TrackState:
    track_id: int
    label: str
    bbox: tuple[float, float, float, float]
    first_seen_ts: float
    last_seen_ts: float


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


class SimpleIoUTracker:
    """Lightweight ByteTrack-inspired tracker computing dwell duration for passing-vs-loitering."""

    def __init__(self, max_age_s: float = 120.0, iou_threshold: float = 0.3):
        self.max_age_s = max_age_s
        self.iou_threshold = iou_threshold
        self._next_id = 1
        self._tracks: list[TrackState] = []

    def update(self, detections: list[DetectionBox], ts: float) -> list[DetectionBox]:
        self._tracks = [t for t in self._tracks if ts - t.last_seen_ts <= self.max_age_s]
        updated: list[DetectionBox] = []
        for det in detections:
            best: TrackState | None = None
            best_score = self.iou_threshold
            for tr in self._tracks:
                if tr.label != det.label:
                    continue
                score = _iou(tr.bbox, det.bbox)
                if score >= best_score:
                    best_score = score
                    best = tr
            if best:
                best.bbox = det.bbox
                best.last_seen_ts = ts
                dwell = max(0.0, ts - best.first_seen_ts)
                updated.append(det.model_copy(update={"track_id": best.track_id, "dwell_seconds": round(dwell, 1)}))
            else:
                tid = self._next_id
                self._next_id += 1
                self._tracks.append(TrackState(tid, det.label, det.bbox, ts, ts))
                updated.append(det.model_copy(update={"track_id": tid, "dwell_seconds": 0.0}))
        return updated


@dataclass
class Stage2Routing:
    escalate_to_vlm: bool
    is_shadow_audit: bool
    reason: str


def should_shadow_audit(frame_sha256: str, sample_rate: float = 0.01) -> bool:
    """Deterministic hash-based 1% shadow audit to measure false-negative rate reproducibly."""
    if sample_rate <= 0.0:
        return False
    val = int(hashlib.sha256(frame_sha256.encode("ascii")).hexdigest()[:8], 16) / 0xFFFFFFFF
    return val < sample_rate


def route_stage2(
    detections: list[DetectionBox],
    slow_structural_hit: bool,
    frame_sha256: str,
    shadow_sample_rate: float = 0.01,
) -> Stage2Routing:
    """
    Three strict routing rules preventing silent blind spots:
      1. Relevant class (person/truck/car/excavator) -> escalate to VLM.
      2. Only benign classes (cow/dog/bird) AND no slow structural diff -> suppress (1% shadow audit).
      3. Persistent slow structural change with ZERO COCO boxes (bricks/sand/moved peg!) -> ALWAYS escalate!
    """
    if any(d.label in THREAT_CLASSES for d in detections):
        return Stage2Routing(escalate_to_vlm=True, is_shadow_audit=False, reason="relevant_object_detected")

    if slow_structural_hit:
        return Stage2Routing(escalate_to_vlm=True, is_shadow_audit=False, reason="unclassified_structural_change")

    if detections and all(d.label in BENIGN_CLASSES for d in detections):
        if should_shadow_audit(frame_sha256, shadow_sample_rate):
            return Stage2Routing(escalate_to_vlm=True, is_shadow_audit=True, reason="shadow_audit_benign_sample")
        return Stage2Routing(escalate_to_vlm=False, is_shadow_audit=False, reason="benign_animal_suppressed")

    if should_shadow_audit(frame_sha256, shadow_sample_rate):
        return Stage2Routing(escalate_to_vlm=True, is_shadow_audit=True, reason="shadow_audit_fast_diff")

    return Stage2Routing(escalate_to_vlm=False, is_shadow_audit=False, reason="no_relevant_object_or_structure")
