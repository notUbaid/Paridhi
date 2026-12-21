import { useEffect, useState } from 'react';
import { ArrowRight, Inbox, Mail, MessageCircle } from 'lucide-react';
import type { PlotRequest, PlotRequestStatus } from '@shared/types';
import { api, errorMessage } from '../api';
import { Modal } from '../components/Modal';
import { formatDateTime } from '../format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { FormError } from '../ui/forms';

const STATUS_OPTIONS: PlotRequestStatus[] = ['new', 'contacted', 'surveyed', 'converted', 'closed'];

/** People who asked for a plot check on the website, or added a plot from their account. */
export function PlotRequestsModal({
  onClose,
  onConvert
}: {
  onClose: () => void;
  onConvert?: (request: PlotRequest) => void;
}) {
  const [requests, setRequests] = useState<PlotRequest[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api.staff
      .plotRequests()
      .then((list) => {
        if (active) setRequests(list);
      })
      .catch((err) => {
        if (active) setError(errorMessage(err));
      });
    return () => {
      active = false;
    };
  }, []);

  const updateStatus = async (id: string, status: PlotRequestStatus) => {
    setBusyId(id);
    setError(null);
    try {
      const updated = await api.staff.updatePlotRequest(id, { status });
      setRequests((cur) => cur?.map((r) => (r.id === id ? updated : r)) ?? cur);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal open onClose={onClose} size="xl" icon={<Inbox className="w-4 h-4 text-ink-soft shrink-0" />} title="Plot requests">
      <div className="p-6 space-y-4">
        <FormError message={error} />
        {!requests && !error && <p className="text-muted">Loading…</p>}
        {requests?.length === 0 && (
          <EmptyState icon={<Inbox className="w-5 h-5" />} title="No requests yet">
            Requests from the website's plot check form and from owners' accounts appear here.
          </EmptyState>
        )}
        {requests && requests.length > 0 && (
          <ul className="divide-y divide-line">
            {requests.map((request) => {
              const whatsapp = request.phone?.replace(/\D/g, '');
              return (
                <li key={request.id} className="py-4 first:pt-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{request.name}</span>
                    <Badge>{request.source === 'account' ? 'Account' : 'Website'}</Badge>
                    <select
                      aria-label={`Status for ${request.name}`}
                      disabled={busyId === request.id}
                      value={request.status}
                      onChange={(e) => void updateStatus(request.id, e.target.value as PlotRequestStatus)}
                      className="rounded-md border border-line-strong bg-surface px-2 py-0.5 text-xs text-ink"
                    >
                      {STATUS_OPTIONS.map((s) => (
                        <option key={s} value={s}>
                          {s.charAt(0).toUpperCase() + s.slice(1)}
                        </option>
                      ))}
                    </select>
                    <span className="text-small text-faint ml-auto">{formatDateTime(request.createdAt)}</span>
                  </div>
                  <div className="text-sm text-ink-soft">
                    {[request.village, request.district, request.state].filter(Boolean).join(', ')}
                    {request.surveyNumber && ` · Sy. No. ${request.surveyNumber}`}
                    {request.country && <span className="text-muted"> · lives in {request.country}</span>}
                  </div>
                  {request.notes && <p className="text-sm text-muted whitespace-pre-line">{request.notes}</p>}
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    <a href={`mailto:${request.email}`} className="inline-flex items-center gap-1.5 text-ink underline underline-offset-2">
                      <Mail className="w-3.5 h-3.5" aria-hidden />
                      {request.email}
                    </a>
                    {request.phone && whatsapp && (
                      <a
                        href={`https://wa.me/${whatsapp}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 text-ink underline underline-offset-2"
                      >
                        <MessageCircle className="w-3.5 h-3.5" aria-hidden />
                        {request.phone}
                      </a>
                    )}
                    {onConvert && request.status !== 'converted' && request.status !== 'closed' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<ArrowRight className="w-3.5 h-3.5" />}
                        className="ml-auto"
                        onClick={() => onConvert(request)}
                      >
                        Convert to plot
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
