/** What the private admin panel and its API exchange. */
import type { EvidenceRecord, PlotRequest, StaffMember, StaffProperty } from './types.js';
import type { NotificationChannel, OutboxStatus, ScreeningHealthSummary } from './camera.js';

/** How a camera is reached by its IP address. */
export type CameraMethod = 'onvif' | 'http' | 'rtsp';

/** A camera's address on the internet or the local network. Its login is never sent to the panel. */
export interface CameraLink {
  cameraId: string;
  host: string;
  port: number | null;
  method: CameraMethod | null;
  path: string | null;
  tls: boolean;
  hasLogin: boolean;
  status: 'untested' | 'connected' | 'failed';
  statusDetail: string;
  lastCheckedAt: string | null;
  lastSeenAt: string | null;
  pictureAt: string | null;
}

/** One line in the panel's record of what was changed. */
export interface AdminChange {
  id: number;
  at: string;
  who: string;
  action: string;
  /** The plot, person or camera it was about. */
  target: string;
}

/** Which outside services are switched on. The keys themselves are never sent. */
export interface AdminService {
  id: string;
  name: string;
  on: boolean;
  /** What works, or what doesn't until it is set up. */
  detail: string;
}

export interface AdminOverview {
  /** "practice": no database is connected, so the panel works on the sample plots. */
  mode: 'live' | 'practice';
  username: string;
  /** Alerts waiting for a decision. */
  alertsWaiting: number;
  requests: PlotRequest[];
  plots: StaffProperty[];
  archived: StaffProperty[];
  staff: StaffMember[];
  health: ScreeningHealthSummary | null;
  changes: AdminChange[];
  services: AdminService[];
}

export interface AdminMessage {
  id: number;
  createdAt: string;
  channel: NotificationChannel;
  to: string;
  propertyId: string;
  subject: string;
  status: OutboxStatus;
  error: string | null;
  sentAt: string | null;
}

export interface SiteVersion {
  id: number;
  savedAt: string;
}

export type AdminEvidence = Pick<EvidenceRecord, 'id' | 'kind' | 'receivedAt' | 'sha256'>;
