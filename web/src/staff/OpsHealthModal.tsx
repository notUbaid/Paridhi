import { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import type { ScreeningHealthSummary } from '@shared/camera';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { FormError } from '../ui/forms';

export function OpsHealthModal({ onClose }: { onClose: () => void }) {
  const [health, setHealth] = useState<ScreeningHealthSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setHealth(await api.staff.screeningHealth());
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const data = await api.staff.screeningHealth();
        if (active) {
          setHealth(data);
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

  const retry = async (kind: 'screening' | 'outbox', id: number) => {
    await api.staff.retryDlq(kind, id);
    await load();
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Activity className="w-4 h-4 text-ink-soft" />}
      title="System health"
      footer={
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => void load()}>
            Refresh
          </Button>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="p-6 space-y-5 text-sm">
        <FormError message={error} />
        {!health ? (
          <p className="text-muted">Loading…</p>
        ) : (
          <>
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Metric label="Cameras online" value={`${health.camerasOnline} / ${health.camerasTotal}`} />
              <Metric label="Pictures to check" value={`${health.pendingJobs}`} note={health.oldestPendingJobAgeS ? `Oldest has waited ${Math.ceil(health.oldestPendingJobAgeS / 60)} min` : 'None waiting'} />
              <Metric label="Smart checks today" value={`$${health.todayVlmCostUsd.toFixed(4)}`} note={`for ${health.todayVlmCalls} checks`} />
              <Metric label="Failed tasks" value={`${health.dlqScreeningJobs + health.dlqOutbox}`} warn={health.dlqScreeningJobs + health.dlqOutbox > 0} />
            </dl>

            <div className="space-y-2">
              <div className="eyebrow">Each camera today</div>
              <table className="w-full text-xs border border-line rounded-xl overflow-hidden bg-surface">
                <thead className="bg-paper/60 text-left">
                  <tr>
                    <th className="p-2.5 font-medium">Camera</th>
                    <th className="p-2.5 font-medium">State</th>
                    <th className="p-2.5 font-medium">Battery</th>
                    <th className="p-2.5 font-medium">Smart checks</th>
                    <th className="p-2.5 font-medium">Cost</th>
                    <th className="p-2.5 font-medium">False alarms</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono">
                  {health.perCamera.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-3 text-muted font-sans">No cameras yet.</td>
                    </tr>
                  ) : (
                    health.perCamera.map((c) => (
                      <tr key={c.cameraId}>
                        <td className="p-2.5">{c.cameraId}</td>
                        <td className="p-2.5">
                          <Badge tone={c.onlineState === 'online' ? 'ok' : c.onlineState === 'degraded' ? 'warn' : 'bad'}>{{ online: 'Working', degraded: 'Weak', offline: 'Silent' }[c.onlineState]}</Badge>
                        </td>
                        <td className="p-2.5">{c.batteryPct !== null ? `${c.batteryPct}%` : '—'}</td>
                        <td className="p-2.5">{c.todayVlmCalls}</td>
                        <td className="p-2.5">${c.todayVlmCostUsd.toFixed(5)}</td>
                        <td className="p-2.5">{Math.round(c.falsePositiveRate * 100)}%</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {health.dlqJobs.length > 0 && (
              <div className="space-y-2">
                <div className="eyebrow text-bad">Tasks that failed</div>
                <ul className="divide-y divide-line border border-bad-line rounded-xl bg-bad-soft/40">
                  {health.dlqJobs.map((j) => (
                    <li key={`${j.kind}-${j.id}`} className="p-3 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <div className="text-ink">
                          {j.kind === 'outbox' ? 'Message' : 'Picture check'} {j.id} · {j.targetId}, tried {j.attempts} times
                        </div>
                        <div className="text-muted truncate">{j.error ?? 'Unknown error'}</div>
                      </div>
                      <Button size="sm" variant="secondary" onClick={() => void retry(j.kind, j.id)}>
                        Try again
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function Metric({ label, value, note, warn = false }: { label: string; value: string; note?: string; warn?: boolean }) {
  return (
    <div className={`rounded-xl border p-3 ${warn ? 'border-bad-line bg-bad-soft' : 'border-line bg-paper/50'}`}>
      <div className="eyebrow">{label}</div>
      <div className={`font-display text-heading mt-1 ${warn ? 'text-bad' : 'text-ink'}`}>{value}</div>
      {note && <div className="text-xs text-muted">{note}</div>}
    </div>
  );
}
