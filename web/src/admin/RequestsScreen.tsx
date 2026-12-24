import { useState, type FormEvent } from 'react';
import { ArrowRight, Inbox, Mail, MessageCircle, Trash2 } from 'lucide-react';
import type { PlotRequest, PlotRequestStatus } from '@shared/types';
import { api } from '../api';
import { formatDateTime } from '../format';
import { Button, buttonClass } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { SelectField, TextArea } from '../ui/forms';
import { adminApi } from './adminApi';
import { plotLink, useAdmin } from './context';
import { Filter, PageHeader, SearchBox } from './parts';

const STATUS: Record<PlotRequestStatus, string> = { new: 'New', contacted: 'Contacted', surveyed: 'Surveyed', converted: 'Became a plot', closed: 'Closed' };

/** People who asked for a plot check, on the website or from their account. */
export default function RequestsScreen() {
  const { overview } = useAdmin();
  const [view, setView] = useState<'open' | 'done'>('open');
  const [query, setQuery] = useState('');
  const isDone = (request: PlotRequest) => request.status === 'converted' || request.status === 'closed';
  const needle = query.trim().toLowerCase();
  const all = [...overview.requests].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const shown = all.filter(
    (r) => isDone(r) === (view === 'done') && (!needle || [r.name, r.email, r.phone, r.village, r.district, r.state, r.surveyNumber, r.notes].join(' ').toLowerCase().includes(needle))
  );

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Requests" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Filter
          label="Which requests"
          value={view}
          onChange={setView}
          options={[
            { id: 'open', label: 'Open', count: all.filter((r) => !isDone(r)).length },
            { id: 'done', label: 'Finished', count: all.filter(isDone).length }
          ]}
        />
        <SearchBox value={query} onChange={setQuery} label="Search by name or place" />
      </div>
      {shown.length === 0 && (
        <div className="rounded-card border border-line bg-surface shadow-card">
          <EmptyState icon={<Inbox className="w-5 h-5" />} title={needle ? 'Nothing matches' : view === 'open' ? 'No open requests' : 'None finished yet'}>
            {!needle && view === 'open' && 'When someone books a free plot check on the website, it appears here.'}
          </EmptyState>
        </div>
      )}
      <ul className="space-y-4">
        {shown.map((request) => (
          <RequestCard key={request.id} request={request} />
        ))}
      </ul>
    </div>
  );
}

function RequestCard({ request }: { request: PlotRequest }) {
  const { run, ask } = useAdmin();
  const [note, setNote] = useState(request.opsNote ?? '');
  const whatsapp = request.phone?.replace(/\D/g, '');
  const place = [request.village, request.district, request.state].filter(Boolean).join(', ');

  const saveNote = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.staff.updatePlotRequest(request.id, { opsNote: note.trim() || null }), 'Note saved');
  };
  const remove = async () => {
    const yes = await ask({
      title: `Delete ${request.name}’s request?`,
      message: 'Their name, contact details and message are deleted. This can’t be undone.',
      action: 'Delete request',
      danger: true
    });
    if (yes) await run(() => adminApi.deleteRequest(request.id), 'Request deleted');
  };

  return (
    <li className="rounded-card border border-line bg-surface shadow-card p-5 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="font-display text-heading text-ink">{request.name}</h2>
          <p className="text-sm text-muted">
            {formatDateTime(request.createdAt)} · {request.source === 'account' ? 'from their account' : 'from the website'}
          </p>
        </div>
        <SelectField
          label="Status"
          className="w-44"
          value={request.status}
          onChange={(event) => void run(() => api.staff.updatePlotRequest(request.id, { status: event.target.value as PlotRequestStatus }), 'Status saved')}
        >
          {Object.entries(STATUS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </SelectField>
      </div>
      <div className="text-sm space-y-1.5">
        <p className="text-ink">
          {place}
          {request.surveyNumber && ` · Survey no. ${request.surveyNumber}`}
          {request.country && <span className="text-muted"> · lives in {request.country}</span>}
        </p>
        {request.notes && <p className="text-ink-soft whitespace-pre-line">{request.notes}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <a href={`mailto:${request.email}?subject=${encodeURIComponent('Your plot check with Paridhi')}`} className={buttonClass('secondary', 'sm')}>
          <Mail className="w-3.5 h-3.5" aria-hidden />
          {request.email}
        </a>
        {whatsapp && (
          <a href={`https://wa.me/${whatsapp}`} target="_blank" rel="noreferrer" className={buttonClass('secondary', 'sm')}>
            <MessageCircle className="w-3.5 h-3.5" aria-hidden />
            {request.phone}
          </a>
        )}
      </div>
      <form onSubmit={saveNote} className="space-y-2">
        <TextArea label="Your note" rows={2} maxLength={1000} placeholder="Only you and your office staff see this." value={note} onChange={(event) => setNote(event.target.value)} />
        {note.trim() !== (request.opsNote ?? '') && (
          <Button type="submit" size="sm" variant="primary">
            Save note
          </Button>
        )}
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
        {request.convertedPropertyId ? (
          <a href={plotLink(request.convertedPropertyId)} className={buttonClass('primary', 'sm')}>
            Open the plot
            <ArrowRight className="w-3.5 h-3.5" aria-hidden />
          </a>
        ) : (
          <a href={`#plots/new/${request.id}`} className={buttonClass('primary', 'sm')}>
            Make it a plot
            <ArrowRight className="w-3.5 h-3.5" aria-hidden />
          </a>
        )}
        <Button size="sm" variant="ghost" className="!text-bad" icon={<Trash2 className="w-3.5 h-3.5" />} onClick={() => void remove()}>
          Delete
        </Button>
      </div>
    </li>
  );
}
