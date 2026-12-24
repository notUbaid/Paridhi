import { useMemo } from 'react';
import { ArrowRight, Check, Globe, Plus } from 'lucide-react';
import { formatDate, formatRelative } from '../format';
import { StatusBadge } from '../ui/Badge';
import { buttonClass } from '../ui/Button';
import { Card } from '../ui/Card';
import { plotLink, plotStatus, plotTasks, useAdmin } from './context';

interface Task {
  serious: boolean;
  where: string;
  text: string;
  href: string;
}

/** What needs doing today, then everything at a glance. */
export function HomeScreen() {
  const { overview, now } = useAdmin();
  const { plots, requests, health } = overview;
  const newRequests = requests.filter((r) => r.status === 'new').length;
  const failedJobs = (health?.dlqOutbox ?? 0) + (health?.dlqScreeningJobs ?? 0);

  const tasks = useMemo<Task[]>(() => {
    const list: Task[] = [];
    if (newRequests > 0) list.push({ serious: true, where: 'Requests', text: `${newRequests} new plot request${newRequests === 1 ? '' : 's'} to answer`, href: '#requests' });
    for (const { property, activeCameraIncidents = 0 } of plots) {
      for (const task of plotTasks(property, activeCameraIncidents, now)) list.push({ ...task, where: property.name, href: plotLink(property.id, task.tab) });
    }
    if (failedJobs > 0) list.push({ serious: false, where: 'Settings', text: `${failedJobs} message${failedJobs === 1 ? '' : 's'} or picture check${failedJobs === 1 ? '' : 's'} failed`, href: '#settings' });
    return list.sort((a, b) => Number(b.serious) - Number(a.serious));
  }, [plots, now, newRequests, failedJobs]);

  const numbers = [
    { label: plots.length === 1 ? 'Plot' : 'Plots', value: String(plots.length), href: '#plots' },
    { label: 'New requests', value: String(newRequests), href: '#requests' },
    { label: 'Alerts waiting', value: String(overview.alertsWaiting), href: '#alerts' },
    { label: 'Cameras online', value: health ? `${health.camerasOnline} of ${health.camerasTotal}` : '–', href: '#cameras' }
  ];

  return (
    <div className="max-w-5xl space-y-6">
      <section className="rounded-card border-2 border-ink bg-surface shadow-print p-5 sm:p-8">
        <div className="eyebrow text-accent">{now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        <h1 className="font-display font-bold text-display text-ink tracking-tight mt-2">
          {tasks.length === 0 ? 'Everything is in order.' : `${tasks.length} thing${tasks.length === 1 ? '' : 's'} to look at.`}
        </h1>
        {tasks.length === 0 ? (
          <p className="flex items-center gap-2 text-ink-soft mt-4">
            <Check className="w-5 h-5 text-ok" aria-hidden />
            No requests, alerts or visits are waiting.
          </p>
        ) : (
          <ul className="mt-5 -mx-2 divide-y divide-line">
            {tasks.map((task, index) => (
              <li key={index}>
                <a href={task.href} className="group flex items-center gap-3 rounded-lg px-2 py-3 hover:bg-paper/70 transition-colors">
                  <span aria-hidden className={`w-2 h-2 rounded-full shrink-0 ${task.serious ? 'bg-bad' : 'bg-warn'}`} />
                  <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-3">
                    <span className="block font-medium text-ink sm:w-56 sm:shrink-0 truncate">{task.where}</span>
                    <span className="block text-ink-soft">{task.text}</span>
                  </span>
                  <ArrowRight className="w-4 h-4 text-faint shrink-0 transition-transform group-hover:translate-x-1" aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {overview.mode === 'practice' && (
        <p className="rounded-xl border border-warn-line bg-warn-soft px-4 py-3 text-sm text-ink-soft">
          <strong className="font-semibold text-ink">You’re practising on sample plots.</strong> No database is connected yet, so changes to plots last until the server restarts. Changes to the website and your login are kept.
        </p>
      )}

      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {numbers.map((number) => (
          <a key={number.label} href={number.href} className="flex flex-col-reverse rounded-card border border-line bg-surface shadow-card px-5 py-4 hover:border-line-strong transition-colors">
            <dt className="text-sm text-muted">{number.label}</dt>
            <dd className="font-display font-bold text-title text-ink tabular-nums">{number.value}</dd>
          </a>
        ))}
      </dl>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        <Card
          title="Plots"
          action={
            <a href="#plots/new" className={buttonClass('secondary', 'sm')}>
              <Plus className="w-3.5 h-3.5" aria-hidden />
              Add a plot
            </a>
          }
          bodyClassName="divide-y divide-line"
        >
          {plots.length === 0 && <p className="p-5 text-sm text-muted">No plots yet.</p>}
          {plots.slice(0, 6).map(({ property, activeCameraIncidents = 0 }) => (
            <a key={property.id} href={plotLink(property.id)} className="flex items-center justify-between gap-4 px-5 py-3.5 hover:bg-paper/60 transition-colors">
              <span className="min-w-0">
                <span className="block font-medium text-ink truncate">{property.name}</span>
                <span className="block text-small text-muted truncate">Next visit {formatDate(property.inspection.nextVisitDue)}</span>
              </span>
              <StatusBadge status={plotStatus(property, activeCameraIncidents, now)} />
            </a>
          ))}
          {plots.length > 6 && (
            <a href="#plots" className="block px-5 py-3 text-sm font-medium text-ink underline underline-offset-4">
              All {plots.length} plots
            </a>
          )}
        </Card>

        <Card
          title="Latest changes"
          action={
            <a href="#website" className={buttonClass('secondary', 'sm')}>
              <Globe className="w-3.5 h-3.5" aria-hidden />
              Edit the website
            </a>
          }
          bodyClassName="divide-y divide-line"
        >
          {overview.changes.length === 0 && <p className="p-5 text-sm text-muted">Changes made here are listed as they happen.</p>}
          {overview.changes.map((change) => (
            <div key={change.id} className="flex items-baseline justify-between gap-4 px-5 py-3 text-sm">
              <span className="min-w-0">
                <span className="text-ink">{change.action}</span>
                {change.target && <span className="text-muted"> · {change.target}</span>}
              </span>
              <time dateTime={change.at} className="text-small text-faint shrink-0">
                {formatRelative(change.at, now)}
              </time>
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}
