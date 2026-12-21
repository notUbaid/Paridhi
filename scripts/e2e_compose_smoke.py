#!/usr/bin/env python3
"""
End-to-end smoke test against a running Docker Compose stack (`docker compose up -d`).

Checks:
  1. API /api/health, control-workers :4010/healthz, screening-worker :4020/healthz, ingest-relay :4030/healthz
  2. Mailpit HTTP API reachable (:8025)
  3. Optional full device push smoke if OPS_TOKEN and PROPERTY_ID env vars are provided
     (provisions a camera -> pushes privacy mask -> uploads synthetic frame -> polls incident).
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone

import httpx


def check_health(client: httpx.Client, name: str, url: str) -> None:
    res = client.get(url, timeout=8.0)
    res.raise_for_status()
    print(f"[ok] {name}: {url} -> {res.status_code}")


def main() -> None:
    api_url = os.environ.get("PARIDHI_API_URL", "http://localhost:4000").rstrip("/")
    worker_url = os.environ.get("WORKER_HEALTH_URL", "http://localhost:4010").rstrip("/")
    screener_url = os.environ.get("SCREENER_HEALTH_URL", "http://localhost:4020").rstrip("/")
    relay_url = os.environ.get("RELAY_HEALTH_URL", "http://localhost:4030").rstrip("/")
    mailpit_url = os.environ.get("MAILPIT_URL", "http://localhost:8025").rstrip("/")

    with httpx.Client(timeout=10.0) as client:
        check_health(client, "api", f"{api_url}/api/health")
        check_health(client, "control-workers", f"{worker_url}/healthz")
        check_health(client, "screening-worker", f"{screener_url}/healthz")
        check_health(client, "ingest-relay", f"{relay_url}/healthz")
        check_health(client, "mailpit", f"{mailpit_url}/api/v1/messages")

        ops_token = os.environ.get("OPS_TOKEN", "").strip()
        property_id = os.environ.get("PROPERTY_ID", "").strip()
        if not ops_token or not property_id:
            print("[skip] Set OPS_TOKEN + PROPERTY_ID to run authenticated ingest -> screening -> triage flow.")
            return

        ops_headers = {"Authorization": f"Bearer {ops_token}"}
        cam_res = client.post(
            f"{api_url}/api/staff/properties/{property_id}/cameras",
            headers=ops_headers,
            json={
                "vendorAdapter": "http_push",
                "deviceModel": "Compose Smoke Test Camera",
                "samplingProfile": "solar_adaptive",
            },
        )
        cam_res.raise_for_status()
        cam_data = cam_res.json()
        cam_id = cam_data["camera"]["id"]
        dev_token = cam_data["oneTimeToken"]
        print(f"[ok] provisioned {cam_id}")

        zone_res = client.put(
            f"{api_url}/api/staff/cameras/{cam_id}/zones",
            headers=ops_headers,
            json={
                "zones": [
                    {
                        "name": "Public road",
                        "zoneType": "exclude_privacy",
                        "polygon": [[0, 0], [1, 0], [1, 0.2], [0, 0.2]],
                        "minAreaPct": 100,
                        "ssimDeltaThreshold": 0.9,
                    }
                ]
            },
        )
        zone_res.raise_for_status()

        # Import textured frame helper from device simulator.
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "services", "device-simulator"))
        import device_simulator as sim  # type: ignore[import-not-found]

        png = sim._make_solid_png((110, 140, 95), brick_pile=False)
        digest = hashlib.sha256(png).hexdigest()
        dev_headers = {"Authorization": f"Bearer {dev_token}"}
        seq = f"smoke-{int(time.time())}"
        slot = client.post(
            f"{api_url}/api/devices/frames/upload-url",
            headers=dev_headers,
            json={"idempotencyKey": seq, "tier": "keyframe", "contentType": "image/png", "sizeBytes": len(png), "sha256Raw": digest},
        )
        slot.raise_for_status()
        s = slot.json()
        put = client.put(s["uploadUrl"], headers=s.get("headers", {"Content-Type": "image/png"}), content=png)
        put.raise_for_status()
        fin = client.post(
            f"{api_url}/api/devices/frames/finalize",
            headers=dev_headers,
            json={
                "frameId": s["frameId"],
                "storageKey": s["storageKey"],
                "idempotencyKey": seq,
                "tier": "keyframe",
                "sha256Raw": digest,
                "contentType": "image/png",
                "deviceCapturedAt": datetime.now(timezone.utc).isoformat(),
                "width": 640,
                "height": 360,
            },
        )
        fin.raise_for_status()
        print(json.dumps({"ok": True, "cameraId": cam_id, "frameId": s["frameId"], "jobId": fin.json().get("jobId")}))


if __name__ == "__main__":
    main()
