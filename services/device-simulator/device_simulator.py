#!/usr/bin/env python3
"""
Paridhi camera device simulator v2.

Backward-compatible with v1 legacy incident reporting (`--mode incident`, uses PARIDHI_DEVICE_TOKEN),
AND adds realistic per-device screening upload simulation (`--mode stream`, uses PARIDHI_CAMERA_TOKEN)
for exercising heartbeats, jittered probes, DPDP masking, brick-dumping creep, lens blackout,
frozen replay detection, and offline sabotage escalation! Uses only stdlib for v1 mode.

Usage:
    # Legacy incident mode (v1 compatible)
    export PARIDHI_DEVICE_TOKEN=...
    python services/device-simulator/device_simulator.py --property prop-shamshabad-412

    # Realistic v2 streaming mode (requires per-device pcam_... token)
    export PARIDHI_CAMERA_TOKEN=pcam_...
    python services/device-simulator/device_simulator.py --mode stream --scenario brick_dump
"""

import argparse
import hashlib
import json
import os
import random
import struct
import sys
import time
import urllib.error
import urllib.request
import uuid
import zlib
from datetime import datetime, timezone

INCIDENT_TYPES = [
    "MATERIAL_DUMPING",
    "VEHICLE_ON_PLOT",
    "NEW_STRUCTURE",
    "BOUNDARY_PEG_MOVED",
    "PERSON_ON_PLOT",
    "CAMERA_TAMPER",
    "OTHER",
]

SCENARIOS = [
    "clear",
    "cloud_shadow",
    "brick_dump",
    "lens_blackout",
    "frozen_replay",
]


def _make_solid_png(width: int, height: int, rgb: tuple[int, int, int], patch=None, noise_seed: int = 0) -> bytes:
    """Minimal pure-stdlib PNG encoder producing a textured vacant-plot scene (sky, ground, pegs)."""
    rng = random.Random(noise_seed)
    solid_black = rgb == (2, 2, 2)
    horizon_y = height // 4
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # filter type 0
        for x in range(width):
            if solid_black:
                r, g, b = rgb
            elif y < horizon_y:
                # Subtle bright sky band above the plot so global contrast matches outdoor scenes.
                r, g, b = min(255, rgb[0] + 65), min(255, rgb[1] + 60), min(255, rgb[2] + 95)
            elif (18 <= x <= 23 or width - 24 <= x <= width - 19) and horizon_y + 8 <= y <= horizon_y + 28:
                # High-contrast white boundary corner pegs.
                r, g, b = 235, 232, 224
            else:
                r, g, b = rgb
            if patch and patch[0] <= x < patch[2] and patch[1] <= y < patch[3]:
                r, g, b = patch[4]
            jitter = rng.randint(-12, 12) if (noise_seed >= 0 and not solid_black) else 0
            rows.extend((max(0, min(255, r + jitter)), max(0, min(255, g + jitter)), max(0, min(255, b + jitter))))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(rows))) + chunk(b"IEND", b"")


def snapshot_sha256(path):
    if path:
        with open(path, "rb") as handle:
            return hashlib.sha256(handle.read()).hexdigest()
    synthetic = f"SIMULATED_SNAPSHOT_{datetime.now(timezone.utc).isoformat()}".encode()
    return hashlib.sha256(synthetic).hexdigest()


def _json_req(url: str, method: str, token: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())


def report_incident(api_url, token, property_id, incident_type, description, sha256):
    return _json_req(
        f"{api_url.rstrip('/')}/api/properties/{property_id}/incidents",
        "POST",
        token,
        {
            "type": incident_type,
            "description": description,
            "snapshotSha256": sha256,
            "capturedAt": datetime.now(timezone.utc).isoformat(),
        },
    )


def run_stream_scenario(api_url: str, token: str, scenario: str, count: int) -> None:
    base = api_url.rstrip("/")
    hb = _json_req(
        f"{base}/api/devices/heartbeat",
        "POST",
        token,
        {"deviceAt": datetime.now(timezone.utc).isoformat(), "batteryPct": 91, "solarCharging": True, "signalDbm": -73, "tamperOk": True},
    )
    print(f"Heartbeat OK -> profile={hb['samplingProfile']} nextProbeDelayMs={hb['nextProbeDelayMs']}")
    frozen_bytes = _make_solid_png(160, 90, (110, 145, 92), noise_seed=42)

    for i in range(count):
        if scenario == "clear":
            data = _make_solid_png(160, 90, (110, 145, 92), noise_seed=i)
        elif scenario == "cloud_shadow":
            tone = 75 if i >= 1 else 115
            data = _make_solid_png(160, 90, (tone, tone + 25, tone - 15), noise_seed=i)
        elif scenario == "brick_dump":
            patch = (100, 35, 138, 72, (175, 62, 42)) if i >= 1 else None
            data = _make_solid_png(160, 90, (110, 145, 92), patch=patch, noise_seed=i)
        elif scenario == "lens_blackout":
            data = _make_solid_png(160, 90, (2, 2, 2), noise_seed=-1) if i >= 1 else _make_solid_png(160, 90, (110, 145, 92), noise_seed=i)
        else:  # frozen_replay
            data = frozen_bytes

        digest = hashlib.sha256(data).hexdigest()
        idemp = f"sim-{scenario}-{uuid.uuid4().hex[:12]}"
        slot = _json_req(
            f"{base}/api/devices/frames/upload-url",
            "POST",
            token,
            {"idempotencyKey": idemp, "tier": "probe", "contentType": "image/png", "sizeBytes": len(data), "sha256Raw": digest},
        )
        put = urllib.request.Request(slot["uploadUrl"], data=data, method="PUT", headers=slot.get("headers", {"Content-Type": "image/png"}))
        with urllib.request.urlopen(put, timeout=15):
            pass
        fin = _json_req(
            f"{base}/api/devices/frames/finalize",
            "POST",
            token,
            {
                "frameId": slot["frameId"],
                "storageKey": slot["storageKey"],
                "idempotencyKey": idemp,
                "tier": "probe",
                "sha256Raw": digest,
                "contentType": "image/png",
                "deviceCapturedAt": datetime.now(timezone.utc).isoformat(),
                "width": 160,
                "height": 90,
            },
        )
        print(f"Frame {i + 1}/{count}: id={fin['frame']['id']} jobId={fin['jobId']} scenario={scenario}")
        time.sleep(0.4)


def main():
    parser = argparse.ArgumentParser(description="Paridhi camera simulator v2.")
    parser.add_argument("--mode", default="incident", choices=["incident", "stream"])
    parser.add_argument("--scenario", default="brick_dump", choices=SCENARIOS)
    parser.add_argument("--count", type=int, default=4)
    parser.add_argument("--api-url", default=os.environ.get("PARIDHI_API_URL", "http://localhost:4000"))
    parser.add_argument("--property", default="prop-shamshabad-412")
    parser.add_argument("--type", default="MATERIAL_DUMPING", choices=INCIDENT_TYPES)
    parser.add_argument(
        "--description",
        default="Pile of bricks and gravel near the north-east boundary peg that was not there last week.",
    )
    parser.add_argument("--snapshot", help="Path to an image to hash. Omit to hash generated bytes.")
    args = parser.parse_args()

    if args.mode == "stream":
        cam_token = os.environ.get("PARIDHI_CAMERA_TOKEN")
        if not cam_token:
            sys.exit("Set PARIDHI_CAMERA_TOKEN to a per-device pcam_... token.")
        run_stream_scenario(args.api_url, cam_token, args.scenario, args.count)
        return

    token = os.environ.get("PARIDHI_DEVICE_TOKEN")
    if not token:
        sys.exit("Set PARIDHI_DEVICE_TOKEN to the same value the API was started with.")

    sha256 = snapshot_sha256(args.snapshot)
    print(f"Snapshot SHA-256: {sha256}")

    try:
        result = report_incident(args.api_url, token, args.property, args.type, args.description, sha256)
    except urllib.error.HTTPError as error:
        sys.exit(f"API rejected the incident ({error.code}): {error.read().decode()}")
    except urllib.error.URLError as error:
        sys.exit(f"Could not reach the API at {args.api_url}: {error.reason}")

    evidence = result["evidence"]
    print(f"Evidence recorded: {evidence['id']}")
    print(f"Signed payload SHA-256: {evidence['sha256']} (key {evidence['keyId']})")


if __name__ == "__main__":
    main()
