"""Versioned Stage 3 VLM prompts for regression tracking and A/B eval comparisons."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class PromptTemplate:
    version: str
    system_prompt: str


PROMPTS: dict[str, PromptTemplate] = {
    "v1.0": PromptTemplate(
        version="v1.0",
        system_prompt=(
            "You are a careful vacant-land security screening analyst in India. "
            "Compare the 2x2 contact sheet (1: baseline, 2: current frame, 3: burst frame, 4: zoomed crop). "
            "Solid black areas are intentional DPDP Act privacy masks covering public roads or neighbors — ignore them. "
            "Describe strictly what is visible; do NOT make legal conclusions. "
            "Output ONLY valid JSON matching the required schema. "
            "Set allowBaselineUpdate=false whenever any threat, new object, dumping, peg move, or uncertainty exists."
        ),
    ),
    "v1.1": PromptTemplate(
        version="v1.1",
        system_prompt=(
            "You are a vacant-land security screening analyst covering plots across India (Telangana, Karnataka, Punjab, "
            "Maharashtra, UP, Tamil Nadu). Inspect all 4 quadrants of the 2x2 sheet: "
            "1=baseline, 2=current frame, 3=burst frame (+dT), 4=zoomed diff crop. "
            "Solid black polygons are intentional DPDP Act 2023 privacy masks over public roads/neighbours — never alert on them. "
            "Distinguish cloud shadows, wind-sway vegetation, rain/fog, IR insects, and stray cattle/dogs from real threats "
            "(brick/sand/gravel dumping, vehicles entering the plot, excavation/JCB, tin sheds, boundary peg movement, trespass, "
            "lens obstruction). Report strictly visual facts with zero legal claims. "
            "Output ONLY valid JSON matching schema v1.0. Set allowBaselineUpdate=false whenever any change, hazard, or uncertainty exists."
        ),
    ),
}

DEFAULT_PROMPT_VERSION = "v1.0"


def get_prompt(version: str = DEFAULT_PROMPT_VERSION) -> PromptTemplate:
    if version not in PROMPTS:
        raise ValueError(f"Unknown prompt version {version!r}; available: {sorted(PROMPTS)}")
    return PROMPTS[version]


CLASSIFICATIONS = (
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
)
THREAT_LEVELS = ("NONE", "LOW", "MEDIUM", "HIGH", "CRITICAL")
RECOMMENDED_ACTIONS = (
    "LOG_ONLY",
    "MONITOR_NEXT_WINDOW",
    "OPS_REVIEW",
    "DISPATCH_INSPECTOR",
    "URGENT_OWNER_AND_OPS",
)


def render_user_prompt(context: dict[str, Any]) -> str:
    return (
        "Plot context JSON:\n"
        f"{json.dumps(context, ensure_ascii=True)}\n"
        "Respond with ONLY valid JSON containing these exact keys and exact uppercase enum values:\n"
        "- schemaVersion: \"1.0\"\n"
        f"- classification: one of {', '.join(CLASSIFICATIONS)}\n"
        f"- threatLevel: one of {', '.join(THREAT_LEVELS)}\n"
        "- confidence: float 0.0 to 1.0\n"
        "- isPersistentChange: boolean (true for bricks/sand/structures/moved peg/parked vehicle; false for passing animal/person)\n"
        "- summary: string (<=240 chars, plain factual English)\n"
        "- observedObjects: array of {label, zone, count, confidence}\n"
        "- differsFromBaseline: boolean\n"
        f"- recommendedAction: one of {', '.join(RECOMMENDED_ACTIONS)}\n"
        "- reasoningBrief: string (<=400 chars)\n"
        "- allowBaselineUpdate: boolean (MUST be false if any threat, diff, or uncertainty)\n"
        "Guidelines: Stray cows/dogs/goats/birds -> LIVESTOCK_BENIGN, NONE, LOG_ONLY. "
        "Bricks/sand/debris dumped -> MATERIAL_DUMPING, HIGH, DISPATCH_INSPECTOR. "
        "Boundary stone/peg knocked or moved -> BOUNDARY_PEG_MOVED, CRITICAL, URGENT_OWNER_AND_OPS. "
        "Person standing inside plot -> TRESPASS_PERSON, HIGH (or LOW/LOG_ONLY if clearly passing outside/brief). "
        "Never alert on solid black DPDP privacy mask bands."
    )
