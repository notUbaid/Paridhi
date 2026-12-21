/**
 * Runtime validator for VLM Screening Verdict v1.0, mirroring shared/screening-schema.json.
 * Pure TypeScript with zero extra dependencies; cross-validated in tests against the JSON schema.
 */
import type {
  ObservedObject,
  RecommendedAction,
  ThreatLevel,
  VlmClassification,
  VlmVerdict
} from './camera.js';

export const VLM_CLASSIFICATIONS: readonly VlmClassification[] = [
  'MATERIAL_DUMPING',
  'VEHICLE_ON_PLOT',
  'EXCAVATION_OR_GRADING',
  'NEW_STRUCTURE',
  'BOUNDARY_PEG_MOVED',
  'FENCE_OR_SIGN_DAMAGE',
  'TRESPASS_PERSON',
  'LIVESTOCK_BENIGN',
  'VEGETATION_OR_WEATHER',
  'SHADOW_OR_LIGHTING',
  'AUTHORIZED_INSPECTION',
  'CAMERA_TAMPER',
  'INCONCLUSIVE'
];

export const THREAT_LEVELS: readonly ThreatLevel[] = ['NONE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
export const RECOMMENDED_ACTIONS: readonly RecommendedAction[] = [
  'LOG_ONLY',
  'MONITOR_NEXT_WINDOW',
  'OPS_REVIEW',
  'DISPATCH_INSPECTOR',
  'URGENT_OWNER_AND_OPS'
];

const ALLOWED_KEYS = new Set([
  'schemaVersion',
  'classification',
  'threatLevel',
  'confidence',
  'isPersistentChange',
  'summary',
  'observedObjects',
  'differsFromBaseline',
  'recommendedAction',
  'reasoningBrief',
  'allowBaselineUpdate'
]);

const ALLOWED_OBJECT_KEYS = new Set(['label', 'zone', 'count', 'confidence']);

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateVlmVerdict(input: unknown): ValidationResult<VlmVerdict> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'verdict must be an object' };
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) return { ok: false, error: `unexpected property "${key}"` };
  }
  if (obj.schemaVersion !== '1.0') return { ok: false, error: 'schemaVersion must be "1.0"' };
  if (typeof obj.classification !== 'string' || !VLM_CLASSIFICATIONS.includes(obj.classification as VlmClassification)) {
    return { ok: false, error: 'invalid classification' };
  }
  if (typeof obj.threatLevel !== 'string' || !THREAT_LEVELS.includes(obj.threatLevel as ThreatLevel)) {
    return { ok: false, error: 'invalid threatLevel' };
  }
  if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    return { ok: false, error: 'confidence must be a number in [0, 1]' };
  }
  if (typeof obj.isPersistentChange !== 'boolean') return { ok: false, error: 'isPersistentChange must be boolean' };
  if (typeof obj.differsFromBaseline !== 'boolean') return { ok: false, error: 'differsFromBaseline must be boolean' };
  if (typeof obj.allowBaselineUpdate !== 'boolean') return { ok: false, error: 'allowBaselineUpdate must be boolean' };
  if (typeof obj.summary !== 'string' || obj.summary.trim().length < 1 || obj.summary.length > 240) {
    return { ok: false, error: 'summary must be 1..240 characters' };
  }
  if (typeof obj.reasoningBrief !== 'string' || obj.reasoningBrief.trim().length < 1 || obj.reasoningBrief.length > 400) {
    return { ok: false, error: 'reasoningBrief must be 1..400 characters' };
  }
  if (typeof obj.recommendedAction !== 'string' || !RECOMMENDED_ACTIONS.includes(obj.recommendedAction as RecommendedAction)) {
    return { ok: false, error: 'invalid recommendedAction' };
  }
  if (!Array.isArray(obj.observedObjects) || obj.observedObjects.length > 20) {
    return { ok: false, error: 'observedObjects must be an array of at most 20 items' };
  }
  const observedObjects: ObservedObject[] = [];
  for (let i = 0; i < obj.observedObjects.length; i++) {
    const item = obj.observedObjects[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `observedObjects[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!ALLOWED_OBJECT_KEYS.has(key)) return { ok: false, error: `observedObjects[${i}] has unexpected property "${key}"` };
    }
    if (typeof rec.label !== 'string' || rec.label.length < 1 || rec.label.length > 64) {
      return { ok: false, error: `observedObjects[${i}].label must be 1..64 characters` };
    }
    if (typeof rec.zone !== 'string' || rec.zone.length < 1 || rec.zone.length > 64) {
      return { ok: false, error: `observedObjects[${i}].zone must be 1..64 characters` };
    }
    if (typeof rec.count !== 'number' || !Number.isInteger(rec.count) || rec.count < 1 || rec.count > 1000) {
      return { ok: false, error: `observedObjects[${i}].count must be an integer in [1, 1000]` };
    }
    if (typeof rec.confidence !== 'number' || !Number.isFinite(rec.confidence) || rec.confidence < 0 || rec.confidence > 1) {
      return { ok: false, error: `observedObjects[${i}].confidence must be in [0, 1]` };
    }
    observedObjects.push({
      label: rec.label,
      zone: rec.zone,
      count: rec.count,
      confidence: rec.confidence
    });
  }

  return {
    ok: true,
    value: {
      schemaVersion: '1.0',
      classification: obj.classification as VlmClassification,
      threatLevel: obj.threatLevel as ThreatLevel,
      confidence: obj.confidence,
      isPersistentChange: obj.isPersistentChange,
      summary: obj.summary,
      observedObjects,
      differsFromBaseline: obj.differsFromBaseline,
      recommendedAction: obj.recommendedAction as RecommendedAction,
      reasoningBrief: obj.reasoningBrief,
      // Hard safety clamp: server never lets a model permit baseline overwrite when any risk or uncertainty exists.
      allowBaselineUpdate:
        obj.allowBaselineUpdate &&
        obj.threatLevel === 'NONE' &&
        obj.confidence >= 0.9 &&
        !obj.differsFromBaseline
    }
  };
}
