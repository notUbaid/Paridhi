#!/usr/bin/env python3
"""
Export ops-reviewed incidents (DPDP-masked frames only) from Postgres into a versioned JSONL
golden-eval flywheel slice so false positives and confirmed threats improve Stage 1/2/3 gates.

Usage:
  DATABASE_URL=postgres://... python workers/screener/evals/export_feedback.py --out feedback.jsonl --days 30
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import psycopg
from psycopg.rows import dict_row


def main() -> None:
    parser = argparse.ArgumentParser(description="Export ops-reviewed incident metadata for golden eval curation.")
    parser.add_argument("--out", required=True, help="Output JSONL path")
    parser.add_argument("--days", type=int, default=30, help="Lookback window in days")
    args = parser.parse_args()

    db_url = os.environ.get("DATABASE_URL", "").strip()
    if not db_url:
        sys.exit("DATABASE_URL is required to export ops triage feedback.")

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    count = 0

    with psycopg.connect(db_url) as conn, conn.cursor(row_factory=dict_row) as cur, out_path.open("w", encoding="utf-8") as fh:
        cur.execute(
            """
            select i.id as incident_id, i.camera_id, i.property_id, i.incident_type, i.severity,
                   i.status, i.review_verdict, i.false_positive_reason, i.reviewed_at,
                   f.id as frame_id, f.storage_key, f.sha256_masked, f.lighting_regime,
                   sr.stage_reached, sr.decision, sr.cv_metrics, sr.vlm_provider, sr.vlm_model, sr.prompt_version
              from public.incidents i
              left join public.camera_frames f on f.id = i.first_frame_id
              left join lateral (
                select * from public.screening_runs r where r.frame_id = f.id order by r.created_at desc limit 1
              ) sr on true
             where i.reviewed_at is not null
               and i.reviewed_at >= now() - make_interval(days => %s)
               and i.review_verdict in ('confirmed', 'false_positive', 'authorized')
               and (f.sha256_masked is not null or f.id is null)
             order by i.reviewed_at desc
            """,
            (args.days,),
        )
        for row in cur:
            record = {
                "incidentId": row["incident_id"],
                "cameraId": row["camera_id"],
                "propertyId": row["property_id"],
                "expectedLabel": "threat" if row["review_verdict"] == "confirmed" else "benign",
                "verdict": row["review_verdict"],
                "falsePositiveReason": row["false_positive_reason"],
                "incidentType": row["incident_type"],
                "severity": row["severity"],
                "lightingRegime": row["lighting_regime"],
                "maskedFrameKey": row["storage_key"],
                "sha256Masked": row["sha256_masked"],
                "stageReached": row["stage_reached"],
                "promptVersion": row["prompt_version"],
            }
            fh.write(json.dumps(record) + "\n")
            count += 1

    print(json.dumps({"exported": count, "path": str(out_path)}))


if __name__ == "__main__":
    main()
