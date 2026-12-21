"""Pydantic v2 models mirroring shared/screening-schema.json verbatim."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

LightingRegime = Literal["day_clear", "day_overcast", "dusk_dawn", "night_ir"]
ZoneType = Literal[
    "include_roi",
    "exclude_privacy",
    "exclude_foliage",
    "boundary_peg",
    "entrance_gate",
]
SamplingProfile = Literal[
    "solar_adaptive",
    "rtsp_continuous",
    "low_power_monsoon",
    "pir_only",
]
VlmClassification = Literal[
    "MATERIAL_DUMPING",
    "VEHICLE_ON_PLOT",
    "EXCAVATION_OR_GRADING",
    "NEW_STRUCTURE",
    "BOUNDARY_PEG_MOVED",
    "FENCE_OR_SIGN_DAMAGE",
    "TRESPASS_PERSON",
    "LIVESTOCK_BENIGN",
    "VEGETATION_OR_WEATHER",
    "SHADOW_OR_LIGHTING",
    "AUTHORIZED_INSPECTION",
    "CAMERA_TAMPER",
    "INCONCLUSIVE",
]
ThreatLevel = Literal["NONE", "LOW", "MEDIUM", "HIGH", "CRITICAL"]
RecommendedAction = Literal[
    "LOG_ONLY",
    "MONITOR_NEXT_WINDOW",
    "OPS_REVIEW",
    "DISPATCH_INSPECTOR",
    "URGENT_OWNER_AND_OPS",
]
ScreeningStage = Literal["0_liveness", "1_cv", "2_onnx", "3_vlm"]
ScreeningDecision = Literal["suppressed", "escalated", "incident", "audit_only", "error"]
EventTier = Literal["none", "routine_log", "immediate_alert"]


class ObservedObject(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str = Field(min_length=1, max_length=64)
    zone: str = Field(min_length=1, max_length=64)
    count: int = Field(ge=1, le=1000)
    confidence: float = Field(ge=0.0, le=1.0)


class VlmVerdict(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schemaVersion: Literal["1.0"] = "1.0"
    classification: VlmClassification
    threatLevel: ThreatLevel
    confidence: float = Field(ge=0.0, le=1.0)
    isPersistentChange: bool
    summary: str = Field(min_length=1, max_length=240)
    observedObjects: list[ObservedObject] = Field(default_factory=list, max_length=20)
    differsFromBaseline: bool
    recommendedAction: RecommendedAction
    reasoningBrief: str = Field(min_length=1, max_length=400)
    allowBaselineUpdate: bool

    @model_validator(mode="after")
    def clamp_baseline_safety(self) -> VlmVerdict:
        """Hard safety invariant: never allow model to overwrite baseline under any risk or doubt."""
        if self.threatLevel != "NONE" or self.confidence < 0.9 or self.differsFromBaseline:
            self.allowBaselineUpdate = False
        return self


class ZonePolygon(BaseModel):
    id: str = "zone"
    name: str = "Zone"
    zone_type: ZoneType
    polygon: list[tuple[float, float]] = Field(min_length=3, max_length=32)
    min_area_pct: float = Field(default=1.5, gt=0.0, le=100.0)
    ssim_delta_threshold: float = Field(default=0.18, gt=0.0, le=1.0)


class DetectionBox(BaseModel):
    label: str
    confidence: float = Field(ge=0.0, le=1.0)
    bbox: tuple[float, float, float, float]  # normalized x1, y1, x2, y2
    track_id: int | None = None
    dwell_seconds: float = 0.0
    zone: str = "plot_interior"


class LivenessResult(BaseModel):
    ok: bool
    blackout: bool = False
    occluded: bool = False
    shifted: bool = False
    frozen: bool = False
    low_visibility: bool = False
    mean_luma: float = 0.0
    blur_score: float = 0.0
    alignment_shift_px: float = 0.0
    alignment_angle_deg: float = 0.0
    reason: str | None = None


class CvMetrics(BaseModel):
    alignment_shift_px: float = 0.0
    alignment_angle_deg: float = 0.0
    mean_luma: float = 0.0
    luma_delta: float = 0.0
    blur_score: float = 0.0
    changed_area_pct: float = 0.0
    changed_tile_count: int = 0
    fast_score: float = 0.0
    slow_score: float = 0.0
    blackout: bool = False
    occluded: bool = False
    frozen: bool = False
    shifted: bool = False
    low_visibility: bool = False
    burst_confirmed: bool = False
    lighting_regime: LightingRegime = "day_clear"
    changed_zones: list[str] = Field(default_factory=list)
    roi_bbox_norm: tuple[float, float, float, float] | None = None


class PipelineOutcome(BaseModel):
    stage_reached: ScreeningStage
    decision: ScreeningDecision
    suppress_reason: str | None = None
    sha256_raw: str
    sha256_masked: str
    lighting_regime: LightingRegime
    cv_metrics: CvMetrics
    detections: list[DetectionBox] = Field(default_factory=list)
    vlm_verdict: VlmVerdict | None = None
    vlm_provider: str | None = None
    vlm_model: str | None = None
    prompt_version: str | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    estimated_cost_usd: float = 0.0
    latency_ms_total: int = 0
    is_shadow_audit: bool = False
    incident_type: str | None = None
    incident_severity: ThreatLevel | None = None
    incident_title: str | None = None
    incident_summary: str | None = None
    contact_sheet_jpeg: bytes | None = None
    masked_frame_jpeg: bytes | None = None
    request_burst: bool = False
    event_tier: EventTier = "none"
    log_title: str | None = None
    log_summary: str | None = None
