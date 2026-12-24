import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, History, Monitor, Plus, Smartphone, Trash2 } from 'lucide-react';
import { readSiteContent, type SiteContent } from '@shared/site';
import { errorMessage } from '../api';
import { formatDateTime } from '../format';
import { Button, buttonClass } from '../ui/Button';
import { FormError, TextArea, TextField } from '../ui/forms';
import { Menu, MenuItem } from '../ui/Menu';
import { adminApi, type SiteState } from './adminApi';
import { useAdmin } from './context';
import { Filter, PageHeader, Switch } from './parts';
import { PREVIEW } from './preview';
import { WEBSITE_SECTIONS, type Field, type WebsiteSection } from './websiteFields';

type Json = string | number | boolean | Json[] | { [key: string]: Json };

const valueAt = (site: SiteContent, path: string) => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], site) as Json;

function withValue(site: SiteContent, path: string, value: Json): SiteContent {
  const next = structuredClone(site);
  const keys = path.split('.');
  const last = keys.pop()!;
  const parent = keys.reduce<unknown>((inner, key) => (inner as Record<string, unknown>)[key], next) as Record<string, Json>;
  parent[last] = value;
  return next;
}

type Change = (path: string, value: Json) => void;

/** Everything on the public website, with a preview that follows along. Nothing is public until it is saved. */
export default function WebsiteScreen({ draft, onDraft }: { draft: SiteContent | null; onDraft: (draft: SiteContent | null) => void }) {
  const { run, ask } = useAdmin();
  const [saved, setSaved] = useState<SiteState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>('pricing');
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState<'edit' | 'preview'>('edit');
  const [part, setPart] = useState<{ id: string } | null>(null);

  useEffect(() => {
    let active = true;
    adminApi
      .site()
      .then((state) => active && setSaved(state))
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, []);

  const site = draft ?? saved?.site ?? null;
  const problems = useMemo(() => (draft ? readSiteContent(draft).problems : []), [draft]);

  const openSection = (section: WebsiteSection) => {
    const next = open === section.id ? null : section.id;
    setOpen(next);
    if (next && !section.hidden) setPart({ id: section.id });
  };

  const pick = useCallback((id: string) => {
    setOpen(id);
    setView('edit');
    // After the section has opened, bring it to the top of the list.
    requestAnimationFrame(() => document.getElementById(`section-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }, []);

  if (error) return <FormError message={error} />;
  if (!site || !saved) return <p className="text-muted">Loading…</p>;

  const change: Change = (path, value) => {
    const next = withValue(site, path, value);
    onDraft(JSON.stringify(next) === JSON.stringify(saved.site) ? null : next);
  };

  const save = async () => {
    setSaving(true);
    const ok = await run(async () => setSaved(await adminApi.saveSite(site)), 'The website is updated');
    if (ok) onDraft(null);
    setSaving(false);
  };

  const restore = async (id: number, when: string) => {
    const yes = await ask({
      title: 'Put this version back?',
      message: `The website goes back to ${when}.${draft ? ' Your unsaved changes are lost.' : ''} What is there now stays in the list, so you can undo this.`,
      action: 'Put it back'
    });
    if (yes && (await run(async () => setSaved(await adminApi.restoreSite(id)), 'The website is updated'))) onDraft(null);
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Website">
        <Menu
          align="right"
          triggerLabel="Earlier versions"
          triggerClassName={buttonClass('ghost')}
          trigger={
            <>
              <History className="w-4 h-4" aria-hidden />
              Earlier versions
            </>
          }
        >
          {(close) => (
            <div className="max-h-80 overflow-y-auto">
              {saved.versions.map((version, index) => (
                <MenuItem
                  key={version.id}
                  onSelect={() => {
                    close();
                    if (index > 0 || draft) void restore(version.id, `how it was on ${formatDateTime(version.savedAt)}`);
                  }}
                >
                  <span className="text-sm text-ink">{formatDateTime(version.savedAt)}</span>
                  {index === 0 && <span className="text-small text-muted"> · on the site now</span>}
                </MenuItem>
              ))}
              <MenuItem
                onSelect={() => {
                  close();
                  void restore(0, 'its original wording');
                }}
              >
                <span className="text-sm text-ink">The original wording</span>
              </MenuItem>
            </div>
          )}
        </Menu>
        <Button variant="ghost" className={draft ? '' : 'max-sm:hidden'} disabled={!draft || saving} onClick={() => onDraft(null)}>
          Undo changes
        </Button>
        <Button variant="brand" disabled={!draft || saving || problems.length > 0} onClick={() => void save()}>
          {saving ? 'Saving…' : draft ? 'Save to the website' : 'Saved'}
        </Button>
      </PageHeader>

      {problems.length > 0 && <FormError message={`Before you can save: ${problems.slice(0, 3).join('. ')}.`} />}

      <div className="xl:hidden">
        <Filter
          label="Edit or preview"
          value={view}
          onChange={setView}
          options={[
            { id: 'edit', label: 'Edit' },
            { id: 'preview', label: 'Preview' }
          ]}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(22rem,27rem)_minmax(0,1fr)] gap-6 items-start">
        <div className={`${view === 'edit' ? '' : 'hidden xl:block'} rounded-card border border-line bg-surface shadow-card divide-y divide-line`}>
          {WEBSITE_SECTIONS.map((section) => {
            const expanded = open === section.id;
            const off = section.show !== undefined && valueAt(site, section.show) === false;
            return (
              <section key={section.id} id={`section-${section.id}`} className="scroll-mt-20 lg:scroll-mt-4">
                <h2>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => openSection(section)}
                    className="w-full flex items-center gap-3 text-left px-5 py-4 cursor-pointer hover:bg-paper/50 transition-colors"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold text-ink">{section.name}</span>
                      <span className="block text-small text-muted">{section.about}</span>
                    </span>
                    {off && <span className="text-small text-muted shrink-0">Hidden</span>}
                    <ChevronDown className={`w-4 h-4 text-muted shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden />
                  </button>
                </h2>
                {expanded && (
                  <div className="px-5 pb-6 pt-1 space-y-4">
                    {section.show && <Switch label="Show this section" checked={!off} onChange={(on) => change(section.show!, on)} />}
                    {section.fields.map((field) => (
                      <FieldEditor key={field.path} field={field} site={site} onChange={change} />
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
        <Preview site={site} part={part} onPick={pick} className={view === 'preview' ? '' : 'hidden xl:block'} />
      </div>
      <p className="text-small text-muted">
        {saved.versions[0] ? `Last saved ${formatDateTime(saved.versions[0].savedAt)}.` : 'The site shows its original wording.'} The last 20 versions are kept.
      </p>
    </div>
  );
}

function FieldEditor({ field, site, onChange }: { field: Field; site: SiteContent; onChange: Change }) {
  const value = valueAt(site, field.path);
  if (field.kind === 'switch') return <Switch label={field.label} hint={field.hint} checked={value as boolean} onChange={(on) => onChange(field.path, on)} />;
  if (field.kind === 'text') return <TextField label={field.label} hint={field.hint} value={value as string} maxLength={160} onChange={(e) => onChange(field.path, e.target.value)} />;
  if (field.kind === 'area') return <TextArea label={field.label} hint={field.hint} rows={5} value={value as string} maxLength={900} onChange={(e) => onChange(field.path, e.target.value)} />;

  const list = value as Json[];
  const fixed = field.min === field.max;
  const set = (next: Json[]) => onChange(field.path, next);
  const blank: Json = field.kind === 'words' ? '' : Object.fromEntries(field.parts.map((part) => [part.key, part.kind === 'number' ? 0 : '']));
  const tools = (index: number) =>
    !fixed && (
      <ListTools
        name={`${field.one} ${index + 1}`}
        first={index === 0}
        last={index === list.length - 1}
        canRemove={list.length > field.min}
        onMove={(by) => {
          const next = [...list];
          [next[index], next[index + by]] = [next[index + by], next[index]];
          set(next);
        }}
        onRemove={() => set(list.filter((_, i) => i !== index))}
      />
    );

  return (
    <fieldset className="space-y-2.5">
      <legend className="text-small font-medium text-ink-soft mb-1.5">{field.label}</legend>
      {field.hint && <p className="text-small text-muted">{field.hint}</p>}
      {list.map((entry, index) =>
        field.kind === 'words' ? (
          <LineInput key={index} label={`${field.label}, ${index + 1}`} value={entry as string} onChange={(text) => set(list.map((old, i) => (i === index ? text : old)))}>
            {tools(index)}
          </LineInput>
        ) : (
          <div key={index} className="rounded-xl border border-line-strong bg-paper/40 p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-small font-semibold text-ink capitalize">
                {field.one} {index + 1}
              </span>
              {tools(index)}
            </div>
            {field.parts.map((part) => {
              const card = entry as Record<string, string | number>;
              const update = (next: string | number) => set(list.map((old, i) => (i === index ? { ...(old as Record<string, Json>), [part.key]: next } : old)));
              if (part.kind === 'area') return <TextArea key={part.key} label={part.label} rows={4} maxLength={900} value={card[part.key]} onChange={(e) => update(e.target.value)} />;
              if (part.kind === 'number')
                return <TextField key={part.key} label={part.label} type="number" min={0} value={card[part.key]} onChange={(e) => update(e.target.value === '' ? 0 : Number(e.target.value))} />;
              return <TextField key={part.key} label={part.label} maxLength={160} value={card[part.key]} onChange={(e) => update(e.target.value)} />;
            })}
          </div>
        )
      )}
      {list.length < field.max && (
        <Button size="sm" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => set([...list, blank])}>
          Add a {field.one}
        </Button>
      )}
    </fieldset>
  );
}

function LineInput({ label, value, onChange, children }: { label: string; value: string; onChange: (text: string) => void; children: ReactNode }) {
  const id = useId();
  return (
    <div className="flex items-center gap-1.5">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <textarea
        id={id}
        value={value}
        rows={1}
        maxLength={160}
        onChange={(event) => onChange(event.target.value.replace(/\s*\n\s*/g, ' '))}
        className="min-w-0 flex-1 field-sizing-content resize-none rounded-lg border border-line-strong bg-surface px-3 py-2 text-base sm:text-sm text-ink focus:outline-none focus:border-ink focus:ring-2 focus:ring-ink/10"
      />
      {children}
    </div>
  );
}

function ListTools({ name, first, last, canRemove, onMove, onRemove }: { name: string; first: boolean; last: boolean; canRemove: boolean; onMove: (by: -1 | 1) => void; onRemove: () => void }) {
  const tool = 'w-8 h-8 rounded-lg flex items-center justify-center text-muted hover:text-ink hover:bg-sunken cursor-pointer disabled:opacity-30 disabled:cursor-default disabled:hover:bg-transparent';
  return (
    <div className="flex shrink-0">
      <button type="button" aria-label={`Move ${name} up`} disabled={first} onClick={() => onMove(-1)} className={tool}>
        <ArrowUp className="w-4 h-4" />
      </button>
      <button type="button" aria-label={`Move ${name} down`} disabled={last} onClick={() => onMove(1)} className={tool}>
        <ArrowDown className="w-4 h-4" />
      </button>
      <button type="button" aria-label={`Remove ${name}`} disabled={!canRemove} onClick={onRemove} className={`${tool} hover:text-bad`}>
        <Trash2 className="w-4 h-4" />
      </button>
    </div>
  );
}

const WIDTHS = { computer: 1280, phone: 390 };

/** The real website in a frame, showing the unsaved changes. */
function Preview({ site, part, onPick, className }: { site: SiteContent; part: { id: string } | null; onPick: (id: string) => void; className: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(site);
  const [device, setDevice] = useState<keyof typeof WIDTHS>('computer');
  const [size, setSize] = useState({ width: 0, height: 0 });

  const show = useCallback((showPart?: string) => {
    frame.current?.contentWindow?.postMessage({ type: PREVIEW.show, site: latest.current, part: showPart }, window.location.origin);
  }, []);

  useEffect(() => {
    latest.current = site;
    const timer = window.setTimeout(show, 120);
    return () => window.clearTimeout(timer);
  }, [site, show]);

  useEffect(() => {
    if (part) show(part.id);
  }, [part, show]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === PREVIEW.ready) show();
      if (event.data?.type === PREVIEW.picked && WEBSITE_SECTIONS.some((section) => section.id === event.data.part)) onPick(event.data.part);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [show, onPick]);

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const scale = size.width === 0 ? 1 : Math.min(1, size.width / WIDTHS[device]);
  return (
    <section aria-label="Preview" className={`${className} xl:sticky xl:top-6`}>
      <div className="rounded-card border-2 border-ink bg-surface shadow-print overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-4 h-12 border-b-2 border-ink">
          <p className="text-small text-muted truncate">Click any part of the page to change it.</p>
          <div className="flex gap-1">
            {(['computer', 'phone'] as const).map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={device === id}
                aria-label={`Show as on a ${id}`}
                title={`Show as on a ${id}`}
                onClick={() => setDevice(id)}
                className={`w-9 h-8 rounded-lg flex items-center justify-center cursor-pointer ${device === id ? 'bg-ink text-surface' : 'text-muted hover:bg-sunken hover:text-ink'}`}
              >
                {id === 'computer' ? <Monitor className="w-4 h-4" /> : <Smartphone className="w-4 h-4" />}
              </button>
            ))}
          </div>
        </div>
        <div ref={box} className="relative h-[70vh] xl:h-[calc(100vh-13.5rem)] min-h-[26rem] bg-sunken overflow-hidden">
          <iframe
            ref={frame}
            src="/preview"
            title="Preview of the website"
            className="absolute top-0 left-1/2 border-0 bg-mustard origin-top"
            style={{ width: WIDTHS[device], height: size.height / scale || '100%', transform: `translateX(-50%) scale(${scale})` }}
          />
        </div>
      </div>
    </section>
  );
}
