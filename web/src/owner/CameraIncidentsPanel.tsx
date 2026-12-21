import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { EnrichedCameraIncident, OwnerIncidentResponse } from '@shared/camera';
import { formatDateTime } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, EmptyState } from '../ui/Card';
import type { Tone } from '../ui/tone';

const INC_TONE: Record<EnrichedCameraIncident['status'], Tone> = {
  DETECTED: 'warn',
  SCREENING: 'warn',
  OPEN: 'warn',
  OPS_TRIAGE: 'warn',
  CONFIRMED: 'bad',
  INSPECTOR_DISPATCHED: 'bad',
  FALSE_POSITIVE: 'neutral',
  AUTHORIZED: 'ok',
  RESOLVED: 'ok'
};

const INC_LABEL: Record<EnrichedCameraIncident['status'], string> = {
  DETECTED: 'Checking',
  SCREENING: 'Screening',
  OPEN: 'Reviewing',
  OPS_TRIAGE: 'Ops reviewing',
  CONFIRMED: 'Confirmed',
  INSPECTOR_DISPATCHED: 'Inspector dispatched',
  FALSE_POSITIVE: 'Dismissed',
  AUTHORIZED: 'Authorized',
  RESOLVED: 'Resolved'
};

interface CameraIncidentsPanelProps {
  incidents: EnrichedCameraIncident[];
  onRespond: (incidentId: string, response: OwnerIncidentResponse) => Promise<void>;
}

export function CameraIncidentsPanel({ incidents, onRespond }: CameraIncidentsPanelProps) {
  const [busyId, setBusyId] = useState<string | null>(null);

  const act = async (id: string, response: OwnerIncidentResponse) => {
    setBusyId(id);
    try {
      await onRespond(id, response);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card
      title="Camera events"
      description="Changes flagged by automated screening and reviewed by Paridhi ops."
      icon={<ShieldAlert className="w-5 h-5" />}
    >
      {incidents.length === 0 ? (
        <EmptyState icon={<ShieldAlert className="w-5 h-5" />} title="No camera alerts">
          Routine wind, cloud shadow, and unchanged frames are filtered automatically. Confirmed or pending events appear here.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {incidents.map((inc) => {
            const actionable = inc.status === 'OPEN' || inc.status === 'OPS_TRIAGE' || inc.status === 'CONFIRMED';
            return (
              <li key={inc.id} className="py-4 first:pt-0 last:pb-0 space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="font-medium text-ink">{inc.title}</div>
                    <div className="text-xs font-mono text-faint mt-0.5">
                      {formatDateTime(inc.createdAt)} · {inc.frameCount} frame{inc.frameCount === 1 ? '' : 's'} · {inc.severity}
                    </div>
                  </div>
                  <Badge tone={INC_TONE[inc.status]}>{INC_LABEL[inc.status]}</Badge>
                </div>
                <p className="text-sm text-muted">{inc.summary}</p>
                {inc.evidenceRecordId && (
                  <p className="text-xs font-mono text-faint">Evidence sealed: {inc.evidenceRecordId.slice(0, 14)}…</p>
                )}
                {actionable && !inc.ownerResponse && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button size="sm" variant="secondary" disabled={busyId === inc.id} onClick={() => void act(inc.id, 'authorized')}>
                      That was authorized
                    </Button>
                    <Button size="sm" variant="danger" disabled={busyId === inc.id} onClick={() => void act(inc.id, 'not_me')}>
                      Not me — alert ops
                    </Button>
                  </div>
                )}
                {inc.ownerResponse && (
                  <div className="text-xs text-ink-soft">
                    Your response: <span className="font-medium">{inc.ownerResponse.replace('_', ' ')}</span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
