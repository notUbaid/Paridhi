#!/usr/bin/env python3
"""
Optional FTPS push adapter for COTS cameras that only speak FTP/FTPS (Hikvision / CP Plus / Reolink).
Requires `pip install pyftpdlib pyopenssl`. Accepts camera credentials as FTP username=keyId, password=secret,
validates incoming JPEG/PNG/WebP images in memory, generates a 320x180 WebP probe, and forwards to Paridhi API.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

import httpx

from relay import MAX_UPLOAD_BYTES, API_URL, make_probe_webp, upload_and_finalize


def start_ftps_server() -> None:
    try:
        from pyftpdlib.authorizers import DummyAuthorizer, AuthenticationFailed
        from pyftpdlib.handlers import FTPHandler, TLS_FTPHandler
        from pyftpdlib.servers import ThreadedFTPServer
    except ImportError:
        sys.exit("Optional dependency missing. Install with: pip install pyftpdlib pyopenssl")

    port = int(os.environ.get("FTPS_PORT", "2121"))
    certfile = os.environ.get("FTPS_CERTFILE", "").strip()
    keyfile = os.environ.get("FTPS_KEYFILE", "").strip()
    spool_root = Path(tempfile.mkdtemp(prefix="paridhi-ftps-"))

    class ParidhiAuthorizer(DummyAuthorizer):
        def validate_authentication(self, username: str, password: str, handler) -> None:  # noqa: ARG002
            if not username.startswith("pcam_") or len(password) < 8:
                raise AuthenticationFailed("Invalid Paridhi device credentials")
            user_dir = spool_root / username
            user_dir.mkdir(parents=True, exist_ok=True)
            if not self.has_user(username):
                self.add_user(username, password, str(user_dir), perm="elw")
            token = f"{username}.{password}"
            with httpx.Client(timeout=8.0) as client:
                res = client.post(
                    f"{API_URL}/api/devices/heartbeat",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"tamperOk": True},
                )
            if res.status_code != 200:
                raise AuthenticationFailed("Rejected by Paridhi device auth")
            handler.paridhi_token = token

    class ParidhiFtpHandler(TLS_FTPHandler if (certfile and keyfile) else FTPHandler):
        def on_file_received(self, file: str) -> None:
            path = Path(file)
            try:
                raw = path.read_bytes()
                if len(raw) == 0 or len(raw) > MAX_UPLOAD_BYTES:
                    return
                token = getattr(self, "paridhi_token", None)
                if not token:
                    return
                probe_bytes, orig_w, orig_h = make_probe_webp(raw)
                now_iso = datetime.now(timezone.utc).isoformat()
                seq = f"ftps-{uuid.uuid4().hex}"
                with httpx.Client(timeout=15.0) as client:
                    upload_and_finalize(client, token, "probe", "image/webp", probe_bytes, f"{seq}-probe", 320, 180, now_iso)
                    if path.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp"):
                        ctype = "image/png" if path.suffix.lower() == ".png" else "image/webp" if path.suffix.lower() == ".webp" else "image/jpeg"
                        upload_and_finalize(client, token, "burst", ctype, raw, f"{seq}-burst", orig_w, orig_h, now_iso)
            finally:
                path.unlink(missing_ok=True)

    if certfile and keyfile:
        ParidhiFtpHandler.certfile = certfile
        ParidhiFtpHandler.keyfile = keyfile
        ParidhiFtpHandler.tls_control_required = True
        ParidhiFtpHandler.tls_data_required = True

    authorizer = ParidhiAuthorizer()
    ParidhiFtpHandler.authorizer = authorizer
    passive_range = os.environ.get("FTPS_PASSIVE_PORTS", "50000-50020")
    p_start, p_end = [int(x) for x in passive_range.split("-", 1)]
    ParidhiFtpHandler.passive_ports = range(p_start, p_end + 1)

    server = ThreadedFTPServer(("0.0.0.0", port), ParidhiFtpHandler)
    print(json.dumps({"service": "ingest-ftps", "port": port, "tls": bool(certfile and keyfile), "api": API_URL}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    start_ftps_server()
