import type {
  CameraCredentialMeta,
  CameraRecord,
  CameraVendorAdapter,
  CameraView,
  CameraZone,
  EnrichedCameraIncident,
  FalsePositiveReason,
  IncidentStatus,
  LightingRegime,
  NormalizedPoint,
  NotificationPreference,
  OwnerIncidentResponse,
  PropertyHealthDigest,
  ReviewVerdict,
  SamplingProfile,
  ScreeningHealthSummary,
  ZoneType
} from '@shared/camera';
import type { SiteContent } from '@shared/site';
import type {
  ContactInfo,
  DocumentCategory,
  Dossier,
  DossierShareLink,
  EvidenceRecord,
  HealthResponse,
  PlotRequest,
  PlotRequestInput,
  PropertyDocument,
  PropertyMember,
  PropertyMemberRole,
  PropertyRecord,
  RegistryCheckEntry,
  StaffMember,
  StaffProperty,
  StaffRole,
  UploadedPhoto,
  Viewer,
  VisitHistoryEntry
} from '@shared/types';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let getAccessToken: (() => Promise<string | null>) | null = null;
let onUnauthorized: (() => void) | null = null;

/** Called by the sign-in layer: how to get the current access token, and what to do when it is rejected. */
export function configureAuth(tokenProvider: typeof getAccessToken, unauthorizedHandler: typeof onUnauthorized) {
  getAccessToken = tokenProvider;
  onUnauthorized = unauthorizedHandler;
}

let onAdminSignedOut: (() => void) | null = null;

/**
 * Called by the admin panel. From then on every call goes to the panel's own copy of the staff and
 * owner routes, which use its sign-in cookie, so the panel can show the same windows staff use.
 */
export function enterAdminRoutes(signedOut: () => void) {
  onAdminSignedOut = signedOut;
}

function adminRoute(path: string): string {
  if (path.startsWith('/staff/')) return `/admin${path}`;
  if (/^\/properties\/[^/]+\/notification-preferences$/.test(path)) return `/admin/as-owner${path}`;
  if (path.startsWith('/properties/')) return `/admin/owner${path}`;
  return path;
}

export type Call = RequestInit & { json?: unknown };

export async function send(address: string, init: Call = {}): Promise<Response> {
  const path = onAdminSignedOut ? adminRoute(address) : address;
  const token = getAccessToken ? await getAccessToken() : null;
  const { json, headers, ...rest } = init;
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      ...rest,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
      headers: {
        ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(path.startsWith('/admin/') ? { 'X-Paridhi-Admin': '1' } : {}),
        ...headers
      }
    });
  } catch {
    throw new ApiError(0, 'Could not reach the Paridhi server.');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 401 && token) onUnauthorized?.();
    // The panel answers exactly this to anyone who is not signed in to it, or no longer is.
    if (response.status === 404 && path.startsWith('/admin/') && body?.error === 'Not found') onAdminSignedOut?.();
    throw new ApiError(response.status, body?.error ?? `Request failed (${response.status}).`);
  }
  return response;
}

export async function request<T>(path: string, init: Call = {}): Promise<T> {
  const response = await send(path, init);
  return (response.status === 204 ? null : await response.json()) as T;
}

const post = <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', json: body ?? {} });

const propertyPath = (id: string) => `/properties/${encodeURIComponent(id)}`;
const staffPath = (id: string) => `/staff/properties/${encodeURIComponent(id)}`;

type PropertyResponse = { property: PropertyRecord };
const property = (r: PropertyResponse) => r.property;

export interface NewPlotInput {
  ownerEmail: string;
  owner: { name: string; overseasCity: string; overseasCountry: string; timeZone: string; phone?: string };
  name: string;
  surveyNumber: string;
  plotSizeDisplay?: string;
  marketValuationINR?: number;
  location: {
    village: string;
    mandalTaluk: string;
    district: string;
    state: string;
    cityNear?: string;
    pegs: { lat: number; lng: number }[];
    boundaries: { north: string; east: string; south: string; west: string };
  };
  revenue: {
    portalName: string;
    portalUrl: string;
    surveyNumber: string;
    accountLabel: string;
    accountNumber: string;
    recordedOwner: string;
    recordStatus?: string;
    propertyTaxStatus?: string;
    encumbranceStatus?: string;
  };
  legal: { courts: string };
  inspectorUserId: string | null;
  advocateUserId: string | null;
  firstVisitDue: string;
}

/** The same details as a new plot, except who looks after it, which is set on its own. */
export type PlotEdit = Omit<NewPlotInput, 'inspectorUserId' | 'advocateUserId' | 'firstVisitDue'> & { nextVisitDue: string };

export interface VisitInput {
  boundaryPegsIntact: boolean;
  debrisFound: boolean;
  neighborInquiryConducted: boolean;
  neighborFeedback: string;
  notes: string;
  photoIds: string[];
}

/** What an owner can do with their plots. The demo uses the same calls on the sample plots under /demo. */
export function createOwnerApi(base: '' | '/demo') {
  const path = (id: string) => `${base}${propertyPath(id)}`;
  return {
    demo: base === '/demo',
    listProperties: () => request<{ properties: PropertyRecord[] }>(`${base}/properties`).then((r) => r.properties),
    requestInspection: (id: string, notes: string) => post<PropertyResponse>(`${path(id)}/inspection-requests`, { notes }).then(property),
    checkRegistry: (id: string) => post<PropertyResponse>(`${path(id)}/registry-checks`).then(property),
    requestCaveatRenewal: (id: string) => post<PropertyResponse>(`${path(id)}/caveat-renewals`).then(property),
    getDossier: (id: string) => request<{ dossier: Dossier }>(`${path(id)}/dossier`).then((r) => r.dossier),
    simulateAlert: (id: string) => post<PropertyResponse>(`${path(id)}/simulate-alert`).then(property),
    resetDemo: (id: string) => post<PropertyResponse>(`${path(id)}/reset`).then(property),
    listCameras: (id: string) => request<{ cameras: CameraView[] }>(`${path(id)}/cameras`).then((r) => r.cameras),
    listIncidents: (id: string) => request<{ incidents: EnrichedCameraIncident[] }>(`${path(id)}/incidents`).then((r) => r.incidents),
    respondIncident: (id: string, incidentId: string, response: OwnerIncidentResponse, note?: string) =>
      post<{ incident: EnrichedCameraIncident }>(`${path(id)}/incidents/${encodeURIComponent(incidentId)}/respond`, { response, note }),
    getNotificationPrefs: (id: string) =>
      request<{ preference: NotificationPreference }>(`${path(id)}/notification-preferences`).then((r) => r.preference),
    saveNotificationPrefs: (id: string, pref: Partial<NotificationPreference>) =>
      request<{ preference: NotificationPreference }>(`${path(id)}/notification-preferences`, { method: 'PUT', json: pref }).then((r) => r.preference),
    verifyWhatsApp: (id: string, phone?: string) =>
      post<{ sent: true; expiresInS: number }>(`${path(id)}/notification-preferences/verify-whatsapp`, phone ? { phone } : {}),
    confirmWhatsApp: (id: string, code: string) =>
      post<{ preference: NotificationPreference }>(`${path(id)}/notification-preferences/confirm-whatsapp`, { code }).then((r) => r.preference),
    listVisits: (id: string) =>
      request<{ visits: VisitHistoryEntry[] }>(`${path(id)}/visits`).then((r) => r.visits),
    listRegistryChecks: (id: string) =>
      request<{ checks: RegistryCheckEntry[] }>(`${path(id)}/registry-checks`).then((r) => r.checks),
    listDocuments: (id: string) =>
      request<{ documents: PropertyDocument[] }>(`${path(id)}/documents`).then((r) => r.documents),
    uploadDocument: (id: string, file: File, category: DocumentCategory, title: string) =>
      request<{ document: PropertyDocument }>(
        `${path(id)}/documents?${new URLSearchParams({ category, title })}`,
        { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/pdf' } }
      ).then((r) => r.document),
    downloadDocumentBlob: async (id: string, docId: string) =>
      (await send(`${path(id)}/documents/${encodeURIComponent(docId)}/download`)).blob(),
    deleteDocument: (id: string, docId: string) =>
      request<null>(`${path(id)}/documents/${encodeURIComponent(docId)}`, { method: 'DELETE' }),
    getDigest: (id: string, cadence: 'daily' | 'weekly', ai = false) =>
      request<{ digest: PropertyHealthDigest }>(`${path(id)}/digest?cadence=${cadence}${ai ? '&ai=1' : ''}`).then((r) => r.digest),
    sendDigestEmail: (id: string, cadence: 'daily' | 'weekly') =>
      post<{ queued: boolean; digest: PropertyHealthDigest }>(`${path(id)}/digest/send`, { cadence }),
    subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
      post<{ subscribed: true }>('/push/subscriptions', sub),
    unsubscribePush: (endpoint: string) =>
      request<null>('/push/subscriptions', { method: 'DELETE', json: { endpoint } }),
    listMembers: (id: string) =>
      request<{ members: PropertyMember[] }>(`${path(id)}/members`).then((r) => r.members),
    addMember: (id: string, email: string, role: PropertyMemberRole) =>
      post<{ member: PropertyMember }>(`${path(id)}/members`, { email, role }).then((r) => r.member),
    removeMember: (id: string, userId: string) =>
      request<null>(`${path(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
    listShares: (id: string) =>
      request<{ shares: DossierShareLink[] }>(`${path(id)}/shares`).then((r) => r.shares),
    createShare: (id: string, label: string, expiresInDays: number) =>
      post<{ share: DossierShareLink; shareUrl: string; token: string }>(`${path(id)}/shares`, { label, expiresInDays }),
    revokeShare: (id: string, shareId: string) =>
      request<null>(`${path(id)}/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' })
  };
}

export type OwnerApi = ReturnType<typeof createOwnerApi>;

export const api = {
  health: () => request<HealthResponse>('/health'),
  site: () => request<{ site: SiteContent; contact: ContactInfo }>('/site'),
  getVapidPublicKey: () => request<{ configured: boolean; publicKey: string | null }>('/push/vapid-public-key'),
  getPublicShare: (token: string) =>
    request<{
      share: { label: string; expiresAt: string; viewCount: number };
      summary: { propertyName: string; surveyNumber: string; village: string; district: string; state: string };
      dossier: Dossier;
    }>(`/shares/${encodeURIComponent(token)}`),
  me: () => request<{ viewer: Viewer }>('/me').then((r) => r.viewer),

  /** The public "book a free plot check" form. `website` is a hidden field people leave empty. */
  sendPlotRequest: (input: PlotRequestInput & { website: string }) => post<{ received: true }>('/plot-requests', input),
  myPlotRequests: () => request<{ requests: PlotRequest[] }>('/me/plot-requests').then((r) => r.requests),
  addMyPlotRequest: (input: PlotRequestInput) =>
    post<{ request: PlotRequest }>('/me/plot-requests', input).then((r) => r.request),

  photoBlob: async (propertyId: string, photoId: string) =>
    (await send(`${propertyPath(propertyId)}/photos/${encodeURIComponent(photoId)}`)).blob(),

  staff: {
    plotRequests: () => request<{ requests: PlotRequest[] }>('/staff/plot-requests').then((r) => r.requests),
    updatePlotRequest: (id: string, patch: Partial<Pick<PlotRequest, 'status' | 'opsNote' | 'convertedPropertyId'>>) =>
      request<{ request: PlotRequest }>(`/staff/plot-requests/${encodeURIComponent(id)}`, { method: 'PATCH', json: patch }).then((r) => r.request),
    checkInAuthorizedWindow: (propertyId: string, input: { reason: string; durationMinutes?: number; lat?: number; lng?: number }) =>
      post<{ window: { id: string; endsAt: string } }>(`${staffPath(propertyId)}/authorized-windows`, input),
    list: () => request<{ properties: StaffProperty[]; staff: StaffMember[] }>('/staff/properties'),
    createPlot: (input: NewPlotInput) => post<PropertyResponse>('/staff/properties', input).then(property),
    assign: (id: string, inspectorUserId: string | null, advocateUserId: string | null) =>
      post<PropertyResponse>(`${staffPath(id)}/assignments`, { inspectorUserId, advocateUserId }).then(property),
    uploadPhoto: (id: string, image: Blob, meta: { pegId: string; lat: number; lng: number; capturedAt: string }) =>
      request<{ photo: UploadedPhoto }>(
        `${staffPath(id)}/photos?${new URLSearchParams({
          pegId: meta.pegId,
          lat: String(meta.lat),
          lng: String(meta.lng),
          capturedAt: meta.capturedAt
        })}`,
        { method: 'POST', body: image, headers: { 'Content-Type': image.type } }
      ).then((r) => r.photo),
    recordVisit: (id: string, visit: VisitInput) =>
      post<{ property: PropertyRecord; evidence: EvidenceRecord }>(`${staffPath(id)}/inspection-visits`, visit),
    recordCheck: (id: string, note: string, extra?: { ecValidUntil?: string; proofDocumentId?: string | null }) =>
      post<PropertyResponse>(`${staffPath(id)}/registry-checks`, { note, ...(extra ?? {}) }).then(property),
    flagMutation: (id: string, flag: { reference: string; filedOn: string; description: string }) =>
      post<PropertyResponse>(`${staffPath(id)}/flagged-mutations`, flag).then(property),
    resolveMutation: (id: string, mutationId: string, outcome: string) =>
      post<PropertyResponse>(`${staffPath(id)}/flagged-mutations/${encodeURIComponent(mutationId)}/resolve`, { outcome }).then(property),
    confirmCaveat: (id: string, court: string, lodgedOn: string) =>
      post<PropertyResponse>(`${staffPath(id)}/caveats`, { court, lodgedOn }).then(property),
    team: () => request<{ staff: StaffMember[] }>('/staff/team').then((r) => r.staff),
    addStaff: (member: { email: string; role: StaffRole; displayName: string; staffCode: string }) =>
      post<{ member: StaffMember }>('/staff/team', member).then((r) => r.member),
    removeStaff: (userId: string) => request<null>(`/staff/team/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
    listCameras: () =>
      request<{ cameras: { camera: CameraRecord; credentials: CameraCredentialMeta[]; zones: CameraZone[]; latestFrameUrl: string | null; baselineUrl: string | null }[] }>('/staff/cameras').then((r) => r.cameras),
    createCamera: (propertyId: string, input: { id?: string; vendorAdapter: CameraVendorAdapter; deviceModel: string; carrier?: string; samplingProfile: SamplingProfile; dailyVlmBudget?: number; hourlyVlmLimit?: number }) =>
      post<{ camera: CameraRecord; credential: CameraCredentialMeta; oneTimeToken: string }>(`${staffPath(propertyId)}/cameras`, input),
    updateCamera: (cameraId: string, patch: Partial<Pick<CameraRecord, 'status' | 'samplingProfile' | 'dailyVlmBudget' | 'hourlyVlmLimit' | 'offlineThresholdS'>>) =>
      request<{ camera: CameraRecord }>(`/staff/cameras/${encodeURIComponent(cameraId)}`, { method: 'PATCH', json: patch }).then((r) => r.camera),
    rotateCameraToken: (cameraId: string) =>
      post<{ credential: CameraCredentialMeta; oneTimeToken: string }>(`/staff/cameras/${encodeURIComponent(cameraId)}/credentials/rotate`),
    revokeCameraToken: (cameraId: string, credId: string) =>
      request<null>(`/staff/cameras/${encodeURIComponent(cameraId)}/credentials/${encodeURIComponent(credId)}`, { method: 'DELETE' }),
    saveCameraZones: (cameraId: string, zones: { name: string; zoneType: ZoneType; polygon: NormalizedPoint[]; minAreaPct: number; ssimDeltaThreshold: number }[]) =>
      request<{ zones: CameraZone[] }>(`/staff/cameras/${encodeURIComponent(cameraId)}/zones`, { method: 'PUT', json: { zones } }).then((r) => r.zones),
    promoteBaseline: (cameraId: string, frameId: string, lightingRegime: LightingRegime) =>
      post<{ baseline: { id: string } }>(`/staff/cameras/${encodeURIComponent(cameraId)}/baselines`, { frameId, lightingRegime }),
    triageQueue: (statuses?: IncidentStatus[]) =>
      request<{ incidents: EnrichedCameraIncident[] }>(
        `/staff/incidents/queue${statuses?.length ? `?status=${encodeURIComponent(statuses.join(','))}` : ''}`
      ).then((r) => r.incidents),
    reviewIncident: (incidentId: string, input: { verdict: ReviewVerdict; falsePositiveReason?: FalsePositiveReason; dispatchInspector?: boolean }) =>
      post<{ incident: EnrichedCameraIncident; evidenceRecordId: string | null }>(`/staff/incidents/${encodeURIComponent(incidentId)}/review`, input),
    resolveIncident: (incidentId: string, resolutionNote: string) =>
      post<{ incident: EnrichedCameraIncident }>(`/staff/incidents/${encodeURIComponent(incidentId)}/resolve`, { resolutionNote }),
    screeningHealth: () => request<{ health: ScreeningHealthSummary }>('/staff/ops/screening-health').then((r) => r.health),
    retryDlq: (kind: 'screening' | 'outbox', jobId: number) =>
      post<{ queued: true }>(`/staff/ops/dlq/${kind}/${jobId}/retry`)
  }
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}
