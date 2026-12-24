/** The website editor's form: every section of the site in page order, and what can be changed in it. */
export type Field =
  | { kind: 'text'; path: string; label: string; hint?: string }
  | { kind: 'area'; path: string; label: string; hint?: string }
  | { kind: 'switch'; path: string; label: string; hint?: string }
  | { kind: 'words'; path: string; label: string; one: string; hint?: string; min: number; max: number }
  | { kind: 'cards'; path: string; label: string; one: string; hint?: string; min: number; max: number; parts: CardPart[] };

export interface CardPart {
  key: string;
  label: string;
  kind: 'text' | 'area' | 'number';
}

export interface WebsiteSection {
  /** Matches data-part on the page, so the preview can show it. */
  id: string;
  name: string;
  about: string;
  /** The switch that shows or hides the whole section. */
  show?: string;
  /** Not a visible part of the page: the preview stays where it is. */
  hidden?: boolean;
  fields: Field[];
}

const label = (section: string): Field => ({ kind: 'text', path: `${section}.eyebrow`, label: 'Small label above the heading' });
const title = (section: string): Field => ({ kind: 'text', path: `${section}.title`, label: 'Heading' });
const text = (section: string): Field => ({ kind: 'area', path: `${section}.text`, label: 'Text' });
const TITLE_TEXT: CardPart[] = [
  { key: 'title', label: 'Heading', kind: 'text' },
  { key: 'text', label: 'Text', kind: 'area' }
];

export const WEBSITE_SECTIONS: WebsiteSection[] = [
  {
    id: 'pricing',
    name: 'Price and states',
    about: 'The monthly price, where you work, and what is included.',
    fields: [
      { kind: 'text', path: 'pricing.price', label: 'Monthly price', hint: 'Changes everywhere on the site at once.' },
      { kind: 'text', path: 'pricing.states', label: 'States you cover', hint: 'Changes everywhere on the site at once.' },
      { kind: 'text', path: 'pricing.per', label: 'Under the price' },
      { kind: 'text', path: 'pricing.plan', label: 'Name of the plan' },
      { kind: 'words', path: 'pricing.included', label: 'What is included', one: 'line', min: 1, max: 12 },
      label('pricing'),
      title('pricing'),
      text('pricing')
    ]
  },
  {
    id: 'switches',
    name: 'Bookings and demo',
    about: 'Turn parts of the site on or off.',
    hidden: true,
    fields: [
      { kind: 'switch', path: 'switches.bookings', label: 'Take plot check requests', hint: 'When off, the form is replaced with your closed message.' },
      { kind: 'text', path: 'book.closedMessage', label: 'Closed message' },
      { kind: 'switch', path: 'switches.demo', label: 'Show the demo', hint: 'When off, the sample plots are closed and every link to them disappears.' }
    ]
  },
  {
    id: 'announcement',
    name: 'Announcement',
    about: 'A thin bar at the very top, for news or an offer.',
    show: 'announcement.show',
    fields: [
      { kind: 'text', path: 'announcement.text', label: 'Text' },
      { kind: 'text', path: 'announcement.linkLabel', label: 'Link words', hint: 'Leave the link empty for no link.' },
      { kind: 'text', path: 'announcement.linkUrl', label: 'Link', hint: 'Starts with https://, or #book for the booking form.' }
    ]
  },
  {
    id: 'hero',
    name: 'Main message',
    about: 'The first thing people see.',
    fields: [
      { kind: 'text', path: 'hero.eyebrow', label: 'Small label above the heading' },
      { kind: 'text', path: 'hero.title', label: 'Heading' },
      { kind: 'text', path: 'hero.titleAccent', label: 'End of the heading, in red' },
      { kind: 'area', path: 'hero.text', label: 'Text' },
      { kind: 'text', path: 'hero.button', label: 'Main button', hint: 'Used for every booking button.' },
      { kind: 'text', path: 'hero.demoButton', label: 'Demo button' },
      { kind: 'words', path: 'hero.points', label: 'Short points under the buttons', one: 'point', min: 1, max: 4, hint: '{price} and {states} are filled in for you.' }
    ]
  },
  {
    id: 'ticker',
    name: 'Moving strip',
    about: 'The red strip of words that slides across.',
    fields: [{ kind: 'words', path: 'ticker', label: 'Words', one: 'word', min: 1, max: 12 }]
  },
  {
    id: 'problem',
    name: 'The problem',
    about: 'Why land needs watching.',
    show: 'problem.show',
    fields: [
      label('problem'),
      { kind: 'text', path: 'problem.title', label: 'Heading', hint: 'Words between *stars* are underlined.' },
      { kind: 'cards', path: 'problem.items', label: 'Cards', one: 'card', min: 1, max: 6, parts: TITLE_TEXT }
    ]
  },
  {
    id: 'layers',
    name: 'How it works',
    about: 'The four layers of protection.',
    fields: [label('layers'), title('layers'), text('layers'), { kind: 'cards', path: 'layers.items', label: 'The four layers', one: 'layer', min: 4, max: 4, parts: TITLE_TEXT }]
  },
  {
    id: 'stats',
    name: 'Numbers',
    about: 'The red band of figures.',
    show: 'stats.show',
    fields: [
      {
        kind: 'cards',
        path: 'stats.items',
        label: 'Figures',
        one: 'figure',
        min: 2,
        max: 4,
        hint: 'Only promise what you can keep.',
        parts: [
          { key: 'value', label: 'Number', kind: 'number' },
          { key: 'suffix', label: 'Unit', kind: 'text' },
          { key: 'label', label: 'What it means', kind: 'text' }
        ]
      }
    ]
  },
  {
    id: 'report',
    name: 'What you see',
    about: 'The owner’s dashboard, with the phone picture.',
    show: 'report.show',
    fields: [label('report'), title('report'), text('report'), { kind: 'cards', path: 'report.items', label: 'Points', one: 'point', min: 3, max: 3, parts: TITLE_TEXT }]
  },
  {
    id: 'steps',
    name: 'Getting started',
    about: 'The four steps.',
    show: 'steps.show',
    fields: [label('steps'), title('steps'), { kind: 'cards', path: 'steps.items', label: 'Steps', one: 'step', min: 4, max: 4, parts: TITLE_TEXT }]
  },
  {
    id: 'faq',
    name: 'Questions',
    about: 'What owners ask, and your answers.',
    show: 'faq.show',
    fields: [
      label('faq'),
      title('faq'),
      {
        kind: 'cards',
        path: 'faq.items',
        label: 'Questions',
        one: 'question',
        min: 1,
        max: 24,
        parts: [
          { key: 'q', label: 'Question', kind: 'text' },
          { key: 'a', label: 'Answer', kind: 'area' }
        ]
      }
    ]
  },
  {
    id: 'book',
    name: 'Booking form',
    about: 'The words around the form.',
    fields: [
      label('book'),
      title('book'),
      text('book'),
      { kind: 'words', path: 'book.notes', label: 'Notes beside the form', one: 'note', min: 2, max: 2 },
      { kind: 'text', path: 'book.button', label: 'Send button' },
      { kind: 'text', path: 'book.doneTitle', label: 'After sending, heading' },
      { kind: 'area', path: 'book.doneMessage', label: 'After sending, text' }
    ]
  },
  {
    id: 'contact',
    name: 'Contact details',
    about: 'Shown beside the booking form. Empty ones are left out.',
    hidden: true,
    fields: [
      { kind: 'text', path: 'contact.whatsapp', label: 'WhatsApp number', hint: 'With the country code, like +91 98765 43210.' },
      { kind: 'text', path: 'contact.email', label: 'Email address' }
    ]
  },
  { id: 'footer', name: 'Bottom of the page', about: 'The small print.', fields: [{ kind: 'area', path: 'footer.text', label: 'Text' }] },
  {
    id: 'search',
    name: 'Google and browser tab',
    about: 'How the site is described in search results.',
    hidden: true,
    fields: [
      { kind: 'text', path: 'search.title', label: 'Title', hint: 'Also the name of the browser tab.' },
      { kind: 'area', path: 'search.description', label: 'Description', hint: 'One or two sentences. The picture shown when a link is shared on WhatsApp is part of the site’s code.' }
    ]
  }
];
