"""Durable Postgres `FOR UPDATE SKIP LOCKED` screening worker daemon with /healthz."""

from __future__ import annotations

import json
import os
import signal
import socket
import threading
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import cv2
import numpy as np
import psycopg
from psycopg.rows import dict_row

from .budget import VlmBudgetGuard
from .detector import NoOpFallbackDetector, OnnxYoloDetector
from .masking import safe_decode_bgr
from .pipeline import CameraRuntimeState, ScreeningPipeline
from .schemas import ZonePolygon
from .storage import FrameStorage, LocalDirStorage, S3FrameStorage
from .vlm import FailoverVisionScreener, GeminiVisionScreener, OpenAICompatibleVisionScreener


def _log(level: str, msg: str, **ctx: Any) -> None:
    print(json.dumps({"ts": datetime.now(timezone.utc).isoformat(), "level": level, "service": "paridhi-screener", "msg": msg, **ctx}), flush=True)


def _ist_date_str(at: datetime) -> str:
    return datetime.fromtimestamp(at.timestamp() + 330 * 60, tz=timezone.utc).strftime("%Y-%m-%d")


def _build_storage() -> FrameStorage:
    endpoint = os.environ.get("R2_ENDPOINT", "").strip()
    bucket = os.environ.get("R2_BUCKET", "").strip()
    ak = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    sk = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    if endpoint and bucket and ak and sk:
        return S3FrameStorage(endpoint, bucket, ak, sk, os.environ.get("R2_REGION", "auto"))
    return LocalDirStorage(os.environ.get("PARIDHI_LOCAL_STORAGE_DIR", "./data/objects"))


def _build_pipeline() -> ScreeningPipeline:
    model_path = os.environ.get("ONNX_MODEL_PATH", "").strip()
    detector = OnnxYoloDetector(model_path) if model_path and os.path.isfile(model_path) else NoOpFallbackDetector()

    gem_key = os.environ.get("GEMINI_API_KEY", "").strip()
    oa_key = os.environ.get("OPENAI_API_KEY", "").strip()
    primary = GeminiVisionScreener(gem_key, os.environ.get("VLM_PRIMARY_MODEL", "gemini-3.5-flash-lite")) if gem_key else None
    fallback = (
        OpenAICompatibleVisionScreener(
            oa_key,
            os.environ.get("VLM_FALLBACK_MODEL", "qwen/qwen3.8-27b"),
            os.environ.get("VLM_FALLBACK_BASE_URL", "https://api.groq.com/openai/v1"),
        )
        if oa_key
        else None
    )
    cap = float(os.environ.get("GLOBAL_DAILY_VLM_SPEND_CAP_USD", "10.0"))
    return ScreeningPipeline(detector=detector, screener=FailoverVisionScreener(primary, fallback), budget=VlmBudgetGuard(cap))


class ScreeningWorker:
    def __init__(self, database_url: str, storage: FrameStorage, pipeline: ScreeningPipeline, lease_seconds: int = 90):
        self.database_url = database_url
        self.storage = storage
        self.pipeline = pipeline
        self.lease_seconds = lease_seconds
        self.worker_id = f"{socket.gethostname()}-{os.getpid()}"
        self.states: dict[str, CameraRuntimeState] = {}
        self.stopped = False
        self.last_tick = datetime.now(timezone.utc).isoformat()

    def _claim_job(self, conn: psycopg.Connection) -> dict[str, Any] | None:
        with conn.cursor(row_factory=dict_row) as cur:
            # Reclaim expired leases first, then claim highest-priority pending job atomically.
            cur.execute(
                """
                with expired as (
                  update public.screening_jobs
                     set status = case when attempt >= max_attempts then 'dlq' else 'pending' end,
                         lease_owner = null,
                         lease_expires_at = null,
                         last_error = coalesce(last_error, 'lease_expired'),
                         updated_at = now()
                   where status = 'leased' and lease_expires_at < now()
                ),
                picked as (
                  select id from public.screening_jobs
                   where status = 'pending' and run_after <= now()
                   order by priority asc, run_after asc, id asc
                   limit 1
                   for update skip locked
                )
                update public.screening_jobs j
                   set status = 'leased',
                       attempt = j.attempt + 1,
                       lease_owner = %s,
                       lease_expires_at = now() + make_interval(secs => %s),
                       updated_at = now()
                  from picked
                 where j.id = picked.id
                returning j.*
                """,
                (self.worker_id, self.lease_seconds),
            )
            return cur.fetchone()

    def process_one(self, conn: psycopg.Connection) -> bool:
        job = self._claim_job(conn)
        conn.commit()
        if not job:
            return False

        job_id = job["id"]
        frame_id = job["frame_id"]
        camera_id = job["camera_id"]
        try:
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute("select * from public.camera_frames where id = %s", (frame_id,))
                frame = cur.fetchone()
                cur.execute("select * from public.cameras where id = %s", (camera_id,))
                cam = cur.fetchone()
                cur.execute("select * from public.camera_zones where camera_id = %s and active order by id", (camera_id,))
                zone_rows = cur.fetchall()
                cur.execute(
                    "select exists(select 1 from public.incidents where camera_id = %s and status in ('DETECTED','SCREENING','OPEN','OPS_TRIAGE','CONFIRMED','INSPECTOR_DISPATCHED')) as has_open",
                    (camera_id,),
                )
                has_open = bool(cur.fetchone()["has_open"])
                day_ist = _ist_date_str(datetime.now(timezone.utc))
                cur.execute(
                    "select vlm_calls from public.camera_daily_usage where camera_id = %s and day_ist = %s::date",
                    (camera_id, day_ist),
                )
                usage_row = cur.fetchone()
                db_vlm_calls = int(usage_row["vlm_calls"]) if usage_row else 0
                cur.execute(
                    """
                    select count(*)::int as cnt from public.screening_runs
                     where camera_id = %s and created_at >= now() - interval '1 hour'
                       and vlm_provider is not null and vlm_provider not in ('fail_open', 'budget_guard')
                    """,
                    (camera_id,),
                )
                db_hourly_calls = int(cur.fetchone()["cnt"])
                burst_bytes: bytes | None = None
                if frame.get("burst_group_id"):
                    cur.execute(
                        """
                        select storage_key from public.camera_frames
                         where camera_id = %s and burst_group_id = %s and id <> %s and deleted_from_storage_at is null
                         order by server_received_at desc limit 1
                        """,
                        (camera_id, frame["burst_group_id"], frame_id),
                    )
                    prev_burst = cur.fetchone()
                    if prev_burst:
                        burst_bytes = self.storage.get(prev_burst["storage_key"])

            if not frame or not cam:
                raise RuntimeError("Frame or camera metadata missing")

            raw = self.storage.get(frame["storage_key"])
            if raw is None:
                raise RuntimeError(f"Frame object missing in storage: {frame['storage_key']}")

            zones = [
                ZonePolygon(
                    id=z["id"],
                    name=z["name"],
                    zone_type=z["zone_type"],
                    polygon=[tuple(p) for p in z["polygon"]],
                    min_area_pct=float(z["min_area_pct"]),
                    ssim_delta_threshold=float(z["ssim_delta_threshold"]),
                )
                for z in zone_rows
            ]

            state = self.states.setdefault(camera_id, CameraRuntimeState())
            # Hydrate active baseline from DB/storage if worker restarted cleanly.
            regime = frame["lighting_regime"] or "day_clear"
            had_baseline = regime in state.baseline_long_bgr
            if not had_baseline:
                with conn.cursor(row_factory=dict_row) as cur:
                    cur.execute(
                        "select * from public.camera_baselines where camera_id = %s and lighting_regime = %s and is_active limit 1",
                        (camera_id, regime),
                    )
                    bl = cur.fetchone()
                if bl:
                    bl_bytes = self.storage.get(bl["storage_key"])
                    if bl_bytes:
                        bl_bgr, _ = safe_decode_bgr(bl_bytes)
                        state.baseline_long_bgr[regime] = bl_bgr
                        bl_g = cv2.cvtColor(cv2.resize(bl_bgr, (320, 180)), cv2.COLOR_BGR2GRAY)
                        state.baseline_blur[regime] = float(cv2.Laplacian(bl_g, cv2.CV_64F).var())
                        had_baseline = True

            # Crash-proof hourly circuit breaker check against Postgres before invoking VLM.
            eff_hourly_limit = 0 if db_hourly_calls >= int(cam["hourly_vlm_limit"]) else int(cam["hourly_vlm_limit"])

            outcome = self.pipeline.process_frame(
                camera_id=camera_id,
                lat=float(cam["lat"]),
                lng=float(cam["lng"]),
                raw_bytes=raw,
                zones=zones,
                state=state,
                captured_at=frame["device_captured_at"] or frame["server_received_at"],
                burst_bytes=burst_bytes,
                is_authorized_window=bool(frame["is_authorized_window"]),
                hourly_vlm_limit=eff_hourly_limit,
                daily_vlm_budget=int(cam["daily_vlm_budget"]),
                db_daily_vlm_calls=db_vlm_calls,
                has_open_incident=has_open,
            )

            # DPDP Act 2023: overwrite unmasked object at rest with privacy-masked JPEG immediately
            # AND sync metadata (`content_type`, `size_bytes`, `sha256_masked`) so magic bytes always match!
            if outcome.masked_frame_jpeg:
                self.storage.put(frame["storage_key"], outcome.masked_frame_jpeg, "image/jpeg")
                with conn.cursor() as cur:
                    cur.execute(
                        "update public.camera_frames set content_type = 'image/jpeg', size_bytes = %s, sha256_masked = %s where id = %s",
                        (len(outcome.masked_frame_jpeg), outcome.sha256_masked, frame_id),
                    )

            # Persist initial baseline to object storage + DB so restarts keep anchor frames.
            if not had_baseline and outcome.suppress_reason == "baseline_initialized" and outcome.masked_frame_jpeg:
                bl_id = f"bl-{uuid.uuid4().hex[:12]}"
                bl_key = f"baselines/{cam['property_id']}/{camera_id}/{bl_id}.jpg"
                bl_sha = self.storage.put(bl_key, outcome.masked_frame_jpeg, "image/jpeg")
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        insert into public.camera_baselines
                          (id, camera_id, lighting_regime, frame_id, storage_key, sha256_masked, is_active, approved_source)
                        values (%s,%s,%s,%s,%s,%s,true,'install')
                        on conflict do nothing
                        """,
                        (bl_id, camera_id, outcome.lighting_regime, frame_id, bl_key, bl_sha),
                    )

            # Persist masked JPEG digest & contact sheet for incidents (DPDP compliant).
            contact_frame_id: str | None = None
            if outcome.contact_sheet_jpeg and outcome.decision == "incident":
                contact_frame_id = f"frm-cs-{uuid.uuid4().hex[:12]}"
                cs_key = f"incidents/{cam['property_id']}/{camera_id}/sheets/{contact_frame_id}.jpg"
                cs_sha = self.storage.put(cs_key, outcome.contact_sheet_jpeg, "image/jpeg")
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        insert into public.camera_frames
                          (id, camera_id, property_id, idempotency_key, tier, storage_bucket, storage_key,
                           content_type, width, height, size_bytes, sha256_raw, sha256_masked,
                           privacy_mask_version, lighting_regime, server_received_at, retention_lock, expires_at)
                        values (%s,%s,%s,%s,'crop',%s,%s,'image/jpeg',1280,720,%s,%s,%s,%s,%s,now(),false,now() + interval '90 days')
                        """,
                        (
                            contact_frame_id,
                            camera_id,
                            cam["property_id"],
                            f"cs-{frame_id}-{uuid.uuid4().hex[:6]}",
                            os.environ.get("R2_BUCKET", "local"),
                            cs_key,
                            len(outcome.contact_sheet_jpeg),
                            cs_sha,
                            cs_sha,
                            frame["privacy_mask_version"],
                            outcome.lighting_regime,
                        ),
                    )

            with conn.cursor() as cur:
                if not outcome.masked_frame_jpeg:
                    cur.execute(
                        "update public.camera_frames set sha256_masked = %s where id = %s",
                        (outcome.sha256_masked, frame_id),
                    )
                cur.execute(
                    """
                    insert into public.screening_runs
                      (id, frame_id, camera_id, property_id, stage_reached, decision, suppress_reason,
                       cv_metrics, detections, vlm_verdict, vlm_provider, vlm_model, prompt_version,
                       input_tokens, output_tokens, estimated_cost_usd, latency_ms_total, is_shadow_audit)
                    values (%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb,%s::jsonb,%s,%s,%s,%s,%s,%s,%s,%s)
                    """,
                    (
                        f"run-{uuid.uuid4().hex[:14]}",
                        frame_id,
                        camera_id,
                        cam["property_id"],
                        outcome.stage_reached,
                        outcome.decision,
                        outcome.suppress_reason,
                        json.dumps(outcome.cv_metrics.model_dump()),
                        json.dumps([d.model_dump() for d in outcome.detections]) if outcome.detections else None,
                        json.dumps(outcome.vlm_verdict.model_dump()) if outcome.vlm_verdict else None,
                        outcome.vlm_provider,
                        outcome.vlm_model,
                        outcome.prompt_version,
                        outcome.input_tokens,
                        outcome.output_tokens,
                        outcome.estimated_cost_usd,
                        outcome.latency_ms_total,
                        outcome.is_shadow_audit,
                    ),
                )

                cur.execute(
                    """
                    insert into public.camera_daily_usage
                      (camera_id, day_ist, stage1_hits, stage2_hits, vlm_calls, vlm_input_tokens, vlm_output_tokens, vlm_cost_usd, incidents_opened)
                    values (%s,%s::date,%s,%s,%s,%s,%s,%s,%s)
                    on conflict (camera_id, day_ist) do update set
                      stage1_hits = public.camera_daily_usage.stage1_hits + excluded.stage1_hits,
                      stage2_hits = public.camera_daily_usage.stage2_hits + excluded.stage2_hits,
                      vlm_calls = public.camera_daily_usage.vlm_calls + excluded.vlm_calls,
                      vlm_input_tokens = public.camera_daily_usage.vlm_input_tokens + excluded.vlm_input_tokens,
                      vlm_output_tokens = public.camera_daily_usage.vlm_output_tokens + excluded.vlm_output_tokens,
                      vlm_cost_usd = public.camera_daily_usage.vlm_cost_usd + excluded.vlm_cost_usd,
                      incidents_opened = public.camera_daily_usage.incidents_opened + excluded.incidents_opened
                    """,
                    (
                        camera_id,
                        day_ist,
                        1 if (outcome.stage_reached in ("2_onnx", "3_vlm") or (outcome.stage_reached == "1_cv" and outcome.decision != "suppressed")) else 0,
                        1 if outcome.stage_reached in ("2_onnx", "3_vlm") else 0,
                        1 if outcome.vlm_provider and outcome.vlm_provider not in ("fail_open", "budget_guard") else 0,
                        outcome.input_tokens,
                        outcome.output_tokens,
                        outcome.estimated_cost_usd,
                        1 if outcome.decision == "incident" else 0,
                    ),
                )

                if outcome.decision != "suppressed" or outcome.request_burst:
                    cur.execute("update public.cameras set last_motion_at = now(), updated_at = now() where id = %s", (camera_id,))

                # Piece 1: Routine logs (animals, weather, shadows, brief passersby, authorized visits)
                # written to public.activity_events (10-min dedupe bucket) with zero alarm fatigue.
                if outcome.event_tier == "routine_log" and outcome.log_title:
                    bucket_10m = int(time.time() // 600)
                    tag = (outcome.suppress_reason or outcome.stage_reached).replace(":", "-").replace(" ", "_")[:40]
                    act_id = f"act-log-{camera_id}-{tag}-{bucket_10m}"
                    cur.execute(
                        """
                        insert into public.activity_events (id, property_id, at, category, severity, title, description)
                        values (%s, %s, now(), 'CAMERA', 'INFO', %s, %s)
                        on conflict (id) do nothing
                        """,
                        (
                            act_id,
                            cam["property_id"],
                            outcome.log_title,
                            outcome.log_summary or "Routine camera screening observation logged.",
                        ),
                    )

                if outcome.cv_metrics.low_visibility:
                    cur.execute("update public.cameras set lens_obscured = true, updated_at = now() where id = %s", (camera_id,))
                elif outcome.cv_metrics.shifted:
                    cur.execute("update public.cameras set camera_shifted = true, updated_at = now() where id = %s", (camera_id,))

                if outcome.decision == "incident" and outcome.incident_type and outcome.incident_severity:
                    inc_id = f"inc-{uuid.uuid4().hex[:12]}"
                    bucket = f"{camera_id}:{outcome.incident_type}:{int(time.time() // 1800)}"
                    cur.execute(
                        """
                        select id from public.incidents
                         where camera_id = %s and incident_type = %s and dedupe_bucket = %s
                           and status in ('DETECTED','SCREENING','OPEN','OPS_TRIAGE','CONFIRMED','INSPECTOR_DISPATCHED')
                         limit 1 for update
                        """,
                        (camera_id, outcome.incident_type, bucket),
                    )
                    existing = cur.fetchone()
                    if existing:
                        inc_id = existing[0]
                        cur.execute(
                            "update public.incidents set frame_count = frame_count + 1, latest_frame_id = %s, updated_at = now() where id = %s",
                            (frame_id, inc_id),
                        )
                    else:
                        status = "OPS_TRIAGE" if outcome.incident_severity in ("MEDIUM", "HIGH", "LOW") else "CONFIRMED"
                        sla_due = "now() + interval '5 minutes'" if status == "CONFIRMED" else "null"
                        cur.execute(
                            f"""
                            insert into public.incidents
                              (id, property_id, camera_id, incident_type, severity, status, title, summary,
                               confidence, first_frame_id, latest_frame_id, dedupe_bucket, sla_due_at)
                            values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,{sla_due})
                            """,
                            (
                                inc_id,
                                cam["property_id"],
                                camera_id,
                                outcome.incident_type,
                                outcome.incident_severity,
                                status,
                                outcome.incident_title or outcome.incident_type,
                                outcome.incident_summary or "Screening detected a change requiring review.",
                                outcome.vlm_verdict.confidence if outcome.vlm_verdict else 0.85,
                                frame_id,
                                frame_id,
                                bucket,
                            ),
                        )
                        cur.execute(
                            """
                            insert into public.incident_events (incident_id, from_status, to_status, actor_kind, reason)
                            values (%s, null, %s, 'worker', %s)
                            """,
                            (inc_id, status, outcome.stage_reached),
                        )
                        # Piece 2: Immediate attention event mirrored to owner activity_events timeline.
                        act_sev = "ALERT" if outcome.incident_severity in ("CRITICAL", "HIGH") else "WARNING"
                        cur.execute(
                            """
                            insert into public.activity_events (id, property_id, at, category, severity, title, description)
                            values (%s, %s, now(), 'CAMERA', %s, %s, %s)
                            on conflict (id) do nothing
                            """,
                            (
                                f"act-inc-{inc_id}",
                                cam["property_id"],
                                act_sev,
                                outcome.incident_title or outcome.incident_type,
                                outcome.incident_summary or "Immediate camera screening review required.",
                            ),
                        )
                        # CRITICAL tamper/threats lock the frame & enqueue multi-channel outbox alerts
                        # honoring owner notification preferences (email, verified WhatsApp, SMS, ops webhook).
                        if status == "CONFIRMED":
                            cur.execute("update public.camera_frames set retention_lock = true, expires_at = null where id = %s", (frame_id,))
                            cur.execute(
                                """
                                select p.owner_id, p.record->'owner'->>'email' as email, p.record->>'name' as name,
                                       np.email_enabled, np.whatsapp_enabled, np.whatsapp_phone_e164, np.whatsapp_verified_at,
                                       np.sms_fallback_enabled, np.sms_phone_e164
                                  from public.properties p
                                  left join public.notification_preferences np
                                    on np.user_id = p.owner_id and np.property_id = p.id
                                 where p.id = %s
                                """,
                                (cam["property_id"],),
                            )
                            prop_row = cur.fetchone()
                            if prop_row and prop_row[1]:
                                ops_email = os.environ.get("OPS_ALERT_EMAIL", "").strip()
                                ops_webhook = os.environ.get("OPS_WEBHOOK_URL", "").strip()
                                app_url = os.environ.get("PARIDHI_APP_URL", "http://localhost:4000").rstrip("/")
                                link = f"{app_url}/app?plot={cam['property_id']}&tab=site"
                                title_txt = outcome.incident_title or outcome.incident_type
                                summary_txt = outcome.incident_summary or "Immediate review required."
                                payload_json = json.dumps({
                                    "subject": f"[Paridhi · CRITICAL] {prop_row[2]}: {title_txt}",
                                    "summary": summary_txt,
                                    "deepLinkUrl": link,
                                    "templateParams": [prop_row[2], title_txt, summary_txt[:140], link],
                                    "quickReplies": [
                                        {"index": 0, "payload": f"AUTH:{inc_id}"},
                                        {"index": 1, "payload": f"NOTME:{inc_id}"},
                                    ],
                                    "variables": {"plot": prop_row[2], "issue": title_txt[:60], "link": link},
                                })
                                email_on = True if prop_row[3] is None else bool(prop_row[3])
                                wa_on = bool(prop_row[4] and prop_row[5] and prop_row[6])
                                sms_on = bool(prop_row[7] and prop_row[8])
                                if email_on:
                                    cur.execute(
                                        """
                                        insert into public.notification_outbox
                                          (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
                                        values (%s,%s,%s,%s,'email','paridhi_critical_alert',%s::jsonb,%s,5,now())
                                        on conflict (dedupe_key) do nothing
                                        """,
                                        (inc_id, cam["property_id"], prop_row[0], prop_row[1], payload_json, f"{inc_id}:owner:email:worker_critical"),
                                    )
                                if wa_on:
                                    cur.execute(
                                        """
                                        insert into public.notification_outbox
                                          (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
                                        values (%s,%s,%s,%s,'whatsapp','paridhi_critical_alert',%s::jsonb,%s,3,now())
                                        on conflict (dedupe_key) do nothing
                                        """,
                                        (inc_id, cam["property_id"], prop_row[0], prop_row[5], payload_json, f"{inc_id}:owner:whatsapp:worker_critical"),
                                    )
                                if sms_on:
                                    cur.execute(
                                        """
                                        insert into public.notification_outbox
                                          (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
                                        values (%s,%s,%s,%s,'sms','paridhi_critical_alert',%s::jsonb,%s,1,now())
                                        on conflict (dedupe_key) do nothing
                                        """,
                                        (inc_id, cam["property_id"], prop_row[0], prop_row[8], payload_json, f"{inc_id}:owner:sms:worker_critical"),
                                    )
                                if ops_email:
                                    cur.execute(
                                        """
                                        insert into public.notification_outbox
                                          (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
                                        values (%s,%s,null,%s,'email','paridhi_critical_alert_ops',%s::jsonb,%s,1,now())
                                        on conflict (dedupe_key) do nothing
                                        """,
                                        (inc_id, cam["property_id"], ops_email, payload_json, f"{inc_id}:ops:email:worker_critical"),
                                    )
                                if ops_webhook:
                                    cur.execute(
                                        """
                                        insert into public.notification_outbox
                                          (incident_id, property_id, recipient_user_id, recipient_address, channel, template_key, payload, dedupe_key, priority, next_attempt_at)
                                        values (%s,%s,null,%s,'ops_webhook','ops_incident_event',%s::jsonb,%s,1,now())
                                        on conflict (dedupe_key) do nothing
                                        """,
                                        (inc_id, cam["property_id"], ops_webhook, payload_json, f"{inc_id}:ops:webhook:worker_critical"),
                                    )
                    cur.execute(
                        "insert into public.incident_frames (incident_id, frame_id, role, boxes) values (%s,%s,'trigger',%s::jsonb) on conflict do nothing",
                        (inc_id, frame_id, json.dumps([d.model_dump() for d in outcome.detections]) if outcome.detections else None),
                    )
                    if contact_frame_id:
                        cur.execute(
                            "insert into public.incident_frames (incident_id, frame_id, role) values (%s,%s,'contact_sheet') on conflict do nothing",
                            (inc_id, contact_frame_id),
                        )

                cur.execute(
                    "update public.screening_jobs set status = 'done', lease_owner = null, lease_expires_at = null, updated_at = now() where id = %s",
                    (job_id,),
                )
            conn.commit()
            _log(
                "info",
                "Screened frame",
                jobId=job_id,
                frameId=frame_id,
                cameraId=camera_id,
                stage=outcome.stage_reached,
                decision=outcome.decision,
                latencyMs=outcome.latency_ms_total,
                costUsd=outcome.estimated_cost_usd,
            )
            return True
        except Exception as exc:
            conn.rollback()
            err = f"{type(exc).__name__}: {str(exc)[:300]}"
            with conn.cursor() as cur:
                cur.execute(
                    """
                    update public.screening_jobs
                       set status = case when attempt >= max_attempts then 'dlq' else 'pending' end,
                           lease_owner = null,
                           lease_expires_at = null,
                           run_after = now() + interval '15 seconds',
                           last_error = %s,
                           updated_at = now()
                     where id = %s
                    """,
                    (err, job_id),
                )
            conn.commit()
            _log("error", "Screening job failed", jobId=job_id, frameId=frame_id, error=err)
            return True

    def run_forever(self) -> None:
        health_port = int(os.environ.get("SCREENER_HEALTH_PORT", "4020"))
        worker = self

        class HealthHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"status": "ok", "workerId": worker.worker_id, "lastTick": worker.last_tick}).encode())

            def log_message(self, format: str, *args: Any) -> None:
                return

        httpd = HTTPServer(("0.0.0.0", health_port), HealthHandler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        _log("info", "Screening worker started", workerId=self.worker_id, healthPort=health_port)

        def _stop(_sig: int, _frame: Any) -> None:
            self.stopped = True

        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)

        while not self.stopped:
            try:
                with psycopg.connect(self.database_url) as conn:
                    worked = self.process_one(conn)
                    self.last_tick = datetime.now(timezone.utc).isoformat()
                if not worked:
                    time.sleep(0.5)
            except Exception as exc:
                _log("error", "Worker loop error", error=str(exc))
                time.sleep(3.0)

        httpd.shutdown()
        _log("info", "Screening worker stopped cleanly")


def main() -> None:
    db_url = os.environ.get("DATABASE_URL", "").strip()
    if not db_url:
        raise SystemExit("DATABASE_URL is required to run paridhi-screener worker")
    ScreeningWorker(db_url, _build_storage(), _build_pipeline()).run_forever()


if __name__ == "__main__":
    main()
