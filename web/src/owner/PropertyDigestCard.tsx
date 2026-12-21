import { useEffect, useState } from 'react';
import { FileBarChart2, Mail, Sparkles } from 'lucide-react';
import type { PropertyHealthDigest } from '@shared/camera';
import type { PropertyRecord } from '@shared/types';
import { formatDate, formatRelative } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import type { Tone } from '../ui/tone';
import { useOwnerApi } from './ownerApi';

const STATUS_META: Record<PropertyHealthDigest['status'], { label: string; tone: Tone }> = {
  ALL_CLEAR: { label: 'All clear', tone: 'ok' },
  QUIET_ACTIVITY: { label: 'Quiet activity', tone: 'neutral' },
  ATTENTION: { label: 'Attention needed', tone: 'bad' }
};

export function PropertyDigestCard({ property, now }: { property: PropertyRecord; now: Date }) {
  const ownerApi = useOwnerApi();
  const [cadence, setCadence] = useState<'daily' | 'weekly'>('daily');
  const [digest, setDigest] = useState<PropertyHealthDigest | null>(null);
  const [loadedKey, setLoadedKey] = useState<string>('');
  const [aiBusy, setAiBusy] = useState(false);
  const [mailMsg, setMailMsg] = useState<string | null>(null);
  const requestKey = `${property.id}:${cadence}`;
  const loading = loadedKey !== requestKey;

  useEffect(() => {
    let active = true;
    ownerApi
      .getDigest(property.id, cadence, false)
      .then((d) => {
        if (active) {
          setDigest(d);
          setMailMsg(null);
          setLoadedKey(`${property.id}:${cadence}`);
        }
      })
      .catch(() => {
        if (active) {
          setDigest(null);
          setLoadedKey(`${property.id}:${cadence}`);
        }
      });
    return () => {
      active = false;
    };
  }, [ownerApi, property.id, cadence]);

  const refreshWithAi = async () => {
    setAiBusy(true);
    setMailMsg(null);
    try {
      const enriched = await ownerApi.getDigest(property.id, cadence, true);
      setDigest(enriched);
    } finally {
      setAiBusy(false);
    }
  };

  const emailNow = async () => {
    setMailMsg(null);
    try {
      const res = await ownerApi.sendDigestEmail(property.id, cadence);
      setDigest(res.digest);
      setMailMsg(res.queued ? `Report queued for ${property.owner.email}.` : 'A report was already queued in the last minute.');
    } catch {
      setMailMsg('Could not queue report email right now.');
    }
  };

  const meta = digest ? STATUS_META[digest.status] : null;

  return (
    <Card
      title="Property health report"
      description="Periodic summary separating quiet routine logs from immediate attention alerts."
      icon={<FileBarChart2 className="w-5 h-5" />}
      action={
        <div className="flex items-center gap-1 rounded-full border border-line-strong bg-surface p-0.5">
          {(['daily', 'weekly'] as const).map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCadence(c)}
              className={`px-2.5 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors ${
                cadence === c ? 'bg-ink text-surface' : 'text-ink-soft hover:text-ink'
              }`}
            >
              {c === 'daily' ? '24 hours' : '7 days'}
            </button>
          ))}
        </div>
      }
    >
      {loading && !digest ? (
        <p className="text-sm text-muted">Building summary…</p>
      ) : !digest ? (
        <p className="text-sm text-muted">Health report is unavailable right now.</p>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {meta && <Badge tone={meta.tone}>{meta.label}</Badge>}
              <span className="text-sm font-medium text-ink">{digest.headline}</span>
            </div>
            <span className="text-xs font-mono text-faint">
              {digest.summarySource === 'groq' ? 'Briefing · Groq AI' : 'Briefing · Live metrics'}
            </span>
          </div>

          <p className="text-sm text-ink-soft leading-relaxed">{digest.narrative}</p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl border border-line bg-surface-soft px-3 py-2.5">
              <div className="eyebrow">Immediate alerts</div>
              <div className={`text-lg font-medium mt-0.5 ${digest.immediateAlerts.open > 0 ? 'text-bad' : 'text-ink'}`}>
                {digest.immediateAlerts.open}
              </div>
              <div className="text-xs text-faint">{digest.immediateAlerts.totalInWindow} in window</div>
            </div>
            <div className="rounded-xl border border-line bg-surface-soft px-3 py-2.5">
              <div className="eyebrow">Routine logs</div>
              <div className="text-lg font-medium text-ink mt-0.5">{digest.routineLogs.total}</div>
              <div className="text-xs text-faint">{digest.routineLogs.camera} camera · {digest.routineLogs.inspections} visit</div>
            </div>
            <div className="rounded-xl border border-line bg-surface-soft px-3 py-2.5">
              <div className="eyebrow">Cameras online</div>
              <div className="text-lg font-medium text-ink mt-0.5">
                {digest.cameras.total > 0 ? `${digest.cameras.online}/${digest.cameras.total}` : '—'}
              </div>
              <div className="text-xs text-faint">
                {digest.cameras.minBatteryPct !== null ? `Min battery ${digest.cameras.minBatteryPct}%` : 'No pod linked'}
              </div>
            </div>
            <div className="rounded-xl border border-line bg-surface-soft px-3 py-2.5">
              <div className="eyebrow">Caveat & visit</div>
              <div className="text-sm font-medium text-ink mt-1">
                {digest.legalPosture.caveatDaysRemaining !== null ? `${digest.legalPosture.caveatDaysRemaining}d left` : digest.legalPosture.caveatState}
              </div>
              <div className="text-xs text-faint">Next visit {formatDate(digest.legalPosture.nextVisitDue)}</div>
            </div>
          </div>

          {(digest.immediateAlerts.items.length > 0 || digest.routineLogs.items.length > 0) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              <div className="rounded-xl border border-line p-3 space-y-2">
                <div className="eyebrow">Immediate attention</div>
                {digest.immediateAlerts.items.length === 0 ? (
                  <p className="text-xs text-muted">No urgent alerts recorded.</p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {digest.immediateAlerts.items.slice(0, 4).map((a) => (
                      <li key={a.id} className="flex items-start justify-between gap-2">
                        <span className="text-ink">{a.title}</span>
                        <span className="font-mono text-faint shrink-0">{a.severity}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="rounded-xl border border-line p-3 space-y-2">
                <div className="eyebrow">Routine logs</div>
                {digest.routineLogs.items.length === 0 ? (
                  <p className="text-xs text-muted">No routine activity logged in this window.</p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {digest.routineLogs.items.slice(0, 4).map((r, i) => (
                      <li key={`${r.at}-${i}`} className="flex items-start justify-between gap-2">
                        <span className="text-ink-soft">{r.title}</span>
                        <span className="font-mono text-faint shrink-0">{formatRelative(r.at, now)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button size="sm" variant="secondary" disabled={aiBusy} onClick={() => void refreshWithAi()}>
              <Sparkles className="w-3.5 h-3.5 mr-1.5" />
              {aiBusy ? 'Summarizing…' : 'AI briefing'}
            </Button>
            {!ownerApi.demo && (
              <Button size="sm" variant="ghost" onClick={() => void emailNow()}>
                <Mail className="w-3.5 h-3.5 mr-1.5" />
                Email report now
              </Button>
            )}
            {mailMsg && <span className="text-xs text-muted">{mailMsg}</span>}
          </div>
        </div>
      )}
    </Card>
  );
}
