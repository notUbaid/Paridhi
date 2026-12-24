import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Archive, FileCheck, MoreHorizontal, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import type { AdminEvidence } from '@shared/admin';
import type { NotificationPreference } from '@shared/camera';
import { CAVEAT_VALIDITY_DAYS, getCaveatStatus } from '@shared/domain';
import type { ActivityCategory, ActivitySeverity, MutationEntry, PropertyRecord, RegistryCheckEntry, StaffProperty, StaffRole, VisitHistoryEntry } from '@shared/types';
import { api, createOwnerApi, errorMessage } from '../api';
import { DossierModal } from '../components/DossierModal';
import { PhotoImage } from '../components/PhotoImage';
import { formatCrore, formatDate, formatDateTime, formatRelative } from '../format';
import { AccessAndSharesCard } from '../owner/AccessAndSharesCard';
import { ActivityList } from '../owner/ActivityList';
import { DocumentsCard } from '../owner/DocumentsCard';
import { SurveyPlate } from '../owner/SurveyPlate';
import { ConfirmCaveatModal, FlagMutationModal, RecordCheckModal, ResolveFlagModal } from '../staff/ActionModals';
import { AddPlotModal } from '../staff/AddPlotModal';
import { RecordVisitModal } from '../staff/RecordVisitModal';
import { Badge, StatusBadge } from '../ui/Badge';
import { Button, buttonClass } from '../ui/Button';
import { Card, EmptyState, KeyValueList } from '../ui/Card';
import { FormError, SelectField, TextArea, TextField } from '../ui/forms';
import { Menu, MenuItem } from '../ui/Menu';
import { Tabs, type TabItem } from '../ui/Tabs';
import { adminApi, type Clearable } from './adminApi';
import { PlotCameras } from './CamerasScreen';
import { plotLink, plotStatus, plotTasks, useAdmin } from './context';
import { PageHeader, Switch } from './parts';

/** In the panel these calls go to the owner routes in admin mode. */
const ownerApi = createOwnerApi('');

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'visits', label: 'Visits' },
  { id: 'record', label: 'Land record' },
  { id: 'legal', label: 'Legal' },
  { id: 'cameras', label: 'Cameras' },
  { id: 'documents', label: 'Documents' },
  { id: 'owner', label: 'Owner' },
  { id: 'timeline', label: 'Timeline' }
] as const satisfies TabItem<string>[];
type Tab = (typeof TABS)[number]['id'];

export default function PlotScreen({ id, tab }: { id: string; tab?: string }) {
  const { overview, reload } = useAdmin();
  const [looked, setLooked] = useState(false);
  const plot = overview.plots.find((p) => p.property.id === id);
  const archived = plot ? undefined : overview.archived.find((p) => p.property.id === id);
  const found = plot ?? archived;

  // A plot that was only just added may not be in the list yet.
  useEffect(() => {
    if (found || looked) return;
    let active = true;
    void reload().then(() => active && setLooked(true));
    return () => {
      active = false;
    };
  }, [found, looked, reload]);

  if (!found) {
    if (!looked) return <p className="text-muted">Loading…</p>;
    return (
      <EmptyState title="This plot isn’t here">
        It may have been deleted.{' '}
        <a href="#plots" className="underline underline-offset-4">
          See all plots
        </a>
      </EmptyState>
    );
  }
  if (archived) return <ArchivedPlot plot={archived} />;
  return <ActivePlot plot={found} tab={TABS.some((t) => t.id === tab) ? (tab as Tab) : 'overview'} />;
}

function ArchivedPlot({ plot }: { plot: StaffProperty }) {
  const { run, ask } = useAdmin();
  const { property } = plot;
  const remove = async () => {
    const yes = await ask({
      title: `Delete ${property.name} for good?`,
      message: 'The plot, its timeline and its documents are deleted. This can’t be undone. Plots with signed records, photos or cameras can’t be deleted, because those are kept as evidence.',
      action: 'Delete for good',
      danger: true
    });
    if (yes && (await run(() => adminApi.deletePlot(property.id), `${property.name} is deleted`))) window.location.hash = '#plots';
  };
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title={property.name} eyebrow="Archived" back={{ label: 'Plots', href: '#plots' }} />
      <Card bodyClassName="p-5 sm:p-6 space-y-5">
        <p className="text-ink-soft">This plot is hidden from its owner, {property.owner.name}, and its cameras are paused. Bring it back to work on it again.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" icon={<RotateCcw className="w-4 h-4" />} onClick={() => void run(() => adminApi.restore(property.id), `${property.name} is back`)}>
            Bring it back
          </Button>
          <Button variant="danger" icon={<Trash2 className="w-4 h-4" />} onClick={() => void remove()}>
            Delete for good
          </Button>
        </div>
      </Card>
    </div>
  );
}

function ActivePlot({ plot, tab }: { plot: StaffProperty; tab: Tab }) {
  const { overview, now, putPlot, run, ask } = useAdmin();
  const { property } = plot;
  const [editing, setEditing] = useState(false);
  const [dossier, setDossier] = useState(false);
  const cameraAlerts = plot.activeCameraIncidents ?? 0;

  const archive = async () => {
    const yes = await ask({
      title: `Archive ${property.name}?`,
      message: `${property.owner.name} will no longer see it, and its cameras are paused. Nothing is deleted, and you can bring it back.`,
      action: 'Archive plot'
    });
    if (yes) await run(() => adminApi.archive(property.id), `${property.name} is archived`);
  };

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title={property.name} back={{ label: 'Plots', href: '#plots' }} eyebrow={`${property.location.village}, ${property.location.state} · ${property.surveyNumber}`}>
        <StatusBadge status={plotStatus(property, cameraAlerts, now)} size="md" />
        <Button variant="primary" icon={<Pencil className="w-4 h-4" />} onClick={() => setEditing(true)}>
          Edit details
        </Button>
        <Menu align="right" width="w-60" triggerLabel="More" triggerClassName={buttonClass('secondary', 'md', '!px-2.5')} trigger={<MoreHorizontal className="w-4 h-4" />}>
          {(close) => (
            <>
              <MenuItem
                onSelect={() => {
                  close();
                  setDossier(true);
                }}
              >
                <span className="flex items-center gap-2.5 text-sm text-ink">
                  <FileCheck className="w-4 h-4 text-muted" /> Open signed dossier
                </span>
              </MenuItem>
              <MenuItem
                onSelect={() => {
                  close();
                  void archive();
                }}
              >
                <span className="flex items-center gap-2.5 text-sm text-ink">
                  <Archive className="w-4 h-4 text-muted" /> Archive this plot
                </span>
              </MenuItem>
            </>
          )}
        </Menu>
      </PageHeader>

      <div className="border-b border-line-strong">
        <Tabs label="Plot" tabs={TABS as unknown as TabItem<Tab>[]} value={tab} onChange={(next) => (window.location.hash = plotLink(property.id, next))} />
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'overview' && <OverviewTab plot={plot} />}
        {tab === 'visits' && <VisitsTab property={property} />}
        {tab === 'record' && <RecordTab property={property} />}
        {tab === 'legal' && <LegalTab property={property} />}
        {tab === 'cameras' && <PlotCameras property={property} />}
        {tab === 'documents' && <DocumentsCard property={property} />}
        {tab === 'owner' && <OwnerTab plot={plot} />}
        {tab === 'timeline' && <TimelineTab property={property} />}
      </div>

      {editing && (
        <AddPlotModal
          staff={overview.staff}
          editing={{ plot: property, ownerEmail: plot.ownerEmail, save: (details) => adminApi.savePlot(property.id, details) }}
          onClose={() => setEditing(false)}
          onSaved={(updated) => {
            putPlot(updated);
            void run(() => Promise.resolve(), 'Changes saved');
          }}
        />
      )}
      {dossier && <DossierModal property={property} now={now} open onClose={() => setDossier(false)} />}
    </div>
  );
}

/* ---------- Overview ---------- */

function OverviewTab({ plot }: { plot: StaffProperty }) {
  const { now } = useAdmin();
  const { property } = plot;
  const tasks = plotTasks(property, plot.activeCameraIncidents ?? 0, now);
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      <div className="space-y-6">
        <Card title="To look at" bodyClassName="divide-y divide-line">
          {tasks.length === 0 && <p className="p-5 text-sm text-muted">Nothing. Every check on this plot is clear.</p>}
          {tasks.map((task) => (
            <a key={task.text} href={plotLink(property.id, task.tab)} className="flex items-center gap-3 px-5 py-3.5 text-sm text-ink hover:bg-paper/60 transition-colors">
              <span aria-hidden className={`w-2 h-2 rounded-full shrink-0 ${task.serious ? 'bg-bad' : 'bg-warn'}`} />
              {task.text}
            </a>
          ))}
        </Card>
        <Assignments key={`${plot.inspectorUserId}${plot.advocateUserId}`} plot={plot} />
        <Card title="Details">
          <KeyValueList
            items={[
              { label: 'Size', value: `${property.plotSizeDisplay} (${property.areaAcres.toFixed(3)} acres)` },
              { label: 'Estimated value', value: property.marketValuationINR ? formatCrore(property.marketValuationINR) : 'Not given' },
              { label: 'Place', value: [property.location.village, property.location.mandalTaluk, property.location.district, property.location.state].join(', ') },
              { label: 'Near', value: property.location.cityNear || '–' },
              { label: 'North', value: property.location.boundaries.north || '–' },
              { label: 'East', value: property.location.boundaries.east || '–' },
              { label: 'South', value: property.location.boundaries.south || '–' },
              { label: 'West', value: property.location.boundaries.west || '–' }
            ]}
          />
        </Card>
      </div>
      <figure className="rounded-card border-2 border-ink bg-surface shadow-print overflow-hidden">
        <SurveyPlate location={property.location} surveyNumber={property.surveyNumber} pegsIntact={property.inspection.latestVisit?.boundaryPegsIntact !== false} animate />
        <figcaption className="border-t border-line px-4 py-2.5 text-small text-muted flex flex-wrap justify-between gap-2">
          Drawn from the corner pegs.
          <a
            href={`https://www.google.com/maps/search/?api=1&query=${property.location.center.lat},${property.location.center.lng}`}
            target="_blank"
            rel="noreferrer"
            className="text-ink underline underline-offset-4"
          >
            Open in Google Maps
          </a>
        </figcaption>
      </figure>
    </div>
  );
}

function Assignments({ plot }: { plot: StaffProperty }) {
  const { overview, run, putPlot } = useAdmin();
  const [inspector, setInspector] = useState(plot.inspectorUserId ?? '');
  const [advocate, setAdvocate] = useState(plot.advocateUserId ?? '');
  const [busy, setBusy] = useState(false);
  const changed = inspector !== (plot.inspectorUserId ?? '') || advocate !== (plot.advocateUserId ?? '');
  const people = (role: StaffRole) => overview.staff.filter((member) => member.role === role);
  const save = async () => {
    setBusy(true);
    await run(async () => putPlot(await api.staff.assign(plot.property.id, inspector || null, advocate || null)), 'Team for this plot saved');
    setBusy(false);
  };
  return (
    <Card title="Who looks after it">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <SelectField label="Inspector" value={inspector} onChange={(e) => setInspector(e.target.value)}>
          <option value="">Not assigned</option>
          {people('inspector').map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.displayName}
            </option>
          ))}
        </SelectField>
        <SelectField label="Advocate" value={advocate} onChange={(e) => setAdvocate(e.target.value)}>
          <option value="">Not assigned</option>
          {people('advocate').map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.displayName}
            </option>
          ))}
        </SelectField>
      </div>
      {changed && (
        <Button variant="primary" size="sm" className="mt-3" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      )}
    </Card>
  );
}

/* ---------- Small pieces the tabs share ---------- */

/** Something the owner asked for, with a way to clear it. */
function Notice({ children, clear, onClear }: { children: ReactNode; clear: string; onClear: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn-line bg-warn-soft px-4 py-3 text-sm text-ink-soft">
      <div className="min-w-0 flex-1 basis-60">{children}</div>
      <Button size="sm" onClick={onClear}>
        {clear}
      </Button>
    </div>
  );
}

/** Loads one of a plot's lists, and loads it again when something happens on the plot. Null while loading. */
function useList<T>(fetchList: (plotId: string) => Promise<T[]>, property: PropertyRecord): { list: T[] | null; error: string | null } {
  const [state, setState] = useState<{ list: T[] | null; error: string | null }>({ list: null, error: null });
  const load = useCallback(() => fetchList(property.id), [fetchList, property.id]);
  const latest = property.activity[0]?.id;
  useEffect(() => {
    let active = true;
    load()
      .then((list) => active && setState({ list, error: null }))
      .catch((error) => active && setState({ list: null, error: errorMessage(error) }));
    return () => {
      active = false;
    };
  }, [load, latest]);
  return state;
}

function useClear(property: PropertyRecord) {
  const { run, putPlot } = useAdmin();
  return (what: Clearable, done: string) => void run(async () => putPlot(await adminApi.clear(property.id, what)), done);
}

/* ---------- Visits ---------- */

function VisitsTab({ property }: { property: PropertyRecord }) {
  const { run, putPlot, now } = useAdmin();
  const clear = useClear(property);
  const [recording, setRecording] = useState(false);
  const { list: visits, error } = useList<VisitHistoryEntry>(ownerApi.listVisits, property);
  const request = property.inspection.onDemandRequest;

  return (
    <div className="space-y-6">
      {request && (
        <Notice clear="Clear this request" onClear={() => clear('visit-request', 'Request cleared')}>
          The owner asked for an extra visit {formatRelative(request.requestedAt, now)}. Aim to go by {formatDateTime(request.targetVisitBy)}.{request.notes && <> “{request.notes}”</>}
        </Notice>
      )}
      <Card
        title="Inspections"
        description={`Next visit due ${formatDate(property.inspection.nextVisitDue)}, by ${property.inspection.inspectorName}.`}
        action={
          <>
            {!request && (
              <Button size="sm" onClick={() => void run(async () => putPlot(await ownerApi.requestInspection(property.id, 'Asked for by the office')), 'Extra visit asked for')}>
                Ask for an extra visit
              </Button>
            )}
            <Button size="sm" onClick={() => void run(() => api.staff.checkInAuthorizedWindow(property.id, { reason: 'Planned work on the plot', durationMinutes: 60 }), 'Camera alerts are paused for an hour')}>
              Pause alerts for an hour
            </Button>
            <Button size="sm" variant="primary" onClick={() => setRecording(true)}>
              Record a visit
            </Button>
          </>
        }
        bodyClassName="divide-y divide-line"
      >
        <FormError message={error} />
        {visits?.length === 0 && <p className="p-5 text-sm text-muted">No visits recorded yet.</p>}
        {visits?.map(({ id, visit }) => (
          <article key={id} className="p-5 space-y-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <h3 className="font-medium text-ink">{formatDateTime(visit.inspectedAt)}</h3>
              <span className="text-sm text-muted">{visit.inspectorName}</span>
              <span className="flex flex-wrap gap-1.5 sm:ml-auto">
                <Badge tone={visit.boundaryPegsIntact ? 'ok' : 'bad'}>{visit.boundaryPegsIntact ? 'Pegs in place' : 'Pegs disturbed'}</Badge>
                {visit.debrisFound && <Badge tone="warn">Debris found</Badge>}
              </span>
            </div>
            {visit.notes && <p className="text-sm text-ink-soft whitespace-pre-line">{visit.notes}</p>}
            {visit.neighborFeedback && <p className="text-sm text-muted">Neighbours: {visit.neighborFeedback}</p>}
            {visit.photos.length > 0 && (
              <ul className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                {visit.photos.map((photo, index) => (
                  <li key={photo.photoId ?? index} className="rounded-lg overflow-hidden border border-line">
                    <PhotoImage propertyId={property.id} photo={photo} alt={`Peg ${photo.pegId}`} className="w-full aspect-square object-cover" />
                  </li>
                ))}
              </ul>
            )}
          </article>
        ))}
      </Card>
      {recording && (
        <RecordVisitModal
          property={property}
          open
          onClose={() => setRecording(false)}
          onSaved={(updated) => {
            putPlot(updated);
            void run(() => Promise.resolve(), 'Visit recorded. The owner can see it now.');
          }}
        />
      )}
    </div>
  );
}

/* ---------- Land record ---------- */

function RecordTab({ property }: { property: PropertyRecord }) {
  const { run, putPlot, now } = useAdmin();
  const { revenue } = property;
  const [modal, setModal] = useState<'check' | 'flag' | MutationEntry | null>(null);
  const { list: checks, error } = useList<RegistryCheckEntry>(ownerApi.listRegistryChecks, property);
  const saved = (done: string) => (updated: PropertyRecord) => {
    putPlot(updated);
    void run(() => Promise.resolve(), done);
  };
  const common = { property, onClose: () => setModal(null) };
  return (
    <div className="space-y-6">
      {revenue.flaggedMutations.map((mutation) => (
        <div key={mutation.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-bad-line bg-bad-soft px-4 py-3 text-sm">
          <div className="min-w-0 flex-1 basis-60">
            <div className="font-semibold text-bad">
              {mutation.reference}, filed {formatDate(mutation.filedOn)}
            </div>
            <p className="text-ink-soft">{mutation.description}</p>
          </div>
          <Button size="sm" onClick={() => setModal(mutation)}>
            Record the outcome
          </Button>
        </div>
      ))}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <Card
          title="On the record"
          action={
            <a href={revenue.portalUrl} target="_blank" rel="noreferrer" className={buttonClass('secondary', 'sm')}>
              Open the portal
            </a>
          }
        >
          <KeyValueList
            items={[
              { label: 'Portal', value: revenue.portalName },
              { label: 'Survey number', value: revenue.surveyNumber },
              { label: revenue.accountLabel, value: revenue.accountNumber },
              { label: 'Recorded owner', value: revenue.recordedOwner },
              { label: 'Status', value: revenue.recordStatus || '–' },
              { label: 'Property tax', value: revenue.propertyTaxStatus || '–' },
              { label: 'Encumbrance', value: revenue.encumbranceStatus || '–' }
            ]}
          />
        </Card>
        <Card
          title="Checks"
          description={revenue.lastCheckedAt ? `Last checked ${formatRelative(revenue.lastCheckedAt, now)}.` : 'Not checked yet.'}
          action={
            <>
              <Button size="sm" onClick={() => setModal('flag')}>
                Flag an application
              </Button>
              <Button size="sm" variant="primary" onClick={() => setModal('check')}>
                Record a check
              </Button>
            </>
          }
          bodyClassName="divide-y divide-line"
        >
          <FormError message={error} />
          {checks?.length === 0 && <p className="p-5 text-sm text-muted">Checks are listed here.</p>}
          {checks?.map((check) => (
            <div key={check.id} className="px-5 py-3 text-sm">
              <div className="text-ink">{formatDateTime(check.checkedAt)}</div>
              <div className="text-muted">{check.note || check.portalName}</div>
            </div>
          ))}
        </Card>
      </div>
      {modal === 'check' && <RecordCheckModal {...common} onSaved={saved('Check recorded')} save={(note) => api.staff.recordCheck(property.id, note)} />}
      {modal === 'flag' && <FlagMutationModal {...common} onSaved={saved('Flagged. The owner sees it now.')} save={(flag) => api.staff.flagMutation(property.id, flag)} />}
      {modal && typeof modal === 'object' && (
        <ResolveFlagModal {...common} mutation={modal} onSaved={saved(`${modal.reference} is closed`)} save={(outcome) => api.staff.resolveMutation(property.id, modal.id, outcome)} />
      )}
    </div>
  );
}

/* ---------- Legal ---------- */

function LegalTab({ property }: { property: PropertyRecord }) {
  const { run, ask, putPlot, now } = useAdmin();
  const clear = useClear(property);
  const [confirming, setConfirming] = useState(false);
  const { legal } = property;
  const status = getCaveatStatus(legal, now);
  const removeRecord = async () => {
    const yes = await ask({
      title: 'Remove this caveat record?',
      message: 'Use this only when it was entered by mistake. The owner will see that no caveat is on file.',
      action: 'Remove record',
      danger: true
    });
    if (yes) clear('caveat', 'Caveat record removed');
  };
  return (
    <div className="space-y-6">
      {legal.renewalRequestedAt && (
        <Notice clear="Clear this request" onClear={() => clear('renewal-request', 'Request cleared')}>
          The owner asked for a caveat {formatRelative(legal.renewalRequestedAt, now)}. Once it is lodged, record it below.
        </Notice>
      )}
      <Card
        title="Court caveat"
        description={`A caveat lasts ${CAVEAT_VALIDITY_DAYS} days from the day it is lodged.`}
        action={
          <>
            {!legal.renewalRequestedAt && (
              <Button size="sm" onClick={() => void run(async () => putPlot(await ownerApi.requestCaveatRenewal(property.id)), 'The advocate is asked')}>
                Ask the advocate
              </Button>
            )}
            <Button size="sm" variant="primary" onClick={() => setConfirming(true)}>
              Record a caveat
            </Button>
          </>
        }
      >
        <KeyValueList
          items={[
            { label: 'Status', value: { NONE: 'None on file', ACTIVE: 'In force', EXPIRING: 'Lapses soon', EXPIRED: 'Lapsed' }[status.state] },
            { label: 'Court', value: legal.caveat?.court ?? '–' },
            { label: 'Lodged', value: legal.caveat ? formatDate(legal.caveat.lodgedOn) : '–' },
            { label: 'Lapses', value: status.expiresOn ? formatDate(status.expiresOn) : '–' },
            { label: 'Advocate', value: `${legal.advocateName}${legal.enrolmentNumber ? ` (${legal.enrolmentNumber})` : ''}` },
            { label: 'Courts for this plot', value: legal.courts || '–' }
          ]}
        />
        {legal.caveat && (
          <Button size="sm" variant="ghost" className="mt-4 -ml-3 !text-bad" onClick={() => void removeRecord()}>
            Remove this record
          </Button>
        )}
      </Card>
      {confirming && (
        <ConfirmCaveatModal
          property={property}
          onClose={() => setConfirming(false)}
          onSaved={(updated) => {
            putPlot(updated);
            void run(() => Promise.resolve(), 'Caveat recorded');
          }}
          save={(court, lodgedOn) => api.staff.confirmCaveat(property.id, court, lodgedOn)}
        />
      )}
    </div>
  );
}

/* ---------- Owner ---------- */

function OwnerTab({ plot }: { plot: StaffProperty }) {
  const { property } = plot;
  const { owner } = property;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      <div className="space-y-6">
        <Card title="Owner">
          <KeyValueList
            items={[
              { label: 'Name', value: owner.name },
              {
                label: 'Email',
                value: (
                  <a href={`mailto:${plot.ownerEmail ?? owner.email}`} className="underline underline-offset-4 break-all">
                    {plot.ownerEmail ?? owner.email}
                  </a>
                )
              },
              { label: 'Phone', value: owner.phone || '–' },
              { label: 'Lives in', value: `${owner.overseasCity}, ${owner.overseasCountry}` },
              { label: 'Time zone', value: owner.timeZone.replace('_', ' ') }
            ]}
          />
        </Card>
        <Notifications property={property} />
      </div>
      <AccessAndSharesCard property={property} />
    </div>
  );
}

/** How the owner hears about this plot. A WhatsApp number can only be confirmed by the owner. */
function Notifications({ property }: { property: PropertyRecord }) {
  const { run } = useAdmin();
  const [saved, setSaved] = useState<NotificationPreference | null>(null);
  const [form, setForm] = useState<NotificationPreference | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    ownerApi
      .getNotificationPrefs(property.id)
      .then((preference) => {
        if (!active) return;
        setSaved(preference);
        setForm(preference);
      })
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, [property.id]);

  const set = (patch: Partial<NotificationPreference>) => setForm((current) => current && { ...current, ...patch });
  const save = async (event: FormEvent) => {
    event.preventDefault();
    await run(async () => {
      const next = await ownerApi.saveNotificationPrefs(property.id, form!);
      setSaved(next);
      setForm(next);
    }, 'Notifications saved');
  };

  return (
    <Card title="How they hear from you">
      <FormError message={error} />
      {form && (
        <form onSubmit={(event) => void save(event)} className="space-y-4">
          <Switch label="Email" checked={form.emailEnabled} onChange={(emailEnabled) => set({ emailEnabled })} />
          <Switch
            label="WhatsApp"
            hint={form.whatsappVerifiedAt ? form.whatsappPhoneE164 : 'The owner turns this on and confirms their number from their own account.'}
            disabled={!form.whatsappVerifiedAt}
            checked={form.whatsappEnabled && Boolean(form.whatsappVerifiedAt)}
            onChange={(whatsappEnabled) => set({ whatsappEnabled })}
          />
          <SelectField label="Summary by email" value={form.digestCadence} onChange={(e) => set({ digestCadence: e.target.value as NotificationPreference['digestCadence'] })}>
            <option value="weekly">Every week</option>
            <option value="daily">Every day</option>
            <option value="off">Never</option>
          </SelectField>
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Quiet from" type="time" value={form.quietHoursStart ?? ''} onChange={(e) => set({ quietHoursStart: e.target.value || null })} />
            <TextField label="Quiet until" type="time" value={form.quietHoursEnd ?? ''} onChange={(e) => set({ quietHoursEnd: e.target.value || null })} />
          </div>
          <Switch label="Urgent alerts at any hour" hint="Sent even during quiet hours." checked={form.bypassQuietForCritical} onChange={(bypassQuietForCritical) => set({ bypassQuietForCritical })} />
          <Button type="submit" variant="primary" size="sm" disabled={JSON.stringify(form) === JSON.stringify(saved)}>
            Save
          </Button>
        </form>
      )}
    </Card>
  );
}

/* ---------- Timeline ---------- */

const CATEGORY: Record<ActivityCategory, string> = { INSPECTION: 'Visit', REGISTRY: 'Land record', LEGAL: 'Legal', CAMERA: 'Camera', SYSTEM: 'General' };
const SEVERITY: Record<ActivitySeverity, string> = { INFO: 'For information', SUCCESS: 'Good news', WARNING: 'Needs attention', ALERT: 'Urgent' };
const EVIDENCE: Record<AdminEvidence['kind'], string> = {
  CAMERA_INCIDENT: 'Camera alert',
  CAMERA_TAMPER: 'Camera tampering',
  HEARTBEAT_OFFLINE: 'Camera went silent',
  BASELINE_APPROVED: 'Comparison picture approved',
  INSPECTION_VISIT: 'Inspection'
};

function TimelineTab({ property }: { property: PropertyRecord }) {
  const { run, putPlot, now } = useAdmin();
  const empty = { category: 'SYSTEM' as ActivityCategory, severity: 'INFO' as ActivitySeverity, title: '', description: '' };
  const [note, setNote] = useState(empty);
  const [busy, setBusy] = useState(false);
  const { list: evidence } = useList<AdminEvidence>(adminApi.evidence, property);
  const newest = useMemo(() => [...(evidence ?? [])].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)), [evidence]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    if (await run(async () => putPlot(await adminApi.addNote(property.id, note)), 'Added. The owner can see it now.')) setNote(empty);
    setBusy(false);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_1fr] gap-6 items-start">
      <Card title="Timeline" description="What the owner sees.">
        <ActivityList events={property.activity} now={now} />
      </Card>
      <div className="space-y-6">
        <Card title="Add an update">
          <form onSubmit={(event) => void add(event)} className="space-y-3">
            <TextField label="Heading" required maxLength={120} value={note.title} onChange={(e) => setNote({ ...note, title: e.target.value })} />
            <TextArea label="What happened" required rows={4} maxLength={800} value={note.description} onChange={(e) => setNote({ ...note, description: e.target.value })} />
            <div className="grid grid-cols-2 gap-3">
              <SelectField label="About" value={note.category} onChange={(e) => setNote({ ...note, category: e.target.value as ActivityCategory })}>
                {Object.entries(CATEGORY).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </SelectField>
              <SelectField label="Importance" value={note.severity} onChange={(e) => setNote({ ...note, severity: e.target.value as ActivitySeverity })}>
                {Object.entries(SEVERITY).map(([value, name]) => (
                  <option key={value} value={value}>
                    {name}
                  </option>
                ))}
              </SelectField>
            </div>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Adding…' : 'Add to the timeline'}
            </Button>
          </form>
        </Card>
        <Card title="Signed records" description="Kept for good, so anyone can check they haven’t been changed." bodyClassName="divide-y divide-line max-h-96 overflow-y-auto">
          {newest.length === 0 && <p className="p-5 text-sm text-muted">None yet. Every inspection and confirmed alert adds one.</p>}
          {newest.map((record) => (
            <div key={record.id} className="px-5 py-3 text-sm">
              <div className="text-ink">{EVIDENCE[record.kind]}</div>
              <div className="text-small text-muted">
                {formatDateTime(record.receivedAt)} · <span className="font-mono">{record.sha256.slice(0, 12)}</span>
              </div>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}
