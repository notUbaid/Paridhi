import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import {
  ArrowRight,
  Camera,
  Check,
  FileCheck,
  Landmark,
  Lock,
  Mail,
  MapPin,
  Menu as MenuIcon,
  MessageCircle,
  Minus,
  Plus,
  Scale,
  ShieldCheck,
  UserCheck,
  X
} from 'lucide-react';
import type { SiteContent } from '@shared/site';
import type { ContactInfo, PlotRequestInput } from '@shared/types';
import { api } from '../api';
import { PlotRequestForm } from '../components/PlotRequestForm';
import { ILLUSTRATION } from '../owner/illustration';
import { SurveyPlate } from '../owner/SurveyPlate';
import { StatusBadge } from '../ui/Badge';
import { buttonClass } from '../ui/Button';
import { LogoMark } from '../ui/LogoMark';
import { TerrainLines } from '../ui/TerrainLines';
import { Wordmark } from '../ui/Wordmark';
import { useSite, withValues } from '../useSite';
import { CountUp, Words, delay, useInView } from './motion';

/*
 * The public website. Its words, prices and switches come from shared/site.ts and are changed in the
 * admin panel. Prices, coverage and promises are business decisions: keep them in step with what
 * Paridhi actually offers.
 */
const LAYER_ICONS = [Camera, UserCheck, Landmark, Scale];
const REPORT_ICONS = [MapPin, FileCheck, Lock];
const NOTE_ICONS = [ShieldCheck, MessageCircle];
const COLUMNS: Record<number, string> = { 1: 'md:grid-cols-1', 2: 'md:grid-cols-2', 3: 'md:grid-cols-3' };

interface PartProps {
  site: SiteContent;
}

export function Landing() {
  const current = useSite();
  const search = current?.site.search;

  useEffect(() => {
    if (!search) return;
    document.title = search.title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', search.description);
  }, [search]);

  // A first visit waits a moment for the current wording. The page's own colour shows meanwhile.
  if (!current) return <div className="min-h-screen bg-mustard" />;
  return <LandingPage site={current.site} contact={current.contact} onRequest={api.sendPlotRequest} />;
}

/** The page itself. The admin panel's preview shows it with unsaved content. */
export function LandingPage({
  site: raw,
  contact,
  onRequest
}: {
  site: SiteContent;
  contact: ContactInfo;
  onRequest: (input: PlotRequestInput & { website: string }) => Promise<unknown>;
}) {
  const site = useMemo(() => withValues(raw), [raw]);
  const heroRef = useRef<HTMLElement>(null);
  const bookRef = useRef<HTMLElement>(null);

  return (
    <div className="min-h-screen bg-paper">
      {site.announcement.show && site.announcement.text && <Announcement site={site} />}
      <Header site={site} />
      <main>
        <Hero site={site} sectionRef={heroRef} />
        <Ticker words={site.ticker} />
        {site.problem.show && <Problem site={site} />}
        <Layers site={site} />
        {site.stats.show && <Stats site={site} />}
        {site.report.show && <Report site={site} />}
        {site.steps.show && <Steps site={site} />}
        <Pricing site={site} />
        {site.faq.show && <Faq site={site} />}
        <Book site={site} sectionRef={bookRef} contact={contact} onRequest={onRequest} />
      </main>
      <Footer site={site} />
      <MobileCta site={site} heroRef={heroRef} bookRef={bookRef} />
    </div>
  );
}

/** Shows words between *stars* underlined by hand. */
function Emphasis({ text }: { text: string }) {
  return text.split(/\*([^*]+)\*/).map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <span key={index} className="relative inline-block">
        {part}
        <svg aria-hidden viewBox="0 0 200 20" preserveAspectRatio="none" className="absolute left-0 -bottom-2 w-full h-3">
          <path d="M 2 14 C 50 2 120 2 198 10" pathLength={1} className="scroll-draw" fill="none" stroke="var(--color-accent)" strokeWidth="5" strokeLinecap="round" />
        </svg>
      </span>
    )
  );
}

/* ---------------------------------------------------------------------------------------- */

function Announcement({ site }: PartProps) {
  const { text, linkLabel, linkUrl } = site.announcement;
  return (
    <div data-part="announcement" className="bg-ink text-surface text-sm">
      <p className="max-w-6xl mx-auto px-4 sm:px-6 py-2.5 text-center text-balance">
        {text}
        {linkUrl && (
          <>
            {' '}
            <a href={linkUrl} className="font-medium text-marigold underline underline-offset-4 hover:text-surface">
              {linkLabel || 'Find out more'}
            </a>
          </>
        )}
      </p>
    </div>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Header({ site }: PartProps) {
  const nav = useMemo(
    () => [
      { id: 'how', label: 'How it works' },
      { id: 'pricing', label: 'Pricing' },
      ...(site.faq.show ? [{ id: 'faq', label: 'Questions' }] : [])
    ],
    [site.faq.show]
  );
  const [active, setActive] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  // Highlight the section in view.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setActive(entry.target.id);
      },
      { rootMargin: '-45% 0px -50% 0px' }
    );
    for (const { id } of nav) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [nav]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <header className="sticky top-0 z-40 bg-mustard/95 backdrop-blur-md border-b border-ink/15">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center gap-6">
        <a href="/" aria-label="Paridhi home" className="shrink-0">
          <Wordmark />
        </a>
        <nav aria-label="Sections" className="hidden md:flex items-center gap-1 text-sm">
          {nav.map(({ id, label }) => (
            <a
              key={id}
              href={`#${id}`}
              aria-current={active === id ? 'true' : undefined}
              className={`relative px-3 py-2 rounded-lg transition-colors ${active === id ? 'text-ink font-medium' : 'text-ink-soft hover:text-ink'}`}
            >
              {label}
              <span
                aria-hidden
                className={`absolute left-3 right-3 bottom-0.5 h-0.5 rounded-full bg-accent origin-left transition-transform duration-300 ${
                  active === id ? 'scale-x-100' : 'scale-x-0'
                }`}
              />
            </a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          {/* Wrappers carry the breakpoints: buttonClass already sets its own display. */}
          <span className="hidden sm:block">
            <a href="/app" className={buttonClass('ghost', 'sm')}>
              Sign in
            </a>
          </span>
          {site.switches.demo && (
            <span className="hidden sm:block">
              <a href="/demo" className={buttonClass('secondary', 'sm')}>
                See the demo
              </a>
            </span>
          )}
          <span className="hidden lg:block">
            <a href="#book" className={buttonClass('brand', 'sm')}>
              Book a plot check
            </a>
          </span>
          <span className="md:hidden">
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              aria-controls="site-menu"
              className={buttonClass('ghost', 'sm')}
            >
              {open ? <X className="w-4 h-4" /> : <MenuIcon className="w-4 h-4" />}
              Menu
            </button>
          </span>
        </div>
      </div>
      {/* Reading progress, driven by the scroll position. */}
      <div aria-hidden className="absolute inset-x-0 -bottom-px h-[3px] bg-accent scale-x-0 scroll-progress" />

      {open && (
        <div id="site-menu" className="md:hidden border-t border-ink/15 bg-mustard sheet-in">
          <nav aria-label="Menu" className="max-w-6xl mx-auto px-4 py-3 flex flex-col">
            {nav.map(({ id, label }) => (
              <a key={id} href={`#${id}`} onClick={() => setOpen(false)} className="py-3 border-b border-ink/15 font-medium text-ink">
                {label}
              </a>
            ))}
            {site.switches.demo && (
              <a href="/demo" className="py-3 border-b border-ink/15 font-medium text-ink">
                See the demo
              </a>
            )}
            <a href="/app" className="py-3 font-medium text-ink">
              Sign in
            </a>
            <a href="#book" onClick={() => setOpen(false)} className={buttonClass('brand', 'lg', 'mt-2 mb-1')}>
              {site.hero.button}
            </a>
          </nav>
        </div>
      )}
    </header>
  );
}

/* ---------------------------------------------------------------------------------------- */

const ROAD = 'M 1560 60 C 1200 90 1010 250 1120 430 C 1230 610 1090 790 780 990';

function Hero({ site, sectionRef }: PartProps & { sectionRef: RefObject<HTMLElement | null> }) {
  const { hero, switches } = site;
  return (
    <section ref={sectionRef} data-part="hero" className="relative overflow-hidden bg-mustard">
      <TerrainLines className="absolute inset-0 w-full h-full fade-in" />
      {/* The red road sweeping behind the plot, like a printed poster. */}
      <svg aria-hidden className="absolute inset-0 w-full h-full hidden lg:block" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
        <path d={ROAD} pathLength={1} className="draw" style={{ '--duration': '2200ms' } as CSSProperties} fill="none" stroke="var(--color-accent)" strokeWidth="190" />
        <path d={ROAD} className="fade-in road-dash" style={delay(1700)} fill="none" stroke="var(--color-marigold)" strokeWidth="7" strokeDasharray="34 30" />
      </svg>
      <svg aria-hidden className="absolute right-0 bottom-0 w-full h-[42%] lg:hidden" viewBox="0 0 400 300" preserveAspectRatio="xMaxYMax slice">
        <path d="M 470 20 C 300 40 190 110 250 190 S 200 300 60 340" pathLength={1} className="draw" fill="none" stroke="var(--color-accent)" strokeWidth="110" />
      </svg>

      <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-12 pb-16 sm:pt-20 sm:pb-24 grid grid-cols-1 lg:grid-cols-[1.08fr_1fr] gap-12 lg:gap-14 items-center">
        <div>
          {hero.eyebrow && <div className="eyebrow text-accent fade-up">{hero.eyebrow}</div>}
          <h1 className="font-display font-bold text-hero text-ink mt-5 tracking-tight">
            <Words text={hero.title} />{' '}
            {hero.titleAccent && <Words text={hero.titleAccent} start={hero.title.split(' ').length} className="text-accent" />}
          </h1>
          <p className="text-lg text-ink-soft mt-6 max-w-xl fade-up" style={delay(700)}>
            {hero.text}
          </p>
          <div className="flex flex-wrap gap-3 mt-8 fade-up" style={delay(850)}>
            <a href="#book" className={buttonClass('brand', 'lg')}>
              {hero.button}
            </a>
            {switches.demo && (
              <a href="/demo" className={buttonClass('secondary', 'lg', 'group')}>
                {hero.demoButton}
                <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-1" />
              </a>
            )}
          </div>
          <ul className="flex flex-wrap gap-x-5 gap-y-2 mt-7 text-small text-ink-soft fade-up" style={delay(1000)}>
            {hero.points.map((point, index) => (
              <li key={index} className="flex items-center gap-1.5">
                <Check className="w-4 h-4 text-accent shrink-0" aria-hidden />
                {point}
              </li>
            ))}
          </ul>
        </div>

        <figure className="relative">
          <div className="relative rounded-card overflow-hidden border-2 border-ink bg-surface shadow-print -rotate-1 fade-up" style={delay(200)}>
            <SurveyPlate location={ILLUSTRATION} surveyNumber="Sy. No. 412/A" animate watch />
            <span className="absolute left-3 top-3 rounded-full border border-ink bg-mustard px-2.5 py-0.5 text-xs font-semibold text-ink">
              Sample plot
            </span>
          </div>
          <div
            className="relative mt-4 lg:-mt-6 lg:ml-10 lg:-mr-6 rounded-card border-2 border-ink bg-surface shadow-pop p-5 rotate-1 fade-up"
            style={delay(1500)}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="eyebrow">Today</div>
                <div className="font-display font-semibold text-heading text-ink mt-1">All checks are clear</div>
              </div>
              <span className="pop inline-block" style={delay(1700)}>
                <StatusBadge status="ALL_CLEAR" />
              </span>
            </div>
            <ul className="mt-4 space-y-2.5 text-sm">
              <HeroRow at={1800} icon={<Camera className="w-3.5 h-3.5" />} label="Camera" value="Photo 32 min ago" />
              <HeroRow at={1950} icon={<UserCheck className="w-3.5 h-3.5" />} label="Inspection" value="4 of 4 pegs intact" />
              <HeroRow at={2100} icon={<Landmark className="w-3.5 h-3.5" />} label="Land record" value="No new applications" />
              <HeroRow at={2250} icon={<Scale className="w-3.5 h-3.5" />} label="Court caveat" value="In force" />
            </ul>
          </div>
          <figcaption className="sr-only">A sample plot, drawn to scale from its corner pegs, and its status today.</figcaption>
        </figure>
      </div>
    </section>
  );
}

function HeroRow({ icon, label, value, at }: { icon: ReactNode; label: string; value: string; at: number }) {
  return (
    <li className="flex items-center gap-2.5 fade-up" style={delay(at)}>
      <span className="w-6 h-6 rounded-full bg-ok-soft text-ok flex items-center justify-center shrink-0">{icon}</span>
      <span className="text-muted">{label}</span>
      <span className="ml-auto text-ink font-medium text-right">{value}</span>
    </li>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Ticker({ words }: { words: string[] }) {
  // Two equal halves, each long enough to fill a wide screen, so the strip never shows a gap.
  const half = Array.from({ length: Math.ceil(7 / words.length) }, () => words).flat();
  const items = [...half, ...half];
  return (
    <div data-part="ticker" className="marquee bg-accent text-surface border-y-2 border-ink overflow-hidden">
      <p className="sr-only">{words.join(', ')}</p>
      <div aria-hidden className="marquee-track flex w-max">
        {items.map((item, index) => (
          <span key={index} className="flex items-center font-display font-bold uppercase tracking-wide text-xl sm:text-2xl py-4">
            <span className="px-6">{item}</span>
            <svg viewBox="0 0 20 20" className="w-4 h-4 text-marigold" fill="currentColor">
              <path d="M10 0 L13 7 L20 10 L13 13 L10 20 L7 13 L0 10 L7 7 Z" />
            </svg>
          </span>
        ))}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------------------- */

function SectionHeading({ eyebrow, title, children, light = false }: { eyebrow: string; title: ReactNode; children?: ReactNode; light?: boolean }) {
  return (
    <div className="max-w-2xl reveal">
      <div className={`eyebrow ${light ? 'text-marigold' : 'text-accent'}`}>{eyebrow}</div>
      <h2 className={`font-display font-bold text-display mt-3 tracking-tight ${light ? 'text-surface' : 'text-ink'}`}>{title}</h2>
      {children && <p className={`text-lg mt-4 ${light ? 'text-surface/90' : 'text-ink-soft'}`}>{children}</p>}
    </div>
  );
}

function Problem({ site }: PartProps) {
  const { eyebrow, title, items } = site.problem;
  return (
    <section data-part="problem" className="relative overflow-hidden bg-paper">
      <LogoMark className="absolute right-[max(2rem,calc(50%-34.5rem))] top-14 h-[18rem] w-auto hidden lg:block" />
      <div className="relative max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28">
        <SectionHeading eyebrow={eyebrow} title={<Emphasis text={title} />} />
        <div className={`grid grid-cols-1 ${COLUMNS[items.length] ?? COLUMNS[3]} gap-6 mt-14`}>
          {items.map((point, index) => (
            <div key={index} className="reveal">
              <div className="lift h-full rounded-card bg-surface border-2 border-ink p-6 shadow-print">
                <div className="font-display font-bold text-display text-accent leading-none">0{index + 1}</div>
                <h3 className="font-display font-semibold text-heading text-ink mt-4">{point.title}</h3>
                <p className="text-ink-soft mt-2">{point.text}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Layers({ site }: PartProps) {
  const { eyebrow, title, text, items } = site.layers;
  return (
    <section id="how" data-part="layers" className="scroll-mt-16 relative overflow-hidden bg-mustard border-y-2 border-ink">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28">
        <SectionHeading eyebrow={eyebrow} title={title}>
          {text}
        </SectionHeading>

        <div className="relative mt-14">
          {/* A road that winds through the four layers and draws itself as you scroll. */}
          <WindingRoad />
          <div aria-hidden className="absolute left-[18px] top-0 bottom-0 w-3 rounded-full bg-accent md:hidden scroll-grow-y" />

          <ol className="relative grid grid-cols-1 md:grid-cols-2 gap-8 md:gap-x-20 md:gap-y-16">
            {items.map((layer, index) => {
              const Icon = LAYER_ICONS[index];
              return (
              <li key={index} className="reveal pl-12 md:pl-0">
                <div className="lift relative rounded-card border-2 border-ink bg-surface shadow-print p-6">
                  <span className="absolute -left-12 top-5 md:-left-4 md:-top-4 w-9 h-9 rounded-full bg-ink text-surface font-display font-bold flex items-center justify-center border-2 border-mustard">
                    {index + 1}
                  </span>
                  <span className="w-11 h-11 rounded-xl bg-accent text-surface flex items-center justify-center">
                    <Icon className="w-5 h-5" />
                  </span>
                  <h3 className="font-display font-semibold text-heading text-ink mt-4">{layer.title}</h3>
                  <p className="text-ink-soft mt-2">{layer.text}</p>
                </div>
              </li>
              );
            })}
          </ol>
        </div>
      </div>
    </section>
  );
}

/** The red road behind the layer cards, drawn in real pixels so its width stays even. */
function WindingRoad() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  let d = '';
  if (size) {
    const { w, h } = size;
    const [left, right] = [w * 0.25, w * 0.75];
    d = [
      `M ${left} -24`,
      `C ${left} ${h * 0.2}, ${right} ${h * 0.12}, ${right} ${h * 0.34}`,
      `C ${right} ${h * 0.58}, ${left} ${h * 0.44}, ${left} ${h * 0.68}`,
      `C ${left} ${h * 0.9}, ${right} ${h * 0.82}, ${right} ${h + 24}`
    ].join(' ');
  }

  return (
    <div ref={ref} aria-hidden className="absolute inset-0 hidden md:block">
      {size && (
        <svg width={size.w} height={size.h} viewBox={`0 0 ${size.w} ${size.h}`} className="overflow-visible">
          <path d={d} pathLength={1} className="scroll-draw" fill="none" stroke="var(--color-accent)" strokeWidth="44" strokeLinecap="round" />
        </svg>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Stats({ site }: PartProps) {
  const { items } = site.stats;
  return (
    <section data-part="stats" className="bg-accent text-surface">
      <div className={`max-w-6xl mx-auto px-4 sm:px-6 py-16 sm:py-20 grid grid-cols-2 ${items.length === 4 ? 'lg:grid-cols-4' : items.length === 3 ? 'lg:grid-cols-3' : ''} gap-x-6 gap-y-10`}>
        {items.map((stat, index) => (
          <div key={index} className="reveal border-t-2 border-surface/40 pt-5">
            <div className="font-display font-bold text-hero leading-none">
              <CountUp value={stat.value} />
              <span className="text-heading font-semibold ml-1.5 text-marigold">{stat.suffix}</span>
            </div>
            <p className="text-surface/90 mt-3 max-w-[16rem]">{stat.label}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Report({ site }: PartProps) {
  const { eyebrow, title, text, items } = site.report;
  const phoneRef = useRef<HTMLDivElement>(null);
  const inView = useInView(phoneRef);
  return (
    <section data-part="report" className="relative overflow-hidden bg-paper">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28 grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-14 items-center">
        <div>
          <SectionHeading eyebrow={eyebrow} title={title}>
            {text}
          </SectionHeading>
          <ul className="mt-10 space-y-5">
            {items.map((point, index) => {
              const Icon = REPORT_ICONS[index];
              return (
              <li key={index} className="reveal flex gap-4">
                <span className="w-10 h-10 rounded-xl bg-surface border-2 border-ink text-accent flex items-center justify-center shrink-0">
                  <Icon className="w-5 h-5" aria-hidden />
                </span>
                <div>
                  <h3 className="font-semibold text-ink">{point.title}</h3>
                  <p className="text-ink-soft mt-0.5">{point.text}</p>
                </div>
              </li>
              );
            })}
          </ul>
          {site.switches.demo && (
            <div className="flex flex-wrap gap-3 mt-10 reveal">
              <a href="/demo?tab=inspections" className={buttonClass('primary', 'lg')}>
                See a sample inspection
              </a>
              <a href="/demo#dossier" className={buttonClass('secondary', 'lg')}>
                Open a sample dossier
              </a>
            </div>
          )}
        </div>

        {/* A phone showing the dashboard; its plan draws itself when it comes into view. */}
        <div ref={phoneRef} className="reveal mx-auto w-[290px] sm:w-[320px]">
          <div className="relative rounded-[2.6rem] border-[10px] border-ink bg-surface shadow-print overflow-hidden">
            <div className="absolute left-1/2 top-2 -translate-x-1/2 w-24 h-6 rounded-full bg-ink z-10" aria-hidden />
            <div className="px-4 pt-11 pb-5 space-y-3">
              <div className="flex items-center justify-between">
                <Wordmark size="sm" />
                <StatusBadge status="ALL_CLEAR" />
              </div>
              <div>
                <div className="eyebrow">Mamidipally · Telangana</div>
                <div className="font-display font-semibold text-xl leading-tight text-ink mt-1">Sample plot, Sy. No. 412/A</div>
              </div>
              <div className="rounded-xl overflow-hidden border border-line">
                {inView ? (
                  <SurveyPlate location={ILLUSTRATION} surveyNumber="Sy. No. 412/A" animate watch />
                ) : (
                  <div className="aspect-[4/3] bg-surface" />
                )}
              </div>
              <ul className="text-small space-y-2">
                <PhoneRow on={inView} at={900} text="Boundary walked 3 days ago" />
                <PhoneRow on={inView} at={1050} text="Land record checked today" />
                <PhoneRow on={inView} at={1200} text="Court caveat active" />
              </ul>
            </div>
          </div>
          <p className="text-small text-muted text-center mt-4">Sample data</p>
        </div>
      </div>
    </section>
  );
}

function PhoneRow({ on, at, text }: { on: boolean; at: number; text: string }) {
  return (
    <li className={`flex items-center gap-2 ${on ? 'fade-up' : 'opacity-0'}`} style={delay(at)}>
      <Check className="w-4 h-4 text-ok shrink-0" aria-hidden />
      <span className="text-ink">{text}</span>
    </li>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Steps({ site }: PartProps) {
  const { eyebrow, title, items } = site.steps;
  return (
    <section data-part="steps" className="bg-surface border-y-2 border-ink">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28">
        <SectionHeading eyebrow={eyebrow} title={title} />
        <ol className="relative mt-14 grid grid-cols-1 md:grid-cols-4 gap-10 md:gap-6">
          <div aria-hidden className="absolute left-6 right-[calc(25%-1.5rem)] top-[23px] h-[3px] rounded-full bg-ink hidden md:block scroll-grow-x" />
          {items.map((step, index) => (
            <li key={index} className="relative reveal flex md:block gap-4">
              <span className="relative w-12 h-12 rounded-full bg-accent text-surface font-display font-bold text-xl flex items-center justify-center border-2 border-ink shrink-0">
                {index + 1}
              </span>
              <div>
                <h3 className="font-display font-semibold text-heading text-ink md:mt-5">{step.title}</h3>
                <p className="text-ink-soft mt-1.5">{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Pricing({ site }: PartProps) {
  const { price, per, plan, eyebrow, title, text, included } = site.pricing;
  return (
    <section id="pricing" data-part="pricing" className="scroll-mt-16 relative overflow-hidden bg-mustard">
      <TerrainLines className="absolute inset-0 w-full h-full" />
      <div className="relative max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28 grid grid-cols-1 lg:grid-cols-[0.9fr_1.1fr] gap-12 items-center">
        <SectionHeading eyebrow={eyebrow} title={title}>
          {text}
        </SectionHeading>

        {/* A ticket: the price on the stub, what's included on the body. */}
        <div className="reveal flex flex-col sm:flex-row rounded-card border-2 border-ink bg-surface shadow-print">
          <div className="relative bg-accent text-surface p-6 sm:p-8 sm:w-60 shrink-0 flex flex-col justify-between gap-6 rounded-t-[calc(var(--radius-card)-2px)] sm:rounded-tr-none sm:rounded-l-[calc(var(--radius-card)-2px)]">
            <div className="eyebrow text-marigold">{plan}</div>
            <div>
              <div className="font-display font-bold text-display leading-none">{price}</div>
              <div className="text-surface/90 mt-2">{per}</div>
            </div>
            {/* Perforation notches */}
            <span aria-hidden className="hidden sm:block absolute -right-3.5 -top-3.5 w-7 h-7 rounded-full bg-mustard border-2 border-ink" />
            <span aria-hidden className="hidden sm:block absolute -right-3.5 -bottom-3.5 w-7 h-7 rounded-full bg-mustard border-2 border-ink" />
          </div>
          <div className="flex-1 p-6 sm:p-8 border-t-2 sm:border-t-0 sm:border-l-2 border-dashed border-ink">
            <ul className="space-y-3">
              {included.map((item, index) => (
                <li key={index} className="flex gap-3 text-ink-soft">
                  <span className="w-5 h-5 rounded-full bg-ok-soft text-ok flex items-center justify-center shrink-0 mt-0.5">
                    <Check className="w-3.5 h-3.5" aria-hidden />
                  </span>
                  {item}
                </li>
              ))}
            </ul>
            <a href="#book" className={buttonClass('brand', 'lg', 'w-full mt-8')}>
              {site.hero.button}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Faq({ site }: PartProps) {
  const { eyebrow, title, items } = site.faq;
  const [open, setOpen] = useState<number | null>(0);
  return (
    <section id="faq" data-part="faq" className="scroll-mt-16 bg-paper">
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-20 sm:py-28">
        <SectionHeading eyebrow={eyebrow} title={title} />
        <div className="mt-10 space-y-3">
          {items.map((faq, index) => {
            const expanded = open === index;
            const id = `faq-${index}`;
            return (
              <div
                key={index}
                className={`reveal rounded-card border-2 border-ink bg-surface transition-shadow duration-300 ${expanded ? 'shadow-print' : ''}`}
              >
                <h3>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={id}
                    onClick={() => setOpen(expanded ? null : index)}
                    className="w-full flex items-center justify-between gap-4 text-left px-5 py-4 font-semibold text-ink cursor-pointer"
                  >
                    {faq.q}
                    <span
                      className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                        expanded ? 'bg-accent text-surface' : 'bg-sunken text-ink'
                      }`}
                    >
                      {expanded ? <Minus className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                    </span>
                  </button>
                </h3>
                {/* The grid row animates between no height and the answer's height. */}
                <div
                  id={id}
                  role="region"
                  className={`grid transition-[grid-template-rows] duration-300 ease-out ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
                >
                  <div className="overflow-hidden">
                    <p className="text-ink-soft px-5 pb-5 max-w-2xl whitespace-pre-line">{faq.a}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Book({
  site,
  sectionRef,
  contact,
  onRequest
}: PartProps & {
  sectionRef: RefObject<HTMLElement | null>;
  contact: ContactInfo;
  onRequest: (input: PlotRequestInput & { website: string }) => Promise<unknown>;
}) {
  const { book, switches } = site;
  const whatsappLink = contact.whatsapp
    ? `https://wa.me/${contact.whatsapp}?text=${encodeURIComponent('Hello Paridhi, I would like a plot check.')}`
    : null;
  return (
    <section id="book" data-part="book" ref={sectionRef} className="scroll-mt-16 relative overflow-hidden bg-accent border-t-2 border-ink">
      <LogoMark className="absolute -left-24 -top-24 h-[40rem] w-auto opacity-[0.12]" color="var(--color-marigold)" />
      <div className="relative max-w-6xl mx-auto px-4 sm:px-6 py-20 sm:py-28 grid grid-cols-1 lg:grid-cols-[0.85fr_1.15fr] gap-12 items-start">
        <div>
          <SectionHeading eyebrow={book.eyebrow} title={book.title} light>
            {book.text}
          </SectionHeading>
          <ul className="mt-8 space-y-3 text-surface reveal">
            {book.notes.map((note, index) => {
              const Icon = NOTE_ICONS[index];
              return (
                <li key={index} className="flex gap-3">
                  <Icon className="w-5 h-5 text-marigold shrink-0" aria-hidden />
                  {note}
                </li>
              );
            })}
          </ul>
          {(whatsappLink || contact.email) && (
            <div className="mt-8 flex flex-wrap gap-3 reveal">
              {whatsappLink && (
                <a href={whatsappLink} target="_blank" rel="noreferrer" className={buttonClass('secondary', 'lg')}>
                  <MessageCircle className="w-4 h-4" />
                  Message us on WhatsApp
                </a>
              )}
              {contact.email && (
                <a href={`mailto:${contact.email}`} className={buttonClass('ghost', 'lg', 'text-surface hover:text-ink')}>
                  <Mail className="w-4 h-4" />
                  {contact.email}
                </a>
              )}
            </div>
          )}
        </div>
        <div className="reveal rounded-card border-2 border-ink bg-surface shadow-print p-5 sm:p-8">
          {switches.bookings ? (
            <PlotRequestForm
              mode="website"
              submitLabel={book.button}
              doneTitle={book.doneTitle}
              doneMessage={book.doneMessage}
              onSubmit={async (input) => {
                await onRequest(input);
              }}
            />
          ) : (
            <p className="py-10 text-center text-lg text-ink-soft text-balance">{book.closedMessage}</p>
          )}
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------------------- */

function Footer({ site }: PartProps) {
  return (
    <footer data-part="footer" className="relative overflow-hidden bg-mustard border-t-2 border-ink pb-24 md:pb-0">
      <TerrainLines className="absolute inset-0 w-full h-full" />
      <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-14 pb-10">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-10">
          <div>
            <Wordmark size="xl" />
            <p className="font-deva text-accent text-xl mt-5" lang="hi">
              परिधि <span className="font-sans text-small text-muted">· the boundary around a place</span>
            </p>
            <p className="text-ink-soft mt-4 max-w-sm">{site.footer.text}</p>
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-12 gap-y-2.5 text-sm">
            <a href="#how" className="text-ink-soft hover:text-ink">
              How it works
            </a>
            {site.switches.demo && (
              <a href="/demo" className="text-ink-soft hover:text-ink">
                Live demo
              </a>
            )}
            <a href="#pricing" className="text-ink-soft hover:text-ink">
              Pricing
            </a>
            <a href="/app" className="text-ink-soft hover:text-ink">
              Sign in
            </a>
            {site.faq.show && (
              <a href="#faq" className="text-ink-soft hover:text-ink">
                Questions
              </a>
            )}
            <a href="/api/evidence/public-key" className="text-ink-soft hover:text-ink">
              Signing key
            </a>
          </nav>
        </div>
      </div>
    </footer>
  );
}

/* ---------------------------------------------------------------------------------------- */

/** On phones: a bar to book, shown once the hero has scrolled away and hidden at the form. */
function MobileCta({ site, heroRef, bookRef }: PartProps & { heroRef: RefObject<HTMLElement | null>; bookRef: RefObject<HTMLElement | null> }) {
  // Starts hidden: the page opens on the hero.
  const heroVisible = useInView(heroRef, { once: false, rootMargin: '0px', initial: true });
  const bookVisible = useInView(bookRef, { once: false, rootMargin: '0px' });
  const show = !heroVisible && !bookVisible;
  return (
    <div
      className={`md:hidden fixed inset-x-3 bottom-3 z-40 transition-all duration-300 ease-out ${
        show ? 'translate-y-0 opacity-100' : 'translate-y-24 opacity-0 pointer-events-none'
      }`}
      aria-hidden={!show}
    >
      <div className="flex items-center gap-2 rounded-2xl border-2 border-ink bg-surface p-2 shadow-pop">
        {site.switches.demo && (
          <a href="/demo" tabIndex={show ? 0 : -1} className={buttonClass('ghost', 'lg', 'px-4')}>
            Demo
          </a>
        )}
        <a href="#book" tabIndex={show ? 0 : -1} className={buttonClass('brand', 'lg', 'flex-1')}>
          {site.hero.button}
        </a>
      </div>
    </div>
  );
}
