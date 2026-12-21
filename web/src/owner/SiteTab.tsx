import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BatteryCharging, Bell, Camera, Clock, Compass, EyeOff, Play, Radio, TowerControl } from 'lucide-react';
import type { CameraView, EnrichedCameraIncident } from '@shared/camera';
import { bearingDegrees, distanceMeters, formatQuadrantBearing } from '@shared/domain';
import type { CameraPod, PropertyRecord } from '@shared/types';
import { formatDate, formatDateTime, formatMeters, formatRelative } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, EmptyState } from '../ui/Card';
import { CameraIncidentsPanel } from './CameraIncidentsPanel';
import { DiffSlider } from './DiffSlider';
import { NotificationPrefsModal } from './NotificationPrefsModal';
import { useOwnerApi } from './ownerApi';
import { PropertyDigestCard } from './PropertyDigestCard';
import { SurveyPlate } from './SurveyPlate';

const DEMO_FUNNEL_STEPS = [
  { stage: 'Stage 0 · Sampler & Liveness', detail: 'Bounded-jitter 320×180 WebP probe pulled (6 KB). Lens clear, pole tilt 0.2°, CMOS grain confirmed (not frozen).' },
  { stage: 'DPDP Privacy Mask', detail: 'Public approach road band zeroed out in volatile RAM before saving or running inference.' },
  { stage: 'Stage 1 · Dual-Timescale CV Gate', detail: 'Wind-sway aligned (3.1 px). Lab luminance normalized so cloud shadows cancel. Slow structural diff flagged 4.2% change in NE Peg P1 zone.' },
  { stage: 'Stage 2 · ONNX + Bypass', detail: 'No person or vehicle detected — but slow structural diff persisted across 2 frames, bypassing YOLO straight to deep screening.' },
  { stage: 'Stage 3 · VLM Contact Sheet', detail: '2×2 diff pack (baseline, current, burst, crop) analyzed. Classification: MATERIAL_DUMPING (0.91 confidence, $0.0005).' },
  { stage: 'Stage 4 · Ops Queue & Outbox', detail: 'Incident queued in /staff triage; confirmed events lock frame in R2 WORM, seal Ed25519 hash chain, and alert owner.' }
];

export function SiteTab({
  property,
  now,
  onIncidentsChange
}: {
  property: PropertyRecord;
  now: Date;
  onIncidentsChange?: (incidents: EnrichedCameraIncident[]) => void;
}) {
  const ownerApi = useOwnerApi();
  const { location } = property;
  const pegs = location.boundaryPegs;
  const [cameraViews, setCameraViews] = useState<CameraView[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);
  const [incidents, setIncidents] = useState<EnrichedCameraIncident[]>([]);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const onIncidentsChangeRef = useRef(onIncidentsChange);
  useEffect(() => {
    onIncidentsChangeRef.current = onIncidentsChange;
  }, [onIncidentsChange]);

  useEffect(() => {
    let active = true;
    ownerApi
      .listCameras(property.id)
      .then((list) => {
        if (active) setCameraViews(list);
      })
      .catch(() => {
        // Gracefully fall back to property.camera projection when camera store is unavailable.
      });
    ownerApi
      .listIncidents(property.id)
      .then((list) => {
        if (active) {
          setIncidents(list);
          onIncidentsChangeRef.current?.(list);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [ownerApi, property.id]);

  const primaryView =
    cameraViews.find((v) => v.camera.id === selectedCameraId) ?? cameraViews[0] ?? null;
  const visibleIncidents =
    cameraViews.length > 1 && selectedCameraId
      ? incidents.filter((inc) => inc.cameraId === selectedCameraId)
      : incidents;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-[1.4fr_1fr] gap-6 items-start">
        <Card title="Survey plan" description="Drawn to scale from the surveyed corner pegs. North is up." icon={<Compass className="w-5 h-5" />} bodyClassName="p-0">
          <SurveyPlate
            location={location}
            surveyNumber={property.surveyNumber}
            pegsIntact={property.inspection.latestVisit?.boundaryPegsIntact ?? true}
          />
        </Card>

        <Card title="Corner pegs" description={`Surveyed area ${property.areaAcres.toFixed(3)} acres`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left">
                <th className="eyebrow font-medium pb-2">Peg</th>
                <th className="eyebrow font-medium pb-2">Position</th>
                <th className="eyebrow font-medium pb-2 text-right">To next</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {pegs.map((peg, i) => {
                const next = pegs[(i + 1) % pegs.length];
                return (
                  <tr key={peg.id}>
                    <td className="py-2.5 pr-3 font-medium text-ink whitespace-nowrap">
                      {peg.id} <span className="text-muted font-normal">{peg.corner}</span>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-ink-soft">
                      {peg.position.lat.toFixed(6)}, {peg.position.lng.toFixed(6)}
                    </td>
                    <td className="py-2.5 text-right whitespace-nowrap">
                      <div className="text-ink">{formatMeters(distanceMeters(peg.position, next.position))}</div>
                      <div className="text-xs text-faint font-mono">{formatQuadrantBearing(bearingDegrees(peg.position, next.position))}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div className="eyebrow mt-6 mb-2">Neighbours</div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            {(['north', 'east', 'south', 'west'] as const).map((side) => (
              <div key={side}>
                <dt className="text-muted capitalize">{side}</dt>
                <dd className="text-ink">{location.boundaries[side] || '—'}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      {cameraViews.length > 1 && (
        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Select camera">
          {cameraViews.map((v, i) => {
            const active = (primaryView?.camera.id ?? '') === v.camera.id;
            return (
              <button
                key={v.camera.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelectedCameraId(v.camera.id)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors ${
                  active ? 'bg-ink text-surface border-ink' : 'bg-surface text-ink-soft border-line-strong hover:border-ink'
                }`}
              >
                Camera {i + 1} · {v.camera.id}
              </button>
            );
          })}
        </div>
      )}

      {property.camera || primaryView ? (
        <CameraCard
          camera={property.camera}
          view={primaryView}
          name={property.name}
          now={now}
          demo={ownerApi.demo}
          onOpenPrefs={() => setPrefsOpen(true)}
        />
      ) : (
        <Card title="Camera" icon={<Camera className="w-5 h-5" />}>
          <EmptyState icon={<Camera className="w-5 h-5" />} title="No camera installed">
            This plot is watched through monthly inspections and land record checks. Once a solar camera is installed,
            its photos and screening alerts will appear here.
          </EmptyState>
        </Card>
      )}

      {(property.camera || primaryView || visibleIncidents.length > 0) && (
        <CameraIncidentsPanel
          incidents={visibleIncidents}
          onRespond={async (incidentId, response) => {
            await ownerApi.respondIncident(property.id, incidentId, response);
            const refreshed = await ownerApi.listIncidents(property.id);
            setIncidents(refreshed);
            onIncidentsChange?.(refreshed);
          }}
        />
      )}

      <PropertyDigestCard property={property} now={now} />

      <NotificationPrefsModal property={property} open={prefsOpen} onClose={() => setPrefsOpen(false)} onSaved={() => undefined} />
    </div>
  );
}

function CameraCard({
  camera,
  view,
  name,
  now,
  demo,
  onOpenPrefs
}: {
  camera: CameraPod | null;
  view: CameraView | null;
  name: string;
  now: Date;
  demo: boolean;
  onOpenPrefs: () => void;
}) {
  const [mode, setMode] = useState<'compare' | 'latest' | 'baseline'>('compare');
  const [funnelStep, setFunnelStep] = useState<number>(-1);
  const latestUrl = view?.latestFrameUrl ?? camera?.latestSnapshot.url ?? null;
  const baselineUrl = view?.baselineUrl ?? camera?.baselineSnapshot.url ?? latestUrl;
  const latestAt = view?.latestFrameAt ?? camera?.latestSnapshot.capturedAt ?? now.toISOString();
  const baselineAt = view?.baselineAt ?? camera?.baselineSnapshot.capturedAt ?? latestAt;
  const shownUrl = mode === 'baseline' ? baselineUrl : latestUrl;
  const shownAt = mode === 'baseline' ? baselineAt : latestAt;
  const battery = view?.camera.batteryPct ?? camera?.batteryPercentage ?? null;
  const charging = view?.camera.solarCharging ?? camera?.solarCharging ?? false;
  const online = view ? view.camera.onlineState === 'online' : (camera?.online ?? false);
  const signalDbm = view?.camera.signalDbm ?? camera?.signalStrengthDbm ?? null;
  const tamperOk = view?.camera.tamperSwitchNormal ?? camera?.tamperSwitchNormal ?? true;
  const privacyMasked = view?.privacyMaskActive ?? true;
  const todayUsage = view?.todayUsage ?? null;
  const changeDetected = (view?.openIncidentCount ?? 0) > 0 || (camera?.changeDetected ?? false);
  const changeNotes =
    (view?.openIncidentCount ?? 0) > 0
      ? `${view!.openIncidentCount} camera event${view!.openIncidentCount === 1 ? '' : 's'} pending review or confirmed below.`
      : (camera?.changeNotes ?? 'Automated screening active. No persistent change detected.');
  const lastHeartbeat = view?.camera.lastHeartbeatAt ?? camera?.lastHeartbeatAt ?? null;
  const hasBothImages = Boolean(baselineUrl && latestUrl);

  return (
    <Card
      title="Camera"
      description={view?.camera.deviceModel ?? camera?.deviceModel ?? 'Provisioned camera'}
      icon={<Camera className="w-5 h-5" />}
      action={
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" icon={<Bell className="w-3.5 h-3.5" />} onClick={onOpenPrefs}>
            Alerts
          </Button>
          <Badge tone={online ? 'ok' : 'warn'}>{online ? 'Online' : 'Offline'}</Badge>
        </div>
      }
      bodyClassName="p-0"
    >
      <div className="grid grid-cols-1 lg:grid-cols-[1.4fr_1fr]">
        <div className="flex flex-col bg-surface lg:border-r border-line">
          <div className="relative bg-ink flex-1 flex items-center justify-center min-h-[260px]">
            {!hasBothImages && !shownUrl ? (
              <div className="text-center p-8 text-surface/75 text-sm space-y-1">
                <Camera className="w-6 h-6 mx-auto opacity-70" />
                <div>Waiting for the camera&apos;s first snapshot</div>
              </div>
            ) : mode === 'compare' && baselineUrl && latestUrl ? (
              <DiffSlider
                beforeUrl={baselineUrl}
                afterUrl={latestUrl}
                beforeLabel={`Baseline · ${formatDate(baselineAt)}`}
                afterLabel={`Latest · ${formatDate(latestAt)}`}
                alt={`Camera view of ${name}`}
              />
            ) : shownUrl ? (
              <>
                <img src={shownUrl} alt={`Camera photo of ${name}, ${formatDateTime(shownAt)}`} className="w-full aspect-[4/3] object-cover" />
                <div className="absolute top-3 left-3 bg-surface/95 text-ink text-xs rounded-md px-2 py-1 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-muted" />
                  {formatDateTime(shownAt)}
                </div>
              </>
            ) : null}
          </div>
          {shownUrl && (
            <div className="flex items-center justify-center gap-1 bg-surface border-t border-line p-2 text-xs shrink-0">
              {(
                [
                  ['compare', 'Before / After'],
                  ['baseline', 'Baseline'],
                  ['latest', 'Latest']
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={mode === id}
                  onClick={() => setMode(id)}
                  className={`px-3 py-1 rounded-md cursor-pointer whitespace-nowrap ${mode === id ? 'bg-ink text-surface' : 'text-ink-soft hover:bg-sunken'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="p-5 space-y-5">
          <div className={`rounded-lg border p-3 ${changeDetected ? 'border-warn-line bg-warn-soft' : 'border-ok-line bg-ok-soft'}`}>
            <div className={`font-medium ${changeDetected ? 'text-warn' : 'text-ok'}`}>
              {changeDetected ? 'Change flagged for review' : 'No persistent change detected'}
            </div>
            <p className="text-sm text-ink-soft mt-0.5">{changeNotes}</p>
          </div>

          <dl className="grid grid-cols-2 gap-4 text-sm">
            <Telemetry icon={<BatteryCharging className="w-4 h-4" />} label="Battery" value={battery !== null ? `${Math.round(battery)}%` : '—'} note={charging ? 'Charging from solar' : 'On battery'} />
            <Telemetry icon={<Radio className="w-4 h-4" />} label="Network" value={view?.camera.carrier || camera?.carrier || '—'} note={signalDbm !== null ? `${signalDbm} dBm` : 'Waiting'} />
            <Telemetry
              icon={<TowerControl className="w-4 h-4" />}
              label="Mount"
              value={`${view?.camera.poleHeightMeters ?? camera?.poleHeightMeters ?? 4.5} m pole`}
              note={tamperOk ? 'Enclosure closed' : 'Tamper switch tripped'}
              warn={!tamperOk}
            />
            <Telemetry
              icon={<Clock className="w-4 h-4" />}
              label="Last heartbeat"
              value={lastHeartbeat ? formatRelative(lastHeartbeat, now) : 'Never'}
              note={`Profile: ${(view?.camera.samplingProfile ?? 'solar_adaptive').replace(/_/g, ' ')}`}
            />
          </dl>

          <div className="flex flex-col gap-1.5 pt-3 text-xs text-muted border-t border-line">
            {privacyMasked && (
              <span className="inline-flex items-center gap-1.5">
                <EyeOff className="w-3.5 h-3.5 text-ok shrink-0" />
                Neighbouring road masked (DPDP Act)
              </span>
            )}
            {todayUsage && (
              <span className="font-mono text-faint">
                {todayUsage.probesCount.toLocaleString()} probes · {todayUsage.vlmCalls} AI checks today
              </span>
            )}
          </div>

          {demo && (
            <div className="border-t border-line pt-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="eyebrow">Screening funnel walkthrough</span>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Play className="w-3 h-3" />}
                  onClick={() => setFunnelStep((s) => (s + 1 >= DEMO_FUNNEL_STEPS.length ? 0 : s + 1))}
                >
                  {funnelStep < 0 ? 'Start' : funnelStep + 1 >= DEMO_FUNNEL_STEPS.length ? 'Restart' : 'Next stage'}
                </Button>
              </div>
              {funnelStep >= 0 && (
                <div className="rounded-lg border border-line bg-paper/70 p-3 text-xs space-y-1">
                  <div className="font-medium text-ink">
                    {funnelStep + 1}/{DEMO_FUNNEL_STEPS.length} · {DEMO_FUNNEL_STEPS[funnelStep].stage}
                  </div>
                  <p className="text-muted leading-relaxed">{DEMO_FUNNEL_STEPS[funnelStep].detail}</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

function Telemetry({ icon, label, value, note, warn = false }: { icon: ReactNode; label: string; value: string; note: string; warn?: boolean }) {
  return (
    <div>
      <dt className="eyebrow flex items-center gap-1.5">
        {icon}
        {label}
      </dt>
      <dd className="text-ink mt-1">{value}</dd>
      <dd className={`text-xs ${warn ? 'text-bad' : 'text-muted'}`}>{note}</dd>
    </div>
  );
}
