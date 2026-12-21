import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera, ClipboardCheck, Crosshair, Save, Trash2, WifiOff } from 'lucide-react';
import { PHOTO_GEOFENCE_METERS, distanceMeters } from '@shared/domain';
import type { BoundaryPeg, PropertyRecord, UploadedPhoto } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { formatMeters } from '../format';
import { FormActions, FormError, TextArea, YesNo } from '../ui/forms';
import { currentPosition, prepareImage } from './image';
import { clearVisitDraft, loadVisitDraft, saveVisitDraft } from './offlineVisitQueue';
import { buttonClass } from '../ui/Button';

interface RecordVisitModalProps {
  property: PropertyRecord;
  open: boolean;
  onClose: () => void;
  onSaved: (property: PropertyRecord) => void;
}

interface PhotoDraft extends UploadedPhoto {
  previewUrl: string;
}

function PegRow({
  peg,
  photos,
  busy,
  onAdd,
  onRemove
}: {
  peg: BoundaryPeg;
  photos: PhotoDraft[];
  busy: boolean;
  onAdd: (peg: BoundaryPeg, file: File) => void;
  onRemove: (photoId: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="rounded-lg border border-line p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-medium text-ink">
          Peg {peg.id} <span className="text-faint">({peg.corner})</span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          className={buttonClass('secondary', 'sm')}
        >
          <Camera className="w-3.5 h-3.5 text-muted" />
          {busy ? 'Uploading…' : 'Add photo'}
        </button>
        <input
          ref={input}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) onAdd(peg, file);
          }}
        />
      </div>
      {photos.length > 0 && (
        <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {photos.map((photo) => {
            const distance = distanceMeters(photo.position, peg.position);
            const inside = distance <= PHOTO_GEOFENCE_METERS;
            return (
              <li key={photo.photoId} className="relative rounded-lg overflow-hidden border border-line">
                <img src={photo.previewUrl} alt={`Photo of peg ${peg.id}`} className="w-full h-20 object-cover" />
                <div className={`px-1.5 py-1 text-xs font-mono ${inside ? 'text-ok bg-ok-soft' : 'text-bad bg-bad-soft'}`}>
                  {formatMeters(distance)} from peg {inside ? '✓' : `(over ${PHOTO_GEOFENCE_METERS} m)`}
                </div>
                <button
                  type="button"
                  onClick={() => onRemove(photo.photoId)}
                  className="absolute top-1 right-1 bg-surface/90 rounded-lg p-0.5 text-muted hover:text-bad cursor-pointer"
                  aria-label="Remove photo from this visit"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function RecordVisitModal({ property, open, onClose, onSaved }: RecordVisitModalProps) {
  const [pegsIntact, setPegsIntact] = useState<boolean | null>(null);
  const [debris, setDebris] = useState<boolean | null>(null);
  const [spokeToNeighbours, setSpokeToNeighbours] = useState<boolean | null>(null);
  const [neighbourFeedback, setNeighbourFeedback] = useState('');
  const [notes, setNotes] = useState('');
  const [photos, setPhotos] = useState<PhotoDraft[]>([]);
  const [uploadingPeg, setUploadingPeg] = useState<string | null>(null);
  const [gpsStatus, setGpsStatus] = useState<{ lat: number; lng: number; accuracyM: number | null } | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(() => (typeof navigator !== 'undefined' ? !navigator.onLine : false));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Release local previews when the form closes.
  const previews = useRef<string[]>([]);
  useEffect(() => () => previews.current.forEach((url) => URL.revokeObjectURL(url)), []);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    loadVisitDraft(property.id)
      .then((draft) => {
        if (!active || !draft) return;
        setPegsIntact(draft.boundaryPegsIntact);
        setDebris(draft.debrisFound);
        setSpokeToNeighbours(draft.neighborInquiryConducted);
        setNeighbourFeedback(draft.neighborFeedback);
        setNotes(draft.notes);
        if (draft.gpsLat !== null && draft.gpsLng !== null) {
          setGpsStatus({ lat: draft.gpsLat, lng: draft.gpsLng, accuracyM: draft.gpsAccuracyM });
        }
        setDraftNotice(`Restored offline draft saved ${new Date(draft.savedAt).toLocaleString()}.`);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [open, property.id]);

  const checkGps = () => {
    if (!navigator.geolocation) {
      setError('Geolocation is not available on this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGpsStatus({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null
        });
        setError(null);
      },
      (err) => setError(err.message || 'Could not read GPS accuracy.'),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 }
    );
  };

  const saveOffline = async () => {
    try {
      await saveVisitDraft({
        propertyId: property.id,
        propertyName: property.name,
        savedAt: new Date().toISOString(),
        boundaryPegsIntact: pegsIntact,
        debrisFound: debris,
        neighborInquiryConducted: spokeToNeighbours,
        neighborFeedback: neighbourFeedback,
        notes,
        gpsLat: gpsStatus?.lat ?? null,
        gpsLng: gpsStatus?.lng ?? null,
        gpsAccuracyM: gpsStatus?.accuracyM ?? null
      });
      setDraftNotice('Checklist saved offline on this device. Open this plot when back online to submit.');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const addPhoto = async (peg: BoundaryPeg, file: File) => {
    setUploadingPeg(peg.id);
    setError(null);
    try {
      const position = await currentPosition();
      const image = await prepareImage(file);
      const uploaded = await api.staff.uploadPhoto(property.id, image, {
        pegId: peg.id,
        lat: position.lat,
        lng: position.lng,
        capturedAt: new Date(file.lastModified || Date.now()).toISOString()
      });
      const previewUrl = URL.createObjectURL(image);
      previews.current.push(previewUrl);
      setPhotos((current) => [...current, { ...uploaded, previewUrl }]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setUploadingPeg(null);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pegsIntact === null || debris === null || spokeToNeighbours === null) {
      setError('Answer the three questions about pegs, debris and neighbours.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { property: updated } = await api.staff.recordVisit(property.id, {
        boundaryPegsIntact: pegsIntact,
        debrisFound: debris,
        neighborInquiryConducted: spokeToNeighbours,
        neighborFeedback: spokeToNeighbours ? neighbourFeedback.trim() : '',
        notes: notes.trim(),
        photoIds: photos.map((photo) => photo.photoId)
      });
      await clearVisitDraft(property.id).catch(() => undefined);
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const missingPegs = property.location.boundaryPegs.filter((peg) => !photos.some((photo) => photo.pegId === peg.id));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<ClipboardCheck className="w-4 h-4 text-ink-soft shrink-0" />}
      title={`Record a visit: ${property.name}`}
    >
      <form onSubmit={submit} className="p-5 space-y-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper/50 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2 text-ink-soft">
            {isOffline && (
              <span className="inline-flex items-center gap-1 font-medium text-warn">
                <WifiOff className="w-3.5 h-3.5" /> Offline mode
              </span>
            )}
            <button type="button" onClick={checkGps} className="inline-flex items-center gap-1 font-medium text-ink underline underline-offset-2 cursor-pointer">
              <Crosshair className="w-3.5 h-3.5" />
              {gpsStatus ? `GPS ±${gpsStatus.accuracyM ?? '?'} m` : 'Check GPS accuracy'}
            </button>
          </div>
          <button type="button" onClick={() => void saveOffline()} className="inline-flex items-center gap-1 font-medium text-ink-soft hover:text-ink cursor-pointer">
            <Save className="w-3.5 h-3.5" />
            Save offline draft
          </button>
        </div>
        {draftNotice && <p className="text-xs text-ok">{draftNotice}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <YesNo label="Are all boundary pegs in place?" value={pegsIntact} onChange={setPegsIntact} />
          <YesNo label="Any dumping or debris?" value={debris} onChange={setDebris} yes="Found" no="None" />
          <YesNo label="Spoke to neighbours?" value={spokeToNeighbours} onChange={setSpokeToNeighbours} />
        </div>

        {spokeToNeighbours && (
          <TextArea
            label="What the neighbours said"
            value={neighbourFeedback}
            onChange={(e) => setNeighbourFeedback(e.target.value)}
            maxLength={500}
          />
        )}

        <TextArea
          label="Notes for the owner"
          required
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={2000}
          placeholder="What you checked, anything unusual, anything you fixed (e.g. repainted survey flags)."
        />

        <div className="space-y-2">
          <div className="text-small font-medium text-ink-soft">Photos of each corner peg</div>
          <p className="text-small text-muted">
            Take each photo standing at the peg. Your phone's location is recorded with it and checked against the
            surveyed peg ({PHOTO_GEOFENCE_METERS} m).
          </p>
          {property.location.boundaryPegs.map((peg) => (
            <PegRow
              key={peg.id}
              peg={peg}
              photos={photos.filter((photo) => photo.pegId === peg.id)}
              busy={uploadingPeg === peg.id}
              onAdd={addPhoto}
              onRemove={(photoId) => setPhotos((current) => current.filter((photo) => photo.photoId !== photoId))}
            />
          ))}
          {missingPegs.length > 0 && photos.length > 0 && (
            <p className="text-small text-warn">No photo yet for {missingPegs.map((peg) => peg.id).join(', ')}.</p>
          )}
        </div>

        <FormError message={error} />
        <FormActions busy={busy || uploadingPeg !== null} submitLabel="Save visit" onCancel={onClose} />
      </form>
    </Modal>
  );
}
