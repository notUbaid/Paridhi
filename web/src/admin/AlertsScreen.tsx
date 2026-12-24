import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { FALSE_POSITIVE_REASONS, type EnrichedCameraIncident, type FalsePositiveReason, type IncidentStatus, type IncidentType, type ReviewVerdict } from '@shared/camera';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { formatDateTime } from '../format';
import { DiffSlider } from '../owner/DiffSlider';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { FormActions, FormError, SelectField, TextArea } from '../ui/forms';
import type { Tone } from '../ui/tone';
import { plotLink, useAdmin } from './context';
import { Filter, PageHeader } from './parts';

const WAITING: IncidentStatus[] = ['DETECTED', 'SCREENING', 'OPEN', 'OPS_TRIAGE'];
const REAL: IncidentStatus[] = ['CONFIRMED', 'INSPECTOR_DISPATCHED'];
const CLOSED: IncidentStatus[] = ['FALSE_POSITIVE', 'AUTHORIZED', 'RESOLVED'];
const VIEWS = { waiting: WAITING, real: REAL, closed: CLOSED };

const TYPE: Record<IncidentType, string> = {
  MATERIAL_DUMPING: 'Material dumped',
  VEHICLE_ON_PLOT: 'Vehicle on the plot',
  EXCAVATION_OR_GRADING: 'Digging or levelling',
  NEW_STRUCTURE: 'New structure',
  BOUNDARY_PEG_MOVED: 'Boundary peg moved',
  FENCE_OR_SIGN_DAMAGE: 'Fence or sign damaged',
  TRESPASS_PERSON: 'Person on the plot',
  CAMERA_TAMPER: 'Camera tampered with',
  HEARTBEAT_OFFLINE: 'Camera went silent',
  LENS_OBSCURED: 'Lens blocked',
  INCONCLUSIVE: 'Unclear'
};
const STATUS: Partial<Record<IncidentStatus, { words: string; tone: Tone }>> = {
  CONFIRMED: { words: 'Real', tone: 'bad' },
  INSPECTOR_DISPATCHED: { words: 'Inspector on the way', tone: 'warn' },
  FALSE_POSITIVE: { words: 'False alarm', tone: 'neutral' },
  AUTHORIZED: { words: 'Expected', tone: 'neutral' },
  RESOLVED: { words: 'Closed', tone: 'ok' }
};
const REASON: Record<FalsePositiveReason, string> = {
  swaying_foliage: 'Moving plants',
  cloud_shadow: 'Shadow of a cloud',
  livestock_cattle: 'Cattle',
  stray_animal: 'Another animal',
  passing_headlights: 'Headlights',
  rain_or_fog: 'Rain or fog',
  insect_or_spiderweb: 'Insect or spider web',
  authorized_person: 'Someone who may be there',
  neighbor_activity_outside_plot: 'Something next door',
  other: 'Something else'
};

/** What the cameras noticed: say whether it is real, then close it when it is dealt with. */
export default function AlertsScreen() {
  const { overview, run } = useAdmin();
  const [view, setView] = useState<keyof typeof VIEWS>('waiting');
  const [loaded, setLoaded] = useState<{ view: string; list: EnrichedCameraIncident[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ kind: 'false-alarm' | 'close'; alert: EnrichedCameraIncident } | null>(null);

  const load = useCallback(async () => ({ view, list: await api.staff.triageQueue(VIEWS[view]) }), [view]);
  useEffect(() => {
    let active = true;
    load()
      .then((next) => {
        if (!active) return;
        setLoaded(next);
        setError(null);
      })
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, [load]);

  const act = async (action: () => Promise<unknown>, done: string) => {
    const ok = await run(async () => {
      await action();
      setLoaded(await load());
    }, done);
    if (ok) setAsking(null);
    return ok;
  };
  const review = (alert: EnrichedCameraIncident, verdict: ReviewVerdict, done: string, extra: { falsePositiveReason?: FalsePositiveReason; dispatchInspector?: boolean } = {}) =>
    act(() => api.staff.reviewIncident(alert.id, { verdict, ...extra }), done);

  const list = loaded?.view === view ? loaded.list : null;
  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Alerts" />
      <Filter
        label="Which alerts"
        value={view}
        onChange={setView}
        options={[
          { id: 'waiting', label: 'To look at' },
          { id: 'real', label: 'Real, still open' },
          { id: 'closed', label: 'Closed' }
        ]}
      />
      <FormError message={error} />
      {!list && !error && <p className="text-muted">Loading…</p>}
      {list?.length === 0 && (
        <div className="rounded-card border border-line bg-surface shadow-card">
          <EmptyState icon={<ShieldAlert className="w-5 h-5" />} title={view === 'waiting' ? 'Nothing to look at' : view === 'real' ? 'No open problems' : 'Nothing closed yet'}>
            {view === 'waiting' && 'When a camera sees something new on a plot, it appears here with its pictures.'}
          </EmptyState>
        </div>
      )}
      <ul className="space-y-5">
        {list?.map((alert) => {
          const plot = [...overview.plots, ...overview.archived].find((p) => p.property.id === alert.propertyId)?.property;
          const newest = alert.frames[0]?.url ?? null;
          const status = STATUS[alert.status];
          return (
            <li key={alert.id} className="rounded-card border border-line bg-surface shadow-card overflow-hidden grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
              <div className="bg-sunken">
                {newest && alert.baselineUrl ? (
                  <DiffSlider beforeUrl={alert.baselineUrl} afterUrl={newest} beforeLabel="Before" afterLabel="Now" alt={alert.title} />
                ) : newest ? (
                  <img src={newest} alt={alert.title} className="w-full aspect-[4/3] object-cover" />
                ) : (
                  <div className="h-full min-h-28 flex items-center justify-center text-small text-muted">No picture with this alert</div>
                )}
              </div>
              <div className="p-5 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={alert.severity === 'CRITICAL' || alert.severity === 'HIGH' ? 'bad' : 'warn'}>{{ CRITICAL: 'Urgent', HIGH: 'Serious', MEDIUM: 'Medium', LOW: 'Minor' }[alert.severity]}</Badge>
                  {status && <Badge tone={status.tone}>{status.words}</Badge>}
                  <time dateTime={alert.createdAt} className="text-small text-muted sm:ml-auto">
                    {formatDateTime(alert.createdAt)}
                  </time>
                </div>
                <div>
                  <h2 className="font-display text-heading text-ink">{alert.title || TYPE[alert.incidentType]}</h2>
                  <p className="text-small text-muted">
                    {plot ? (
                      <a href={plotLink(plot.id, 'cameras')} className="text-ink underline underline-offset-4">
                        {plot.name}
                      </a>
                    ) : (
                      alert.propertyId
                    )}{' '}
                    · {alert.cameraId}
                  </p>
                </div>
                <p className="text-sm text-ink-soft">{alert.summary}</p>
                {alert.ownerResponse && (
                  <p className="text-sm text-ink">
                    The owner says: {{ authorized: 'this is expected.', not_me: 'this is not theirs.', acknowledged: 'they have seen it.' }[alert.ownerResponse]}
                  </p>
                )}
                {alert.falsePositiveReason && <p className="text-sm text-muted">Reason: {REASON[alert.falsePositiveReason as FalsePositiveReason] ?? alert.falsePositiveReason}</p>}
                {alert.resolutionNote && <p className="text-sm text-muted">{alert.resolutionNote}</p>}
                <div className="flex flex-wrap gap-2 mt-auto pt-2">
                  {WAITING.includes(alert.status) && (
                    <>
                      <Button size="sm" variant="brand" onClick={() => void review(alert, 'confirmed', 'Marked as real. An inspector is asked to go.', { dispatchInspector: true })}>
                        Real: send the inspector
                      </Button>
                      <Button size="sm" onClick={() => void review(alert, 'confirmed', 'Marked as real')}>
                        Real
                      </Button>
                      <Button size="sm" onClick={() => setAsking({ kind: 'false-alarm', alert })}>
                        False alarm
                      </Button>
                      <Button size="sm" onClick={() => void review(alert, 'authorized', 'Marked as expected')}>
                        Expected
                      </Button>
                    </>
                  )}
                  {REAL.includes(alert.status) && (
                    <Button size="sm" variant="primary" onClick={() => setAsking({ kind: 'close', alert })}>
                      Close this alert
                    </Button>
                  )}
                  {(alert.status === 'FALSE_POSITIVE' || alert.status === 'AUTHORIZED') && alert.firstFrameId && (
                    <Button
                      size="sm"
                      onClick={() =>
                        void act(
                          () => api.staff.promoteBaseline(alert.cameraId, alert.firstFrameId!, alert.latestScreening?.cvMetrics?.lightingRegime ?? 'day_clear'),
                          'New pictures are now compared with this one'
                        )
                      }
                    >
                      Compare new pictures with this one
                    </Button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {asking?.kind === 'false-alarm' && (
        <FalseAlarmWindow onClose={() => setAsking(null)} onSubmit={(falsePositiveReason) => review(asking.alert, 'false_positive', 'Marked as a false alarm', { falsePositiveReason })} />
      )}
      {asking?.kind === 'close' && (
        <CloseWindow onClose={() => setAsking(null)} onSubmit={(note) => act(() => api.staff.resolveIncident(asking.alert.id, note), 'Alert closed')} />
      )}
    </div>
  );
}

function FalseAlarmWindow({ onClose, onSubmit }: { onClose: () => void; onSubmit: (reason: FalsePositiveReason) => Promise<boolean> }) {
  const [reason, setReason] = useState<FalsePositiveReason>('swaying_foliage');
  const [busy, setBusy] = useState(false);
  return (
    <Modal open size="md" title="What was it?" onClose={onClose}>
      <form
        className="p-5 sm:p-6 space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void onSubmit(reason).then(() => setBusy(false));
        }}
      >
        <SelectField label="Reason" hint="This helps make fewer false alarms." value={reason} onChange={(e) => setReason(e.target.value as FalsePositiveReason)}>
          {FALSE_POSITIVE_REASONS.map((value) => (
            <option key={value} value={value}>
              {REASON[value]}
            </option>
          ))}
        </SelectField>
        <FormActions busy={busy} submitLabel="False alarm" onCancel={onClose} />
      </form>
    </Modal>
  );
}

function CloseWindow({ onClose, onSubmit }: { onClose: () => void; onSubmit: (note: string) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal open size="md" title="Close this alert" onClose={onClose}>
      <form
        className="p-5 sm:p-6 space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void onSubmit(note.trim()).then(() => setBusy(false));
        }}
      >
        <TextArea label="How it ended" required minLength={3} maxLength={500} placeholder="e.g. The bricks were cleared and the pegs are in place." value={note} onChange={(e) => setNote(e.target.value)} />
        <FormActions busy={busy} submitLabel="Close alert" onCancel={onClose} />
      </form>
    </Modal>
  );
}
