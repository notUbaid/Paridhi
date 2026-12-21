"""Unit tests for ScreeningWorker.process_one() using a fake psycopg connection."""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from typing import Any

import cv2
import numpy as np

from screener.pipeline import PipelineOutcome
from screener.schemas import CvMetrics, DetectionBox, VlmVerdict
from screener.worker import ScreeningWorker


def _tiny_jpeg(color: tuple[int, int, int] = (90, 120, 80)) -> bytes:
    img = np.full((180, 320, 3), color, dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    assert ok
    return bytes(buf)


class _MemoryStorage:
    def __init__(self, initial: dict[str, bytes] | None = None):
        self.objects: dict[str, tuple[bytes, str]] = {k: (v, "image/webp") for k, v in (initial or {}).items()}

    def get(self, key: str) -> bytes | None:
        item = self.objects.get(key)
        return item[0] if item else None

    def put(self, key: str, data: bytes, content_type: str = "image/jpeg") -> str:
        import hashlib

        self.objects[key] = (data, content_type)
        return hashlib.sha256(data).hexdigest()


class _FakeCursor:
    def __init__(self, conn: _FakeConn, dict_rows: bool = False):
        self.conn = conn
        self.dict_rows = dict_rows
        self._result: Any = None
        self._results: list[Any] = []

    def __enter__(self) -> _FakeCursor:
        return self

    def __exit__(self, *args: Any) -> None:
        pass

    def execute(self, sql: str, params: tuple[Any, ...] | None = None) -> None:
        norm = " ".join(sql.lower().split())
        self.conn.queries.append((norm, params))
        self._result = None
        self._results = []

        if "returning j.*" in norm:
            self._result = self.conn.job
        elif "from public.camera_frames where id =" in norm:
            self._result = self.conn.frame
        elif "from public.cameras where id =" in norm:
            self._result = self.conn.cam
        elif "from public.camera_zones" in norm:
            self._results = self.conn.zones
        elif "as has_open" in norm:
            self._result = {"has_open": False}
        elif "from public.camera_daily_usage" in norm:
            self._result = {"vlm_calls": self.conn.db_vlm_calls}
        elif "from public.screening_runs" in norm and "as cnt" in norm:
            self._result = {"cnt": self.conn.db_hourly_calls}
        elif "from public.camera_baselines" in norm:
            self._result = None
        elif "select id from public.incidents" in norm:
            self._result = None
        elif "from public.properties" in norm:
            self._result = (
                "owner-uuid-1",
                "owner@example.com",
                "Shamshabad Plot 412",
                True,   # email_enabled
                True,   # whatsapp_enabled
                "+14085550199",
                "2026-11-23T08:00:00Z",  # whatsapp_verified_at
                True,   # sms_fallback_enabled
                "+14085550199",
            )

    def fetchone(self) -> Any:
        return self._result

    def fetchall(self) -> list[Any]:
        return self._results


class _FakeConn:
    def __init__(self, job: dict[str, Any], frame: dict[str, Any], cam: dict[str, Any], db_hourly_calls: int = 0):
        self.job = job
        self.frame = frame
        self.cam = cam
        self.zones: list[dict[str, Any]] = []
        self.db_vlm_calls = 0
        self.db_hourly_calls = db_hourly_calls
        self.queries: list[tuple[str, tuple[Any, ...] | None]] = []
        self.commits = 0
        self.rollbacks = 0

    def cursor(self, row_factory: Any = None) -> _FakeCursor:
        return _FakeCursor(self, dict_rows=row_factory is not None)

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1


class _StubPipeline:
    def __init__(self, outcome: PipelineOutcome):
        self.outcome = outcome
        self.calls: list[dict[str, Any]] = []

    def process_frame(self, **kwargs: Any) -> PipelineOutcome:
        self.calls.append(kwargs)
        return self.outcome


def _base_fixtures() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    now = datetime(2026, 11, 23, 8, 0, tzinfo=timezone.utc)
    job = {"id": 42, "frame_id": "frm-001", "camera_id": "cam-01"}
    frame = {
        "id": "frm-001",
        "camera_id": "cam-01",
        "storage_key": "probes/prop-1/cam-01/frm-001.webp",
        "lighting_regime": "day_clear",
        "device_captured_at": now,
        "server_received_at": now,
        "is_authorized_window": False,
        "privacy_mask_version": 2,
        "burst_group_id": None,
    }
    cam = {
        "id": "cam-01",
        "property_id": "prop-1",
        "lat": 17.24,
        "lng": 78.43,
        "hourly_vlm_limit": 10,
        "daily_vlm_budget": 40,
    }
    return job, frame, cam


def test_worker_overwrites_dpdp_metadata_persists_baseline_and_marks_done() -> None:
    masked_jpg = _tiny_jpeg((50, 100, 50))
    outcome = PipelineOutcome(
        stage_reached="1_cv",
        decision="suppressed",
        suppress_reason="baseline_initialized",
        lighting_regime="day_clear",
        sha256_raw="0" * 64,
        sha256_masked="a" * 64,
        cv_metrics=CvMetrics(changed_area_pct=0.0, lighting_regime="day_clear"),
        masked_frame_jpeg=masked_jpg,
        latency_ms_total=19,
    )
    job, frame, cam = _base_fixtures()
    storage = _MemoryStorage({frame["storage_key"]: b"raw-webp-bytes"})
    conn = _FakeConn(job, frame, cam)
    worker = ScreeningWorker("postgres://unused", storage, _StubPipeline(outcome))  # type: ignore[arg-type]

    assert worker.process_one(conn) is True  # type: ignore[arg-type]
    # Storage object overwritten with JPEG bytes and content_type='image/jpeg'
    assert storage.objects[frame["storage_key"]] == (masked_jpg, "image/jpeg")

    update_meta = [q for q in conn.queries if "set content_type = 'image/jpeg', size_bytes = %s, sha256_masked = %s" in q[0]]
    assert len(update_meta) == 1
    assert update_meta[0][1] == (len(masked_jpg), "a" * 64, "frm-001")

    bl_inserts = [q for q in conn.queries if "insert into public.camera_baselines" in q[0]]
    assert len(bl_inserts) == 1
    assert bl_inserts[0][1][1] == "cam-01"
    assert bl_inserts[0][1][2] == "day_clear"

    done_q = [q for q in conn.queries if "set status = 'done'" in q[0]]
    assert len(done_q) == 1
    assert conn.commits == 2


def test_worker_counts_stage1_hit_when_stage2_suppresses_benign_animal() -> None:
    outcome = PipelineOutcome(
        stage_reached="2_onnx",
        decision="suppressed",
        suppress_reason="benign_livestock_only",
        lighting_regime="day_clear",
        sha256_raw="1" * 64,
        sha256_masked="b" * 64,
        cv_metrics=CvMetrics(changed_area_pct=4.5, lighting_regime="day_clear"),
        detections=[DetectionBox(label="cow", confidence=0.92, bbox=(0.2, 0.3, 0.5, 0.7), track_id=3)],
        masked_frame_jpeg=_tiny_jpeg(),
        latency_ms_total=51,
    )
    job, frame, cam = _base_fixtures()
    storage = _MemoryStorage({frame["storage_key"]: b"raw-webp-bytes"})
    conn = _FakeConn(job, frame, cam)
    worker = ScreeningWorker("postgres://unused", storage, _StubPipeline(outcome))  # type: ignore[arg-type]

    assert worker.process_one(conn) is True  # type: ignore[arg-type]
    usage_q = [q for q in conn.queries if "insert into public.camera_daily_usage" in q[0]]
    assert len(usage_q) == 1
    params = usage_q[0][1]
    assert params is not None
    # (camera_id, day_ist, stage1_hits, stage2_hits, vlm_calls, in_tok, out_tok, cost, incidents_opened)
    assert params[2] == 1  # stage1_hits
    assert params[3] == 1  # stage2_hits
    assert params[4] == 0  # vlm_calls


def test_worker_critical_incident_sets_sla_locks_frame_and_enqueues_outbox() -> None:
    prev_ops = os.environ.get("OPS_ALERT_EMAIL")
    os.environ["OPS_ALERT_EMAIL"] = "ops@paridhi.test"
    try:
        verdict = VlmVerdict(
            schemaVersion="1.0",
            classification="CAMERA_TAMPER",
            threatLevel="CRITICAL",
            confidence=0.97,
            isPersistentChange=True,
            summary="Camera lens covered.",
            observedObjects=[],
            differsFromBaseline=True,
            recommendedAction="URGENT_OWNER_AND_OPS",
            reasoningBrief="Sudden blackout under midday sun.",
            allowBaselineUpdate=False,
        )
        outcome = PipelineOutcome(
            stage_reached="3_vlm",
            decision="incident",
            lighting_regime="day_clear",
            sha256_raw="2" * 64,
            sha256_masked="c" * 64,
            cv_metrics=CvMetrics(blackout=True, lighting_regime="day_clear"),
            vlm_verdict=verdict,
            vlm_provider="gemini",
            vlm_model="gemini-3.5-flash-lite",
            input_tokens=400,
            output_tokens=80,
            estimated_cost_usd=0.0004,
            incident_type="CAMERA_TAMPER",
            incident_severity="CRITICAL",
            incident_title="Daylight lens blackout",
            incident_summary="Camera view blackened during daylight.",
            contact_sheet_jpeg=_tiny_jpeg((10, 10, 10)),
            masked_frame_jpeg=_tiny_jpeg((20, 20, 20)),
            latency_ms_total=112,
        )
        job, frame, cam = _base_fixtures()
        storage = _MemoryStorage({frame["storage_key"]: b"raw-webp-bytes"})
        conn = _FakeConn(job, frame, cam, db_hourly_calls=10)
        stub = _StubPipeline(outcome)
        worker = ScreeningWorker("postgres://unused", storage, stub)  # type: ignore[arg-type]

        assert worker.process_one(conn) is True  # type: ignore[arg-type]
        # Verify crash-proof DB hourly circuit breaker tripped (db_hourly_calls=10 >= hourly_vlm_limit=10).
        assert stub.calls[0]["hourly_vlm_limit"] == 0

        inc_inserts = [q for q in conn.queries if "insert into public.incidents" in q[0]]
        assert len(inc_inserts) == 1
        assert "now() + interval '5 minutes'" in inc_inserts[0][0]
        assert inc_inserts[0][1][5] == "CONFIRMED"

        locks = [q for q in conn.queries if "set retention_lock = true, expires_at = null" in q[0]]
        assert len(locks) == 1

        outbox = [q for q in conn.queries if "insert into public.notification_outbox" in q[0]]
        assert len(outbox) == 4  # owner email + verified whatsapp + sms + ops email
        assert outbox[0][1][3] == "owner@example.com"
        assert outbox[1][1][3] == "+14085550199"
        assert outbox[2][1][3] == "+14085550199"
        assert outbox[3][1][2] == "ops@paridhi.test"
        parsed_payload = json.loads(outbox[0][1][4])
        assert "CRITICAL" in parsed_payload["subject"]
        act_inserts = [q for q in conn.queries if "insert into public.activity_events" in q[0]]
        assert len(act_inserts) == 1
        assert act_inserts[0][1][2] == "ALERT"
    finally:
        if prev_ops is None:
            os.environ.pop("OPS_ALERT_EMAIL", None)
        else:
            os.environ["OPS_ALERT_EMAIL"] = prev_ops


def test_worker_writes_routine_log_to_activity_events_without_incident() -> None:
    outcome = PipelineOutcome(
        stage_reached="3_vlm",
        decision="suppressed",
        suppress_reason="vlm_benign:LIVESTOCK_BENIGN",
        lighting_regime="day_clear",
        sha256_raw="3" * 64,
        sha256_masked="d" * 64,
        cv_metrics=CvMetrics(changed_area_pct=4.8, lighting_regime="day_clear"),
        masked_frame_jpeg=_tiny_jpeg((80, 120, 85)),
        latency_ms_total=95,
        event_tier="routine_log",
        log_title="Livestock detected on plot",
        log_summary="A cow grazed across the central plot with no structural change.",
        request_burst=True,
    )
    job, frame, cam = _base_fixtures()
    storage = _MemoryStorage({frame["storage_key"]: b"raw-webp-bytes"})
    conn = _FakeConn(job, frame, cam)
    worker = ScreeningWorker("postgres://unused", storage, _StubPipeline(outcome))  # type: ignore[arg-type]

    assert worker.process_one(conn) is True  # type: ignore[arg-type]
    assert [q for q in conn.queries if "insert into public.incidents" in q[0]] == []
    act_inserts = [q for q in conn.queries if "insert into public.activity_events" in q[0]]
    assert len(act_inserts) == 1
    assert act_inserts[0][1][2] == "Livestock detected on plot"
    assert "'info'" in act_inserts[0][0]
    motion_updates = [q for q in conn.queries if "set last_motion_at = now()" in q[0]]
    assert len(motion_updates) == 1
