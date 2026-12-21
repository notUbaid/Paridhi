"""Provider-agnostic Stage 3 VLM screening with fallback chain and fail-open-to-ops safety."""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

from .prompts import (
    CLASSIFICATIONS,
    DEFAULT_PROMPT_VERSION,
    RECOMMENDED_ACTIONS,
    THREAT_LEVELS,
    get_prompt,
    render_user_prompt,
)
from .schemas import VlmVerdict

GEMINI_VERDICT_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "schemaVersion": {"type": "STRING", "enum": ["1.0"]},
        "classification": {"type": "STRING", "enum": list(CLASSIFICATIONS)},
        "threatLevel": {"type": "STRING", "enum": list(THREAT_LEVELS)},
        "confidence": {"type": "NUMBER"},
        "isPersistentChange": {"type": "BOOLEAN"},
        "summary": {"type": "STRING"},
        "observedObjects": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "label": {"type": "STRING"},
                    "zone": {"type": "STRING"},
                    "count": {"type": "INTEGER"},
                    "confidence": {"type": "NUMBER"},
                },
                "required": ["label", "zone", "count", "confidence"],
            },
        },
        "differsFromBaseline": {"type": "BOOLEAN"},
        "recommendedAction": {"type": "STRING", "enum": list(RECOMMENDED_ACTIONS)},
        "reasoningBrief": {"type": "STRING"},
        "allowBaselineUpdate": {"type": "BOOLEAN"},
    },
    "required": [
        "schemaVersion",
        "classification",
        "threatLevel",
        "confidence",
        "isPersistentChange",
        "summary",
        "observedObjects",
        "differsFromBaseline",
        "recommendedAction",
        "reasoningBrief",
        "allowBaselineUpdate",
    ],
}

PROMPT_VERSION = DEFAULT_PROMPT_VERSION
SYSTEM_PROMPT = get_prompt(PROMPT_VERSION).system_prompt


@dataclass
class VlmCallResult:
    verdict: VlmVerdict
    provider: str
    model: str
    prompt_version: str
    input_tokens: int
    output_tokens: int
    estimated_cost_usd: float


class VisionScreener(Protocol):
    def screen(self, contact_sheet_jpeg: bytes, context: dict[str, Any]) -> VlmCallResult: ...


def fail_open_verdict(reason: str) -> VlmVerdict:
    """Never silently drop a Stage 2 confirmed threat when VLMs fail or budget caps trip."""
    return VlmVerdict(
        schemaVersion="1.0",
        classification="INCONCLUSIVE",
        threatLevel="MEDIUM",
        confidence=0.0,
        isPersistentChange=True,
        summary=f"Manual review needed: automated screening unavailable ({reason[:120]}).",
        observedObjects=[],
        differsFromBaseline=True,
        recommendedAction="OPS_REVIEW",
        reasoningBrief=f"Fail-open safeguard triggered: {reason[:300]}",
        allowBaselineUpdate=False,
    )


def _parse_verdict_json(raw_text: str) -> VlmVerdict:
    """Parse strict VlmVerdict JSON even if wrapped in markdown fences or leading prose."""
    text = raw_text.strip()
    if text.startswith("```"):
        lines = [ln for ln in text.splitlines() if not ln.strip().startswith("```")]
        text = "\n".join(lines).strip()
    try:
        return VlmVerdict.model_validate(json.loads(text))
    except Exception:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            return VlmVerdict.model_validate(json.loads(text[start : end + 1]))
        raise


def _user_prompt(context: dict[str, Any]) -> str:
    return render_user_prompt(context)


class GeminiVisionScreener:
    """Google Gemini Flash REST adapter using header auth (`x-goog-api-key`) & JSON output."""

    def __init__(
        self,
        api_key: str,
        model: str = "gemini-3.5-flash-lite",
        timeout_s: float = 20.0,
        input_cost_per_1m: float = 0.10,
        output_cost_per_1m: float = 0.40,
        http_client: httpx.Client | None = None,
    ):
        self.api_key = api_key
        self.model = model
        self.timeout_s = timeout_s
        self.input_cost_per_1m = input_cost_per_1m
        self.output_cost_per_1m = output_cost_per_1m
        self.client = http_client or httpx.Client(timeout=timeout_s)

    def screen(self, contact_sheet_jpeg: bytes, context: dict[str, Any]) -> VlmCallResult:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        b64 = base64.b64encode(contact_sheet_jpeg).decode("ascii")
        payload = {
            "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": _user_prompt(context)},
                        {"inlineData": {"mimeType": "image/jpeg", "data": b64}},
                    ],
                }
            ],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseSchema": GEMINI_VERDICT_SCHEMA,
                "temperature": 0.1,
                "maxOutputTokens": 1200,
            },
        }
        res = self.client.post(url, headers={"x-goog-api-key": self.api_key}, json=payload)
        res.raise_for_status()
        data = res.json()
        parts = data["candidates"][0]["content"].get("parts", [])
        text_parts = [p["text"] for p in parts if isinstance(p, dict) and "text" in p and not p.get("thought")]
        text = "\n".join(text_parts) if text_parts else parts[0]["text"]
        verdict = _parse_verdict_json(text)
        usage = data.get("usageMetadata", {})
        in_tok = int(usage.get("promptTokenCount", 0))
        out_tok = int(usage.get("candidatesTokenCount", 0))
        cost = (in_tok * self.input_cost_per_1m + out_tok * self.output_cost_per_1m) / 1_000_000.0
        return VlmCallResult(verdict, "gemini", self.model, PROMPT_VERSION, in_tok, out_tok, round(cost, 6))


class OpenAICompatibleVisionScreener:
    """Fallback adapter for Groq (qwen/qwen3.8-27b) / OpenAI / vLLM / OpenRouter."""

    def __init__(
        self,
        api_key: str,
        model: str = "qwen/qwen3.8-27b",
        base_url: str = "https://api.groq.com/openai/v1",
        timeout_s: float = 20.0,
        input_cost_per_1m: float = 0.15,
        output_cost_per_1m: float = 0.60,
        http_client: httpx.Client | None = None,
    ):
        self.api_key = api_key
        self.model = model
        self.base_url = base_url.rstrip("/")
        self.input_cost_per_1m = input_cost_per_1m
        self.output_cost_per_1m = output_cost_per_1m
        self.client = http_client or httpx.Client(timeout=timeout_s)

    def screen(self, contact_sheet_jpeg: bytes, context: dict[str, Any]) -> VlmCallResult:
        b64 = base64.b64encode(contact_sheet_jpeg).decode("ascii")
        payload = {
            "model": self.model,
            "temperature": 0.1,
            "max_tokens": 700,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": _user_prompt(context)},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}", "detail": "high"}},
                    ],
                },
            ],
        }
        headers = {"Authorization": f"Bearer {self.api_key}"}
        res = self.client.post(f"{self.base_url}/chat/completions", headers=headers, json=payload)
        if res.status_code == 400 and "response_format" in res.text.lower():
            payload.pop("response_format", None)
            res = self.client.post(f"{self.base_url}/chat/completions", headers=headers, json=payload)
        res.raise_for_status()
        data = res.json()
        text = data["choices"][0]["message"]["content"]
        verdict = _parse_verdict_json(text)
        usage = data.get("usage", {})
        in_tok = int(usage.get("prompt_tokens", 0))
        out_tok = int(usage.get("completion_tokens", 0))
        cost = (in_tok * self.input_cost_per_1m + out_tok * self.output_cost_per_1m) / 1_000_000.0
        provider = "groq" if "groq.com" in self.base_url else "openai_compat"
        return VlmCallResult(verdict, provider, self.model, PROMPT_VERSION, in_tok, out_tok, round(cost, 6))


class FailoverVisionScreener:
    """Tries primary -> fallback -> fail-open INCONCLUSIVE verdict for human ops triage."""

    def __init__(self, primary: VisionScreener | None, fallback: VisionScreener | None = None):
        self.primary = primary
        self.fallback = fallback

    def screen(self, contact_sheet_jpeg: bytes, context: dict[str, Any]) -> VlmCallResult:
        errors: list[str] = []
        for idx, screener in enumerate((self.primary, self.fallback)):
            if screener is None:
                continue
            try:
                return screener.screen(contact_sheet_jpeg, context)
            except Exception as exc:
                safe_msg = str(exc).split("key=")[0][:100]
                errors.append(f"provider{idx + 1}:{type(exc).__name__}:{safe_msg}")
        reason = "; ".join(errors) if errors else "no_vlm_provider_configured"
        return VlmCallResult(fail_open_verdict(reason), "fail_open", "none", PROMPT_VERSION, 0, 0, 0.0)
