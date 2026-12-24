import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Camera, Copy, KeyRound, Plus, Trash2 } from 'lucide-react';
import type { CameraCredentialMeta, CameraRecord, CameraVendorAdapter, CameraZone, SamplingProfile } from '@shared/camera';
import type { StaffProperty } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { FormError, SelectField, TextField } from '../ui/forms';
import { ZoneMaskEditorModal } from './ZoneMaskEditorModal';

interface CameraFleetModalProps {
  properties: StaffProperty[];
  isOps: boolean;
  onClose: () => void;
}

type FleetRow = { camera: CameraRecord; credentials: CameraCredentialMeta[]; zones: CameraZone[]; latestFrameUrl: string | null; baselineUrl: string | null };

export function CameraFleetModal({ properties, isOps, onClose }: CameraFleetModalProps) {
  const [rows, setRows] = useState<FleetRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [oneTimeToken, setOneTimeToken] = useState<{ cameraId: string; token: string } | null>(null);
  const [maskTarget, setMaskTarget] = useState<FleetRow | null>(null);

  const [propertyId, setPropertyId] = useState(properties[0]?.property.id ?? '');
  const [deviceModel, setDeviceModel] = useState('Hikvision DS-2XS6A25G0 4G Solar');
  const [vendorAdapter, setVendorAdapter] = useState<CameraVendorAdapter>('http_push');
  const [samplingProfile, setSamplingProfile] = useState<SamplingProfile>('solar_adaptive');
  const [carrier, setCarrier] = useState('Airtel IoT 4G');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.staff.listCameras());
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const data = await api.staff.listCameras();
        if (active) {
          setRows(data);
          setError(null);
        }
      } catch (err) {
        if (active) setError(errorMessage(err));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const register = async (e: FormEvent) => {
    e.preventDefault();
    if (!propertyId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.staff.createCamera(propertyId, { deviceModel, vendorAdapter, samplingProfile, carrier });
      setOneTimeToken({ cameraId: res.camera.id, token: res.oneTimeToken });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (cameraId: string) => {
    const res = await api.staff.rotateCameraToken(cameraId);
    setOneTimeToken({ cameraId, token: res.oneTimeToken });
    await load();
  };

  const revoke = async (cameraId: string, credId: string) => {
    await api.staff.revokeCameraToken(cameraId, credId);
    await load();
  };

  return (
    <>
      <Modal
        open
        onClose={onClose}
        size="xl"
        icon={<Camera className="w-4 h-4 text-ink-soft" />}
        title={`Camera fleet (${rows.length})`}
        footer={
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="p-6 space-y-6 text-sm">
          <FormError message={error} />

          {oneTimeToken && (
            <div className="rounded-xl border border-ok-line bg-ok-soft p-4 space-y-2">
              <div className="font-medium text-ok">One-time credential for {oneTimeToken.cameraId}</div>
              <p className="text-xs text-ink-soft">Copy this token now. Only its SHA-256 hash is stored; it will not be shown again.</p>
              <div className="flex items-center gap-2 font-mono text-xs bg-surface border border-line rounded-lg px-3 py-2 break-all">
                <span className="flex-1">{oneTimeToken.token}</span>
                <Button size="sm" variant="ghost" icon={<Copy className="w-3.5 h-3.5" />} onClick={() => void navigator.clipboard.writeText(oneTimeToken.token)}>
                  Copy
                </Button>
              </div>
              <pre className="text-xs bg-ink text-surface rounded-lg p-3 overflow-x-auto">
{`export PARIDHI_CAMERA_TOKEN="${oneTimeToken.token}"
python services/device-simulator/device_simulator.py --mode stream --scenario brick_dump`}
              </pre>
            </div>
          )}

          {isOps && properties.length > 0 && (
            <form onSubmit={(e) => void register(e)} className="rounded-xl border border-line bg-paper/60 p-4 space-y-3">
              <div className="eyebrow">Provision new camera</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <SelectField label="Plot" value={propertyId} onChange={(e) => setPropertyId(e.target.value)}>
                  {properties.map((sp) => (
                    <option key={sp.property.id} value={sp.property.id}>
                      {sp.property.name}
                    </option>
                  ))}
                </SelectField>
                <TextField label="Device model" value={deviceModel} onChange={(e) => setDeviceModel(e.target.value)} required />
                <TextField label="Carrier" value={carrier} onChange={(e) => setCarrier(e.target.value)} />
                <SelectField label="Adapter" value={vendorAdapter} onChange={(e) => setVendorAdapter(e.target.value as CameraVendorAdapter)}>
                  <option value="http_push">HTTP push (presigned R2)</option>
                  <option value="ftp_relay">FTPS / HTTP relay (Hikvision / Reolink)</option>
                  <option value="rtsp_pull">RTSP pull sampler</option>
                </SelectField>
                <SelectField label="Sampling profile" value={samplingProfile} onChange={(e) => setSamplingProfile(e.target.value as SamplingProfile)}>
                  <option value="solar_adaptive">Solar adaptive (20s day / 90s night)</option>
                  <option value="rtsp_continuous">RTSP continuous (3s day / 6s night)</option>
                  <option value="low_power_monsoon">Low-power monsoon</option>
                  <option value="pir_only">PIR wake only</option>
                </SelectField>
              </div>
              <div className="flex justify-end">
                <Button type="submit" variant="primary" size="sm" disabled={busy} icon={<Plus className="w-3.5 h-3.5" />}>
                  {busy ? 'Provisioning…' : 'Register & mint token'}
                </Button>
              </div>
            </form>
          )}

          {rows.length === 0 ? (
            <p className="text-muted">No cameras provisioned yet.</p>
          ) : (
            <ul className="divide-y divide-line border border-line rounded-xl overflow-hidden bg-surface">
              {rows.map((row) => (
                <li key={row.camera.id} className="p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-ink">
                        {row.camera.id} <span className="text-muted font-normal">· {row.camera.deviceModel}</span>
                      </div>
                      <div className="text-xs font-mono text-faint">
                        {row.camera.propertyId} · {row.camera.vendorAdapter} · {row.camera.samplingProfile} · {row.zones.length} zone(s)
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={row.camera.onlineState === 'online' ? 'ok' : row.camera.onlineState === 'degraded' ? 'warn' : 'neutral'}>
                        {row.camera.onlineState}
                      </Badge>
                      {isOps && (
                        <>
                          <Button size="sm" variant="secondary" onClick={() => setMaskTarget(row)}>
                            Areas to watch or hide
                          </Button>
                          <Button size="sm" variant="ghost" icon={<KeyRound className="w-3.5 h-3.5" />} onClick={() => void rotate(row.camera.id)}>
                            Rotate key
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  {isOps && row.credentials.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {row.credentials.map((cred) => (
                        <span key={cred.id} className="inline-flex items-center gap-1.5 text-xs font-mono rounded-md border border-line px-2 py-0.5 bg-paper/50">
                          {cred.keyIdentifier} ({cred.status})
                          {cred.status !== 'revoked' && (
                            <button
                              type="button"
                              title="Revoke credential immediately"
                              onClick={() => void revoke(row.camera.id, cred.id)}
                              className="text-bad hover:opacity-70 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>

      {maskTarget && (
        <ZoneMaskEditorModal
          camera={maskTarget.camera}
          initialZones={maskTarget.zones}
          referenceImageUrl={maskTarget.baselineUrl ?? maskTarget.latestFrameUrl}
          onClose={() => setMaskTarget(null)}
          onSaved={() => {
            setMaskTarget(null);
            void load();
          }}
        />
      )}
    </>
  );
}
