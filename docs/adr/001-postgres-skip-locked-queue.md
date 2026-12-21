# ADR-001: Postgres `FOR UPDATE SKIP LOCKED` Queue vs Redis/Kafka

- **Status:** Accepted
- **Date:** 2026-12-20

## Context
Paridhi needs durable job queues for camera frame screening (`screening_jobs`) and transactional notifications (`notification_outbox`). The pilot targets 10–20 plots and phase-1 production targets up to 200 plots (~0.03 probes/sec per camera = ~6 jobs/sec at 200 cameras).

## Decision
Use Postgres-backed queues with `SELECT ... FOR UPDATE SKIP LOCKED`, bounded lease timeouts (`lease_expires_at`), attempt caps, exponential backoff with jitter, and explicit dead-letter states (`dlq`).

## Consequences
- **Positive:** Atomic enqueue inside the same DB transaction as frame finalization / incident creation (zero lost alerts, zero dual-write split-brain). Zero extra infrastructure to run or pay for during pilot and early scale. Full SQL observability.
- **Negative:** Hot queue polling adds minor load to Postgres above ~500–1,000 active cameras.
- **Migration trigger:** At >500–1,000 cameras or >100 jobs/sec sustained, swap `screening_jobs` transport to NATS JetStream / Redis Streams while keeping `notification_outbox` transactional in Postgres.
