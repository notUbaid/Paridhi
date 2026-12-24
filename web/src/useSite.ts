import { useEffect, useState } from 'react';
import { DEFAULT_SITE, fillSiteText, readSiteContent, type SiteContent } from '@shared/site';
import type { ContactInfo } from '@shared/types';
import { api } from './api';

export interface PublicSite {
  site: SiteContent;
  contact: ContactInfo;
}

const CACHE_KEY = 'paridhi-site';
const ORIGINAL: PublicSite = { site: DEFAULT_SITE, contact: { whatsapp: null, email: null } };

function lastCopy(): PublicSite | null {
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as PublicSite | null;
    return saved && { site: readSiteContent(saved.site).site, contact: saved.contact ?? ORIGINAL.contact };
  } catch {
    return null;
  }
}

/**
 * The website's words, prices and switches, as set in the admin panel. Shows the copy from the last
 * visit straight away. A first visit gets null for a moment, so an old price never flashes up, and
 * the original wording if the server doesn't answer in time.
 */
export function useSite(): PublicSite | null {
  const [current, setCurrent] = useState(lastCopy);

  useEffect(() => {
    let active = true;
    const useOriginal = () => active && setCurrent((shown) => shown ?? ORIGINAL);
    const timer = window.setTimeout(useOriginal, 1500);
    api
      .site()
      .then((next) => {
        if (!active) return;
        setCurrent({ site: readSiteContent(next.site).site, contact: next.contact });
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify(next));
        } catch {
          // Storage is off or full: the next visit loads the content again.
        }
      })
      .catch(useOriginal);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  return current;
}

/** The content with {price} and {states} filled in everywhere. */
export function withValues(site: SiteContent): SiteContent {
  const fill = (value: unknown): unknown => {
    if (typeof value === 'string') return fillSiteText(value, site);
    if (Array.isArray(value)) return value.map(fill);
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
    return value;
  };
  return fill(site) as SiteContent;
}
