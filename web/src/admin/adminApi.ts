import type { AdminChange, AdminEvidence, AdminMessage, AdminOverview, CameraLink, CameraMethod, SiteVersion } from '@shared/admin';
import type { CameraRecord } from '@shared/camera';
import type { SiteContent } from '@shared/site';
import type { ActivityCategory, ActivitySeverity, PropertyRecord } from '@shared/types';
import { request, send, type PlotEdit } from '../api';

const post = <T = null>(path: string, json: unknown = {}) => request<T>(`/admin${path}`, { method: 'POST', json });
const put = <T>(path: string, json: unknown) => request<T>(`/admin${path}`, { method: 'PUT', json });
const remove = (path: string) => request<null>(`/admin${path}`, { method: 'DELETE' });
const plot = (id: string) => `/plots/${encodeURIComponent(id)}`;
const camera = (id: string) => `/cameras/${encodeURIComponent(id)}`;

export interface CameraAddress {
  host: string;
  port: number | null;
  method: CameraMethod | null;
  path: string | null;
  tls: boolean;
  keepLogin: boolean;
  username?: string;
  password?: string;
}

export interface SiteState {
  site: SiteContent;
  versions: SiteVersion[];
}

export type Clearable = 'caveat' | 'renewal-request' | 'visit-request' | 'camera-change';

/** The admin panel's own calls. What staff and owners can do goes through `api` and the owner calls. */
export const adminApi = {
  door: (door: string) => post<{ signedIn: boolean; needsLogin: boolean; canCreate: boolean }>('/door', { door }),
  createLogin: (door: string, username: string, password: string) => post<{ signedIn: true }>('/first-login', { door, username, password }),
  signIn: (door: string, username: string, password: string) => post<{ signedIn: true }>('/session', { door, username, password }),
  signOut: () => remove('/session'),
  changeLogin: (currentPassword: string, username: string, password: string) =>
    put<{ username: string }>('/login', { currentPassword, username, password }),

  overview: () => request<AdminOverview>('/admin/overview'),
  changes: () => request<{ changes: AdminChange[] }>('/admin/changes').then((r) => r.changes),

  site: () => request<SiteState>('/admin/site'),
  saveSite: (site: SiteContent) => put<SiteState>('/site', { site }),
  restoreSite: (id: number) => post<SiteState>('/site/restore', { id }),

  savePlot: (id: string, details: PlotEdit) => put<{ property: PropertyRecord }>(plot(id), details).then((r) => r.property),
  addNote: (id: string, note: { category: ActivityCategory; severity: ActivitySeverity; title: string; description: string }) =>
    post<{ property: PropertyRecord }>(`${plot(id)}/notes`, note).then((r) => r.property),
  clear: (id: string, what: Clearable) => post<{ property: PropertyRecord }>(`${plot(id)}/clear`, { what }).then((r) => r.property),
  archive: (id: string) => post(`${plot(id)}/archive`),
  restore: (id: string) => post(`${plot(id)}/restore`),
  deletePlot: (id: string) => remove(plot(id)),
  evidence: (id: string) => request<{ records: AdminEvidence[] }>(`/admin/owner/properties/${encodeURIComponent(id)}/evidence`).then((r) => r.records),

  deleteRequest: (id: string) => remove(`/requests/${encodeURIComponent(id)}`),
  messages: () => request<{ messages: AdminMessage[] }>('/admin/messages').then((r) => r.messages),
  stopMessage: (id: number) => post(`/messages/${id}/cancel`),

  cameraLinks: () => request<{ available: boolean; links: CameraLink[] }>('/admin/camera-links'),
  saveCamera: (id: string, details: { deviceModel: string; carrier: string; poleHeightMeters: number; headingDeg: number | null }) =>
    put<{ camera: CameraRecord }>(camera(id), details).then((r) => r.camera),
  saveAddress: (id: string, address: CameraAddress) => put<{ link: CameraLink }>(`${camera(id)}/link`, address).then((r) => r.link),
  removeAddress: (id: string) => remove(`${camera(id)}/link`),
  checkCamera: (id: string) => post<{ link: CameraLink }>(`${camera(id)}/check`).then((r) => r.link),
  picture: async (id: string) => (await send(`/admin${camera(id)}/picture`)).blob()
};
