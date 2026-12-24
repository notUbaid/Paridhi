import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, AlertTriangle, Camera, ClipboardCheck, Inbox, Landmark, LogOut, Plus, RefreshCw, Scale, Search, ShieldAlert, UserCheck, Users } from 'lucide-react';
import {
  getCaveatStatus,
  getPropertyAlerts,
  getPropertyStatus,
  type PropertyStatus
} from '@shared/domain';
import type { MutationEntry, PlotRequest, PropertyRecord, StaffMember, StaffProperty, StaffRole, Viewer } from '@shared/types';
import { api, errorMessage } from '../api';
import { Badge, StatusBadge } from '../ui/Badge';
import { StatusScreen } from '../components/StatusScreen';
import { Toast, type ToastNotification } from '../components/Toast';
import type { Account } from '../session';
import { formatDate, formatDateTime, formatRelative } from '../format';
import { ConfirmCaveatModal, FlagMutationModal, RecordCheckModal, ResolveFlagModal } from './ActionModals';
import { AddPlotModal } from './AddPlotModal';
import { CameraFleetModal } from './CameraFleetModal';
import { OpsHealthModal } from './OpsHealthModal';
import { PlotRequestsModal } from './PlotRequestsModal';
import { RecordVisitModal } from './RecordVisitModal';
import { TeamModal } from './TeamModal';
import { TriageQueueModal } from './TriageQueueModal';
import { Button, buttonClass } from '../ui/Button';
import { Card as UICard } from '../ui/Card';
import { Menu, MenuItem } from '../ui/Menu';
import { Wordmark } from '../ui/Wordmark';

const ROLE_LABEL: Record<StaffRole, string> = { ops: 'Ops', inspector: 'Inspector', advocate: 'Advocate' };
const STATUS_ORDER: Record<PropertyStatus, number> = { ACTION_REQUIRED: 0, ATTENTION_NEEDED: 1, ALL_CLEAR: 2 };

type ModalState =
  | { kind: 'add'; fromRequest?: PlotRequest }
  | { kind: 'team' }
  | { kind: 'requests' }
  | { kind: 'triage' }
  | { kind: 'cameras' }
  | { kind: 'health' }
  | { kind: 'visit' }
  | { kind: 'check' }
  | { kind: 'flag' }
  | { kind: 'resolve'; mutation: MutationEntry }
  | { kind: 'caveat' }
  | null;

interface Permissions {
  addPlot: boolean;
  assign: boolean;
  visit: boolean;
  registry: boolean;
  resolve: boolean;
  caveat: boolean;
  team: boolean;
}

function permissionsFor(role: StaffRole): Permissions {
  return {
    addPlot: role === 'ops',
    assign: role === 'ops',
    visit: role === 'ops' || role === 'inspector',
    registry: role === 'ops',
    resolve: role === 'ops' || role === 'advocate',
    caveat: role === 'ops' || role === 'advocate',
    team: role === 'ops'
  };
}

interface StaffConsoleProps {
  viewer: Viewer;
  account: Account;
}

export default function StaffConsole({ viewer, account }: StaffConsoleProps) {
  const role: StaffRole = viewer.staffRole!;
  const can = permissionsFor(role);
  const [data, setData] = useState<{ properties: StaffProperty[]; staff: StaffMember[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [modal, setModal] = useState<ModalState>(null);
  const [toast, setToast] = useState<ToastNotification | null>(null);
  const [now, setNow] = useState(() => new Date());

  const load = useCallback(async () => {
    try {
      setLoadError(null);
      setData(await api.staff.list());
      setNow(new Date());
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await api.staff.list();
        if (active) {
          setData(res);
          setLoadError(null);
          setNow(new Date());
        }
      } catch (err) {
        if (active) setLoadError(errorMessage(err));
      }
    })();
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const notify = (type: ToastNotification['type'], title: string, message: string) =>
    setToast({ id: crypto.randomUUID(), type, title, message });
  const closeToast = useCallback(() => setToast(null), []);

  const replace = (updated: PropertyRecord) => {
    setData((current) =>
      current && {
        ...current,
        properties: current.properties.map((sp) => (sp.property.id === updated.id ? { ...sp, property: updated } : sp))
      }
    );
    setNow(new Date());
  };

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = query.trim().toLowerCase();
    return data.properties
      .map((sp) => ({ sp, status: getPropertyStatus(getPropertyAlerts(sp.property, now)) }))
      .filter(({ sp }) =>
        !needle
          ? true
          : [sp.property.name, sp.property.surveyNumber, sp.property.location.village, sp.property.owner.name, sp.ownerEmail ?? '']
              .join(' ')
              .toLowerCase()
              .includes(needle)
      )
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.sp.property.name.localeCompare(b.sp.property.name));
  }, [data, query, now]);

  const totalActiveIncidents = useMemo(
    () => (data?.properties ?? []).reduce((sum, sp) => sum + (sp.activeCameraIncidents ?? 0), 0),
    [data]
  );

  if (loadError && !data) {
    return (
      <StatusScreen
        title="Can't load the staff console"
        message={loadError}
        action={{ label: 'Try again', onClick: () => void load(), icon: <RefreshCw className="w-3.5 h-3.5" /> }}
      />
    );
  }
  if (!data) return <StatusScreen message="Loading plots…" />;

  const selected = data.properties.find((sp) => sp.property.id === selectedId) ?? rows[0]?.sp ?? null;

  return (
    <div className="min-h-screen flex flex-col">
      <header className="bg-surface/95 backdrop-blur-sm border-b border-line sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center gap-3 sm:gap-5">
          <Wordmark className="max-sm:h-[1.6rem]" />
          <div className="h-6 w-px bg-line hidden sm:block" aria-hidden />
          <span className="text-sm font-medium text-ink whitespace-nowrap">
            Staff<span className="hidden sm:inline"> console</span>
          </span>
          <Badge>{ROLE_LABEL[role]}</Badge>
          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            {(role === 'ops' || role === 'inspector') && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'triage' })} icon={<ShieldAlert className="w-4 h-4" />} title="Screening triage">
                <span className="hidden sm:inline">Triage</span>
                {totalActiveIncidents > 0 && (
                  <span className="ml-1 inline-flex min-w-4 h-4 px-1 items-center justify-center rounded-full bg-bad text-surface text-[10px] font-mono">
                    {totalActiveIncidents}
                  </span>
                )}
              </Button>
            )}
            {(role === 'ops' || role === 'inspector') && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'cameras' })} icon={<Camera className="w-4 h-4" />} title="Camera fleet">
                <span className="hidden sm:inline">Cameras</span>
              </Button>
            )}
            {can.team && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'health' })} icon={<Activity className="w-4 h-4" />} title="Screening health">
                <span className="hidden sm:inline">Health</span>
              </Button>
            )}
            {can.team && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'requests' })} icon={<Inbox className="w-4 h-4" />} title="Plot requests">
                <span className="hidden sm:inline">Requests</span>
              </Button>
            )}
            {can.team && (
              <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'team' })} icon={<Users className="w-4 h-4" />} title="Team">
                <span className="hidden sm:inline">Team</span>
              </Button>
            )}
            {account && (
              <Menu
                triggerLabel="Account"
                align="right"
                width="w-64"
                triggerClassName="w-8 h-8 rounded-full bg-ink text-surface text-sm font-medium flex items-center justify-center"
                trigger={account.email.slice(0, 1).toUpperCase()}
              >
                {() => (
                  <>
                    <div className="px-3 py-2">
                      <div className="eyebrow">Signed in as</div>
                      <div className="text-sm text-ink truncate">{account.email}</div>
                    </div>
                    <MenuItem onSelect={account.signOut}>
                      <span className="flex items-center gap-2 text-sm text-ink">
                        <LogOut className="w-4 h-4 text-muted" />
                        Sign out
                      </span>
                    </MenuItem>
                  </>
                )}
              </Menu>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-[340px_1fr] gap-6 items-start">
        <aside className="bg-surface rounded-card border border-line shadow-card overflow-hidden lg:sticky lg:top-20">
          <div className="p-4 border-b border-line space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-heading text-ink">
                Plots <span className="text-faint">{data.properties.length}</span>
              </h2>
              {can.addPlot && (
                <button
                  type="button"
                  onClick={() => setModal({ kind: 'add' })}
                  className={buttonClass('primary', 'sm')}
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add plot
                </button>
              )}
            </div>
            <label className="flex items-center gap-2 rounded-lg border border-line-strong bg-surface px-3 py-2 focus-within:border-ink">
              <Search className="w-4 h-4 text-faint" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search plot, survey no., owner"
                aria-label="Search plots"
                className="flex-1 text-sm outline-none bg-transparent placeholder:text-faint"
              />
            </label>
          </div>
          {rows.length === 0 ? (
            <p className="p-4 text-sm text-muted">
              {data.properties.length === 0
                ? role === 'ops'
                  ? 'No plots yet. Add the first one.'
                  : 'No plots are assigned to you yet.'
                : 'No plots match your search.'}
            </p>
          ) : (
            <ul className="divide-y divide-line max-h-[70vh] overflow-y-auto">
              {rows.map(({ sp, status }) => (
                <li key={sp.property.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(sp.property.id)}
                    aria-current={selected?.property.id === sp.property.id}
                    className={`w-full text-left px-4 py-3.5 space-y-1 cursor-pointer border-l-2 ${
                      selected?.property.id === sp.property.id ? 'bg-paper border-accent' : 'border-transparent hover:bg-paper/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-ink truncate">{sp.property.name}</span>
                      <StatusBadge status={status} />
                    </div>
                    <div className="text-small text-muted truncate">
                      {sp.property.surveyNumber} · {sp.property.location.village}, {sp.property.location.state}
                    </div>
                    <div className="text-xs text-faint truncate">
                      Visit due {formatDate(sp.property.inspection.nextVisitDue)} · {sp.property.inspection.inspectorName}
                      {(sp.activeCameraIncidents ?? 0) > 0 && (
                        <span className="ml-1.5 text-warn font-medium">
                          · {sp.activeCameraIncidents} camera alert{sp.activeCameraIncidents === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        {selected ? (
          <PlotPanel
            key={selected.property.id}
            sp={selected}
            staff={data.staff}
            can={can}
            now={now}
            onOpen={setModal}
            onNotify={notify}
            onAssigned={async (inspectorUserId, advocateUserId) => {
              await api.staff.assign(selected.property.id, inspectorUserId, advocateUserId);
              await load();
              notify('SUCCESS', 'Team updated', `Assignments saved for ${selected.property.name}.`);
            }}
          />
        ) : (
          <div className="text-sm text-muted">Select a plot.</div>
        )}
      </main>

      {modal?.kind === 'add' && (
        <AddPlotModal
          staff={data.staff}
          initialRequest={modal.fromRequest ?? null}
          onClose={() => setModal(null)}
          onSaved={(property) => {
            if (modal.fromRequest) {
              void api.staff
                .updatePlotRequest(modal.fromRequest.id, { status: 'converted', convertedPropertyId: property.id })
                .catch(() => undefined);
            }
            void load().then(() => setSelectedId(property.id));
            notify('SUCCESS', 'Plot added', `${property.name} is now visible to its owner.`);
          }}
        />
      )}
      {modal?.kind === 'team' && <TeamModal viewer={viewer} onClose={() => setModal(null)} onChanged={() => void load()} />}
      {modal?.kind === 'requests' && (
        <PlotRequestsModal
          onClose={() => setModal(null)}
          onConvert={(request) => setModal({ kind: 'add', fromRequest: request })}
        />
      )}
      {modal?.kind === 'triage' && <TriageQueueModal onClose={() => setModal(null)} onChanged={() => void load()} />}
      {modal?.kind === 'cameras' && <CameraFleetModal properties={data.properties} isOps={role === 'ops'} onClose={() => setModal(null)} />}
      {modal?.kind === 'health' && <OpsHealthModal onClose={() => setModal(null)} />}
      {selected && modal?.kind === 'visit' && (
        <RecordVisitModal
          property={selected.property}
          open
          onClose={() => setModal(null)}
          onSaved={(property) => {
            replace(property);
            notify('SUCCESS', 'Visit recorded', 'The owner can see the report and photos now.');
          }}
        />
      )}
      {selected && modal?.kind === 'check' && (
        <RecordCheckModal
          property={selected.property}
          onClose={() => setModal(null)}
          onSaved={(property) => {
            replace(property);
            notify('SUCCESS', 'Check recorded', `${property.revenue.portalName} check saved.`);
          }}
          save={(note) => api.staff.recordCheck(selected.property.id, note)}
        />
      )}
      {selected && modal?.kind === 'flag' && (
        <FlagMutationModal
          property={selected.property}
          onClose={() => setModal(null)}
          onSaved={(property) => {
            replace(property);
            notify('ALERT', 'Application flagged', 'The owner sees "Action required" until it is resolved.');
          }}
          save={(flag) => api.staff.flagMutation(selected.property.id, flag)}
        />
      )}
      {selected && modal?.kind === 'resolve' && (
        <ResolveFlagModal
          property={selected.property}
          mutation={modal.mutation}
          onClose={() => setModal(null)}
          onSaved={(property) => {
            replace(property);
            notify('SUCCESS', 'Flag resolved', `${modal.mutation.reference} is closed.`);
          }}
          save={(outcome) => api.staff.resolveMutation(selected.property.id, modal.mutation.id, outcome)}
        />
      )}
      {selected && modal?.kind === 'caveat' && (
        <ConfirmCaveatModal
          property={selected.property}
          onClose={() => setModal(null)}
          onSaved={(property) => {
            replace(property);
            notify('SUCCESS', 'Caveat recorded', 'The 90-day period now runs from the lodging date.');
          }}
          save={(court, lodgedOn) => api.staff.confirmCaveat(selected.property.id, court, lodgedOn)}
        />
      )}

      <Toast toast={toast} onClose={closeToast} />
    </div>
  );
}

function Card({ title, icon, action, children }: { title: string; icon: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <UICard title={title} icon={icon} action={action} bodyClassName="p-5 text-sm space-y-3">
      {children}
    </UICard>
  );
}

function ActionButton({ onClick, children, primary = false }: { onClick: () => void; children: ReactNode; primary?: boolean }) {
  return (
    <Button size="sm" variant={primary ? 'primary' : 'secondary'} onClick={onClick}>
      {children}
    </Button>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-muted shrink-0">{label}</span>
      <span className="text-ink text-right">{children}</span>
    </div>
  );
}

interface PlotPanelProps {
  sp: StaffProperty;
  staff: StaffMember[];
  can: Permissions;
  now: Date;
  onOpen: (modal: ModalState) => void;
  onNotify: (type: ToastNotification['type'], title: string, message: string) => void;
  onAssigned: (inspectorUserId: string | null, advocateUserId: string | null) => Promise<void>;
}

function PlotPanel({ sp, staff, can, now, onOpen, onNotify, onAssigned }: PlotPanelProps) {
  const { property } = sp;
  const alerts = getPropertyAlerts(property, now);
  const visit = property.inspection.latestVisit;
  const caveat = getCaveatStatus(property.legal, now);
  const pending = property.inspection.onDemandRequest;
  const [checkingIn, setCheckingIn] = useState(false);

  const checkIn = async () => {
    setCheckingIn(true);
    try {
      let coords: { lat?: number; lng?: number } = {};
      if (navigator.geolocation) {
        try {
          const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 8_000 })
          );
          coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        } catch {
          // Ops may check in without GPS; inspectors will be rejected by server geofence if missing.
        }
      }
      const res = await api.staff.checkInAuthorizedWindow(property.id, {
        reason: 'Scheduled field inspection check-in',
        durationMinutes: 60,
        ...coords
      });
      onNotify('SUCCESS', 'Alerts paused for 60 m', `Authorized window active until ${formatDateTime(res.window.endsAt)}.`);
    } catch (err) {
      onNotify('ERROR', 'Check-in failed', errorMessage(err));
    } finally {
      setCheckingIn(false);
    }
  };

  return (
    <div className="space-y-6 min-w-0">
      <section className="bg-surface rounded-card border border-line shadow-card p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="eyebrow">{property.location.village}, {property.location.state}</div>
            <h2 className="font-display text-title leading-tight text-ink mt-1">{property.name}</h2>
            <div className="text-sm text-muted">
              {property.surveyNumber} · {property.location.village}, {property.location.mandalTaluk}, {property.location.district},{' '}
              {property.location.state} · {property.areaAcres.toFixed(3)} acres
            </div>
            <div className="text-sm text-muted mt-0.5">
              Owner: <span className="text-ink font-medium">{property.owner.name}</span>
              {sp.ownerEmail && <> · {sp.ownerEmail}</>} · {property.owner.overseasCity}
            </div>
          </div>
          <StatusBadge status={getPropertyStatus(alerts)} />
        </div>
        {alerts.length > 0 && (
          <ul className="space-y-1">
            {alerts.map((alert) => (
              <li
                key={alert.message}
                className={`flex items-start gap-2 text-sm rounded-lg px-2.5 py-1.5 border ${
                  alert.level === 'ACTION' ? 'bg-bad-soft border-bad-line text-bad' : 'bg-warn-soft border-warn-line text-warn'
                }`}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                {alert.message}
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Card
          title="Inspection"
          icon={<UserCheck className="w-4 h-4 text-muted" />}
          action={
            can.visit && (
              <>
                <Button size="sm" variant="secondary" disabled={checkingIn} onClick={() => void checkIn()}>
                  {checkingIn ? 'Checking in…' : 'Check in (pause 60 m)'}
                </Button>
                <ActionButton primary onClick={() => onOpen({ kind: 'visit' })}>Record a visit</ActionButton>
              </>
            )
          }
        >
          {pending && (
            <div className="rounded-lg border border-warn-line bg-warn-soft text-warn p-2">
              Owner asked for an extra visit {formatRelative(pending.requestedAt, now)}, target by {formatDateTime(pending.targetVisitBy)}.
              {pending.notes && <> Note: “{pending.notes}”</>}
            </div>
          )}
          <Row label="Inspector">{property.inspection.inspectorName}</Row>
          <Row label="Next visit due">{formatDate(property.inspection.nextVisitDue)}</Row>
          <Row label="Last visit">
            {visit ? `${formatDateTime(visit.inspectedAt)} by ${visit.inspectorName}` : 'None yet'}
          </Row>
          {visit && (
            <Row label="Findings">
              {visit.boundaryPegsIntact ? 'Pegs in place' : 'Pegs disturbed'}, {visit.debrisFound ? 'debris found' : 'no debris'},{' '}
              {visit.photos.length} photo{visit.photos.length === 1 ? '' : 's'}
            </Row>
          )}
        </Card>

        <Card
          title="Land record"
          icon={<Landmark className="w-4 h-4 text-muted" />}
          action={
            can.registry && (
              <>
                <ActionButton onClick={() => onOpen({ kind: 'flag' })}>Flag application</ActionButton>
                <ActionButton primary onClick={() => onOpen({ kind: 'check' })}>Record check</ActionButton>
              </>
            )
          }
        >
          <Row label="Portal">
            <a href={property.revenue.portalUrl} target="_blank" rel="noopener noreferrer" className="underline">
              {property.revenue.portalName}
            </a>
          </Row>
          <Row label={property.revenue.accountLabel}>{property.revenue.accountNumber}</Row>
          <Row label="Recorded owner">{property.revenue.recordedOwner}</Row>
          <Row label="Last checked">
            {property.revenue.lastCheckedAt ? formatRelative(property.revenue.lastCheckedAt, now) : 'Not yet'}
          </Row>
          {property.revenue.flaggedMutations.map((mutation) => (
            <div key={mutation.id} className="rounded-lg border border-bad-line bg-bad-soft text-bad p-2 space-y-1">
              <div className="font-semibold">
                {mutation.reference} · filed {formatDate(mutation.filedOn)}
              </div>
              <div className="text-small">{mutation.description}</div>
              {can.resolve && (
                <button
                  type="button"
                  onClick={() => onOpen({ kind: 'resolve', mutation })}
                  className="text-small underline cursor-pointer"
                >
                  Record the outcome
                </button>
              )}
            </div>
          ))}
        </Card>

        <Card
          title="Caveat"
          icon={<Scale className="w-4 h-4 text-muted" />}
          action={can.caveat && <ActionButton primary onClick={() => onOpen({ kind: 'caveat' })}>Confirm lodging</ActionButton>}
        >
          {caveat.renewalRequested && (
            <div className="rounded-lg border border-warn-line bg-warn-soft text-warn p-2">
              The owner asked for {property.legal.caveat ? 'a renewal' : 'a caveat'}. Confirm once it is lodged.
            </div>
          )}
          <Row label="Advocate">
            {property.legal.advocateName}
            {property.legal.enrolmentNumber && <span className="text-faint"> ({property.legal.enrolmentNumber})</span>}
          </Row>
          <Row label="Current caveat">
            {property.legal.caveat
              ? `${property.legal.caveat.court}, lodged ${formatDate(property.legal.caveat.lodgedOn)}`
              : 'None on file'}
          </Row>
          {caveat.expiresOn && (
            <Row label={caveat.state === 'EXPIRED' ? 'Lapsed' : 'Lapses'}>
              {formatDate(caveat.expiresOn)}
              {caveat.daysRemaining !== null && caveat.daysRemaining > 0 && ` (${caveat.daysRemaining} days)`}
            </Row>
          )}
        </Card>

        <AssignmentCard sp={sp} staff={staff} editable={can.assign} onSave={onAssigned} />
      </div>

      <Card title="Recent activity" icon={<ClipboardCheck className="w-4 h-4 text-muted" />}>
        {property.activity.length === 0 ? (
          <p className="text-muted">No activity yet.</p>
        ) : (
          <ol className="space-y-2">
            {property.activity.slice(0, 8).map((event) => (
              <li key={event.id} className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-medium text-ink">{event.title}</div>
                  <div className="text-small text-muted">{event.description}</div>
                </div>
                <time dateTime={event.at} title={formatDateTime(event.at)} className="text-xs font-mono text-faint shrink-0">
                  {formatRelative(event.at, now)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}

function AssignmentCard({
  sp,
  staff,
  editable,
  onSave
}: {
  sp: StaffProperty;
  staff: StaffMember[];
  editable: boolean;
  onSave: (inspectorUserId: string | null, advocateUserId: string | null) => Promise<void>;
}) {
  const [inspectorUserId, setInspectorUserId] = useState(sp.inspectorUserId ?? '');
  const [advocateUserId, setAdvocateUserId] = useState(sp.advocateUserId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = inspectorUserId !== (sp.inspectorUserId ?? '') || advocateUserId !== (sp.advocateUserId ?? '');

  const nameOf = (userId: string | null) => staff.find((member) => member.userId === userId)?.displayName ?? 'Not assigned';

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(inspectorUserId || null, advocateUserId || null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Team for this plot" icon={<Users className="w-4 h-4 text-muted" />}>
      {editable ? (
        <div className="space-y-2.5">
          {(
            [
              ['Inspector', 'inspector', inspectorUserId, setInspectorUserId],
              ['Advocate', 'advocate', advocateUserId, setAdvocateUserId]
            ] as const
          ).map(([label, roleName, value, setter]) => (
            <label key={roleName} className="flex items-center justify-between gap-3">
              <span className="text-muted">{label}</span>
              <select
                value={value}
                onChange={(e) => setter(e.target.value)}
                className="rounded-lg border border-line px-2 py-1 text-sm bg-surface max-w-56"
              >
                <option value="">Not assigned</option>
                {staff
                  .filter((member) => member.role === roleName)
                  .map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.displayName}
                    </option>
                  ))}
              </select>
            </label>
          ))}
          {error && <div className="text-bad">{error}</div>}
          {changed && (
            <div className="flex justify-end">
              <ActionButton primary onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save team'}
              </ActionButton>
            </div>
          )}
        </div>
      ) : (
        <>
          <Row label="Inspector">{nameOf(sp.inspectorUserId)}</Row>
          <Row label="Advocate">{nameOf(sp.advocateUserId)}</Row>
        </>
      )}
    </Card>
  );
}
