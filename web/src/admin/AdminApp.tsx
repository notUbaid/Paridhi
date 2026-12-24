import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, ExternalLink, Globe, House, Inbox, LogOut, MapPinned, Menu as MenuIcon, RefreshCw, Send, Settings, ShieldAlert, Users, X, type LucideIcon } from 'lucide-react';
import type { AdminOverview } from '@shared/admin';
import type { SiteContent } from '@shared/site';
import type { PropertyRecord } from '@shared/types';
import { errorMessage } from '../api';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { StatusScreen } from '../components/StatusScreen';
import { Toast, type ToastNotification } from '../components/Toast';
import { buttonClass } from '../ui/Button';
import { Wordmark } from '../ui/Wordmark';
import { adminApi } from './adminApi';
import { AdminContext, useRoute, type Admin, type Question } from './context';
import { ConfirmModal } from './parts';
import { HomeScreen } from './HomeScreen';

const WebsiteScreen = lazy(() => import('./WebsiteScreen'));
const PlotsScreen = lazy(() => import('./PlotsScreen'));
const PlotScreen = lazy(() => import('./PlotScreen'));
const RequestsScreen = lazy(() => import('./RequestsScreen'));
const CamerasScreen = lazy(() => import('./CamerasScreen'));
const AlertsScreen = lazy(() => import('./AlertsScreen'));
const TeamScreen = lazy(() => import('./TeamScreen'));
const MessagesScreen = lazy(() => import('./MessagesScreen'));
const SettingsScreen = lazy(() => import('./SettingsScreen'));

interface Section {
  id: string;
  label: string;
  icon: LucideIcon;
  waiting?: (overview: AdminOverview) => number;
}

const SECTIONS: Section[] = [
  { id: 'home', label: 'Home', icon: House },
  { id: 'website', label: 'Website', icon: Globe },
  { id: 'plots', label: 'Plots', icon: MapPinned },
  { id: 'requests', label: 'Requests', icon: Inbox, waiting: (o) => o.requests.filter((r) => r.status === 'new').length },
  { id: 'cameras', label: 'Cameras', icon: Camera },
  { id: 'alerts', label: 'Alerts', icon: ShieldAlert, waiting: (o) => o.alertsWaiting },
  { id: 'team', label: 'Team', icon: Users },
  { id: 'messages', label: 'Messages', icon: Send },
  { id: 'settings', label: 'Settings', icon: Settings }
];

export default function AdminApp({ onSignOut }: { onSignOut: () => void }) {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [toast, setToast] = useState<ToastNotification | null>(null);
  const [question, setQuestion] = useState<{ ask: Question; answer: (yes: boolean) => void } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // The website's unsaved changes are kept here, so looking at another screen doesn't lose them.
  const [draft, setDraft] = useState<SiteContent | null>(null);
  const [section = 'home', id, tab] = useRoute();
  const active = SECTIONS.some((s) => s.id === section) ? section : 'home';
  const live = useRef(true);

  const reload = useCallback(async () => {
    try {
      const next = await adminApi.overview();
      if (!live.current) return;
      setOverview(next);
      setNow(new Date());
      setLoadError(null);
    } catch (error) {
      if (live.current) setLoadError(errorMessage(error));
    }
  }, []);

  useEffect(() => {
    live.current = true;
    const first = window.setTimeout(() => void reload(), 0);
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload();
    }, 60_000);
    return () => {
      live.current = false;
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [reload]);

  useEffect(() => {
    document.title = `${SECTIONS.find((s) => s.id === active)!.label} · Paridhi admin`;
  }, [active]);

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draft]);

  const closeToast = useCallback(() => setToast(null), []);
  const putPlot = useCallback((property: PropertyRecord) => {
    const swap = (plots: AdminOverview['plots']) => plots.map((plot) => (plot.property.id === property.id ? { ...plot, property } : plot));
    setOverview((current) => current && { ...current, plots: swap(current.plots), archived: swap(current.archived) });
    setNow(new Date());
  }, []);
  const run = useCallback(
    async (action: () => Promise<unknown>, done?: string) => {
      try {
        await action();
        if (done) setToast({ id: crypto.randomUUID(), type: 'SUCCESS', title: done, message: '' });
        void reload();
        return true;
      } catch (error) {
        setToast({ id: crypto.randomUUID(), type: 'ERROR', title: 'That didn’t work', message: errorMessage(error) });
        return false;
      }
    },
    [reload]
  );
  const ask = useCallback((next: Question) => new Promise<boolean>((resolve) => setQuestion({ ask: next, answer: resolve })), []);

  const admin = useMemo<Admin | null>(() => overview && { overview, now, reload, putPlot, run, ask }, [overview, now, reload, putPlot, run, ask]);

  if (!admin || !overview) {
    if (!loadError) return <StatusScreen message="Opening the panel…" />;
    return (
      <StatusScreen title="Can’t open the panel" message={loadError} action={{ label: 'Try again', onClick: () => void reload(), icon: <RefreshCw className="w-3.5 h-3.5" /> }} />
    );
  }

  const nav = (
    <nav aria-label="Admin panel" className="space-y-1">
      {SECTIONS.map(({ id: key, label, icon: Icon, waiting }) => {
        const count = waiting?.(overview) ?? 0;
        const current = key === active;
        return (
          <a
            key={key}
            href={`#${key}`}
            aria-current={current ? 'page' : undefined}
            onClick={() => setMenuOpen(false)}
            className={`flex items-center gap-3 h-11 px-3 rounded-lg font-medium transition-colors ${current ? 'bg-ink text-surface' : 'text-ink-soft hover:text-ink hover:bg-ink/8'}`}
          >
            <Icon className="w-[1.125rem] h-[1.125rem] shrink-0" aria-hidden />
            {label}
            {key === 'website' && draft && <span className={`ml-auto text-xs font-normal ${current ? 'text-surface/75' : 'text-muted'}`}>Not saved</span>}
            {count > 0 && (
              <span className="ml-auto min-w-6 h-6 px-1.5 rounded-full bg-accent text-surface text-xs font-semibold tabular-nums flex items-center justify-center">
                {count}
                <span className="sr-only"> waiting</span>
              </span>
            )}
          </a>
        );
      })}
    </nav>
  );
  const account = (
    <div className="space-y-1 border-t border-ink/15 pt-3">
      <a href="/" target="_blank" rel="noreferrer" className={buttonClass('ghost', 'md', 'w-full !justify-start !px-3 !gap-3')}>
        <ExternalLink className="w-4 h-4" aria-hidden />
        View the website
      </a>
      <button type="button" onClick={onSignOut} className={buttonClass('ghost', 'md', 'w-full !justify-start !px-3 !gap-3')}>
        <LogOut className="w-4 h-4" aria-hidden />
        Sign out
      </button>
      <p className="px-3 pt-1 text-xs text-muted truncate">Signed in as {overview.username}</p>
    </div>
  );

  let screen;
  if (active === 'website') screen = <WebsiteScreen draft={draft} onDraft={setDraft} />;
  else if (active === 'plots') screen = id && id !== 'new' ? <PlotScreen key={id} id={id} tab={tab} /> : <PlotsScreen adding={id === 'new'} requestId={tab} />;
  else if (active === 'requests') screen = <RequestsScreen />;
  else if (active === 'cameras') screen = <CamerasScreen />;
  else if (active === 'alerts') screen = <AlertsScreen />;
  else if (active === 'team') screen = <TeamScreen />;
  else if (active === 'messages') screen = <MessagesScreen />;
  else if (active === 'settings') screen = <SettingsScreen />;
  else screen = <HomeScreen />;

  return (
    <AdminContext.Provider value={admin}>
      <div className="min-h-screen lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)]">
        <aside className="hidden lg:flex flex-col gap-7 sticky top-0 h-screen overflow-y-auto bg-mustard border-r-2 border-ink px-4 py-6">
          <a href="#home" aria-label="Admin home" className="px-3">
            <Wordmark size="sm" className="!h-9" />
          </a>
          <div className="flex-1">{nav}</div>
          {account}
        </aside>

        <header className="lg:hidden sticky top-0 z-40 bg-mustard border-b-2 border-ink">
          <div className="h-15 px-4 flex items-center justify-between gap-4">
            <a href="#home" aria-label="Admin home">
              <Wordmark size="sm" />
            </a>
            <button type="button" aria-expanded={menuOpen} aria-controls="admin-menu" onClick={() => setMenuOpen((open) => !open)} className={buttonClass('ghost', 'md')}>
              {menuOpen ? <X className="w-4 h-4" /> : <MenuIcon className="w-4 h-4" />}
              Menu
            </button>
          </div>
          {menuOpen && (
            <div id="admin-menu" className="px-4 pb-4 space-y-3 max-h-[calc(100dvh-4rem)] overflow-y-auto sheet-in">
              {nav}
              {account}
            </div>
          )}
        </header>

        <main className="min-w-0 px-4 sm:px-6 lg:px-9 py-6 lg:py-9">
          <ErrorBoundary key={`${active}/${id ?? ''}`}>
            <Suspense fallback={<p className="text-muted">Loading…</p>}>{screen}</Suspense>
          </ErrorBoundary>
        </main>
      </div>
      {question && (
        <ConfirmModal
          question={question.ask}
          onAnswer={(yes) => {
            setQuestion(null);
            question.answer(yes);
          }}
        />
      )}
      <Toast toast={toast} onClose={closeToast} />
    </AdminContext.Provider>
  );
}
