/**
 * Retention & Garbage Collection worker: deletes expired non-locked camera media from object
 * storage and prunes rolling heartbeat logs older than 30 days. Refuses to delete any object
 * marked `retention_lock = true` or referenced by `incident_frames` or `camera_baselines`.
 */
import type { CameraStore } from '../cameraStore.js';
import { logger } from '../logger.js';
import { ObjectLockedError, type ObjectStorage } from '../storage.js';

export interface RetentionGcDeps {
  cameraStore: CameraStore;
  storage: ObjectStorage;
  heartbeatRetentionDays?: number;
  stagingMaxAgeHours?: number;
  batchSize?: number;
  now?: () => Date;
}

export interface RetentionGcReport {
  framesDeleted: number;
  framesSkippedReferenced: number;
  framesSkippedLocked: number;
  heartbeatsPruned: number;
  stagingOrphansDeleted: number;
  otpsPruned: number;
  rateBucketsPruned: number;
}

export async function runRetentionGcTick(deps: RetentionGcDeps): Promise<RetentionGcReport> {
  const now = deps.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const expired = await deps.cameraStore.listExpiredUnlockedFrames(nowIso, deps.batchSize ?? 100);
  let framesDeleted = 0;
  let framesSkippedReferenced = 0;
  let framesSkippedLocked = 0;

  for (const frame of expired) {
    if (frame.retentionLock) {
      framesSkippedLocked += 1;
      continue;
    }
    const referenced = await deps.cameraStore.isFrameReferenced(frame.id);
    if (referenced) {
      await deps.cameraStore.lockFrames([frame.id]);
      framesSkippedReferenced += 1;
      continue;
    }
    try {
      await deps.storage.delete(frame.storageKey);
      await deps.cameraStore.markFrameStorageDeleted(frame.id, nowIso);
      framesDeleted += 1;
    } catch (error) {
      if (error instanceof ObjectLockedError) {
        await deps.cameraStore.lockFrames([frame.id]);
        framesSkippedLocked += 1;
      } else {
        logger.error('GC delete failed', { frameId: frame.id, key: frame.storageKey, error });
      }
    }
  }

  // Sweep orphaned staging/ uploads older than 24 h (aborted PUTs never finalized).
  let stagingOrphansDeleted = 0;
  const stagingCutoffMs = now.getTime() - (deps.stagingMaxAgeHours ?? 24) * 3600_000;
  try {
    const staged = await deps.storage.list('staging/', deps.batchSize ?? 100);
    for (const obj of staged) {
      if (Date.parse(obj.lastModified) <= stagingCutoffMs) {
        await deps.storage.delete(obj.key);
        stagingOrphansDeleted += 1;
      }
    }
  } catch (error) {
    logger.warn('Staging orphan sweep skipped', { error });
  }

  const cutoff = new Date(now.getTime() - (deps.heartbeatRetentionDays ?? 30) * 86_400_000).toISOString();
  const heartbeatsPruned = await deps.cameraStore.pruneHeartbeatsBefore(cutoff);
  const otpsPruned = await deps.cameraStore.pruneExpiredOtps(nowIso);
  const rateBucketsPruned = await deps.cameraStore.pruneRateLimitBuckets(
    new Date(now.getTime() - 24 * 3600_000).toISOString()
  );

  return {
    framesDeleted,
    framesSkippedReferenced,
    framesSkippedLocked,
    heartbeatsPruned,
    stagingOrphansDeleted,
    otpsPruned,
    rateBucketsPruned
  };
}
