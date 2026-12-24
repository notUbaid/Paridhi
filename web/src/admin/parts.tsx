import { useId, useState, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Modal } from '../components/Modal';
import { Button } from '../ui/Button';
import { controlClass } from '../ui/forms';
import type { Question } from './context';

/** A screen's heading, with its main buttons on the right. */
export function PageHeader({ title, children, back, eyebrow }: { title: string; children?: ReactNode; back?: { label: string; href: string }; eyebrow?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4 min-h-10">
      <div className="min-w-0">
        {back && (
          <a href={back.href} className="inline-flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink mb-2">
            <ArrowLeft className="w-4 h-4" aria-hidden />
            {back.label}
          </a>
        )}
        {eyebrow && <div className="eyebrow mb-1">{eyebrow}</div>}
        <h1 className="font-display text-title font-bold text-ink tracking-tight">{title}</h1>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

/** An on/off switch with its name, and what it does underneath. */
export function Switch({ label, hint, checked, onChange, disabled }: { label: string; hint?: ReactNode; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-ink cursor-pointer">
          {label}
        </label>
        {hint && <p className="text-small text-muted">{hint}</p>}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 w-11 h-6 rounded-full border shrink-0 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-default ${
          checked ? 'bg-ok border-ok' : 'bg-sunken border-line-strong'
        }`}
      >
        <span
          aria-hidden
          className={`absolute left-0.5 top-0.5 w-[1.125rem] h-[1.125rem] rounded-full bg-surface border border-ink/20 transition-transform ${checked ? 'translate-x-5' : ''}`}
        />
      </button>
    </div>
  );
}

/** Pick one of a few views of the same list. */
export function Filter<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { id: T; label: string; count?: number }[]; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={`h-9 px-3.5 rounded-full border text-sm font-medium cursor-pointer transition-colors ${
            value === option.id ? 'bg-ink border-ink text-surface' : 'bg-surface border-line-strong text-ink-soft hover:text-ink hover:bg-sunken'
          }`}
        >
          {option.label}
          {option.count !== undefined && <span className={`ml-1.5 tabular-nums ${value === option.id ? 'text-surface/75' : 'text-faint'}`}>{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function SearchBox({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return (
    <input
      type="search"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={label}
      aria-label={label}
      className={`${controlClass} h-10 sm:max-w-xs`}
    />
  );
}

/** Asks before doing something that matters. */
export function ConfirmModal({ question, onAnswer }: { question: Question; onAnswer: (yes: boolean) => void }) {
  return (
    <Modal
      open
      size="md"
      onClose={() => onAnswer(false)}
      title={question.title}
      footer={
        <div className="flex justify-end gap-2 w-full">
          <Button variant="ghost" onClick={() => onAnswer(false)}>
            Cancel
          </Button>
          <Button variant={question.danger ? 'brand' : 'primary'} onClick={() => onAnswer(true)}>
            {question.action}
          </Button>
        </div>
      }
    >
      <div className="p-5 sm:p-6 text-ink-soft">{question.message}</div>
    </Modal>
  );
}

/** Text that must be copied now, because it is never shown again. */
export function CopyBox({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1.5">
      <div className="text-small font-medium text-ink-soft">{label}</div>
      <div className="flex items-center gap-2 rounded-lg border border-line-strong bg-paper/60 pl-3 pr-1.5 py-1.5">
        <code className="flex-1 min-w-0 break-all font-mono text-xs text-ink">{text}</code>
        <Button size="sm" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </div>
  );
}
