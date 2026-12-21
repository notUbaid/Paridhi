import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, BookmarkCheck, Check, ShieldAlert, X } from 'lucide-react';
import { FALSE_POSITIVE_REASONS, type EnrichedCameraIncident, type FalsePositiveReason, type LightingRegime } from '@shared/camera';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { formatDateTime } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { FormError, SelectField } from '../ui/forms';

interface TriageQueueModalProps {
  onClose: () => void;
  onChanged: () => void;
}

interface ClearedCandidate {
  cameraId: string;
  frameId: string;
  lightingRegime: LightingRegime;
}

/** Keyboard-first Ops Screening Triage Queue (J/K navigate, C confirm, D dispatch, F false positive, A authorize, B promote baseline). */
export function TriageQueueModal({ onClose, onChanged }: TriageQueueModalProps) {
  const [items, setItems] = useState<EnrichedCameraIncident[]>([]);
  const [idx, setIdx] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fpReason, setFpReason] = useState<FalsePositiveReason>('swaying_foliage');
  const [resolutionNote, setResolutionNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastCleared, setLastCleared] = useState<ClearedCandidate | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const queue = await api.staff.triageQueue(['OPS_TRIAGE', 'OPEN', 'DETECTED', 'SCREENING', 'CONFIRMED', 'INSPECTOR_DISPATCHED']);
        if (active) {
          setItems(queue);
          setIdx(0);
          setError(null);
        }
      } catch (err) {
        if (active) setError(errorMessage(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const current = items[idx] ?? null;

  const promoteBaseline = useCallback(
    async (candidate?: ClearedCandidate | null) => {
      const target =
        candidate ??
        (current?.firstFrameId
          ? {
              cameraId: current.cameraId,
              frameId: current.firstFrameId,
              lightingRegime: current.latestScreening?.cvMetrics?.lightingRegime ?? 'day_clear'
            }
          : null);
      if (!target || busy) return;
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        await api.staff.promoteBaseline(target.cameraId, target.frameId, target.lightingRegime);
        setNotice(`Promoted baseline for ${target.cameraId} (${target.lightingRegime}).`);
        setLastCleared(null);
        onChanged();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, current, onChanged]
  );

  const review = useCallback(
    async (verdict: 'confirmed' | 'false_positive' | 'authorized', dispatchInspector = false) => {
      if (!current || busy) return;
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        await api.staff.reviewIncident(current.id, {
          verdict,
          ...(verdict === 'false_positive' ? { falsePositiveReason: fpReason } : {}),
          dispatchInspector
        });
        if ((verdict === 'false_positive' || verdict === 'authorized') && current.firstFrameId) {
          setLastCleared({
            cameraId: current.cameraId,
            frameId: current.firstFrameId,
            lightingRegime: current.latestScreening?.cvMetrics?.lightingRegime ?? 'day_clear'
          });
        } else {
          setLastCleared(null);
        }
        const remaining = items.filter((item) => item.id !== current.id);
        setItems(remaining);
        setIdx((cur) => Math.max(0, Math.min(cur, remaining.length - 1)));
        onChanged();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, current, fpReason, items, onChanged]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      const k = e.key.toLowerCase();
      if (k === 'j') setIdx((n) => Math.min(items.length - 1, n + 1));
      else if (k === 'k') setIdx((n) => Math.max(0, n - 1));
      else if (k === 'c') void review('confirmed', false);
      else if (k === 'd') void review('confirmed', true);
      else if (k === 'f') void review('false_positive', false);
      else if (k === 'a') void review('authorized', false);
      else if (k === 'b') void promoteBaseline(lastCleared ?? undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items.length, lastCleared, promoteBaseline, review]);

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<ShieldAlert className="w-4 h-4 text-ink-soft" />}
      title={`Screening triage queue (${items.length})`}
      footer={
        <>
          <span className="text-xs text-muted font-mono">Keys: J/K next/prev · C confirm · D dispatch · F false positive · A authorized · B baseline</span>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="p-6 space-y-4 text-sm">
        <FormError message={error} />
        {notice && <div className="rounded-lg border border-ok-line bg-ok-soft px-3 py-2 text-xs text-ok">{notice}</div>}
        {lastCleared && (
          <div className="rounded-lg border border-line bg-paper/70 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-ink-soft">
              Cleared frame <span className="font-mono">{lastCleared.frameId}</span> on <span className="font-mono">{lastCleared.cameraId}</span>.
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              icon={<BookmarkCheck className="w-3.5 h-3.5" />}
              onClick={() => void promoteBaseline(lastCleared)}
            >
              Promote cleared frame as baseline (B)
            </Button>
          </div>
        )}
        {loading ? (
          <p className="text-muted">Loading screening queue…</p>
        ) : !current ? (
          <div className="py-10 text-center space-y-2">
            <Check className="w-8 h-8 text-ok mx-auto" />
            <div className="font-display text-heading text-ink">Queue clear</div>
            <p className="text-muted">Every pending camera alert has been reviewed.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-[1.3fr_1fr] gap-5">
            <div className="space-y-3">
              <div className="rounded-xl border border-line bg-ink overflow-hidden aspect-[16/9] flex items-center justify-center">
                {current.frames[0]?.url ? (
                  <img src={current.frames[0].url} alt={current.title} className="w-full h-full object-contain" />
                ) : (
                  <span className="text-surface/70 text-xs">No media attached (e.g. heartbeat offline)</span>
                )}
              </div>
              {current.baselineUrl && (
                <div className="space-y-1">
                  <div className="eyebrow">Baseline reference</div>
                  <img src={current.baselineUrl} alt="Baseline reference" className="w-full max-h-40 object-cover rounded-lg border border-line" />
                </div>
              )}
            </div>

            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="eyebrow">
                    {idx + 1} of {items.length} · {current.cameraId}
                  </div>
                  <h3 className="font-display text-heading text-ink mt-0.5">{current.title}</h3>
                  <div className="text-xs font-mono text-faint">{formatDateTime(current.createdAt)} · {current.frameCount} frame(s)</div>
                </div>
                <Badge tone={current.severity === 'CRITICAL' || current.severity === 'HIGH' ? 'bad' : 'warn'}>{current.severity}</Badge>
              </div>

              <p className="text-ink-soft leading-relaxed">{current.summary}</p>

              {current.latestScreening && (
                <div className="rounded-lg border border-line bg-paper/60 p-3 text-xs space-y-1 font-mono">
                  <div>Stage: {current.latestScreening.stageReached} · Decision: {current.latestScreening.decision}</div>
                  {current.latestScreening.vlmProvider && (
                    <div>
                      VLM: {current.latestScreening.vlmProvider}/{current.latestScreening.vlmModel} · ${current.latestScreening.estimatedCostUsd.toFixed(5)}
                    </div>
                  )}
                  {current.latestScreening.vlmVerdict && (
                    <div className="font-sans text-muted pt-1">{current.latestScreening.vlmVerdict.reasoningBrief}</div>
                  )}
                </div>
              )}

              <SelectField
                label="False-positive reason (used for eval flywheel)"
                value={fpReason}
                onChange={(e) => setFpReason(e.target.value as FalsePositiveReason)}
              >
                {FALSE_POSITIVE_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r.replace(/_/g, ' ')}
                  </option>
                ))}
              </SelectField>

              {(current.status === 'CONFIRMED' || current.status === 'INSPECTOR_DISPATCHED') ? (
                <div className="space-y-2 pt-2 border-t border-line">
                  <input
                    value={resolutionNote}
                    onChange={(e) => setResolutionNote(e.target.value)}
                    placeholder="Resolution note (e.g. Inspector cleared site, pegs intact)"
                    className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || resolutionNote.trim().length < 3}
                    onClick={() => {
                      if (!current) return;
                      setBusy(true);
                      void api.staff
                        .resolveIncident(current.id, resolutionNote.trim())
                        .then(() => {
                          const remaining = items.filter((item) => item.id !== current.id);
                          setItems(remaining);
                          setIdx((cur) => Math.max(0, Math.min(cur, remaining.length - 1)));
                          setResolutionNote('');
                          onChanged();
                        })
                        .catch((err) => setError(errorMessage(err)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    Mark resolved
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button variant="danger" size="sm" disabled={busy} icon={<AlertTriangle className="w-3.5 h-3.5" />} onClick={() => void review('confirmed', false)}>
                    Confirm (C)
                  </Button>
                  <Button variant="brand" size="sm" disabled={busy} onClick={() => void review('confirmed', true)}>
                    Confirm + Dispatch (D)
                  </Button>
                  <Button variant="secondary" size="sm" disabled={busy} icon={<X className="w-3.5 h-3.5" />} onClick={() => void review('false_positive', false)}>
                    False positive (F)
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void review('authorized', false)}>
                    Authorized (A)
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy || !current.firstFrameId}
                    icon={<BookmarkCheck className="w-3.5 h-3.5" />}
                    onClick={() => void promoteBaseline()}
                  >
                    Promote baseline (B)
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
