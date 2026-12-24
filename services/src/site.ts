import { DEFAULT_SITE, readSiteContent, type SiteContent } from '../../shared/site.js';
import type { ContactInfo } from '../../shared/types.js';
import type { AdminStore } from './admin/store.js';

const CACHE_MS = 5000;

/** The website's current words, prices and switches: what was saved in the admin panel, over the defaults. */
export class SiteSettings {
  private readonly store: AdminStore | null;
  private cached: { site: SiteContent; until: number } | null = null;

  constructor(store: AdminStore | null) {
    this.store = store;
  }

  async get(): Promise<SiteContent> {
    if (!this.store) return DEFAULT_SITE;
    if (this.cached && this.cached.until > Date.now()) return this.cached.site;
    let site = this.cached?.site ?? DEFAULT_SITE;
    try {
      site = readSiteContent(await this.store.getSite()).site;
    } catch (error) {
      // The website keeps working, with the last content it had, when the database does not answer.
      console.error('[paridhi] Could not load the website content', error instanceof Error ? error.message : error);
    }
    this.cached = { site, until: Date.now() + CACHE_MS };
    return site;
  }

  async save(site: SiteContent, at: Date): Promise<void> {
    await this.store!.saveSite(site, at);
    this.cached = { site, until: Date.now() + CACHE_MS };
  }

  /** Contact details from the panel win over the ones in the server's settings. */
  async contact(fallback: ContactInfo): Promise<ContactInfo> {
    const { contact } = await this.get();
    return { whatsapp: contact.whatsapp.replace(/\D/g, '') || fallback.whatsapp, email: contact.email || fallback.email };
  }
}
