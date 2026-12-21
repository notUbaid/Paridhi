import { useEffect, useRef, useState } from 'react';
import { EyeOff, Trash2 } from 'lucide-react';
import type { CameraRecord, CameraZone, NormalizedPoint, ZoneType } from '@shared/camera';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { Button } from '../ui/Button';
import { FormError, SelectField, TextField } from '../ui/forms';

interface DraftZone {
  name: string;
  zoneType: ZoneType;
  polygon: NormalizedPoint[];
  minAreaPct: number;
  ssimDeltaThreshold: number;
}

const ZONE_COLORS: Record<ZoneType, { stroke: string; fill: string }> = {
  include_roi: { stroke: '#2f6b45', fill: 'rgba(47,107,69,0.18)' },
  boundary_peg: { stroke: '#c77700', fill: 'rgba(243,181,76,0.28)' },
  entrance_gate: { stroke: '#a73a35', fill: 'rgba(167,58,53,0.22)' },
  exclude_foliage: { stroke: '#6b5848', fill: 'rgba(107,88,72,0.28)' },
  exclude_privacy: { stroke: '#000000', fill: 'rgba(0,0,0,0.88)' }
};

interface ZoneMaskEditorModalProps {
  camera: CameraRecord;
  initialZones: CameraZone[];
  referenceImageUrl?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

/** Interactive Canvas polygon editor for plot ROI, peg-sensitive zones & DPDP black privacy masks. */
export function ZoneMaskEditorModal({ camera, initialZones, referenceImageUrl, onClose, onSaved }: ZoneMaskEditorModalProps) {
  const [zones, setZones] = useState<DraftZone[]>(
    initialZones.map((z) => ({
      name: z.name,
      zoneType: z.zoneType,
      polygon: z.polygon,
      minAreaPct: z.minAreaPct,
      ssimDeltaThreshold: z.ssimDeltaThreshold
    }))
  );
  const [draftPoints, setDraftPoints] = useState<NormalizedPoint[]>([]);
  const [zoneType, setZoneType] = useState<ZoneType>('exclude_privacy');
  const [zoneName, setZoneName] = useState('Public road mask');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bgImg, setBgImg] = useState<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!referenceImageUrl) return;
    let active = true;
    const primary = new Image();
    primary.crossOrigin = 'anonymous';
    primary.onload = () => {
      if (active) setBgImg(primary);
    };
    primary.onerror = () => {
      // Fallback when presigned R2/MinIO URL omits CORS headers (drawing works; canvas stays read-only).
      const fallback = new Image();
      fallback.onload = () => {
        if (active) setBgImg(fallback);
      };
      fallback.src = referenceImageUrl;
    };
    primary.src = referenceImageUrl;
    return () => {
      active = false;
    };
  }, [referenceImageUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);

    if (bgImg) {
      ctx.drawImage(bgImg, 0, 0, width, height);
    } else {
      ctx.fillStyle = '#e7e0cf';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.strokeStyle = bgImg ? 'rgba(255,255,255,0.18)' : 'rgba(58,39,33,0.12)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= 16; x++) {
      ctx.beginPath();
      ctx.moveTo((x / 16) * width, 0);
      ctx.lineTo((x / 16) * width, height);
      ctx.stroke();
    }
    for (let y = 0; y <= 9; y++) {
      ctx.beginPath();
      ctx.moveTo(0, (y / 9) * height);
      ctx.lineTo(width, (y / 9) * height);
      ctx.stroke();
    }

    for (const z of zones) {
      const style = ZONE_COLORS[z.zoneType];
      ctx.beginPath();
      z.polygon.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(px * width, py * height);
        else ctx.lineTo(px * width, py * height);
      });
      ctx.closePath();
      ctx.fillStyle = style.fill;
      ctx.fill();
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    if (draftPoints.length > 0) {
      const style = ZONE_COLORS[zoneType];
      ctx.beginPath();
      draftPoints.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(px * width, py * height);
        else ctx.lineTo(px * width, py * height);
      });
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 2;
      ctx.stroke();
      for (const [px, py] of draftPoints) {
        ctx.fillStyle = style.stroke;
        ctx.beginPath();
        ctx.arc(px * width, py * height, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }, [zones, draftPoints, zoneType, bgImg]);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Number(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)).toFixed(3));
    const y = Number(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)).toFixed(3));
    setDraftPoints((prev) => [...prev, [x, y]]);
  };

  const commitDraft = () => {
    if (draftPoints.length < 3) {
      setError('Click at least 3 corners on the canvas to close a polygon.');
      return;
    }
    setError(null);
    setZones((prev) => [
      ...prev,
      {
        name: zoneName.trim() || zoneType.replace(/_/g, ' '),
        zoneType,
        polygon: draftPoints,
        minAreaPct: zoneType === 'boundary_peg' ? 0.5 : 1.5,
        ssimDeltaThreshold: zoneType === 'boundary_peg' ? 0.14 : 0.18
      }
    ]);
    setDraftPoints([]);
  };

  const saveAll = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.staff.saveCameraZones(camera.id, zones);
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<EyeOff className="w-4 h-4 text-ink-soft" />}
      title={`Zones & DPDP privacy masks · ${camera.id}`}
      footer={
        <>
          <span className="text-xs text-muted">Black exclusion polygons are masked BEFORE storage or AI inference.</span>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void saveAll()}>
              {busy ? 'Saving…' : 'Save versioned zones'}
            </Button>
          </div>
        </>
      }
    >
      <div className="p-6 space-y-4 text-sm">
        <FormError message={error} />
        {zones.some((z) => z.zoneType === 'boundary_peg' || z.zoneType === 'entrance_gate') &&
          !zones.some((z) => z.zoneType === 'include_roi') && (
            <div className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-ink-soft">
              No <span className="font-mono">include_roi</span> polygon drawn — the entire unmasked plot remains monitored, with higher sensitivity inside your peg / gate zones.
            </div>
          )}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <TextField label="Zone name" value={zoneName} onChange={(e) => setZoneName(e.target.value)} />
          <SelectField label="Zone type" value={zoneType} onChange={(e) => setZoneType(e.target.value as ZoneType)}>
            <option value="exclude_privacy">Privacy mask (DPDP blackout)</option>
            <option value="include_roi">Include ROI (monitored plot)</option>
            <option value="boundary_peg">Boundary peg (high sensitivity)</option>
            <option value="entrance_gate">Entrance gate</option>
            <option value="exclude_foliage">Ignore swaying foliage</option>
          </SelectField>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={commitDraft}>
              Add polygon ({draftPoints.length})
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDraftPoints([])}>
              Clear
            </Button>
          </div>
        </div>

        <canvas
          ref={canvasRef}
          width={640}
          height={360}
          onClick={handleClick}
          className="w-full aspect-[16/9] rounded-xl border border-line-strong cursor-crosshair"
        />

        <ul className="divide-y divide-line border border-line rounded-xl overflow-hidden bg-surface">
          {zones.length === 0 ? (
            <li className="p-3 text-muted text-xs">No zones yet. Click 3+ corners above to add a polygon.</li>
          ) : (
            zones.map((z, i) => (
              <li key={`${z.name}-${i}`} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                <span>
                  <span className="font-medium text-ink">{z.name}</span> · <span className="font-mono text-muted">{z.zoneType}</span> ·{' '}
                  {z.polygon.length} vertices
                </span>
                <button
                  type="button"
                  onClick={() => setZones((prev) => prev.filter((_, j) => j !== i))}
                  className="text-bad hover:opacity-70 cursor-pointer"
                  title="Remove zone"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </Modal>
  );
}
