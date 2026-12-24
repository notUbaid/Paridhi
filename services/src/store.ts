import crypto from 'node:crypto';
import type {
  ActivityEvent,
  DocumentCategory,
  DossierShareLink,
  EvidenceRecord,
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
  VisitHistoryEntry
} from '../../shared/types.js';
import type { Database, Queryable } from './db.js';

export const MAX_ACTIVITY = 50;

/**
 * Which plots a request may touch: all of them (ops staff, devices, the demo), an owner's,
 * or those assigned to one inspector or advocate.
 */
export type Scope =
  | { kind: 'all' }
  | { kind: 'owner'; userId: string }
  | { kind: 'inspector'; userId: string }
  | { kind: 'advocate'; userId: string };

export const ALL: Scope = { kind: 'all' };

export interface Assignments {
  inspectorUserId: string | null;
  advocateUserId: string | null;
}

export interface StoredPhoto extends UploadedPhoto {
  propertyId: string;
  visitId: string | null;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string | null;
  uploadedAt: string;
}

export interface UpdateContext {
  /** Store a signed evidence record in the same transaction as the property change. */
  addEvidence(record: EvidenceRecord): void;
  /** Photos uploaded for this property that are not yet attached to a visit. */
  loadUnattachedPhotos(photoIds: string[]): Promise<StoredPhoto[]>;
  attachPhotos(photoIds: string[], visitId: string): void;
  setAssignments(assignments: Assignments): void;
  /** Hands the plot to another account. */
  setOwner(userId: string): void;
}

export class UnknownUserError extends Error {}

/** A plot request as it is saved: from the public website (no account) or a signed-in owner. */
export interface NewPlotRequest extends PlotRequestInput {
  source: PlotRequest['source'];
  userId: string | null;
}

export interface Store {
  readonly kind: 'memory' | 'postgres';
  listProperties(scope: Scope): Promise<PropertyRecord[]>;
  getProperty(id: string, scope: Scope): Promise<PropertyRecord | undefined>;
  /**
   * Loads a property, lets `change` modify it (including prepending to `activity`), and saves
   * the result atomically. If `change` throws, nothing is saved. Returns undefined if the
   * property does not exist or is outside the scope.
   */
  updateProperty<T>(
    id: string,
    scope: Scope,
    change: (property: PropertyRecord, ctx: UpdateContext) => T | Promise<T>
  ): Promise<{ property: PropertyRecord; result: T } | undefined>;
  listEvidence(propertyId: string): Promise<EvidenceRecord[]>;

  listStaffProperties(scope: Scope): Promise<StaffProperty[]>;
  /** Adds a plot for an owner. Fails if the id is taken. */
  createProperty(ownerUserId: string, property: PropertyRecord, assignments: Assignments): Promise<void>;
  findUserIdByEmail(email: string): Promise<string | undefined>;

  getStaffMember(userId: string): Promise<StaffMember | undefined>;
  listStaff(): Promise<StaffMember[]>;
  /** Gives an existing account a staff role. Throws UnknownUserError if no account has that email. */
  upsertStaff(member: Omit<StaffMember, 'userId'>): Promise<StaffMember>;
  removeStaff(userId: string): Promise<boolean>;

  addPhoto(photo: StoredPhoto, data: Buffer): Promise<void>;
  getPhoto(propertyId: string, photoId: string): Promise<{ meta: StoredPhoto; data: Buffer } | undefined>;

  addDocument(doc: PropertyDocument): Promise<void>;
  listDocuments(propertyId: string): Promise<PropertyDocument[]>;
  getDocument(propertyId: string, docId: string): Promise<PropertyDocument | undefined>;
  deleteDocument(propertyId: string, docId: string): Promise<boolean>;

  addVisitHistory(entry: VisitHistoryEntry): Promise<void>;
  listVisitHistory(propertyId: string, limit?: number): Promise<VisitHistoryEntry[]>;

  addRegistryCheckHistory(entry: RegistryCheckEntry): Promise<void>;
  listRegistryCheckHistory(propertyId: string, limit?: number): Promise<RegistryCheckEntry[]>;

  // Co-owner / family delegates & expiring dossier share links (Track F9).
  isPrimaryOwner(propertyId: string, userId: string): Promise<boolean>;
  addPropertyMember(member: { propertyId: string; userId: string; email: string; role: PropertyMemberRole; addedBy: string | null }): Promise<PropertyMember>;
  listPropertyMembers(propertyId: string): Promise<PropertyMember[]>;
  removePropertyMember(propertyId: string, userId: string): Promise<boolean>;
  createShareLink(link: { id: string; propertyId: string; tokenHash: string; label: string; createdBy: string | null; expiresAt: string }): Promise<DossierShareLink>;
  listShareLinks(propertyId: string): Promise<DossierShareLink[]>;
  revokeShareLink(propertyId: string, shareId: string, revokedAt: string): Promise<boolean>;
  consumeShareLink(tokenHash: string, nowIso: string): Promise<DossierShareLink | undefined>;

  addPlotRequest(request: NewPlotRequest): Promise<PlotRequest>;
  /** Every request, newest first (ops). */
  listPlotRequests(): Promise<PlotRequest[]>;
  /** The requests a signed-in owner has made, newest first. */
  listPlotRequestsForUser(userId: string): Promise<PlotRequest[]>;
  /** Updates ops workflow status/note/converted plot link on a plot request. */
  updatePlotRequest(
    id: string,
    patch: Partial<Pick<PlotRequest, 'status' | 'opsNote' | 'convertedPropertyId'>>
  ): Promise<PlotRequest | undefined>;
  deletePlotRequest(id: string): Promise<boolean>;

  // Admin panel.
  getOwnerId(propertyId: string): Promise<string | undefined>;
  /** Puts a plot away, or (null) brings it back. While away, every other method treats it as missing. */
  setArchived(id: string, archivedAt: string | null): Promise<boolean>;
  listArchivedProperties(): Promise<StaffProperty[]>;
  /** Deletes an archived plot for good. Refused once it has signed evidence, photos or cameras. */
  deleteArchivedProperty(id: string): Promise<'deleted' | 'missing' | 'has-records'>;

  /** Demo only: restore a property from sample data. */
  reset?(id: string): Promise<PropertyRecord | undefined>;
}

/** The owner of every sample plot in the demo. */
export const DEMO_OWNER_ID = 'demo-owner';

/* ---------------------------------------------------------------------------------------- */

interface MemorySeed {
  properties: () => PropertyRecord[];
  staff: StaffMember[];
  assignments: Record<string, Assignments>;
}

/**
 * Storage in memory, for the public demo and for tests. It resets on restart and is not shared
 * between serverless instances. Seeded plots belong to DEMO_OWNER_ID.
 */
export class MemoryStore implements Store {
  readonly kind = 'memory';
  private properties = new Map<string, PropertyRecord>();
  private owners = new Map<string, string>();
  private assignments = new Map<string, Assignments>();
  private archived = new Set<string>();
  private plotRequests: (PlotRequest & { userId: string | null })[] = [];
  private evidence = new Map<string, EvidenceRecord[]>();
  private photos = new Map<string, { meta: StoredPhoto; data: Buffer }>();
  private documents = new Map<string, PropertyDocument[]>();
  private visitHistory = new Map<string, VisitHistoryEntry[]>();
  private registryHistory = new Map<string, RegistryCheckEntry[]>();
  private members = new Map<string, PropertyMember[]>();
  private shareLinks = new Map<string, (DossierShareLink & { tokenHash: string })[]>();
  private staff: StaffMember[];
  private readonly seed: MemorySeed;

  constructor(seed: MemorySeed) {
    this.seed = seed;
    this.staff = [...seed.staff];
    for (const property of seed.properties()) {
      this.properties.set(property.id, property);
      this.owners.set(property.id, DEMO_OWNER_ID);
      this.assignments.set(property.id, seed.assignments[property.id] ?? { inspectorUserId: null, advocateUserId: null });
    }
  }

  private inScope(id: string, scope: Scope): boolean {
    if (!this.properties.has(id) || this.archived.has(id)) return false;
    const assigned = this.assignments.get(id);
    switch (scope.kind) {
      case 'all':
        return true;
      case 'owner':
        return (
          this.owners.get(id) === scope.userId ||
          (this.members.get(id) ?? []).some((m) => m.userId === scope.userId)
        );
      case 'inspector':
        return assigned?.inspectorUserId === scope.userId;
      case 'advocate':
        return assigned?.advocateUserId === scope.userId;
    }
  }

  async listProperties(scope: Scope): Promise<PropertyRecord[]> {
    return [...this.properties.values()].filter((p) => this.inScope(p.id, scope));
  }

  async getProperty(id: string, scope: Scope): Promise<PropertyRecord | undefined> {
    return this.inScope(id, scope) ? this.properties.get(id) : undefined;
  }

  async updateProperty<T>(
    id: string,
    scope: Scope,
    change: (property: PropertyRecord, ctx: UpdateContext) => T | Promise<T>
  ) {
    if (!this.inScope(id, scope)) return undefined;
    // Work on copies so a failed change leaves everything untouched.
    const draft = structuredClone(this.properties.get(id)!);
    const pendingEvidence: EvidenceRecord[] = [];
    const pendingAttachments: { ids: string[]; visitId: string }[] = [];
    let pendingAssignments: Assignments | null = null;
    let pendingOwner: string | null = null;

    const result = await change(draft, {
      addEvidence: (record) => pendingEvidence.push(record),
      loadUnattachedPhotos: async (photoIds) =>
        photoIds
          .map((photoId) => this.photos.get(photoId)?.meta)
          .filter((meta): meta is StoredPhoto => !!meta && meta.propertyId === id && meta.visitId === null),
      attachPhotos: (ids, visitId) => pendingAttachments.push({ ids, visitId }),
      setAssignments: (next) => {
        pendingAssignments = next;
      },
      setOwner: (userId) => {
        pendingOwner = userId;
      }
    });

    draft.activity = draft.activity.slice(0, MAX_ACTIVITY);
    this.properties.set(id, draft);
    for (const record of pendingEvidence) {
      this.evidence.set(id, [...(this.evidence.get(id) ?? []), record]);
    }
    for (const { ids, visitId } of pendingAttachments) {
      for (const photoId of ids) {
        const photo = this.photos.get(photoId);
        if (photo) photo.meta = { ...photo.meta, visitId };
      }
    }
    if (pendingAssignments) this.assignments.set(id, pendingAssignments);
    if (pendingOwner) this.owners.set(id, pendingOwner);
    return { property: draft, result };
  }

  async listEvidence(propertyId: string): Promise<EvidenceRecord[]> {
    return this.evidence.get(propertyId) ?? [];
  }

  async listStaffProperties(scope: Scope): Promise<StaffProperty[]> {
    return (await this.listProperties(scope)).map((property) => this.staffView(property));
  }

  private staffView(property: PropertyRecord): StaffProperty {
    return {
      property,
      ownerEmail: property.owner.email,
      ...(this.assignments.get(property.id) ?? { inspectorUserId: null, advocateUserId: null })
    };
  }

  async createProperty(ownerUserId: string, property: PropertyRecord, assignments: Assignments): Promise<void> {
    if (this.properties.has(property.id)) throw new Error(`Property ${property.id} already exists`);
    this.properties.set(property.id, property);
    this.owners.set(property.id, ownerUserId);
    this.assignments.set(property.id, assignments);
  }

  async findUserIdByEmail(email: string): Promise<string | undefined> {
    // There are no accounts in memory; any email stands for an owner.
    return `owner:${email.toLowerCase()}`;
  }

  async getStaffMember(userId: string): Promise<StaffMember | undefined> {
    return this.staff.find((s) => s.userId === userId);
  }

  async listStaff(): Promise<StaffMember[]> {
    return [...this.staff];
  }

  async upsertStaff(member: Omit<StaffMember, 'userId'>): Promise<StaffMember> {
    const existing = this.staff.find((s) => s.email.toLowerCase() === member.email.toLowerCase());
    const saved: StaffMember = { ...member, userId: existing?.userId ?? `staff:${member.email.toLowerCase()}` };
    this.staff = [...this.staff.filter((s) => s !== existing), saved];
    return { ...saved };
  }

  async removeStaff(userId: string): Promise<boolean> {
    const before = this.staff.length;
    this.staff = this.staff.filter((s) => s.userId !== userId);
    for (const [id, assigned] of this.assignments) {
      this.assignments.set(id, {
        inspectorUserId: assigned.inspectorUserId === userId ? null : assigned.inspectorUserId,
        advocateUserId: assigned.advocateUserId === userId ? null : assigned.advocateUserId
      });
    }
    return this.staff.length < before;
  }

  async addPhoto(photo: StoredPhoto, data: Buffer): Promise<void> {
    this.photos.set(photo.photoId, { meta: photo, data });
  }

  async getPhoto(propertyId: string, photoId: string) {
    const photo = this.photos.get(photoId);
    return photo && photo.meta.propertyId === propertyId ? photo : undefined;
  }

  async addDocument(doc: PropertyDocument): Promise<void> {
    const list = this.documents.get(doc.propertyId) ?? [];
    this.documents.set(doc.propertyId, [doc, ...list]);
  }

  async listDocuments(propertyId: string): Promise<PropertyDocument[]> {
    return (this.documents.get(propertyId) ?? []).map((d) => ({ ...d }));
  }

  async getDocument(propertyId: string, docId: string): Promise<PropertyDocument | undefined> {
    const found = (this.documents.get(propertyId) ?? []).find((d) => d.id === docId);
    return found ? { ...found } : undefined;
  }

  async deleteDocument(propertyId: string, docId: string): Promise<boolean> {
    const list = this.documents.get(propertyId) ?? [];
    const next = list.filter((d) => d.id !== docId);
    if (next.length === list.length) return false;
    this.documents.set(propertyId, next);
    return true;
  }

  async addVisitHistory(entry: VisitHistoryEntry): Promise<void> {
    const list = this.visitHistory.get(entry.propertyId) ?? [];
    this.visitHistory.set(entry.propertyId, [structuredClone(entry), ...list]);
  }

  async listVisitHistory(propertyId: string, limit = 50): Promise<VisitHistoryEntry[]> {
    return (this.visitHistory.get(propertyId) ?? []).slice(0, limit).map((v) => structuredClone(v));
  }

  async addRegistryCheckHistory(entry: RegistryCheckEntry): Promise<void> {
    const list = this.registryHistory.get(entry.propertyId) ?? [];
    this.registryHistory.set(entry.propertyId, [{ ...entry }, ...list]);
  }

  async listRegistryCheckHistory(propertyId: string, limit = 50): Promise<RegistryCheckEntry[]> {
    return (this.registryHistory.get(propertyId) ?? []).slice(0, limit).map((r) => ({ ...r }));
  }

  async isPrimaryOwner(propertyId: string, userId: string): Promise<boolean> {
    return this.owners.get(propertyId) === userId;
  }

  async addPropertyMember(member: { propertyId: string; userId: string; email: string; role: PropertyMemberRole; addedBy: string | null }): Promise<PropertyMember> {
    const list = this.members.get(member.propertyId) ?? [];
    const saved: PropertyMember = { ...member, email: member.email.toLowerCase(), createdAt: new Date().toISOString() };
    const next = [...list.filter((m) => m.userId !== member.userId), saved];
    this.members.set(member.propertyId, next);
    return { ...saved };
  }

  async listPropertyMembers(propertyId: string): Promise<PropertyMember[]> {
    return (this.members.get(propertyId) ?? []).map((m) => ({ ...m }));
  }

  async removePropertyMember(propertyId: string, userId: string): Promise<boolean> {
    const list = this.members.get(propertyId) ?? [];
    const next = list.filter((m) => m.userId !== userId);
    if (next.length === list.length) return false;
    this.members.set(propertyId, next);
    return true;
  }

  async createShareLink(link: { id: string; propertyId: string; tokenHash: string; label: string; createdBy: string | null; expiresAt: string }): Promise<DossierShareLink> {
    const saved = {
      id: link.id,
      propertyId: link.propertyId,
      tokenHash: link.tokenHash,
      label: link.label,
      createdBy: link.createdBy,
      expiresAt: link.expiresAt,
      revokedAt: null,
      viewCount: 0,
      lastViewedAt: null,
      createdAt: new Date().toISOString()
    };
    const list = this.shareLinks.get(link.propertyId) ?? [];
    this.shareLinks.set(link.propertyId, [saved, ...list]);
    const { tokenHash: _omit, ...pub } = saved;
    void _omit;
    return pub;
  }

  async listShareLinks(propertyId: string): Promise<DossierShareLink[]> {
    return (this.shareLinks.get(propertyId) ?? []).map(({ tokenHash: _omit, ...pub }) => {
      void _omit;
      return { ...pub };
    });
  }

  async revokeShareLink(propertyId: string, shareId: string, revokedAt: string): Promise<boolean> {
    const list = this.shareLinks.get(propertyId) ?? [];
    const found = list.find((s) => s.id === shareId);
    if (!found || found.revokedAt) return false;
    found.revokedAt = revokedAt;
    return true;
  }

  async consumeShareLink(tokenHash: string, nowIso: string): Promise<DossierShareLink | undefined> {
    const nowMs = Date.parse(nowIso);
    for (const list of this.shareLinks.values()) {
      const found = list.find((s) => s.tokenHash === tokenHash);
      if (!found) continue;
      if (found.revokedAt || Date.parse(found.expiresAt) <= nowMs) return undefined;
      found.viewCount += 1;
      found.lastViewedAt = nowIso;
      const { tokenHash: _omit, ...pub } = found;
      void _omit;
      return { ...pub };
    }
    return undefined;
  }

  async addPlotRequest(request: NewPlotRequest): Promise<PlotRequest> {
    const { userId, ...input } = request;
    const saved: PlotRequest = { ...input, id: crypto.randomUUID(), createdAt: new Date().toISOString(), status: 'new' };
    this.plotRequests.unshift({ ...saved, userId });
    return saved;
  }

  async listPlotRequests(): Promise<PlotRequest[]> {
    return this.plotRequests.map(({ userId: _userId, ...request }) => request);
  }

  async listPlotRequestsForUser(userId: string): Promise<PlotRequest[]> {
    return this.plotRequests.filter((r) => r.userId === userId).map(({ userId: _userId, ...request }) => request);
  }

  async updatePlotRequest(
    id: string,
    patch: Partial<Pick<PlotRequest, 'status' | 'opsNote' | 'convertedPropertyId'>>
  ): Promise<PlotRequest | undefined> {
    const found = this.plotRequests.find((r) => r.id === id);
    if (!found) return undefined;
    if (patch.status !== undefined) found.status = patch.status;
    if (patch.opsNote !== undefined) found.opsNote = patch.opsNote;
    if (patch.convertedPropertyId !== undefined) found.convertedPropertyId = patch.convertedPropertyId;
    found.updatedAt = new Date().toISOString();
    const { userId: _userId, ...rest } = found;
    return rest;
  }

  async deletePlotRequest(id: string): Promise<boolean> {
    const before = this.plotRequests.length;
    this.plotRequests = this.plotRequests.filter((r) => r.id !== id);
    return this.plotRequests.length < before;
  }

  async getOwnerId(propertyId: string): Promise<string | undefined> {
    return this.owners.get(propertyId);
  }

  async setArchived(id: string, archivedAt: string | null): Promise<boolean> {
    if (!this.properties.has(id) || this.archived.has(id) === (archivedAt !== null)) return false;
    if (archivedAt) this.archived.add(id);
    else this.archived.delete(id);
    return true;
  }

  async listArchivedProperties(): Promise<StaffProperty[]> {
    return [...this.archived].map((id) => this.staffView(this.properties.get(id)!));
  }

  async deleteArchivedProperty(id: string): Promise<'deleted' | 'missing' | 'has-records'> {
    if (!this.archived.has(id)) return 'missing';
    const hasPhotos = [...this.photos.values()].some((photo) => photo.meta.propertyId === id);
    if (hasPhotos || (this.evidence.get(id) ?? []).length > 0) return 'has-records';
    this.archived.delete(id);
    this.properties.delete(id);
    this.owners.delete(id);
    this.assignments.delete(id);
    this.documents.delete(id);
    this.members.delete(id);
    this.shareLinks.delete(id);
    return 'deleted';
  }

  async reset(id: string): Promise<PropertyRecord | undefined> {
    const fresh = this.seed.properties().find((p) => p.id === id);
    if (!fresh || !this.properties.has(id)) return undefined;
    this.properties.set(id, fresh);
    this.assignments.set(id, this.seed.assignments[id] ?? { inspectorUserId: null, advocateUserId: null });
    this.evidence.delete(id);
    return fresh;
  }
}

/* ---------------------------------------------------------------------------------------- */

interface PropertyRow {
  id: string;
  record: Omit<PropertyRecord, 'id' | 'activity'>;
}

interface StaffPropertyRow extends PropertyRow {
  owner_email: string | null;
  inspector_user_id: string | null;
  advocate_user_id: string | null;
}

interface ActivityRow {
  id: string;
  property_id: string;
  at: Date | string;
  category: ActivityEvent['category'];
  severity: ActivityEvent['severity'];
  title: string;
  description: string;
}

interface EvidenceRow {
  id: string;
  property_id: string;
  kind: EvidenceRecord['kind'];
  received_at: Date | string;
  payload: string;
  sha256: string;
  signature: string;
  key_id: string;
  algorithm: 'Ed25519';
}

interface StaffRow {
  user_id: string;
  email: string;
  role: StaffRole;
  display_name: string;
  staff_code: string;
}

interface PhotoRow {
  id: string;
  property_id: string;
  visit_id: string | null;
  peg_id: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  captured_at: Date | string;
  lat: number;
  lng: number;
  uploaded_by: string | null;
  uploaded_at: Date | string;
  bytes?: Uint8Array;
}

const iso = (value: Date | string) => new Date(value).toISOString();

function documentOf(property: PropertyRecord): string {
  const { id: _id, activity: _activity, ...record } = property;
  return JSON.stringify(record);
}

/** SQL condition (on alias `p`) limiting rows to a scope, using parameter `$index`. */
/** Archived plots are outside every scope. */
function scopeFilter(scope: Scope, index: number): { sql: string; params: unknown[] } {
  switch (scope.kind) {
    case 'all':
      return { sql: 'p.archived_at is null', params: [] };
    case 'owner':
      return {
        sql: `p.archived_at is null and (p.owner_id = $${index}::uuid or exists (select 1 from public.property_members pm where pm.property_id = p.id and pm.user_id = $${index}::uuid))`,
        params: [scope.userId]
      };
    case 'inspector':
      return { sql: `p.archived_at is null and p.inspector_user_id = $${index}::uuid`, params: [scope.userId] };
    case 'advocate':
      return { sql: `p.archived_at is null and p.advocate_user_id = $${index}::uuid`, params: [scope.userId] };
  }
}

const toStaff = (row: StaffRow): StaffMember => ({
  userId: row.user_id,
  email: row.email,
  role: row.role,
  displayName: row.display_name,
  staffCode: row.staff_code
});

const toPhoto = (row: PhotoRow): StoredPhoto => ({
  photoId: row.id,
  propertyId: row.property_id,
  visitId: row.visit_id,
  pegId: row.peg_id,
  contentType: row.content_type,
  sizeBytes: row.size_bytes,
  sha256: row.sha256,
  capturedAt: iso(row.captured_at),
  position: { lat: row.lat, lng: row.lng },
  uploadedBy: row.uploaded_by,
  uploadedAt: iso(row.uploaded_at)
});

const ACTIVITY_INSERT = `insert into public.activity_events (id, property_id, at, category, severity, title, description)
  values ($1, $2, $3, $4, $5, $6, $7)`;

interface PlotRequestRow {
  id: string;
  created_at: Date | string;
  source: PlotRequest['source'];
  status: PlotRequest['status'];
  name: string;
  email: string;
  phone: string | null;
  country: string | null;
  state: string;
  district: string;
  village: string | null;
  survey_number: string | null;
  notes: string | null;
  ops_note?: string | null;
  converted_property_id?: string | null;
  updated_at?: Date | string;
}

const PLOT_REQUEST_COLUMNS = `id, created_at, source, status, name, email, phone, country, state, district, village, survey_number, notes, ops_note, converted_property_id, updated_at`;

const toPlotRequest = (row: PlotRequestRow): PlotRequest => ({
  id: row.id,
  createdAt: iso(row.created_at),
  source: row.source,
  status: row.status,
  name: row.name,
  email: row.email,
  phone: row.phone,
  country: row.country,
  state: row.state,
  district: row.district,
  village: row.village,
  surveyNumber: row.survey_number,
  notes: row.notes,
  opsNote: row.ops_note ?? null,
  convertedPropertyId: row.converted_property_id ?? null,
  ...(row.updated_at ? { updatedAt: iso(row.updated_at) } : {})
});

const PHOTO_COLUMNS = `id, property_id, visit_id, peg_id, content_type, size_bytes, sha256, captured_at, lat, lng, uploaded_by, uploaded_at`;

/** Postgres storage (schema in supabase/migrations). Every query is limited to the caller's scope. */
export class PostgresStore implements Store {
  readonly kind = 'postgres';
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async listProperties(scope: Scope): Promise<PropertyRecord[]> {
    return (await this.listStaffProperties(scope)).map((row) => row.property);
  }

  async getProperty(id: string, scope: Scope): Promise<PropertyRecord | undefined> {
    const filter = scopeFilter(scope, 2);
    const { rows } = await this.db.query<PropertyRow>(
      `select p.id, p.record from public.properties p where p.id = $1 and ${filter.sql}`,
      [id, ...filter.params]
    );
    if (rows.length === 0) return undefined;
    const activity = await this.loadActivity(this.db, [id]);
    return { ...rows[0].record, id, activity: activity.get(id) ?? [] };
  }

  async updateProperty<T>(
    id: string,
    scope: Scope,
    change: (property: PropertyRecord, ctx: UpdateContext) => T | Promise<T>
  ) {
    return this.db.transaction(async (tx) => {
      const filter = scopeFilter(scope, 2);
      const { rows } = await tx.query<PropertyRow>(
        `select p.id, p.record from public.properties p where p.id = $1 and ${filter.sql} for update`,
        [id, ...filter.params]
      );
      if (rows.length === 0) return undefined;

      const activity = (await this.loadActivity(tx, [id])).get(id) ?? [];
      const knownIds = new Set(activity.map((a) => a.id));
      const property: PropertyRecord = { ...rows[0].record, id, activity };
      const pendingEvidence: EvidenceRecord[] = [];
      const pendingAttachments: { ids: string[]; visitId: string }[] = [];
      let pendingAssignments: Assignments | null = null;
      let pendingOwner: string | null = null;

      const result = await change(property, {
        addEvidence: (record) => pendingEvidence.push(record),
        loadUnattachedPhotos: async (photoIds) => {
          if (photoIds.length === 0) return [];
          const { rows: photoRows } = await tx.query<PhotoRow>(
            `select ${PHOTO_COLUMNS} from public.photos
              where property_id = $1 and visit_id is null and id = any($2::text[])
              for update`,
            [id, photoIds]
          );
          return photoRows.map(toPhoto);
        },
        attachPhotos: (ids, visitId) => pendingAttachments.push({ ids, visitId }),
        setAssignments: (next) => {
          pendingAssignments = next;
        },
        setOwner: (userId) => {
          pendingOwner = userId;
        }
      });

      await tx.query(`update public.properties set record = $2::jsonb, updated_at = now() where id = $1`, [
        id,
        documentOf(property)
      ]);
      for (const event of property.activity.filter((a) => !knownIds.has(a.id))) {
        await tx.query(ACTIVITY_INSERT, [event.id, id, event.at, event.category, event.severity, event.title, event.description]);
      }
      for (const record of pendingEvidence) {
        await tx.query(
          `insert into public.evidence_records
             (id, property_id, kind, received_at, payload, sha256, signature, key_id, algorithm)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [record.id, id, record.kind, record.receivedAt, record.payload, record.sha256, record.signature, record.keyId, record.algorithm]
        );
      }
      for (const { ids, visitId } of pendingAttachments) {
        await tx.query(
          `update public.photos set visit_id = $3 where property_id = $1 and visit_id is null and id = any($2::text[])`,
          [id, ids, visitId]
        );
      }
      if (pendingAssignments) {
        const { inspectorUserId, advocateUserId } = pendingAssignments as Assignments;
        await tx.query(
          `update public.properties set inspector_user_id = $2::uuid, advocate_user_id = $3::uuid where id = $1`,
          [id, inspectorUserId, advocateUserId]
        );
      }
      if (pendingOwner) await tx.query(`update public.properties set owner_id = $2::uuid where id = $1`, [id, pendingOwner]);

      property.activity = property.activity.slice(0, MAX_ACTIVITY);
      return { property, result };
    });
  }

  async listEvidence(propertyId: string): Promise<EvidenceRecord[]> {
    const { rows } = await this.db.query<EvidenceRow>(
      `select * from public.evidence_records where property_id = $1 order by received_at, id`,
      [propertyId]
    );
    return rows.map((row) => ({
      id: row.id,
      propertyId: row.property_id,
      kind: row.kind,
      receivedAt: iso(row.received_at),
      payload: row.payload,
      sha256: row.sha256,
      signature: row.signature,
      keyId: row.key_id,
      algorithm: row.algorithm
    }));
  }

  async listStaffProperties(scope: Scope): Promise<StaffProperty[]> {
    return this.staffProperties(scopeFilter(scope, 1));
  }

  private async staffProperties(filter: { sql: string; params: unknown[] }): Promise<StaffProperty[]> {
    const { rows } = await this.db.query<StaffPropertyRow>(
      `select p.id, p.record, p.inspector_user_id, p.advocate_user_id, u.email as owner_email
         from public.properties p
         left join auth.users u on u.id = p.owner_id
        where ${filter.sql}
        order by p.created_at, p.id`,
      filter.params
    );
    const activity = await this.loadActivity(this.db, rows.map((r) => r.id));
    return rows.map((row) => ({
      property: { ...row.record, id: row.id, activity: activity.get(row.id) ?? [] },
      ownerEmail: row.owner_email,
      inspectorUserId: row.inspector_user_id,
      advocateUserId: row.advocate_user_id
    }));
  }

  async createProperty(ownerUserId: string, property: PropertyRecord, assignments: Assignments): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `insert into public.properties (id, owner_id, record, inspector_user_id, advocate_user_id)
         values ($1, $2::uuid, $3::jsonb, $4::uuid, $5::uuid)`,
        [property.id, ownerUserId, documentOf(property), assignments.inspectorUserId, assignments.advocateUserId]
      );
      for (const event of property.activity) {
        await tx.query(ACTIVITY_INSERT, [
          event.id,
          property.id,
          event.at,
          event.category,
          event.severity,
          event.title,
          event.description
        ]);
      }
    });
  }

  /** Adds a plot with no staff assigned. Used by the seed script and tests. */
  async insertProperty(ownerUserId: string, property: PropertyRecord): Promise<void> {
    await this.createProperty(ownerUserId, property, { inspectorUserId: null, advocateUserId: null });
  }

  async findUserIdByEmail(email: string): Promise<string | undefined> {
    const { rows } = await this.db.query<{ id: string }>(`select id from auth.users where lower(email) = lower($1)`, [email]);
    return rows[0]?.id;
  }

  async getStaffMember(userId: string): Promise<StaffMember | undefined> {
    const { rows } = await this.db.query<StaffRow>(
      `select s.user_id, u.email, s.role, s.display_name, s.staff_code
         from public.staff_members s join auth.users u on u.id = s.user_id
        where s.user_id = $1::uuid`,
      [userId]
    );
    return rows[0] ? toStaff(rows[0]) : undefined;
  }

  async listStaff(): Promise<StaffMember[]> {
    const { rows } = await this.db.query<StaffRow>(
      `select s.user_id, u.email, s.role, s.display_name, s.staff_code
         from public.staff_members s join auth.users u on u.id = s.user_id
        order by s.role, s.display_name`
    );
    return rows.map(toStaff);
  }

  async upsertStaff(member: Omit<StaffMember, 'userId'>): Promise<StaffMember> {
    const userId = await this.findUserIdByEmail(member.email);
    if (!userId) throw new UnknownUserError(`No account with email ${member.email}`);
    await this.db.query(
      `insert into public.staff_members (user_id, role, display_name, staff_code)
       values ($1::uuid, $2, $3, $4)
       on conflict (user_id) do update set role = excluded.role, display_name = excluded.display_name, staff_code = excluded.staff_code`,
      [userId, member.role, member.displayName, member.staffCode]
    );
    return (await this.getStaffMember(userId))!;
  }

  async removeStaff(userId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ user_id: string }>(
      `delete from public.staff_members where user_id = $1::uuid returning user_id`,
      [userId]
    );
    return rows.length > 0;
  }

  async addPhoto(photo: StoredPhoto, data: Buffer): Promise<void> {
    await this.db.query(
      `insert into public.photos
         (id, property_id, visit_id, peg_id, content_type, bytes, size_bytes, sha256, captured_at, lat, lng, uploaded_by, uploaded_at)
       values ($1, $2, null, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid, $12)`,
      [
        photo.photoId,
        photo.propertyId,
        photo.pegId,
        photo.contentType,
        data,
        photo.sizeBytes,
        photo.sha256,
        photo.capturedAt,
        photo.position.lat,
        photo.position.lng,
        photo.uploadedBy,
        photo.uploadedAt
      ]
    );
  }

  async getPhoto(propertyId: string, photoId: string) {
    const { rows } = await this.db.query<PhotoRow>(
      `select ${PHOTO_COLUMNS}, bytes from public.photos where property_id = $1 and id = $2`,
      [propertyId, photoId]
    );
    if (rows.length === 0 || !rows[0].bytes) return undefined;
    return { meta: toPhoto(rows[0]), data: Buffer.from(rows[0].bytes) };
  }

  async addDocument(doc: PropertyDocument): Promise<void> {
    await this.db.query(
      `insert into public.property_documents
         (id, property_id, category, title, storage_key, content_type, size_bytes, sha256, uploaded_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid, $10::timestamptz)`,
      [doc.id, doc.propertyId, doc.category, doc.title, doc.storageKey, doc.contentType, doc.sizeBytes, doc.sha256, doc.uploadedBy, doc.createdAt]
    );
  }

  async listDocuments(propertyId: string): Promise<PropertyDocument[]> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; category: DocumentCategory; title: string; storage_key: string;
      content_type: string; size_bytes: number; sha256: string; uploaded_by: string | null; created_at: Date | string;
    }>(
      `select id, property_id, category, title, storage_key, content_type, size_bytes, sha256, uploaded_by, created_at
         from public.property_documents where property_id = $1 order by created_at desc, id desc`,
      [propertyId]
    );
    return rows.map((r) => ({
      id: r.id,
      propertyId: r.property_id,
      category: r.category,
      title: r.title,
      storageKey: r.storage_key,
      contentType: r.content_type,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      uploadedBy: r.uploaded_by,
      createdAt: iso(r.created_at)
    }));
  }

  async getDocument(propertyId: string, docId: string): Promise<PropertyDocument | undefined> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; category: DocumentCategory; title: string; storage_key: string;
      content_type: string; size_bytes: number; sha256: string; uploaded_by: string | null; created_at: Date | string;
    }>(
      `select id, property_id, category, title, storage_key, content_type, size_bytes, sha256, uploaded_by, created_at
         from public.property_documents where property_id = $1 and id = $2`,
      [propertyId, docId]
    );
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      propertyId: r.property_id,
      category: r.category,
      title: r.title,
      storageKey: r.storage_key,
      contentType: r.content_type,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      uploadedBy: r.uploaded_by,
      createdAt: iso(r.created_at)
    };
  }

  async deleteDocument(propertyId: string, docId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `delete from public.property_documents where property_id = $1 and id = $2 returning id`,
      [propertyId, docId]
    );
    return rows.length > 0;
  }

  async addVisitHistory(entry: VisitHistoryEntry): Promise<void> {
    await this.db.query(
      `insert into public.inspection_visit_history
         (id, property_id, inspected_at, inspector_name, record, evidence_record_id)
       values ($1, $2, $3::timestamptz, $4, $5::jsonb, $6)
       on conflict (id) do nothing`,
      [entry.id, entry.propertyId, entry.inspectedAt, entry.inspectorName, JSON.stringify(entry.visit), entry.evidenceRecordId]
    );
  }

  async listVisitHistory(propertyId: string, limit = 50): Promise<VisitHistoryEntry[]> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; inspected_at: Date | string; inspector_name: string;
      record: VisitHistoryEntry['visit']; evidence_record_id: string | null;
    }>(
      `select id, property_id, inspected_at, inspector_name, record, evidence_record_id
         from public.inspection_visit_history
        where property_id = $1 order by inspected_at desc, id desc limit $2`,
      [propertyId, limit]
    );
    return rows.map((r) => ({
      id: r.id,
      propertyId: r.property_id,
      inspectedAt: iso(r.inspected_at),
      inspectorName: r.inspector_name,
      visit: r.record,
      evidenceRecordId: r.evidence_record_id
    }));
  }

  async addRegistryCheckHistory(entry: RegistryCheckEntry): Promise<void> {
    await this.db.query(
      `insert into public.registry_check_history
         (id, property_id, checked_at, checked_by, portal_name, note, ec_valid_until, proof_document_id)
       values ($1, $2, $3::timestamptz, $4::uuid, $5, $6, $7::date, $8)`,
      [entry.id, entry.propertyId, entry.checkedAt, entry.checkedBy, entry.portalName, entry.note, entry.ecValidUntil, entry.proofDocumentId]
    );
  }

  async listRegistryCheckHistory(propertyId: string, limit = 50): Promise<RegistryCheckEntry[]> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; checked_at: Date | string; checked_by: string | null;
      portal_name: string; note: string; ec_valid_until: Date | string | null; proof_document_id: string | null;
    }>(
      `select id, property_id, checked_at, checked_by, portal_name, note, ec_valid_until, proof_document_id
         from public.registry_check_history
        where property_id = $1 order by checked_at desc, id desc limit $2`,
      [propertyId, limit]
    );
    return rows.map((r) => ({
      id: r.id,
      propertyId: r.property_id,
      checkedAt: iso(r.checked_at),
      checkedBy: r.checked_by,
      portalName: r.portal_name,
      note: r.note,
      ecValidUntil: r.ec_valid_until ? iso(r.ec_valid_until).slice(0, 10) : null,
      proofDocumentId: r.proof_document_id
    }));
  }

  async isPrimaryOwner(propertyId: string, userId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ ok: boolean }>(
      `select exists(select 1 from public.properties where id = $1 and owner_id = $2::uuid) as ok`,
      [propertyId, userId]
    );
    return Boolean(rows[0]?.ok);
  }

  async addPropertyMember(member: { propertyId: string; userId: string; email: string; role: PropertyMemberRole; addedBy: string | null }): Promise<PropertyMember> {
    const { rows } = await this.db.query<{
      property_id: string; user_id: string; email: string; role: PropertyMemberRole; added_by: string | null; created_at: Date | string;
    }>(
      `insert into public.property_members (property_id, user_id, email, role, added_by)
       values ($1, $2::uuid, $3, $4, $5::uuid)
       on conflict (property_id, user_id) do update set role = excluded.role, email = excluded.email
       returning property_id, user_id, email, role, added_by, created_at`,
      [member.propertyId, member.userId, member.email.toLowerCase(), member.role, member.addedBy]
    );
    const r = rows[0];
    return { propertyId: r.property_id, userId: r.user_id, email: r.email, role: r.role, addedBy: r.added_by, createdAt: iso(r.created_at) };
  }

  async listPropertyMembers(propertyId: string): Promise<PropertyMember[]> {
    const { rows } = await this.db.query<{
      property_id: string; user_id: string; email: string; role: PropertyMemberRole; added_by: string | null; created_at: Date | string;
    }>(
      `select property_id, user_id, email, role, added_by, created_at
         from public.property_members where property_id = $1 order by created_at asc`,
      [propertyId]
    );
    return rows.map((r) => ({ propertyId: r.property_id, userId: r.user_id, email: r.email, role: r.role, addedBy: r.added_by, createdAt: iso(r.created_at) }));
  }

  async removePropertyMember(propertyId: string, userId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ user_id: string }>(
      `delete from public.property_members where property_id = $1 and user_id = $2::uuid returning user_id`,
      [propertyId, userId]
    );
    return rows.length > 0;
  }

  async createShareLink(link: { id: string; propertyId: string; tokenHash: string; label: string; createdBy: string | null; expiresAt: string }): Promise<DossierShareLink> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; label: string; expires_at: Date | string; revoked_at: Date | string | null;
      view_count: number; last_viewed_at: Date | string | null; created_at: Date | string;
    }>(
      `insert into public.dossier_share_links (id, property_id, token_hash, label, created_by, expires_at)
       values ($1, $2, $3, $4, $5::uuid, $6::timestamptz)
       returning id, property_id, label, expires_at, revoked_at, view_count, last_viewed_at, created_at`,
      [link.id, link.propertyId, link.tokenHash, link.label, link.createdBy, link.expiresAt]
    );
    const r = rows[0];
    return {
      id: r.id,
      propertyId: r.property_id,
      label: r.label,
      expiresAt: iso(r.expires_at),
      revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
      viewCount: Number(r.view_count),
      lastViewedAt: r.last_viewed_at ? iso(r.last_viewed_at) : null,
      createdAt: iso(r.created_at)
    };
  }

  async listShareLinks(propertyId: string): Promise<DossierShareLink[]> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; label: string; expires_at: Date | string; revoked_at: Date | string | null;
      view_count: number; last_viewed_at: Date | string | null; created_at: Date | string;
    }>(
      `select id, property_id, label, expires_at, revoked_at, view_count, last_viewed_at, created_at
         from public.dossier_share_links where property_id = $1 order by created_at desc`,
      [propertyId]
    );
    return rows.map((r) => ({
      id: r.id,
      propertyId: r.property_id,
      label: r.label,
      expiresAt: iso(r.expires_at),
      revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
      viewCount: Number(r.view_count),
      lastViewedAt: r.last_viewed_at ? iso(r.last_viewed_at) : null,
      createdAt: iso(r.created_at)
    }));
  }

  async revokeShareLink(propertyId: string, shareId: string, revokedAt: string): Promise<boolean> {
    const { rows } = await this.db.query<{ id: string }>(
      `update public.dossier_share_links set revoked_at = $3::timestamptz
        where property_id = $1 and id = $2 and revoked_at is null returning id`,
      [propertyId, shareId, revokedAt]
    );
    return rows.length > 0;
  }

  async consumeShareLink(tokenHash: string, nowIso: string): Promise<DossierShareLink | undefined> {
    const { rows } = await this.db.query<{
      id: string; property_id: string; label: string; expires_at: Date | string; revoked_at: Date | string | null;
      view_count: number; last_viewed_at: Date | string | null; created_at: Date | string;
    }>(
      `update public.dossier_share_links
          set view_count = view_count + 1,
              last_viewed_at = $2::timestamptz
        where token_hash = $1
          and revoked_at is null
          and expires_at > $2::timestamptz
       returning id, property_id, label, expires_at, revoked_at, view_count, last_viewed_at, created_at`,
      [tokenHash, nowIso]
    );
    if (rows.length === 0) return undefined;
    const r = rows[0];
    return {
      id: r.id,
      propertyId: r.property_id,
      label: r.label,
      expiresAt: iso(r.expires_at),
      revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
      viewCount: Number(r.view_count),
      lastViewedAt: r.last_viewed_at ? iso(r.last_viewed_at) : null,
      createdAt: iso(r.created_at)
    };
  }

  async addPlotRequest(request: NewPlotRequest): Promise<PlotRequest> {
    const { rows } = await this.db.query<PlotRequestRow>(
      `insert into public.plot_requests
         (source, user_id, name, email, phone, country, state, district, village, survey_number, notes)
       values ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning ${PLOT_REQUEST_COLUMNS}`,
      [
        request.source,
        request.userId,
        request.name,
        request.email,
        request.phone,
        request.country,
        request.state,
        request.district,
        request.village,
        request.surveyNumber,
        request.notes
      ]
    );
    return toPlotRequest(rows[0]);
  }

  async listPlotRequests(): Promise<PlotRequest[]> {
    const { rows } = await this.db.query<PlotRequestRow>(
      `select ${PLOT_REQUEST_COLUMNS} from public.plot_requests order by created_at desc, id limit 500`
    );
    return rows.map(toPlotRequest);
  }

  async listPlotRequestsForUser(userId: string): Promise<PlotRequest[]> {
    const { rows } = await this.db.query<PlotRequestRow>(
      `select ${PLOT_REQUEST_COLUMNS} from public.plot_requests where user_id = $1::uuid order by created_at desc, id`,
      [userId]
    );
    return rows.map(toPlotRequest);
  }

  async updatePlotRequest(
    id: string,
    patch: Partial<Pick<PlotRequest, 'status' | 'opsNote' | 'convertedPropertyId'>>
  ): Promise<PlotRequest | undefined> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.opsNote !== undefined) {
      params.push(patch.opsNote);
      sets.push(`ops_note = $${params.length}`);
    }
    if (patch.convertedPropertyId !== undefined) {
      params.push(patch.convertedPropertyId);
      sets.push(`converted_property_id = $${params.length}`);
    }
    params.push(id);
    const { rows } = await this.db.query<PlotRequestRow>(
      `update public.plot_requests set ${sets.join(', ')} where id = $${params.length}::uuid returning ${PLOT_REQUEST_COLUMNS}`,
      params
    );
    return rows[0] ? toPlotRequest(rows[0]) : undefined;
  }

  async deletePlotRequest(id: string): Promise<boolean> {
    const { rows } = await this.db.query(`delete from public.plot_requests where id = $1::uuid returning id`, [id]);
    return rows.length > 0;
  }

  async getOwnerId(propertyId: string): Promise<string | undefined> {
    const { rows } = await this.db.query<{ owner_id: string }>(`select owner_id from public.properties where id = $1`, [propertyId]);
    return rows[0]?.owner_id;
  }

  async setArchived(id: string, archivedAt: string | null): Promise<boolean> {
    const { rows } = await this.db.query(
      `update public.properties set archived_at = $2::timestamptz, updated_at = now()
        where id = $1 and (archived_at is null) = ($2::timestamptz is not null) returning id`,
      [id, archivedAt]
    );
    return rows.length > 0;
  }

  async listArchivedProperties(): Promise<StaffProperty[]> {
    return this.staffProperties({ sql: 'p.archived_at is not null', params: [] });
  }

  async deleteArchivedProperty(id: string): Promise<'deleted' | 'missing' | 'has-records'> {
    try {
      const { rows } = await this.db.query(`delete from public.properties where id = $1 and archived_at is not null returning id`, [id]);
      return rows.length > 0 ? 'deleted' : 'missing';
    } catch (error) {
      // Evidence, photos and cameras hold on to their plot (foreign key and restrict violations).
      if (['23503', '23001'].includes((error as { code?: string }).code ?? '')) return 'has-records';
      throw error;
    }
  }

  private async loadActivity(q: Queryable, propertyIds: string[]): Promise<Map<string, ActivityEvent[]>> {
    const byProperty = new Map<string, ActivityEvent[]>();
    if (propertyIds.length === 0) return byProperty;
    const { rows } = await q.query<ActivityRow>(
      `select id, property_id, at, category, severity, title, description
         from (
           select a.*, row_number() over (partition by property_id order by at desc, id desc) as position
             from public.activity_events a
            where property_id = any($1::text[])
         ) ranked
        where position <= ${MAX_ACTIVITY}
        order by property_id, at desc, id desc`,
      [propertyIds]
    );
    for (const row of rows) {
      const list = byProperty.get(row.property_id) ?? [];
      list.push({
        id: row.id,
        at: iso(row.at),
        category: row.category,
        severity: row.severity,
        title: row.title,
        description: row.description
      });
      byProperty.set(row.property_id, list);
    }
    return byProperty;
  }
}
