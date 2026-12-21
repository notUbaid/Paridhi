#!/usr/bin/env python3
"""
Paridhi jittered RTSP / MP4 stream sampler.

Pulls frames from a powered camera RTSP stream (or local MP4 for bench testing) using bounded
stratified jitter synced with Paridhi's heartbeat control plane. Sends tiny 320x180 WebP
probes normally and escalates automatically to 1 fps full-res bursts when `burstRequested`
is returned by the server!
"""

from __future__ import annotations

import argparse
import hashlib
import os
import random
import sqlite3
import sys
import time
import uuid
from datetime import datetime, timezone

import cv2
import httpx

# Force reliable TCP transport for cellular/NAT RTSP streams.
os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")


class OfflineFrameSpool:
    """Bounded SQLite ring buffer keeping un-uploaded frames during 4G outages."""

    def __init__(self, path: str, max_items: int = 200):
        self.max_items = max_items
        self.conn = sqlite3.connect(path)
        self.conn.execute(
            """
            create table if not exists spool (
              seq text primary key,
              tier text not null,
              ctype text not null,
              width int not null,
              height int not null,
              captured_at text not null,
              burst_group_id text,
              data blob not null,
              created_at real not null
            )
            """
        )
        self.conn.commit()

    def push(self, seq: str, tier: str, ctype: str, w: int, h: int, captured_at: str, data: bytes, burst_group_id: str | None) -> None:
        self.conn.execute(
            "insert or ignore into spool (seq, tier, ctype, width, height, captured_at, burst_group_id, data, created_at) values (?,?,?,?,?,?,?,?,?)",
            (seq, tier, ctype, w, h, captured_at, burst_group_id, data, time.time()),
        )
        self.conn.execute(
            "delete from spool where seq not in (select seq from spool order by created_at desc limit ?)",
            (self.max_items,),
        )
        self.conn.commit()

    def drain_one(self) -> tuple | None:
        row = self.conn.execute(
            "select seq, tier, ctype, width, height, captured_at, burst_group_id, data from spool order by created_at asc limit 1"
        ).fetchone()
        return row

    def remove(self, seq: str) -> None:
        self.conn.execute("delete from spool where seq = ?", (seq,))
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()


def encode_frame(bgr, max_w: int, max_h: int, fmt: str = ".webp", quality: int = 72) -> tuple[bytes, int, int]:
    resized = cv2.resize(bgr, (max_w, max_h), interpolation=cv2.INTER_AREA)
    params = [int(cv2.IMWRITE_WEBP_QUALITY), quality] if fmt == ".webp" else [int(cv2.IMWRITE_JPEG_QUALITY), quality]
    ok, buf = cv2.imencode(fmt, resized, params)
    if not ok:
        raise RuntimeError("Failed to encode frame")
    return buf.tobytes(), resized.shape[1], resized.shape[0]


def send_heartbeat(client: httpx.Client, api_url: str, token: str) -> dict:
    res = client.post(
        f"{api_url}/api/devices/heartbeat",
        headers={"Authorization": f"Bearer {token}"},
        json={"deviceAt": datetime.now(timezone.utc).isoformat(), "batteryPct": 100, "solarCharging": True, "signalDbm": -65, "tamperOk": True},
    )
    res.raise_for_status()
    return res.json()


def upload_frame(
    client: httpx.Client,
    api_url: str,
    token: str,
    data: bytes,
    tier: str,
    ctype: str,
    w: int,
    h: int,
    seq: str,
    burst_group_id: str | None = None,
    captured_at: str | None = None,
) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    slot = client.post(
        f"{api_url}/api/devices/frames/upload-url",
        headers={"Authorization": f"Bearer {token}"},
        json={"idempotencyKey": seq, "tier": tier, "contentType": ctype, "sizeBytes": len(data), "sha256Raw": digest},
    )
    slot.raise_for_status()
    s = slot.json()
    if s.get("duplicate"):
        return s
    put = client.put(slot_url := s["uploadUrl"], headers=s.get("headers", {"Content-Type": ctype}), content=data)
    del slot_url
    put.raise_for_status()
    fin = client.post(
        f"{api_url}/api/devices/frames/finalize",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "frameId": s["frameId"],
            "storageKey": s["storageKey"],
            "idempotencyKey": seq,
            "tier": tier,
            "sha256Raw": digest,
            "contentType": ctype,
            "deviceCapturedAt": captured_at or datetime.now(timezone.utc).isoformat(),
            "width": w,
            "height": h,
            **({"burstGroupId": burst_group_id} if burst_group_id else {}),
        },
    )
    fin.raise_for_status()
    return fin.json()


def main() -> None:
    parser = argparse.ArgumentParser(description="Sample jittered frames from RTSP stream or MP4 file.")
    parser.add_argument("--source", required=True, help="RTSP URL, webcam index (0), or path to MP4 file")
    parser.add_argument("--api-url", default=os.environ.get("PARIDHI_API_URL", "http://localhost:4000"))
    parser.add_argument("--max-frames", type=int, default=0, help="Stop after N uploaded frames (0 = forever)")
    parser.add_argument("--min-delay", type=float, default=1.8)
    parser.add_argument("--max-delay", type=float, default=4.2)
    parser.add_argument("--hb-interval", type=float, default=10.0, help="Heartbeat poll interval in seconds")
    parser.add_argument("--no-loop", action="store_true", help="Stop at EOF for local video files instead of looping")
    parser.add_argument("--spool-db", default="", help="Optional SQLite path to buffer frames during outages")
    args = parser.parse_args()

    token = os.environ.get("PARIDHI_CAMERA_TOKEN")
    if not token:
        sys.exit("Set PARIDHI_CAMERA_TOKEN to a per-device pcam_... token from the Paridhi staff console.")

    is_live_stream = args.source.isdigit() or args.source.lower().startswith(("rtsp://", "rtsps://", "http://", "https://"))
    source = int(args.source) if args.source.isdigit() else args.source
    cap = cv2.VideoCapture(source)
    if not cap.isOpened():
        sys.exit(f"Could not open video source: {args.source}")

    file_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0) if not is_live_stream else 0.0
    file_total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0) if not is_live_stream else 0
    file_pos_sec = 0.0

    api = args.api_url.rstrip("/")
    sent = 0
    last_hb = 0.0
    backoff_s = 1.0
    burst_requested = False
    active_burst_group: str | None = None
    spool = OfflineFrameSpool(args.spool_db) if args.spool_db else None

    with httpx.Client(timeout=15.0) as client:
        while args.max_frames == 0 or sent < args.max_frames:
            # Flush oldest buffered frame first if back online.
            if spool:
                queued = spool.drain_one()
                if queued:
                    q_seq, q_tier, q_ctype, q_w, q_h, q_cap, q_bg, q_data = queued
                    try:
                        upload_frame(client, api, token, q_data, q_tier, q_ctype, q_w, q_h, q_seq, q_bg, q_cap)
                        spool.remove(q_seq)
                        sent += 1
                    except Exception:
                        pass

            if not is_live_stream and file_fps > 0.1 and file_total_frames > 0:
                target_idx = int(round(file_pos_sec * file_fps))
                if target_idx >= file_total_frames:
                    if args.no_loop:
                        break
                    file_pos_sec = 0.0
                    target_idx = 0
                cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)

            ok, frame = cap.read()
            if not ok:
                if not is_live_stream:
                    if args.no_loop:
                        break
                    file_pos_sec = 0.0
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    continue
                time.sleep(backoff_s)
                backoff_s = min(60.0, backoff_s * 2.0)
                cap.release()
                cap = cv2.VideoCapture(source)
                continue
            backoff_s = 1.0

            now = time.time()
            if now - last_hb >= max(1.0, args.hb_interval):
                try:
                    hb = send_heartbeat(client, api, token)
                    next_burst = bool(hb.get("burstRequested"))
                    if next_burst and not burst_requested:
                        active_burst_group = f"bg-{uuid.uuid4().hex[:12]}"
                    elif not next_burst:
                        active_burst_group = None
                    burst_requested = next_burst
                    last_hb = now
                except Exception as exc:
                    print(f"[sampler] heartbeat error: {exc}", flush=True)

            if burst_requested:
                data, w, h = encode_frame(frame, min(1280, frame.shape[1]), min(720, frame.shape[0]), ".jpg", 84)
                tier, ctype = "burst", "image/jpeg"
                delay = 1.0
            else:
                data, w, h = encode_frame(frame, 320, 180, ".webp", 72)
                tier, ctype = "probe", "image/webp"
                delay = random.uniform(args.min_delay, args.max_delay)

            seq = f"smp-{uuid.uuid4().hex}"
            captured_at = datetime.now(timezone.utc).isoformat()
            try:
                res = upload_frame(client, api, token, data, tier, ctype, w, h, seq, active_burst_group, captured_at)
                sent += 1
                print(f"[sampler] #{sent} tier={tier} bytes={len(data)} frame={res.get('frame', {}).get('id')}", flush=True)
            except Exception as exc:
                print(f"[sampler] upload error: {exc}", flush=True)
                if spool:
                    spool.push(seq, tier, ctype, w, h, captured_at, data, active_burst_group)
            file_pos_sec += delay
            time.sleep(delay)

    if spool:
        spool.close()
    cap.release()


if __name__ == "__main__":
    main()
