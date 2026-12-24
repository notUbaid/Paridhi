/**
 * The words, prices and switches on the public website. They live here as defaults and can be
 * changed from the admin panel, so nobody needs to edit code to update the site.
 *
 * Any text may contain {price} and {states}: they are filled in from the price and the states
 * covered, so those are only ever changed in one place.
 */

export interface TextItem {
  title: string;
  text: string;
}

export interface SiteContent {
  switches: {
    /** Take "book a free plot check" requests. */
    bookings: boolean;
    /** Keep the sample-plot demo open. */
    demo: boolean;
  };
  announcement: { show: boolean; text: string; linkLabel: string; linkUrl: string };
  hero: {
    eyebrow: string;
    title: string;
    /** The end of the heading, in red. */
    titleAccent: string;
    text: string;
    button: string;
    demoButton: string;
    points: string[];
  };
  ticker: string[];
  problem: { show: boolean; eyebrow: string; title: string; items: TextItem[] };
  layers: { eyebrow: string; title: string; text: string; items: TextItem[] };
  stats: { show: boolean; items: { value: number; suffix: string; label: string }[] };
  report: { show: boolean; eyebrow: string; title: string; text: string; items: TextItem[] };
  steps: { show: boolean; eyebrow: string; title: string; items: TextItem[] };
  pricing: {
    price: string;
    per: string;
    plan: string;
    states: string;
    eyebrow: string;
    title: string;
    text: string;
    included: string[];
  };
  faq: { show: boolean; eyebrow: string; title: string; items: { q: string; a: string }[] };
  book: {
    eyebrow: string;
    title: string;
    text: string;
    notes: string[];
    button: string;
    doneTitle: string;
    doneMessage: string;
    /** Shown in place of the form while bookings are off. */
    closedMessage: string;
  };
  contact: { whatsapp: string; email: string };
  footer: { text: string };
  search: { title: string; description: string };
}

export const DEFAULT_SITE: SiteContent = {
  switches: { bookings: true, demo: true },
  announcement: { show: false, text: '', linkLabel: '', linkUrl: '' },
  hero: {
    eyebrow: 'For plot owners living outside India',
    title: 'Protect your plot in India',
    titleAccent: 'while you live abroad.',
    text: 'Paridhi keeps watch over vacant land: a camera on the plot, a monthly inspection of every boundary peg, regular checks of the land record, and a local advocate on retainer. You see all of it from wherever you live.',
    button: 'Book a free plot check',
    demoButton: 'See a live demo',
    points: ['{price} a month, camera included', '{states}', 'The plot check is free']
  },
  ticker: ['Camera on the plot', 'Monthly inspection', 'Land record watch', 'Advocate on retainer', 'Telangana', 'Karnataka', 'Punjab'],
  problem: {
    show: true,
    eyebrow: 'The problem',
    title: 'Land is usually lost *slowly,* while the owner is far away.',
    items: [
      {
        title: 'Encroachment starts small',
        text: 'A load of bricks or gravel, a boundary peg moved a foot, a tin shed. Vacant plots have no power, no internet and often no wall, so no one notices.'
      },
      {
        title: 'Fraud starts on paper',
        text: 'A mutation application at the revenue office can change the name on the land record. Portals don’t send alerts, so owners hear about it late.'
      },
      {
        title: 'Disputes take years',
        text: 'Once someone is on the land or on the record, a civil case can run for many years. Catching it in the first days is what makes the difference.'
      }
    ]
  },
  layers: {
    eyebrow: 'How it works',
    title: 'Four layers of protection for one plot.',
    text: 'Each one covers a different way land is lost. Together they mean something is noticed in days, not years.',
    items: [
      {
        title: 'A camera on the plot',
        text: 'A solar 4G camera on a tall pole. It needs no mains power or Wi-Fi, sends photos through the day, and a weekly comparison flags new material, vehicles or structures.'
      },
      {
        title: 'A monthly inspection',
        text: 'A local inspector walks the boundary, photographs every corner peg and talks to neighbours. Photo locations are checked against the surveyed pegs. Ask for an extra visit any time.'
      },
      {
        title: 'Land record checks',
        text: 'We check the state land record portal for mutation applications you didn’t make: Bhu Bharati in Telangana, Bhoomi and E-Swathu in Karnataka, Jamabandi in Punjab.'
      },
      {
        title: 'An advocate on retainer',
        text: 'A local advocate keeps a caveat in force in the civil court, so the court must notify them before passing orders about your plot, and advises you when something is found.'
      }
    ]
  },
  stats: {
    show: true,
    items: [
      { value: 90, suffix: 'days', label: 'of court caveat cover, renewed before it lapses' },
      { value: 50, suffix: 'm', label: 'the furthest an inspection photo may be from its peg' },
      { value: 48, suffix: 'hours', label: 'our target for an extra visit when you ask' },
      { value: 4, suffix: 'layers', label: 'camera, inspection, land record and advocate' }
    ]
  },
  report: {
    show: true,
    eyebrow: 'What you see',
    title: 'Everything that was checked, in plain words.',
    text: 'Your dashboard says whether anything needs you, shows each inspection with its photos, and keeps a signed dossier ready for your advocate.',
    items: [
      {
        title: 'Your plot, drawn to scale',
        text: 'The survey plan is drawn from the GPS positions of your corner pegs, so you can see exactly what is being protected.'
      },
      {
        title: 'A record you can check',
        text: 'Inspections, camera incidents and your plot dossier are signed when we receive them, so anyone can check they haven’t been changed since.'
      },
      {
        title: 'Private to you',
        text: 'Only you and the staff assigned to your plot can see it. Your records are stored in a data centre in Mumbai.'
      }
    ]
  },
  steps: {
    show: true,
    eyebrow: 'Getting started',
    title: 'From a short form to a watched plot.',
    items: [
      { title: 'Tell us about your plot', text: 'Two minutes: where it is and how to reach you.' },
      { title: 'We check the land record', text: 'We look it up on the state portal and tell you what we find.' },
      { title: 'Survey and camera', text: 'If you go ahead, we survey the corner pegs and set up the camera.' },
      { title: 'Watch from anywhere', text: 'Inspections, photos and the land record, in one dashboard.' }
    ]
  },
  pricing: {
    price: '₹4,999',
    per: 'per plot, per month',
    plan: 'Monthly plan',
    states: 'Telangana, Karnataka and Punjab',
    eyebrow: 'Pricing',
    title: 'One monthly price per plot.',
    text: 'The camera is included in the monthly price. If your plot needs court work beyond the caveat, your advocate quotes it first.',
    included: [
      'Solar 4G camera, installed and maintained',
      'Monthly inspection with GPS-checked photos of every peg',
      'Extra visits on request, aiming for within 48 hours',
      'Regular checks of the state land record',
      'A retained local advocate and a court caveat kept in force',
      'A signed dossier of your plot to share with your advocate'
    ]
  },
  faq: {
    show: true,
    eyebrow: 'Questions',
    title: 'What owners ask us.',
    items: [
      {
        q: 'What happens if something is found?',
        a: 'It shows on your dashboard straight away, with the photos and what was seen. The inspector goes to the plot, and your advocate explains the options: an objection at the revenue office for a mutation application, or a complaint or civil case for encroachment. Nothing is filed without your go-ahead.'
      },
      {
        q: 'Which states do you cover?',
        a: 'We’re starting with {states}, where we check the state land record portals. If your plot is somewhere else, send a request anyway: it tells us where to go next.'
      },
      {
        q: 'Is the advocate’s fee included?',
        a: 'Keeping a caveat in force for your plot is part of the monthly fee. If your plot needs more, such as an objection or a court case, your advocate tells you the fee first and you decide.'
      },
      {
        q: 'Does a caveat stop someone selling my land?',
        a: 'No. A caveat means the civil court must notify your advocate before passing orders on an application about your plot. It doesn’t stop a mutation at the revenue office; that is why we also watch the land record and file objections there.'
      },
      {
        q: 'Does the camera need electricity or internet at the plot?',
        a: 'No. It runs on a solar panel and battery and sends photos over 4G. It is sized for about a week without sun in the monsoon, and a camera that goes silent is noticed quickly.'
      },
      {
        q: 'Who can see my plot’s details?',
        a: 'You, and the Paridhi staff assigned to your plot: the inspector who visits it and the advocate who acts for you. Records are stored in a data centre in Mumbai.'
      }
    ]
  },
  book: {
    eyebrow: 'Free plot check',
    title: 'Tell us where your plot is.',
    text: 'We’ll look up its land record on the state portal and get back to you with what we find, and what protecting it would involve. There’s no charge and no obligation.',
    notes: ['We only use your details to reply to you.', 'We reply by email, or on WhatsApp if you’d rather.'],
    button: 'Book my free plot check',
    doneTitle: 'Thank you. We’ve got your request.',
    doneMessage: 'We’ll get back to you by email. If you gave a WhatsApp number, we may message you there.',
    closedMessage: 'We’re not taking new requests just now. Please check back soon.'
  },
  contact: { whatsapp: '', email: '' },
  footer: { text: 'Protecting land in India for owners abroad. Not legal advice: caveats and objections are filed by your advocate.' },
  search: {
    title: 'Paridhi — protect your plot in India while you live abroad',
    description:
      'A camera on the plot, a monthly inspection of every boundary peg, land record checks and a local advocate on retainer, for vacant plots in India owned by people living abroad.'
  }
};

/** Replaces {price} and {states} with the current ones. */
export const fillSiteText = (text: string, site: SiteContent): string =>
  text.replaceAll('{price}', site.pricing.price).replaceAll('{states}', site.pricing.states);

/* ---------- Checking content before it is saved ---------- */

/** How many entries each list may have. Lists not here have between 1 and 12. */
const LIST_SIZE: Record<string, [number, number]> = {
  'hero.points': [1, 4],
  'problem.items': [1, 6],
  // One icon is drawn for each of these, so their number is fixed.
  'layers.items': [4, 4],
  'report.items': [3, 3],
  'steps.items': [4, 4],
  'book.notes': [2, 2],
  'stats.items': [2, 4],
  'faq.items': [1, 24]
};

const SHORT = 160;
const LONG = 900;
const LONG_FIELDS = new Set(['text', 'a', 'doneMessage', 'closedMessage', 'description']);

const MAY_BE_EMPTY = new Set([
  'announcement.text',
  'announcement.linkLabel',
  'announcement.linkUrl',
  'contact.whatsapp',
  'contact.email',
  'hero.eyebrow',
  'hero.titleAccent',
  'stats.items.suffix',
  'layers.text',
  'report.text',
  'pricing.text',
  'pricing.per',
  'pricing.plan'
]);

const SECTION_NAMES: Record<string, string> = {
  switches: 'Switches',
  announcement: 'Announcement',
  hero: 'Main message',
  ticker: 'Moving strip',
  problem: 'The problem',
  layers: 'How it works',
  stats: 'Numbers',
  report: 'What you see',
  steps: 'Getting started',
  pricing: 'Pricing',
  faq: 'Questions',
  book: 'Booking form',
  contact: 'Contact',
  footer: 'Footer',
  search: 'Search and sharing'
};
const FIELD_NAMES: Record<string, string> = { q: 'question', a: 'answer', title: 'heading', titleAccent: 'heading (red part)', eyebrow: 'small label', linkUrl: 'link' };

function nameOf(path: string): string {
  const [section, ...rest] = path.split('.');
  const words = rest.filter((part) => part !== 'items').map((part) => (/^\d+$/.test(part) ? `no. ${Number(part) + 1}` : (FIELD_NAMES[part] ?? part)));
  return [SECTION_NAMES[section] ?? section, ...words].join(', ');
}

function readValue(shape: unknown, value: unknown, path: string, problems: string[]): unknown {
  const key = path.replace(/\.\d+/g, '');

  if (typeof shape === 'string') {
    if (value === undefined) return shape;
    if (typeof value !== 'string') {
      problems.push(`${nameOf(path)} must be text`);
      return shape;
    }
    const text = value.replace(/\r\n?/g, '\n').trim();
    const max = LONG_FIELDS.has(key.split('.').pop()!) ? LONG : SHORT;
    if (text.length > max) problems.push(`${nameOf(path)} is too long: ${max} characters at most`);
    if (!text && !MAY_BE_EMPTY.has(key)) problems.push(`${nameOf(path)} can’t be empty`);
    return text;
  }

  if (typeof shape === 'boolean') {
    if (value === undefined || typeof value === 'boolean') return value ?? shape;
    problems.push(`${nameOf(path)} must be on or off`);
    return shape;
  }

  if (typeof shape === 'number') {
    if (value === undefined) return shape;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000) return value;
    problems.push(`${nameOf(path)} must be a number from 0 to 1,000,000`);
    return shape;
  }

  if (Array.isArray(shape)) {
    if (value === undefined) return structuredClone(shape);
    const [min, max] = LIST_SIZE[key] ?? [1, 12];
    if (!Array.isArray(value) || value.length < min || value.length > max) {
      problems.push(`${nameOf(path)} needs ${min === max ? `exactly ${min}` : `${min} to ${max}`} entries`);
      return structuredClone(shape);
    }
    return value.map((entry, index) => readValue(blankOf(shape[0]), entry, `${path}.${index}`, problems));
  }

  const source = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(
    Object.entries(shape as Record<string, unknown>).map(([name, inner]) => [name, readValue(inner, source[name], path ? `${path}.${name}` : name, problems)])
  );
}

/** The shape of a list entry without its wording, so a missing field is reported and not filled in. */
function blankOf(entry: unknown): unknown {
  if (typeof entry === 'string') return '';
  if (typeof entry === 'number') return 0;
  return Object.fromEntries(Object.entries(entry as Record<string, unknown>).map(([name, value]) => [name, blankOf(value)]));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Links on the site may only go to a page of the site or to a secure address. */
export const isSafeLink = (url: string) => /^(#[\w-]*|\/(?!\/)[^\s\\]*|https:\/\/[^\s\\]+)$/.test(url);

/**
 * Reads website content, ignoring anything unknown and filling gaps with the defaults, so content
 * saved by an older version still works. `problems` lists what would have to change before saving.
 */
export function readSiteContent(input: unknown): { site: SiteContent; problems: string[] } {
  const problems: string[] = [];
  const site = readValue(DEFAULT_SITE, input, '', problems) as SiteContent;

  const digits = site.contact.whatsapp.replace(/\D/g, '');
  if (site.contact.whatsapp && (digits.length < 8 || digits.length > 15)) problems.push('Contact: enter the WhatsApp number with its country code, like +91 98765 43210');
  if (site.contact.email && !EMAIL.test(site.contact.email)) problems.push('Contact: that is not an email address');
  if (site.announcement.linkUrl && !isSafeLink(site.announcement.linkUrl)) {
    problems.push('Announcement: the link must start with https:// or / ');
    site.announcement.linkUrl = '';
  }
  if (site.announcement.show && !site.announcement.text) problems.push('Announcement: write the text, or turn it off');
  return { site, problems };
}
