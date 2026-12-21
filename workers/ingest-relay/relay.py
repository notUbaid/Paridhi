#!/usr/bin/env python3
"""
Paridhi ingest relay for COTS 4G cameras (Hikvision / CP Plus / Reolink).

Accepts raw HTTP snapshot pushes authenticated with per-device bearer credentials, enforces
size/magic-byte limits, builds a 320x180 WebP probe thumbnail for cheap Stage 1 screening,
uploads both via Paridhi presigned URLs, and finalizes them idempotently.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import signal
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
from PIL import Image

MAX_UPLOAD_BYTES = 4 * 1024 * 1024
API_URL = os.environ.get("PARIDHI_API_URL", "http://localhost:4000").rstrip("/")
RELAY_PORT = int(os.environ.get("RELAY_PORT", "4030"))


def make_probe_webp(raw_bytes: bytes, width: int = 320, height: int = 180) -> tuple[bytes, int, int]:
    Image.MAX_IMAGE_PIXELS = 12_000_000
    with Image.open(io.BytesIO(raw_bytes)) as img:
        orig_w, orig_h = img.size
        thumb = img.convert("RGB").resize((width, height), Image.Resampling.BILINEAR)
        out = io.BytesIO()
        thumb.save(out, format="WEBP", quality=72)
        return out.getvalue(), orig_w, orig_h


def upload_and_finalize(
    client: httpx.Client,
    token: str,
    tier: str,
    content_type: str,
    data: bytes,
    idempotency_key: str,
    width: int,
    height: int,
    device_captured_at: str,
) -> dict:
    headers = {"Authorization": f"Bearer {token}"}
    digest = hashlib.sha256(data).hexdigest()
    slot_res = client.post(
        f"{API_URL}/api/devices/frames/upload-url",
        headers=headers,
        json={
            "idempotencyKey": idempotency_key,
            "tier": tier,
            "contentType": content_type,
            "sizeBytes": len(data),
            "sha256Raw": digest,
        },
    )
    slot_res.raise_for_status()
    slot = slot_res.json()
    if slot.get("duplicate"):
        return slot

    put_res = client.put(slot["uploadUrl"], headers=slot.get("headers", {"Content-Type": content_type}), content=data)
    put_res.raise_for_status()

    fin_res = client.post(
        f"{API_URL}/api/devices/frames/finalize",
        headers=headers,
        json={
            "frameId": slot["frameId"],
            "storageKey": slot["storageKey"],
            "idempotencyKey": idempotency_key,
            "tier": tier,
            "sha256Raw": digest,
            "contentType": content_type,
            "deviceCapturedAt": device_captured_at,
            "width": width,
            "height": height,
        },
    )
    fin_res.raise_for_status()
    return fin_res.json()


def extract_device_token(auth_header: str) -> str | None:
    """Accept Bearer `pcam_id.secret` OR HTTP Basic `keyId:secret` (used by Hikvision/CP Plus HTTP push)."""
    raw = auth_header.strip()
    if raw.startswith("Bearer "):
        tok = raw[len("Bearer ") :].strip()
        return tok or None
    if raw.startswith("Basic "):
        try:
            decoded = base64.b64decode(raw[len("Basic ") :].strip()).decode("utf-8")
            if ":" in decoded:
                key_id, secret = decoded.split(":", 1)
                if key_id and secret:
                    return f"{key_id}.{secret}"
        except Exception:
            return None
    return None


class RelayHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"status":"ok","service":"ingest-relay"}')
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/ingest/snapshot":
            self.send_response(404)
            self.end_headers()
            return
        token = extract_device_token(self.headers.get("Authorization", ""))
        if not token:
            self._json(401, {"error": "Missing Bearer token or Basic keyId:secret credentials"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_UPLOAD_BYTES:
            self._json(413, {"error": "Snapshot size out of allowed bounds"})
            return
        raw = self.rfile.read(length)
        content_type = self.headers.get("Content-Type", "image/jpeg").split(";")[0].strip()
        if content_type not in ("image/jpeg", "image/png", "image/webp"):
            self._json(415, {"error": "Unsupported image content type"})
            return

        now_iso = datetime.now(timezone.utc).isoformat()
        seq = self.headers.get("X-Idempotency-Key") or f"relay-{uuid.uuid4().hex}"
        try:
            probe_bytes, orig_w, orig_h = make_probe_webp(raw)
        except Exception as exc:
            self._json(400, {"error": f"Invalid image payload: {exc}"})
            return

        try:
            with httpx.Client(timeout=15.0) as client:
                probe = upload_and_finalize(
                    client, token, "probe", "image/webp", probe_bytes, f"{seq}-probe", 320, 180, now_iso
                )
                burst = None
                if self.headers.get("X-Event-Tier", "probe") == "burst":
                    burst = upload_and_finalize(
                        client, token, "burst", content_type, raw, f"{seq}-burst", orig_w, orig_h, now_iso
                    )
            self._json(201, {"ok": True, "probe": probe.get("frame", {}).get("id"), "burst": burst.get("frame", {}).get("id") if burst else None})
        except httpx.HTTPStatusError as exc:
            self._json(exc.response.status_code, {"error": exc.response.text[:300]})
        except Exception as exc:
            self._json(502, {"error": f"Upstream error: {exc}"})

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:
        return


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", RELAY_PORT), RelayHandler)
    server.daemon_threads = True

    def _shutdown(_signum: int, _frame) -> None:
        print(json.dumps({"ts": time.time(), "service": "ingest-relay", "msg": "Shutting down"}), flush=True)
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    print(json.dumps({"ts": time.time(), "service": "ingest-relay", "msg": "Listening", "port": RELAY_PORT, "api": API_URL}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
