import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Camera, ImageOff, MoreHorizontal, Plus, RefreshCw, Router } from 'lucide-react';
import type { CameraLink, CameraMethod } from '@shared/admin';
import type { CameraCredentialMeta, CameraRecord, CameraZone, SamplingProfile } from '@shared/camera';
import type { PropertyRecord } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { formatDate, formatRelative } from '../format';
import { ZoneMaskEditorModal } from '../staff/ZoneMaskEditorModal';
import { Badge } from '../ui/Badge';
import { Button, buttonClass } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { FormActions, FormError, SelectField, TextField } from '../ui/forms';
import { Menu, MenuItem } from '../ui/Menu';
import type { Tone } from '../ui/tone';
import { adminApi } from './adminApi';
import { plotLink, useAdmin } from './context';
import { CopyBox, Filter, PageHeader, Switch } from './parts';

interface CameraRow {
  camera: CameraRecord;
  credentials: CameraCredentialMeta[];
  zones: CameraZone[];
  latestFrameUrl: string | null;
  baselineUrl: string | null;
  link: CameraLink | null;
}

/** All cameras with their addresses. */
function useCameras() {
  const [state, setState] = useState<{ rows: CameraRow[] | null; canLink: boolean; error: string | null }>({ rows: null, canLink: true, error: null });

  const load = useCallback(async () => {
    try {
      const [cameras, { available, links }] = await Promise.all([api.staff.listCameras(), adminApi.cameraLinks()]);
      return { rows: cameras.map((row) => ({ ...row, link: links.find((link) => link.cameraId === row.camera.id) ?? null })), canLink: available, error: null };
    } catch (error) {
      return { rows: null, canLink: true, error: errorMessage(error) };
    }
  }, []);
  const refresh = useCallback(async () => {
    const next = await load();
    setState((current) => (next.rows ? next : { ...current, error: next.error }));
  }, [load]);

  useEffect(() => {
    let active = true;
    const update = () => void load().then((next) => active && setState((current) => (next.rows ? next : { ...current, error: next.error })));
    update();
    const timer = window.setInterval(() => !document.hidden && update(), 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [load]);

  return { ...state, refresh };
}

export default function CamerasScreen() {
  const { overview } = useAdmin();
  const { rows, canLink, error, refresh } = useCameras();
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<'all' | 'trouble' | 'retired'>('all');
  const inUse = rows?.filter((row) => row.camera.status !== 'decommissioned') ?? [];
  const trouble = inUse.filter((row) => row.camera.status === 'active' && (row.camera.onlineState !== 'online' || row.link?.status === 'failed'));
  const retired = rows?.filter((row) => row.camera.status === 'decommissioned') ?? [];
  const shown = { all: inUse, trouble, retired }[view];

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Cameras">
        <Button variant="brand" icon={<Plus className="w-4 h-4" />} disabled={overview.plots.length === 0} onClick={() => setAdding(true)}>
          Add a camera
        </Button>
      </PageHeader>
      <FormError message={error} />
      {!canLink && <FormError message="Connecting cameras by their address isn’t set up on this server yet." />}
      {rows && rows.length > 0 && (
        <Filter
          label="Which cameras"
          value={view}
          onChange={setView}
          options={[
            { id: 'all', label: 'In use', count: inUse.length },
            { id: 'trouble', label: 'Not working', count: trouble.length },
            { id: 'retired', label: 'Retired', count: retired.length }
          ]}
        />
      )}
      {!rows && !error && <p className="text-muted">Loading…</p>}
      {rows && shown.length === 0 && (
        <div className="rounded-card border border-line bg-surface shadow-card">
          <EmptyState icon={<Camera className="w-5 h-5" />} title={rows.length === 0 ? 'No cameras yet' : view === 'trouble' ? 'All cameras are working' : 'None here'}>
            {rows.length === 0 && 'Add one, then connect it with its IP address.'}
          </EmptyState>
        </div>
      )}
      <CameraList rows={shown} canLink={canLink} refresh={refresh} showPlot />
      {adding && <AddCamera plots={overview.plots.map((plot) => plot.property)} canLink={canLink} onClose={() => setAdding(false)} onAdded={refresh} />}
    </div>
  );
}

/** The cameras of one plot, inside its own screen. */
export function PlotCameras({ property }: { property: PropertyRecord }) {
  const { run, putPlot } = useAdmin();
  const { rows, canLink, error, refresh } = useCameras();
  const [adding, setAdding] = useState(false);
  const mine = rows?.filter((row) => row.camera.propertyId === property.id) ?? [];
  return (
    <div className="space-y-5">
      <FormError message={error} />
      {property.camera?.changeDetected && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn-line bg-warn-soft px-4 py-3 text-sm text-ink-soft">
          <p className="min-w-0 flex-1 basis-60">The weekly comparison saw a change. {property.camera.changeNotes}</p>
          <Button size="sm" onClick={() => void run(async () => putPlot(await adminApi.clear(property.id, 'camera-change')), 'Marker cleared')}>
            Clear this marker
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <a href="#alerts" className="text-sm text-ink underline underline-offset-4">
          See camera alerts
        </a>
        <Button variant="primary" size="sm" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setAdding(true)}>
          Add a camera
        </Button>
      </div>
      {rows && mine.length === 0 && (
        <div className="rounded-card border border-line bg-surface shadow-card">
          <EmptyState icon={<Camera className="w-5 h-5" />} title="No camera on this plot yet">
            A plot can also be looked after with visits alone.
          </EmptyState>
        </div>
      )}
      <CameraList rows={mine} canLink={canLink} refresh={refresh} />
      {adding && <AddCamera plots={[property]} canLink={canLink} onClose={() => setAdding(false)} onAdded={refresh} />}
    </div>
  );
}

/* ---------- One camera ---------- */

type Window = 'address' | 'settings' | 'keys' | 'areas';

function CameraList({ rows, canLink, refresh, showPlot = false }: { rows: CameraRow[]; canLink: boolean; refresh: () => Promise<void>; showPlot?: boolean }) {
  return (
    <ul className="space-y-4">
      {rows.map((row) => (
        <CameraCard key={row.camera.id} row={row} canLink={canLink} refresh={refresh} showPlot={showPlot} />
      ))}
    </ul>
  );
}

function stateOf({ camera, link }: CameraRow): { tone: Tone; words: string } {
  if (camera.status === 'paused') return { tone: 'neutral', words: 'Paused' };
  if (camera.status === 'decommissioned') return { tone: 'neutral', words: 'Retired' };
  if (link?.status === 'failed') return { tone: 'bad', words: 'Can’t connect' };
  if (camera.status === 'provisioning' && !camera.lastHeartbeatAt) return { tone: 'neutral', words: 'Not connected yet' };
  return { online: { tone: 'ok' as Tone, words: 'Working' }, degraded: { tone: 'warn' as Tone, words: 'Weak' }, offline: { tone: 'bad' as Tone, words: 'Silent' } }[camera.onlineState];
}

const addressOf = (link: CameraLink) => `${link.host.includes(':') ? `[${link.host}]` : link.host}${link.port ? `:${link.port}` : ''}`;

function CameraCard({ row, canLink, refresh, showPlot }: { row: CameraRow; canLink: boolean; refresh: () => Promise<void>; showPlot: boolean }) {
  const { overview, now, run, ask } = useAdmin();
  const [open, setOpen] = useState<Window | null>(null);
  const [checking, setChecking] = useState(false);
  const { camera, link } = row;
  const picture = usePicture(row);
  const state = stateOf(row);
  const plot = [...overview.plots, ...overview.archived].find((p) => p.property.id === camera.propertyId)?.property;

  const check = async () => {
    setChecking(true);
    await run(() => adminApi.checkCamera(camera.id));
    await refresh();
    setChecking(false);
  };
  const setStatus = (status: CameraRecord['status'], done: string) => void run(async () => (await api.staff.updateCamera(camera.id, { status }), await refresh()), done);
  const retire = async () => {
    const yes = await ask({
      title: 'Retire this camera?',
      message: 'Use this when the camera is taken down. It is no longer watched, and its alerts and signed records are kept.',
      action: 'Retire camera'
    });
    if (yes) setStatus('decommissioned', 'Camera retired');
  };

  return (
    <li className="rounded-card border border-line bg-surface shadow-card grid grid-cols-1 sm:grid-cols-[15rem_minmax(0,1fr)]">
      <div className={`relative bg-sunken ${picture ? 'aspect-[4/3]' : 'aspect-[3/1]'} sm:aspect-auto sm:min-h-44 overflow-hidden rounded-t-card sm:rounded-tr-none sm:rounded-l-card`}>
        {picture ? (
          <img src={picture} alt={`Latest picture from ${camera.deviceModel}`} className="absolute inset-0 w-full h-full object-cover" />
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-muted text-small">
            <ImageOff className="w-5 h-5" aria-hidden />
            No picture yet
          </div>
        )}
      </div>
      <div className="p-5 min-w-0 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-heading text-ink break-words">{camera.deviceModel}</h2>
            <p className="text-small text-muted break-words">
              {showPlot && plot && (
                <>
                  <a href={plotLink(plot.id, 'cameras')} className="text-ink underline underline-offset-4">
                    {plot.name}
                  </a>
                  {' · '}
                </>
              )}
              {camera.id}
            </p>
          </div>
          <Badge tone={state.tone}>{state.words}</Badge>
        </div>
        <dl className="text-sm grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          <dt className="text-muted">Address</dt>
          <dd className="text-ink break-all">{link ? addressOf(link) : 'Not set'}</dd>
          <dt className="text-muted">Last heard</dt>
          <dd className="text-ink">{camera.lastHeartbeatAt ? formatRelative(camera.lastHeartbeatAt, now) : 'Never'}</dd>
          {link?.status === 'failed' && (
            <>
              <dt className="text-muted">Problem</dt>
              <dd className="text-bad">{link.statusDetail}</dd>
            </>
          )}
        </dl>
        {camera.status !== 'decommissioned' && (
          <div className="flex flex-wrap items-center gap-2 mt-auto pt-1">
            {link && (
              <Button size="sm" variant="primary" disabled={checking} icon={<RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />} onClick={() => void check()}>
                {checking ? 'Checking…' : 'Check now'}
              </Button>
            )}
            <Button size="sm" variant={link ? 'secondary' : 'primary'} disabled={!canLink} icon={<Router className="w-3.5 h-3.5 max-sm:hidden" />} onClick={() => setOpen('address')}>
              {link ? 'Change address' : 'Connect by IP address'}
            </Button>
            <Button size="sm" onClick={() => setOpen('settings')}>
              Settings
            </Button>
            <Menu width="w-64" triggerLabel={`More for ${camera.deviceModel}`} triggerClassName={buttonClass('ghost', 'sm', '!px-2')} trigger={<MoreHorizontal className="w-4 h-4" />}>
              {(close) => {
                const item = (words: string, action: () => void) => (
                  <MenuItem
                    key={words}
                    onSelect={() => {
                      close();
                      action();
                    }}
                  >
                    <span className="text-sm text-ink">{words}</span>
                  </MenuItem>
                );
                return [
                  item('Areas to watch or hide', () => setOpen('areas')),
                  item('Keys for sending pictures', () => setOpen('keys')),
                  camera.status === 'paused' ? item('Start watching again', () => setStatus('active', 'Camera is on')) : item('Pause this camera', () => setStatus('paused', 'Camera paused')),
                  item('Retire this camera', () => void retire())
                ];
              }}
            </Menu>
          </div>
        )}
        {camera.status === 'decommissioned' && (
          <div className="mt-auto pt-1">
            <Button size="sm" onClick={() => setStatus('active', 'Camera is back in use')}>
              Use it again
            </Button>
          </div>
        )}
      </div>
      {open === 'address' && <AddressWindow camera={camera} link={link} onClose={() => setOpen(null)} onChanged={refresh} />}
      {open === 'settings' && <SettingsWindow camera={camera} linked={link !== null} onClose={() => setOpen(null)} onChanged={refresh} />}
      {open === 'keys' && <KeysWindow row={row} onClose={() => setOpen(null)} onChanged={refresh} />}
      {open === 'areas' && (
        <ZoneMaskEditorModal
          camera={camera}
          initialZones={row.zones}
          referenceImageUrl={row.baselineUrl ?? picture}
          onClose={() => setOpen(null)}
          onSaved={() => {
            setOpen(null);
            void run(refresh, 'Areas saved');
          }}
        />
      )}
    </li>
  );
}

/** The camera's latest picture: taken through its address, or sent by the camera itself. */
function usePicture({ camera, link, latestFrameUrl }: CameraRow): string | null {
  const [taken, setTaken] = useState<string | null>(null);
  const pictureAt = link?.pictureAt ?? null;
  useEffect(() => {
    if (!pictureAt) return;
    let url: string | null = null;
    let active = true;
    adminApi
      .picture(camera.id)
      .then((blob) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setTaken(url);
      })
      .catch(() => {});
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [camera.id, pictureAt]);
  return (pictureAt && taken) || latestFrameUrl;
}

/* ---------- Windows ---------- */

function AddCamera({ plots, canLink, onClose, onAdded }: { plots: PropertyRecord[]; canLink: boolean; onClose: () => void; onAdded: () => Promise<void> }) {
  const { run } = useAdmin();
  const [form, setForm] = useState({ propertyId: plots[0].id, deviceModel: '', carrier: '', byAddress: canLink });
  const [added, setAdded] = useState<{ camera: CameraRecord; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api.staff.createCamera(form.propertyId, {
        deviceModel: form.deviceModel.trim(),
        carrier: form.carrier.trim(),
        vendorAdapter: form.byAddress ? 'rtsp_pull' : 'http_push',
        samplingProfile: 'solar_adaptive'
      });
      setAdded({ camera: result.camera, token: result.oneTimeToken });
      await run(onAdded);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (added && form.byAddress) return <AddressWindow camera={added.camera} link={null} onClose={onClose} onChanged={onAdded} />;
  if (added) {
    return (
      <Modal open size="md" title="Camera added" onClose={onClose} footer={<Button variant="primary" className="ml-auto" onClick={onClose}>Done</Button>}>
        <div className="p-5 sm:p-6 space-y-4 text-sm text-ink-soft">
          <p>Give the camera this key so it can send its pictures. Copy it now: it isn’t shown again.</p>
          <CopyBox label="Camera ID" text={added.camera.id} />
          <CopyBox label="Key" text={added.token} />
        </div>
      </Modal>
    );
  }
  return (
    <Modal open size="md" title="Add a camera" onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} className="p-5 sm:p-6 space-y-4">
        {plots.length > 1 && (
          <SelectField label="Plot" value={form.propertyId} onChange={(e) => setForm({ ...form, propertyId: e.target.value })}>
            {plots.map((plot) => (
              <option key={plot.id} value={plot.id}>
                {plot.name}
              </option>
            ))}
          </SelectField>
        )}
        <TextField label="Name or model" required maxLength={120} placeholder="e.g. North corner, Hikvision solar" value={form.deviceModel} onChange={(e) => setForm({ ...form, deviceModel: e.target.value })} />
        <TextField label="SIM or network" maxLength={60} placeholder="e.g. Airtel 4G" value={form.carrier} onChange={(e) => setForm({ ...form, carrier: e.target.value })} />
        <SelectField label="How it connects" value={form.byAddress ? 'address' : 'push'} onChange={(e) => setForm({ ...form, byAddress: e.target.value === 'address' })}>
          <option value="address" disabled={!canLink}>
            By its IP address
          </option>
          <option value="push">It sends its pictures here by itself</option>
        </SelectField>
        <FormError message={error} />
        <FormActions busy={busy} submitLabel={form.byAddress ? 'Next: its address' : 'Add camera'} onCancel={onClose} />
      </form>
    </Modal>
  );
}

const METHODS: { id: CameraMethod | ''; label: string }[] = [
  { id: '', label: 'Find out by itself' },
  { id: 'onvif', label: 'ONVIF (most IP cameras)' },
  { id: 'http', label: 'A picture address (http)' },
  { id: 'rtsp', label: 'A video stream (RTSP)' }
];

function AddressWindow({ camera, link, onClose, onChanged }: { camera: CameraRecord; link: CameraLink | null; onClose: () => void; onChanged: () => Promise<void> }) {
  const { ask, run } = useAdmin();
  const [form, setForm] = useState({
    host: link?.host ?? '',
    port: link?.port ? String(link.port) : '',
    method: link?.method ?? '',
    path: link?.path ?? '',
    tls: link?.tls ?? false,
    keepLogin: link?.hasLogin ?? false,
    username: '',
    password: ''
  });
  const [phase, setPhase] = useState<'form' | 'checking'>('form');
  const [result, setResult] = useState<CameraLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<typeof form>) => setForm((current) => ({ ...current, ...patch }));
  const saved = result ?? link;
  const [hadLogin] = useState(link?.hasLogin ?? false);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    setPhase('checking');
    setError(null);
    try {
      await adminApi.saveAddress(camera.id, {
        host: form.host.trim(),
        port: form.port ? Number(form.port) : null,
        method: (form.method || null) as CameraMethod | null,
        path: form.path.trim() || null,
        tls: form.tls,
        keepLogin: form.keepLogin,
        ...(form.keepLogin ? {} : { username: form.username.trim(), password: form.password })
      });
      setResult(await adminApi.checkCamera(camera.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPhase('form');
      await run(onChanged);
    }
  };

  const removeAddress = async () => {
    const yes = await ask({ title: 'Remove this address?', message: 'The camera stays in the list but is no longer checked. Its saved login is deleted.', action: 'Remove address' });
    if (yes && (await run(async () => (await adminApi.removeAddress(camera.id), await onChanged()), 'Address removed'))) onClose();
  };

  if (result?.status === 'connected') {
    return (
      <Modal open size="md" title="Connected" onClose={onClose} footer={<Button variant="primary" className="ml-auto" onClick={onClose}>Done</Button>}>
        <div className="p-5 sm:p-6 space-y-4 text-ink-soft">
          <p>
            {camera.deviceModel} answered. It is checked every 10 minutes while the server runs, and you get an alert if it goes silent.
          </p>
          {result.pictureAt ? <TakenPicture cameraId={camera.id} /> : <p className="text-sm text-muted">It has a video stream. Pictures need its picture address too, which is in the camera’s manual.</p>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open size="md" title={link ? 'Change address' : 'Connect by IP address'} onClose={onClose}>
      <form onSubmit={(event) => void connect(event)} className="p-5 sm:p-6 space-y-4" autoComplete="off">
        <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
          <TextField label="IP address" required maxLength={253} placeholder="e.g. 49.36.10.20" autoCapitalize="none" spellCheck={false} value={form.host} onChange={(e) => set({ host: e.target.value })} />
          <TextField label="Port" type="number" min={1} max={65535} placeholder="Auto" value={form.port} onChange={(e) => set({ port: e.target.value })} />
        </div>
        {hadLogin && <Switch label="Keep the saved login" hint="Switch off to type a new one." checked={form.keepLogin} onChange={(keepLogin) => set({ keepLogin })} />}
        {!form.keepLogin && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <TextField label="Camera’s username" maxLength={64} autoComplete="off" autoCapitalize="none" spellCheck={false} value={form.username} onChange={(e) => set({ username: e.target.value })} />
            <TextField label="Camera’s password" type="password" maxLength={128} autoComplete="new-password" value={form.password} onChange={(e) => set({ password: e.target.value })} />
          </div>
        )}
        <details className="rounded-xl border border-line bg-paper/40 px-4 py-3" open={Boolean(link?.method || link?.path)}>
          <summary className="text-sm font-medium text-ink cursor-pointer">More options</summary>
          <div className="space-y-3 pt-3">
            <SelectField label="How to connect" value={form.method} onChange={(e) => set({ method: e.target.value as CameraMethod | '' })}>
              {METHODS.map((method) => (
                <option key={method.id} value={method.id}>
                  {method.label}
                </option>
              ))}
            </SelectField>
            <TextField label="Path" maxLength={300} placeholder="e.g. /snapshot.jpg" hint="From the camera’s manual. Leave empty to try the usual ones." value={form.path} onChange={(e) => set({ path: e.target.value })} />
            <Switch label="Secure connection (https)" checked={form.tls} onChange={(tls) => set({ tls })} />
          </div>
        </details>
        <p className="text-small text-muted">
          A camera on a 4G SIM or home network needs a public address from the network provider. Addresses starting with 192.168 or 10 only work while the server runs on the same network.
        </p>
        <FormError message={error ?? (phase === 'form' && result?.status === 'failed' ? `The address is saved, but the camera didn’t connect. ${result.statusDetail}` : null)} />
        <div className="flex flex-wrap items-center justify-between gap-2 pt-4 border-t border-line">
          {saved ? (
            <Button variant="ghost" className="-ml-3 !text-bad" onClick={() => void removeAddress()}>
              Remove address
            </Button>
          ) : (
            <span />
          )}
          <span className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button type="submit" variant="primary" disabled={phase === 'checking'}>
              {phase === 'checking' ? 'Connecting…' : 'Save and connect'}
            </Button>
          </span>
        </div>
      </form>
    </Modal>
  );
}

function TakenPicture({ cameraId }: { cameraId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let made: string | null = null;
    let active = true;
    adminApi
      .picture(cameraId)
      .then((blob) => {
        if (!active) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => {});
    return () => {
      active = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [cameraId]);
  return url ? <img src={url} alt="What the camera sees now" className="w-full rounded-xl border border-line" /> : <div className="aspect-video rounded-xl bg-sunken" />;
}

const PROFILES: Record<SamplingProfile, string> = {
  solar_adaptive: 'Normal, saving power at night',
  rtsp_continuous: 'As often as possible (mains power)',
  low_power_monsoon: 'Less often (cloudy weeks)',
  pir_only: 'Only when something moves'
};

function SettingsWindow({ camera, linked, onClose, onChanged }: { camera: CameraRecord; linked: boolean; onClose: () => void; onChanged: () => Promise<void> }) {
  const { run } = useAdmin();
  const [form, setForm] = useState({
    deviceModel: camera.deviceModel,
    carrier: camera.carrier,
    pole: String(camera.poleHeightMeters),
    heading: camera.headingDeg === null ? '' : String(camera.headingDeg),
    profile: camera.samplingProfile,
    perDay: String(camera.dailyVlmBudget),
    perHour: String(camera.hourlyVlmLimit),
    silentMinutes: String(Math.round(camera.offlineThresholdS / 60))
  });
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const ok = await run(async () => {
      await adminApi.saveCamera(camera.id, {
        deviceModel: form.deviceModel.trim(),
        carrier: form.carrier.trim(),
        poleHeightMeters: Number(form.pole),
        headingDeg: form.heading === '' ? null : Number(form.heading)
      });
      await api.staff.updateCamera(camera.id, {
        samplingProfile: form.profile,
        dailyVlmBudget: Number(form.perDay),
        hourlyVlmLimit: Number(form.perHour),
        ...(linked ? {} : { offlineThresholdS: Number(form.silentMinutes) * 60 })
      });
      await onChanged();
    }, 'Camera settings saved');
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal open size="md" title="Camera settings" onClose={onClose}>
      <form onSubmit={(event) => void save(event)} className="p-5 sm:p-6 space-y-4">
        <TextField label="Name or model" required maxLength={120} value={form.deviceModel} onChange={set('deviceModel')} />
        <TextField label="SIM or network" maxLength={60} value={form.carrier} onChange={set('carrier')} />
        <div className="grid grid-cols-2 gap-3 items-start">
          <TextField label="Pole height (metres)" type="number" required min={1} max={20} step="0.1" value={form.pole} onChange={set('pole')} />
          <TextField label="Faces (degrees)" type="number" min={0} max={360} hint="0 is north, 90 is east." value={form.heading} onChange={set('heading')} />
        </div>
        <SelectField label="How often it takes pictures" value={form.profile} onChange={set('profile')} hint={linked ? 'For cameras that send their own pictures. This one is checked every 10 minutes.' : undefined}>
          {Object.entries(PROFILES).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </SelectField>
        <div className="grid grid-cols-2 gap-3 items-start">
          <TextField label="Smart checks a day, at most" type="number" required min={0} max={1000} hint="Each one costs a little." value={form.perDay} onChange={set('perDay')} />
          <TextField label="Smart checks an hour, at most" type="number" required min={0} max={200} value={form.perHour} onChange={set('perHour')} />
        </div>
        {!linked && <TextField label="Alert me when silent for (minutes)" type="number" required min={1} max={120} value={form.silentMinutes} onChange={set('silentMinutes')} />}
        <FormActions busy={busy} submitLabel="Save" onCancel={onClose} />
      </form>
    </Modal>
  );
}

function KeysWindow({ row, onClose, onChanged }: { row: CameraRow; onClose: () => void; onChanged: () => Promise<void> }) {
  const { run, ask, now } = useAdmin();
  const [token, setToken] = useState<string | null>(null);
  const keys = useMemo(() => row.credentials.filter((key) => key.status !== 'revoked'), [row.credentials]);

  const renew = async () => {
    const yes = await ask({ title: 'Make a new key?', message: 'The old key keeps working for a short while, so you have time to put the new one in the camera.', action: 'Make a new key' });
    if (!yes) return;
    await run(async () => {
      setToken((await api.staff.rotateCameraToken(row.camera.id)).oneTimeToken);
      await onChanged();
    }, 'New key made');
  };
  const turnOff = async (key: CameraCredentialMeta) => {
    const yes = await ask({ title: 'Turn off this key?', message: 'A camera using it can’t send pictures any more. This works straight away.', action: 'Turn off', danger: true });
    if (yes) await run(async () => (await api.staff.revokeCameraToken(row.camera.id, key.id), await onChanged()), 'Key turned off');
  };

  return (
    <Modal open size="md" title="Keys for sending pictures" onClose={onClose}>
      <div className="p-5 sm:p-6 space-y-4 text-sm">
        <p className="text-ink-soft">A camera that sends its own pictures proves who it is with a key. Cameras connected by IP address don’t need one.</p>
        <CopyBox label="Camera ID" text={row.camera.id} />
        {token && <CopyBox label="New key. Copy it now: it isn’t shown again." text={token} />}
        {keys.length > 0 && (
          <ul className="rounded-xl border border-line divide-y divide-line">
            {keys.map((key) => (
              <li key={key.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="min-w-0">
                  <span className="block font-mono text-ink truncate">{key.keyIdentifier}</span>
                  <span className="block text-small text-muted">
                    {key.status === 'grace' && key.expiresAt ? `Old key, works until ${formatDate(key.expiresAt)}` : `Last used ${key.lastUsedAt ? formatRelative(key.lastUsedAt, now) : 'never'}`}
                  </span>
                </span>
                <Button size="sm" variant="danger" onClick={() => void turnOff(key)}>
                  Turn off
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button onClick={() => void renew()}>Make a new key</Button>
      </div>
    </Modal>
  );
}
