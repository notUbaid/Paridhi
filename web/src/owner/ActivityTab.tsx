import { useState } from 'react';
import type { PropertyRecord } from '@shared/types';
import { Card } from '../ui/Card';
import { ActivityList } from './ActivityList';

type ActivityFilter = 'all' | 'alerts' | 'routine';

export function ActivityTab({ property, now }: { property: PropertyRecord; now: Date }) {
  const [filter, setFilter] = useState<ActivityFilter>('all');

  const alertEvents = property.activity.filter((e) => e.severity === 'ALERT' || e.severity === 'WARNING');
  const routineEvents = property.activity.filter((e) => e.severity === 'INFO' || e.severity === 'SUCCESS');
  const shown = filter === 'alerts' ? alertEvents : filter === 'routine' ? routineEvents : property.activity;

  const pills: { id: ActivityFilter; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: property.activity.length },
    { id: 'alerts', label: 'Immediate alerts', count: alertEvents.length },
    { id: 'routine', label: 'Routine logs', count: routineEvents.length }
  ];

  return (
    <Card
      title="Activity"
      description="Separated into urgent items requiring immediate attention and quiet routine logs stored for your record."
    >
      <div className="flex flex-wrap gap-2 mb-5" role="tablist" aria-label="Filter activity tier">
        {pills.map((p) => {
          const active = filter === p.id;
          return (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(p.id)}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors ${
                active ? 'bg-ink text-surface border-ink' : 'bg-surface text-ink-soft border-line-strong hover:border-ink'
              }`}
            >
              {p.label} <span className={`ml-1 font-mono ${active ? 'text-surface/80' : 'text-faint'}`}>{p.count}</span>
            </button>
          );
        })}
      </div>
      <div className="max-w-2xl">
        <ActivityList events={shown} now={now} />
      </div>
    </Card>
  );
}
