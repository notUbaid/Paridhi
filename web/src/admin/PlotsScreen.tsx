import { useMemo, useState } from 'react';
import { MapPinned, Plus } from 'lucide-react';
import type { PropertyStatus } from '@shared/domain';
import { api } from '../api';
import { formatDate } from '../format';
import { AddPlotModal } from '../staff/AddPlotModal';
import { StatusBadge } from '../ui/Badge';
import { buttonClass } from '../ui/Button';
import { EmptyState } from '../ui/Card';
import { plotLink, plotStatus, useAdmin } from './context';
import { Filter, PageHeader, SearchBox } from './parts';

const ORDER: Record<PropertyStatus, number> = { ACTION_REQUIRED: 0, ATTENTION_NEEDED: 1, ALL_CLEAR: 2 };

/** Every plot, those that need something first. */
export default function PlotsScreen({ adding, requestId }: { adding: boolean; requestId?: string }) {
  const { overview, now, run } = useAdmin();
  const [query, setQuery] = useState('');
  const [view, setView] = useState<'all' | 'attention' | 'archived'>('all');
  const request = overview.requests.find((r) => r.id === requestId) ?? null;

  const active = useMemo(
    () =>
      overview.plots
        .map((plot) => ({ ...plot, status: plotStatus(plot.property, plot.activeCameraIncidents ?? 0, now) }))
        .sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.property.name.localeCompare(b.property.name)),
    [overview.plots, now]
  );
  const attention = active.filter((plot) => plot.status !== 'ALL_CLEAR');
  const archived = overview.archived.map((plot) => ({ ...plot, status: null }));
  const needle = query.trim().toLowerCase();
  const shown = { all: active, attention, archived }[view].filter(
    ({ property, ownerEmail }) =>
      !needle ||
      [property.name, property.surveyNumber, property.location.village, property.location.district, property.location.state, property.owner.name, ownerEmail]
        .join(' ')
        .toLowerCase()
        .includes(needle)
  );

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Plots">
        <a href="#plots/new" className={buttonClass('brand')}>
          <Plus className="w-4 h-4" aria-hidden />
          Add a plot
        </a>
      </PageHeader>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Filter
          label="Which plots"
          value={view}
          onChange={setView}
          options={[
            { id: 'all', label: 'All', count: active.length },
            { id: 'attention', label: 'Need something', count: attention.length },
            { id: 'archived', label: 'Archived', count: archived.length }
          ]}
        />
        <SearchBox value={query} onChange={setQuery} label="Search by name, place or owner" />
      </div>

      <div className="rounded-card border border-line bg-surface shadow-card overflow-hidden">
        {shown.length === 0 ? (
          <EmptyState icon={<MapPinned className="w-5 h-5" />} title={needle ? 'Nothing matches' : view === 'archived' ? 'Nothing archived' : view === 'attention' ? 'All plots are clear' : 'No plots yet'}>
            {needle ? 'Try a shorter word.' : view === 'archived' ? 'Archived plots are hidden from their owners and kept here.' : view === 'all' ? 'Add the first one, or start from a request.' : null}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {shown.map(({ property, ownerEmail, status, activeCameraIncidents = 0 }) => (
              <li key={property.id}>
                <a href={plotLink(property.id)} className="grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_8.5rem_9.5rem] items-center gap-x-5 gap-y-1 px-5 py-4 hover:bg-paper/60 transition-colors">
                  <span className="min-w-0">
                    <span className="block font-medium text-ink truncate">{property.name}</span>
                    <span className="block text-small text-muted truncate">
                      {property.surveyNumber} · {property.location.village}, {property.location.state}
                    </span>
                  </span>
                  <span className="hidden md:block min-w-0 text-sm">
                    <span className="block text-ink truncate">{property.owner.name}</span>
                    <span className="block text-small text-muted truncate">{ownerEmail ?? property.owner.email}</span>
                  </span>
                  <span className="hidden md:block text-sm text-ink-soft">
                    <span className="block text-small text-muted">Next visit</span>
                    {formatDate(property.inspection.nextVisitDue)}
                  </span>
                  <span className="justify-self-end text-right">
                    {status ? <StatusBadge status={status} /> : <span className="text-small text-muted">Archived</span>}
                    {activeCameraIncidents > 0 && <span className="block text-small text-bad mt-1">{activeCameraIncidents} camera alert{activeCameraIncidents === 1 ? '' : 's'}</span>}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>

      {adding && (
        <AddPlotModal
          key={requestId}
          staff={overview.staff}
          initialRequest={request}
          onClose={() => {
            // Closing also runs after saving, when the address already points at the new plot.
            if (window.location.hash.startsWith('#plots/new')) window.location.hash = request ? '#requests' : '#plots';
          }}
          onSaved={(property) => {
            void run(async () => {
              if (request) await api.staff.updatePlotRequest(request.id, { status: 'converted', convertedPropertyId: property.id });
            }, `${property.name} is added`);
            window.location.hash = plotLink(property.id);
          }}
        />
      )}
    </div>
  );
}
