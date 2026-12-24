import fs from 'node:fs/promises';
import path from 'node:path';
import type { AdminChange, SiteVersion } from '../../../shared/admin.js';
import type { Database } from '../db.js';
import type { AdminLogin } from './auth.js';

const KEEP_VERSIONS = 20;
const KEEP_CHANGES = 200;

/** What the admin panel itself saves: its login, the website's content and the record of changes. */
export interface AdminStore {
  getLogin(): Promise<AdminLogin | null>;
  /** `first`: only if there is no login yet, so two people cannot both claim a new panel. */
  setLogin(login: AdminLogin, options?: { first?: boolean }): Promise<boolean>;

  /** The live website content as it was saved, or null while it is still the original. */
  getSite(): Promise<unknown>;
  saveSite(content: unknown, at: Date): Promise<void>;
  listSiteVersions(): Promise<SiteVersion[]>;
  getSiteVersion(id: number): Promise<unknown>;

  addChange(change: Omit<AdminChange, 'id'>): Promise<void>;
  listChanges(limit: number): Promise<AdminChange[]>;
}

interface LocalData {
  login: AdminLogin | null;
  site: { id: number; savedAt: string; content: unknown }[];
  changes: AdminChange[];
}

/**
 * For running on your own computer without a database. Kept in one file that git ignores; without
 * a file (tests) it lasts as long as the program runs.
 */
export class LocalAdminStore implements AdminStore {
  private readonly file: string | null;
  private data: LocalData | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string | null = null) {
    this.file = file;
  }

  private async load(): Promise<LocalData> {
    if (this.data) return this.data;
    let saved: Partial<LocalData> = {};
    if (this.file) {
      try {
        saved = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<LocalData>;
      } catch (error) {
        // Missing is normal. A damaged file is not: stop, so it is not replaced by an empty one.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    this.data ??= { login: saved.login ?? null, site: saved.site ?? [], changes: saved.changes ?? [] };
    return this.data;
  }

  private async save(): Promise<void> {
    const { file } = this;
    if (!file) return;
    const text = JSON.stringify(this.data, null, 2);
    // One at a time, and swapped in whole, so a crash never leaves half a file.
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(`${file}.new`, text, { mode: 0o600 });
        await fs.rename(`${file}.new`, file);
      });
    await this.writing;
  }

  async getLogin() {
    return (await this.load()).login;
  }

  async setLogin(login: AdminLogin, { first = false } = {}) {
    const data = await this.load();
    if (first && data.login) return false;
    data.login = login;
    await this.save();
    return true;
  }

  async getSite() {
    return (await this.load()).site[0]?.content ?? null;
  }

  async saveSite(content: unknown, at: Date) {
    const data = await this.load();
    data.site = [{ id: (data.site[0]?.id ?? 0) + 1, savedAt: at.toISOString(), content: structuredClone(content) }, ...data.site].slice(0, KEEP_VERSIONS);
    await this.save();
  }

  async listSiteVersions() {
    return (await this.load()).site.map(({ id, savedAt }) => ({ id, savedAt }));
  }

  async getSiteVersion(id: number) {
    return (await this.load()).site.find((version) => version.id === id)?.content ?? null;
  }

  async addChange(change: Omit<AdminChange, 'id'>) {
    const data = await this.load();
    data.changes = [{ id: (data.changes[0]?.id ?? 0) + 1, ...change }, ...data.changes].slice(0, KEEP_CHANGES);
    await this.save();
  }

  async listChanges(limit: number) {
    return (await this.load()).changes.slice(0, limit);
  }
}

/** Schema in supabase/migrations/20261224000000_admin_panel.sql. */
export class PostgresAdminStore implements AdminStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async getLogin() {
    const { rows } = await this.db.query<{ username: string; password_hash: string }>('select username, password_hash from public.admin_login');
    return rows[0] ? { username: rows[0].username, passwordHash: rows[0].password_hash } : null;
  }

  async setLogin(login: AdminLogin, { first = false } = {}) {
    const { rows } = await this.db.query(
      `insert into public.admin_login (username, password_hash) values ($1, $2)
       on conflict (id) do ${first ? 'nothing' : 'update set username = excluded.username, password_hash = excluded.password_hash, updated_at = now()'}
       returning id`,
      [login.username, login.passwordHash]
    );
    return rows.length > 0;
  }

  async getSite() {
    const { rows } = await this.db.query<{ content: unknown }>('select content from public.site_versions order by id desc limit 1');
    return rows[0]?.content ?? null;
  }

  async saveSite(content: unknown, at: Date) {
    await this.db.query('insert into public.site_versions (content, saved_at) values ($1::jsonb, $2::timestamptz)', [JSON.stringify(content), at.toISOString()]);
    await this.db.query('delete from public.site_versions where id not in (select id from public.site_versions order by id desc limit $1)', [KEEP_VERSIONS]);
  }

  async listSiteVersions() {
    const { rows } = await this.db.query<{ id: number | string; saved_at: Date | string }>('select id, saved_at from public.site_versions order by id desc');
    return rows.map((row) => ({ id: Number(row.id), savedAt: new Date(row.saved_at).toISOString() }));
  }

  async getSiteVersion(id: number) {
    const { rows } = await this.db.query<{ content: unknown }>('select content from public.site_versions where id = $1', [id]);
    return rows[0]?.content ?? null;
  }

  async addChange(change: Omit<AdminChange, 'id'>) {
    await this.db.query('insert into public.admin_changes (at, who, action, target) values ($1::timestamptz, $2, $3, $4)', [
      change.at,
      change.who,
      change.action,
      change.target
    ]);
  }

  async listChanges(limit: number) {
    const { rows } = await this.db.query<{ id: number | string; at: Date | string; who: string; action: string; target: string }>(
      'select id, at, who, action, target from public.admin_changes order by at desc, id desc limit $1',
      [limit]
    );
    return rows.map((row) => ({ id: Number(row.id), at: new Date(row.at).toISOString(), who: row.who, action: row.action, target: row.target }));
  }
}
