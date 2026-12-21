/**
 * Pure domain rules shared by the API and the web client, so both sides
 * always agree on caveat expiry, geofencing and property status.
 */
import type {
  CameraIncident,
  CameraRecord,
  IncidentStatus,
  LightingRegime,
  NormalizedPoint,
  SamplingProfile
} from './camera.js';
import type { BoundaryPeg, GeoPoint, InspectionPhoto, LegalRetainer, PropertyRecord, StaffRole } from './types.js';

const DAY_MS = 86_400_000;
const EARTH_RADIUS_METERS = 6_371_000;

/** Section 148A(5) CPC: a caveat remains in force for ninety days from the date it was lodged. */
export const CAVEAT_VALIDITY_DAYS = 90;
export const CAVEAT_RENEWAL_WARNING_DAYS = 15;
/** An inspection photo counts as on-site when its GPS position is this close to the peg it shows. */
export const PHOTO_GEOFENCE_METERS = 50;
/** Monthly inspections: the next visit is due this many days after the last one. */
export const INSPECTION_INTERVAL_DAYS = 30;
/** A visit is flagged as overdue this many days after it was due. */
export const INSPECTION_OVERDUE_GRACE_DAYS = 3;
/** The land record should be checked at least this often. */
export const REGISTRY_CHECK_STALE_DAYS = 14;

export function addDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * DAY_MS).toISOString();
}

/** India Standard Time is UTC+5:30 all year (no daylight saving). */
const IST_OFFSET_MS = 330 * 60_000;

/** The calendar day in India that an instant falls on, as a day count (days since 1 Jan 1970, IST). */
export function istDayNumber(at: Date | string): number {
  return Math.floor((new Date(at).getTime() + IST_OFFSET_MS) / DAY_MS);
}

/**
 * Calendar days in India from `from` to `to`. Counting dates rather than 24-hour periods keeps a
 * countdown the same all day and makes it change at midnight IST, wherever the viewer is.
 */
export function istDaysBetween(from: Date | string, to: Date | string): number {
  return istDayNumber(to) - istDayNumber(from);
}

export type CaveatState = 'NONE' | 'ACTIVE' | 'EXPIRING' | 'EXPIRED';

export interface CaveatStatus {
  state: CaveatState;
  expiresOn: string | null;
  /** Whole days left before the caveat lapses; negative once it has lapsed. */
  daysRemaining: number | null;
  renewalRequested: boolean;
}

export function getCaveatStatus(legal: LegalRetainer, now: Date): CaveatStatus {
  if (!legal.caveat) {
    return { state: 'NONE', expiresOn: null, daysRemaining: null, renewalRequested: false };
  }
  // Ninety days from the date it was lodged, counted in Indian calendar days.
  const expiresOn = addDays(legal.caveat.lodgedOn, CAVEAT_VALIDITY_DAYS);
  const daysRemaining = istDaysBetween(now, expiresOn);
  const renewalRequested =
    legal.renewalRequestedAt !== null &&
    new Date(legal.renewalRequestedAt).getTime() > new Date(legal.caveat.lodgedOn).getTime();
  const state: CaveatState =
    daysRemaining <= 0 ? 'EXPIRED' : daysRemaining <= CAVEAT_RENEWAL_WARNING_DAYS ? 'EXPIRING' : 'ACTIVE';
  return { state, expiresOn, daysRemaining, renewalRequested };
}

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance in metres (haversine). */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

/** Initial bearing from a to b, in degrees clockwise from true north (0–360). */
export function bearingDegrees(a: GeoPoint, b: GeoPoint): number {
  const y = Math.sin(toRadians(b.lng - a.lng)) * Math.cos(toRadians(b.lat));
  const x =
    Math.cos(toRadians(a.lat)) * Math.sin(toRadians(b.lat)) -
    Math.sin(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.cos(toRadians(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Surveyor's quadrant bearing, e.g. 96° becomes "S 84° E". */
export function formatQuadrantBearing(degrees: number): string {
  const d = ((degrees % 360) + 360) % 360;
  if (d <= 90) return `N ${Math.round(d)}° E`;
  if (d <= 180) return `S ${Math.round(180 - d)}° E`;
  if (d <= 270) return `S ${Math.round(d - 180)}° W`;
  return `N ${Math.round(360 - d)}° W`;
}

/** Distance from a photo's GPS position to the peg it claims to show, or null if the peg is unknown. */
export function photoDistanceToPeg(photo: InspectionPhoto, pegs: BoundaryPeg[]): number | null {
  const peg = pegs.find((p) => p.id === photo.pegId);
  return peg ? distanceMeters(photo.position, peg.position) : null;
}

export function isPhotoWithinGeofence(photo: InspectionPhoto, pegs: BoundaryPeg[]): boolean {
  const distance = photoDistanceToPeg(photo, pegs);
  return distance !== null && distance <= PHOTO_GEOFENCE_METERS;
}

export type AlertLevel = 'ACTION' | 'ATTENTION';
export type AlertArea = 'REGISTRY' | 'CAMERA' | 'INSPECTION' | 'LEGAL';

export interface PropertyAlert {
  level: AlertLevel;
  area: AlertArea;
  message: string;
}

export type PropertyStatus = 'ALL_CLEAR' | 'ATTENTION_NEEDED' | 'ACTION_REQUIRED';

/** Everything on a property that needs the owner's attention, most serious first. */
export function getPropertyAlerts(
  property: PropertyRecord,
  now: Date,
  activeCameraIncidents: CameraIncident[] = []
): PropertyAlert[] {
  const alerts: PropertyAlert[] = [];
  const { revenue, camera, inspection, legal } = property;
  const visit = inspection.latestVisit;

  const flagged = revenue.flaggedMutations.length;
  if (flagged > 0) {
    alerts.push({
      level: 'ACTION',
      area: 'REGISTRY',
      message: `${flagged} mutation application${flagged === 1 ? '' : 's'} on the land record not started by the owner`
    });
  }
  if (visit && !visit.boundaryPegsIntact) {
    alerts.push({ level: 'ACTION', area: 'INSPECTION', message: 'Inspector found boundary pegs disturbed' });
  }
  // Include normalized camera incidents when supplied so status is never stale or falsely "All clear".
  alerts.push(...deriveCameraIncidentAlerts(activeCameraIncidents));
  if (camera?.changeDetected && activeCameraIncidents.length === 0) {
    alerts.push({ level: 'ATTENTION', area: 'CAMERA', message: 'Weekly camera comparison flagged a change on the plot' });
  }
  if (camera && !camera.online) {
    alerts.push({ level: 'ATTENTION', area: 'CAMERA', message: 'Camera is offline' });
  }
  if (camera && !camera.tamperSwitchNormal) {
    alerts.push({ level: 'ATTENTION', area: 'CAMERA', message: 'Camera enclosure tamper switch tripped' });
  }
  if (visit?.debrisFound) {
    alerts.push({ level: 'ATTENTION', area: 'INSPECTION', message: 'Inspector found debris or dumped material' });
  }
  const overdueDays = istDaysBetween(inspection.nextVisitDue, now);
  if (overdueDays >= INSPECTION_OVERDUE_GRACE_DAYS) {
    alerts.push({
      level: 'ATTENTION',
      area: 'INSPECTION',
      message: visit ? `Monthly inspection is ${overdueDays} days overdue` : 'First inspection visit is overdue'
    });
  }
  const checkAgeDays = revenue.lastCheckedAt ? istDaysBetween(revenue.lastCheckedAt, now) : null;
  if (checkAgeDays === null || checkAgeDays >= REGISTRY_CHECK_STALE_DAYS) {
    alerts.push({
      level: 'ATTENTION',
      area: 'REGISTRY',
      message:
        checkAgeDays === null
          ? 'Land record has not been checked yet'
          : `Land record not checked for ${checkAgeDays} days`
    });
  }

  const caveat = getCaveatStatus(legal, now);
  if (caveat.state === 'EXPIRED') {
    alerts.push({ level: 'ATTENTION', area: 'LEGAL', message: 'Caveat has lapsed' });
  } else if (caveat.state === 'EXPIRING') {
    alerts.push({
      level: 'ATTENTION',
      area: 'LEGAL',
      message: `Caveat lapses in ${caveat.daysRemaining} day${caveat.daysRemaining === 1 ? '' : 's'}${
        caveat.renewalRequested ? ' (renewal requested)' : ''
      }`
    });
  }

  return alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === 'ACTION' ? -1 : 1));
}

export function getPropertyStatus(alerts: PropertyAlert[]): PropertyStatus {
  if (alerts.some((a) => a.level === 'ACTION')) return 'ACTION_REQUIRED';
  if (alerts.length > 0) return 'ATTENTION_NEEDED';
  return 'ALL_CLEAR';
}

/** Centre of a set of pegs (simple average, fine at plot scale). */
export function centerOf(pegs: BoundaryPeg[]): GeoPoint {
  const lat = pegs.reduce((sum, p) => sum + p.position.lat, 0) / pegs.length;
  const lng = pegs.reduce((sum, p) => sum + p.position.lng, 0) / pegs.length;
  return { lat, lng };
}

const SQUARE_METERS_PER_ACRE = 4046.8564224;

/** Area enclosed by the pegs in acres (shoelace formula on a local flat projection). */
export function polygonAreaAcres(pegs: BoundaryPeg[]): number {
  if (pegs.length < 3) return 0;
  const origin = centerOf(pegs);
  const metersPerDegLat = (Math.PI / 180) * EARTH_RADIUS_METERS;
  const metersPerDegLng = metersPerDegLat * Math.cos(toRadians(origin.lat));
  const points = pegs.map((p) => ({
    x: (p.position.lng - origin.lng) * metersPerDegLng,
    y: (p.position.lat - origin.lat) * metersPerDegLat
  }));
  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    twiceArea += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twiceArea) / 2 / SQUARE_METERS_PER_ACRE;
}

/* ---------- Camera screening, solar regime & incident rules ---------- */

export const BATTERY_LOW_POWER_ENTER_PCT = 35;
export const BATTERY_LOW_POWER_EXIT_PCT = 50;
export const CLOCK_SKEW_WARN_MS = 5 * 60_000;
export const BACKFILL_THRESHOLD_MS = 10 * 60_000;
export const PRE_TAMPER_MOTION_WINDOW_MS = 5 * 60_000;

/**
 * Deterministic NOAA approximation of solar elevation angle in degrees at a lat/lng and UTC time.
 * Zero external API calls; accurate within ~1 degree across India, ample for day/dusk/night banks.
 */
export function computeSolarElevationDeg(lat: number, lng: number, at: Date): number {
  const rad = Math.PI / 180;
  const startOfYear = Date.UTC(at.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((at.getTime() - startOfYear) / DAY_MS) + 1;
  const utcHours = at.getUTCHours() + at.getUTCMinutes() / 60 + at.getUTCSeconds() / 3600;
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (utcHours - 12) / 24);
  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  const trueSolarTimeMin = ((utcHours * 60 + eqTimeMin + 4 * lng) % 1440 + 1440) % 1440;
  const hourAngleDeg = trueSolarTimeMin / 4 - 180;
  const latRad = lat * rad;
  const sinElev =
    Math.sin(latRad) * Math.sin(declRad) +
    Math.cos(latRad) * Math.cos(declRad) * Math.cos(hourAngleDeg * rad);
  return Math.asin(Math.max(-1, Math.min(1, sinElev))) / rad;
}

/** Lighting regime bucket used to isolate reference baseline banks (never diff noon vs IR night). */
export function getLightingRegime(lat: number, lng: number, at: Date): LightingRegime {
  const elev = computeSolarElevationDeg(lat, lng, at);
  if (elev < -4) return 'night_ir';
  if (elev < 12) return 'dusk_dawn';
  return 'day_clear';
}

/**
 * Bounded stratified jitter delay in ms. Avoids fixed-period evasion and fleet thundering herds
 * while guaranteeing a hard upper latency bound (unlike unbounded exponential Poisson delays).
 */
export function computeJitteredDelayMs(
  profile: SamplingProfile,
  regime: LightingRegime,
  rng: () => number = Math.random,
  overrides: {
    dayProbeBaseSeconds?: number;
    nightProbeBaseSeconds?: number;
    lowPowerProbeBaseSeconds?: number;
    jitterMinFactor?: number;
    jitterMaxFactor?: number;
  } = {}
): number {
  const isNight = regime === 'night_ir';
  const baseSec =
    profile === 'rtsp_continuous'
      ? isNight
        ? 6
        : 3
      : profile === 'low_power_monsoon'
        ? isNight
          ? 240
          : (overrides.lowPowerProbeBaseSeconds ?? 120)
        : profile === 'pir_only'
          ? 600
          : isNight
            ? (overrides.nightProbeBaseSeconds ?? 90)
            : (overrides.dayProbeBaseSeconds ?? 20);
  const minF = overrides.jitterMinFactor ?? 0.6;
  const maxF = overrides.jitterMaxFactor ?? 1.4;
  const u = Math.max(0, Math.min(1, rng()));
  const factor = minF + (maxF - minF) * u;
  return Math.round(Math.max(1000, baseSec * factor * 1000));
}

/**
 * Closed-loop sampling profile selector with hysteresis so a camera hovering around 35% battery
 * does not flap between modes on every heartbeat.
 */
export function selectAdaptiveSamplingProfile(
  camera: Pick<CameraRecord, 'samplingProfile' | 'batteryPct' | 'solarCharging'>
): SamplingProfile {
  if (camera.samplingProfile === 'rtsp_continuous' || camera.samplingProfile === 'pir_only') {
    return camera.samplingProfile;
  }
  if (camera.batteryPct === null) return camera.samplingProfile;
  if (camera.samplingProfile === 'low_power_monsoon') {
    return camera.batteryPct >= BATTERY_LOW_POWER_EXIT_PCT || (camera.solarCharging && camera.batteryPct >= 45)
      ? 'solar_adaptive'
      : 'low_power_monsoon';
  }
  return camera.batteryPct < BATTERY_LOW_POWER_ENTER_PCT && !camera.solarCharging
    ? 'low_power_monsoon'
    : 'solar_adaptive';
}

/** Allowed state machine transitions for camera incidents. */
export const INCIDENT_TRANSITIONS: Record<IncidentStatus, IncidentStatus[]> = {
  DETECTED: ['SCREENING', 'OPEN', 'OPS_TRIAGE', 'CONFIRMED', 'FALSE_POSITIVE', 'AUTHORIZED'],
  SCREENING: ['OPEN', 'OPS_TRIAGE', 'CONFIRMED', 'FALSE_POSITIVE', 'AUTHORIZED'],
  OPEN: ['OPS_TRIAGE', 'CONFIRMED', 'FALSE_POSITIVE', 'AUTHORIZED', 'RESOLVED'],
  OPS_TRIAGE: ['CONFIRMED', 'FALSE_POSITIVE', 'AUTHORIZED', 'INSPECTOR_DISPATCHED'],
  CONFIRMED: ['INSPECTOR_DISPATCHED', 'RESOLVED', 'AUTHORIZED'],
  INSPECTOR_DISPATCHED: ['RESOLVED'],
  FALSE_POSITIVE: [],
  AUTHORIZED: [],
  RESOLVED: []
};

export type IncidentActorRole = StaffRole | 'system' | 'worker' | 'owner';

export function canTransitionIncident(
  from: IncidentStatus,
  to: IncidentStatus,
  actor: IncidentActorRole
): boolean {
  if (from === to) return false;
  if (!INCIDENT_TRANSITIONS[from].includes(to)) return false;
  if (actor === 'advocate') return false;
  if (actor === 'owner') return to === 'AUTHORIZED' && (from === 'OPEN' || from === 'OPS_TRIAGE');
  if (actor === 'inspector') return to === 'RESOLVED' && from === 'INSPECTOR_DISPATCHED';
  return true;
}

/**
 * Checks whether `now` falls inside a quiet-hours window (`HH:MM`–`HH:MM`) evaluated in the
 * recipient's IANA time zone. Supports overnight spans such as 22:00 → 07:00.
 */
export function isWithinQuietHours(
  timeZone: string,
  quietStart: string | null,
  quietEnd: string | null,
  now: Date
): boolean {
  if (!quietStart || !quietEnd || quietStart === quietEnd) return false;
  const parseMin = (hhmm: string): number | null => {
    const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(hhmm.trim());
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  };
  const start = parseMin(quietStart);
  const end = parseMin(quietEnd);
  if (start === null || end === null) return false;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const current = hour * 60 + minute;

  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

/**
 * Returns the exact next instant (ISO UTC) when `timeZone` exits the `[quietStart, quietEnd)` window.
 * Walks forward in bounded steps (15 min then 1 min refinement) so DST transitions are always exact.
 */
export function nextQuietWindowEnd(
  timeZone: string,
  quietStart: string | null,
  quietEnd: string | null,
  now: Date
): string {
  if (!isWithinQuietHours(timeZone, quietStart, quietEnd, now)) return now.toISOString();
  const baseMs = now.getTime();
  // Walk forward in 15-minute coarse jumps up to 26 hours (covers DST fall-back).
  for (let m = 15; m <= 26 * 60; m += 15) {
    const candidate = new Date(baseMs + m * 60_000);
    if (!isWithinQuietHours(timeZone, quietStart, quietEnd, candidate)) {
      // Refine to the exact minute boundary inside the last 15-minute step.
      for (let exact = Math.max(1, m - 14); exact <= m; exact++) {
        const finer = new Date(baseMs + exact * 60_000);
        if (!isWithinQuietHours(timeZone, quietStart, quietEnd, finer)) {
          return finer.toISOString();
        }
      }
      return candidate.toISOString();
    }
  }
  return new Date(baseMs + 60 * 60_000).toISOString();
}

/** Reference land-record portals across Paridhi's current and expansion states (manual ops checks only). */
export const STATE_PORTAL_DEFAULTS: Record<string, { portalName: string; portalUrl: string; accountLabel: string; notes: string }> = {
  Telangana: {
    portalName: 'Bhu Bharati',
    portalUrl: 'https://bhubharati.telangana.gov.in',
    accountLabel: 'Khata / Passbook No.',
    notes: 'Replaced Dharani in April 2025.'
  },
  Karnataka: {
    portalName: 'Bhoomi / E-Swathu',
    portalUrl: 'https://landrecords.karnataka.gov.in',
    accountLabel: 'e-Khata / Form 9-11B',
    notes: 'Use E-Swathu (eswathu.karnataka.gov.in) for Gram Panchayat layouts.'
  },
  Punjab: {
    portalName: 'Jamabandi',
    portalUrl: 'https://jamabandi.punjab.gov.in',
    accountLabel: 'Khewat / Khatauni',
    notes: 'Cross-check GMADA estate office for Mohali allotted plots.'
  },
  Maharashtra: {
    portalName: 'Mahabhumi (7/12 & e-Ferfar)',
    portalUrl: 'https://bhulekh.mahabhumi.gov.in',
    accountLabel: 'Gat / Survey No.',
    notes: 'Check e-Ferfar for pending mutation entries.'
  },
  'Uttar Pradesh': {
    portalName: 'UP Bhulekh',
    portalUrl: 'https://upbhulekh.gov.in',
    accountLabel: 'Gata / Khatauni No.',
    notes: 'Manual check on Khatauni copy and pending mutation notices.'
  },
  'Tamil Nadu': {
    portalName: 'e-Services Patta / Chitta',
    portalUrl: 'https://eservices.tn.gov.in',
    accountLabel: 'Patta / Subdivision No.',
    notes: 'Pair with TNREGINET Encumbrance Certificate checks.'
  }
};

/** Validates a normalized polygon (vertices in [0,1], >=3 points, non-degenerate area). */
export function isValidNormalizedPolygon(points: unknown): points is NormalizedPoint[] {
  if (!Array.isArray(points) || points.length < 3 || points.length > 32) return false;
  for (const pt of points) {
    if (
      !Array.isArray(pt) ||
      pt.length !== 2 ||
      typeof pt[0] !== 'number' ||
      typeof pt[1] !== 'number' ||
      !Number.isFinite(pt[0]) ||
      !Number.isFinite(pt[1]) ||
      pt[0] < 0 ||
      pt[0] > 1 ||
      pt[1] < 0 ||
      pt[1] > 1
    ) {
      return false;
    }
  }
  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i] as NormalizedPoint;
    const [x2, y2] = points[(i + 1) % points.length] as NormalizedPoint;
    twiceArea += x1 * y2 - x2 * y1;
  }
  return Math.abs(twiceArea) / 2 >= 0.0005;
}

/** Ray-casting point-in-polygon check on normalized coordinates. */
export function pointInPolygon(point: NormalizedPoint, polygon: NormalizedPoint[]): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Derives owner-facing alerts from active camera incidents without mutating stored property blobs. */
export function deriveCameraIncidentAlerts(incidents: CameraIncident[]): PropertyAlert[] {
  const alerts: PropertyAlert[] = [];
  for (const incident of incidents) {
    if (incident.status === 'FALSE_POSITIVE' || incident.status === 'AUTHORIZED' || incident.status === 'RESOLVED') {
      continue;
    }
    const isAction =
      incident.status === 'CONFIRMED' && (incident.severity === 'HIGH' || incident.severity === 'CRITICAL');
    const isCriticalSabotage =
      (incident.incidentType === 'CAMERA_TAMPER' || incident.incidentType === 'HEARTBEAT_OFFLINE') &&
      incident.severity === 'CRITICAL';
    alerts.push({
      level: isAction || isCriticalSabotage ? 'ACTION' : 'ATTENTION',
      area: 'CAMERA',
      message: incident.title
    });
  }
  return alerts;
}
