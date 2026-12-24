import crypto from 'node:crypto';
import type { Request } from 'express';
import type { Database } from '../db.js';

/** The parts of the admin sign-in that come from private settings, never from the code. */
export interface DoorConfig {
  /** The secret address: the panel is at /<door>, and that address is the only way to the sign-in form. */
  door: string;
  sessionSecret: string;
  /** Running on a hosting service, not on someone's own computer. */
  hosted: boolean;
}

/** Who may sign in. The password itself is never stored. */
export interface AdminLogin {
  username: string;
  /** From hashPassword(). */
  passwordHash: string;
}

export const ADMIN_COOKIE = 'paridhi_admin';
const SESSION_HOURS = 8;
const DOOR = /^[a-z0-9][a-z0-9-]{11,63}$/;

/* ---------- Passwords ---------- */

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_BYTES = 32;

const derive = (password: string, salt: Buffer, options: crypto.ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, KEY_BYTES, options, (error, key) => (error ? reject(error) : resolve(key)));
  });

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('.');
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [kind, n, r, p, salt, key] = hash.split('.');
  const options = { N: Number(n), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024 };
  const expected = Buffer.from(key ?? '', 'base64url');
  if (kind !== 'scrypt' || !(options.N >= 1 << 14 && options.N <= 1 << 17) || expected.length !== KEY_BYTES) {
    throw new Error('The saved admin password is not in a form this version understands');
  }
  return crypto.timingSafeEqual(await derive(password, Buffer.from(salt, 'base64url'), options), expected);
}

/** Checked in place of the real password when the username is wrong, so both take just as long. */
export const DECOY_HASH = `scrypt.${SCRYPT.N}.8.1.${Buffer.alloc(16).toString('base64url')}.${Buffer.alloc(KEY_BYTES).toString('base64url')}`;

/** What is wrong with a new login, in words for the person choosing it. Null when it is fine. */
export function loginProblem(username: string, password: string): string | null {
  if (username.length < 3 || username.length > 80 || /\s/.test(username)) return 'The username needs 3 to 80 characters, with no spaces.';
  if (password.length < 12) return 'The password needs at least 12 characters. Four unrelated words work well.';
  if (password.length > 200) return 'The password can have at most 200 characters.';
  const plain = password.toLowerCase();
  if (plain.includes('paridhi') || plain.includes(username.toLowerCase())) return 'The password can’t contain the site’s name or your username. Those are the first things people try.';
  if (new Set(plain).size < 6) return 'That password repeats too few characters. Four unrelated words work well.';
  return null;
}

/** Compares without revealing, through timing, how much of the value matched. */
export function sameText(a: string, b: string): boolean {
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/* ---------- Settings ---------- */

/** Reads the private settings. Null when none are set (the panel is off); throws when they are incomplete. */
export function readDoorConfig(env: NodeJS.ProcessEnv): DoorConfig | null {
  const door = env.PARIDHI_ADMIN_DOOR?.trim() ?? '';
  const sessionSecret = env.PARIDHI_ADMIN_SESSION_SECRET?.trim() ?? '';
  if (!door && !sessionSecret) return null;
  if (!DOOR.test(door)) throw new Error('PARIDHI_ADMIN_DOOR must be 12 to 64 lower-case letters, digits or dashes. Run "npm run admin:setup".');
  if (sessionSecret.length < 32) throw new Error('PARIDHI_ADMIN_SESSION_SECRET must be at least 32 characters. Run "npm run admin:setup".');
  return { door, sessionSecret, hosted: isHosted(env) };
}

export const isHosted = (env: NodeJS.ProcessEnv) => Boolean(env.VERCEL) || env.NODE_ENV === 'production';

/**
 * True only for a browser on the same computer as the server. A page elsewhere cannot pass itself
 * off as one: the connection, the address in the address bar, and any proxy on the way are checked.
 */
export function onThisComputer(config: DoorConfig, req: Request): boolean {
  if (config.hosted) return false;
  const from = req.socket.remoteAddress ?? '';
  const host = (req.get('host') ?? '').replace(/:\d+$/, '');
  const proxied = ['forwarded', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'].some((name) => req.get(name) !== undefined);
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from) && ['localhost', '127.0.0.1', '[::1]'].includes(host) && !proxied;
}

/* ---------- Sessions ---------- */

/** Ties a session to the current login, so changing the username or password signs everyone out. */
const fingerprint = (login: AdminLogin) =>
  crypto.createHash('sha256').update(`${login.username}\n${login.passwordHash}`).digest('base64url').slice(0, 16);

const sign = (config: DoorConfig, body: string) => crypto.createHmac('sha256', config.sessionSecret).update(`session.${body}`).digest('base64url');

export function createSession(config: DoorConfig, login: AdminLogin, now: Date): string {
  const body = Buffer.from(
    JSON.stringify({ exp: now.getTime() + SESSION_HOURS * 3_600_000, for: fingerprint(login), id: crypto.randomUUID() })
  ).toString('base64url');
  return cookieHeader(config, `${body}.${sign(config, body)}`, SESSION_HOURS * 3600);
}

export const clearSession = (config: DoorConfig) => cookieHeader(config, '', 0);

function cookieHeader(config: DoorConfig, value: string, maxAge: number): string {
  // HttpOnly: page scripts cannot read it. SameSite=Strict: other sites cannot use it.
  const parts = [`${ADMIN_COOKIE}=${value}`, 'Path=/api/admin', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (config.hosted) parts.push('Secure');
  return parts.join('; ');
}

export function hasSession(config: DoorConfig, login: AdminLogin | null, req: Request, now: Date): boolean {
  if (!login) return false;
  const cookie = (req.get('cookie') ?? '').split(/;\s*/).find((part) => part.startsWith(`${ADMIN_COOKIE}=`));
  const [body, signature, extra] = (cookie?.slice(ADMIN_COOKIE.length + 1) ?? '').split('.');
  if (!body || !signature || extra !== undefined || !sameText(signature, sign(config, body))) return false;
  try {
    const session = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { exp: number; for: string };
    return session.exp > now.getTime() && session.for === fingerprint(login);
  } catch {
    return false;
  }
}

/* ---------- Limiting guesses ---------- */

/** The hosting platform sets these headers itself, so on a host they cannot be faked by the client. */
export function clientAddress(config: DoorConfig, req: Request): string {
  const forwarded = config.hosted ? (req.get('x-vercel-forwarded-for') ?? req.get('x-real-ip')) : undefined;
  return (forwarded?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown').slice(0, 64);
}

const WINDOW_MINUTES = 15;
const PER_ADDRESS = 5;
const OVERALL = 30;

/** Counts sign-in attempts. Each one is recorded before the password is checked, so parallel guesses all count. */
export interface LoginLimiter {
  /** Records an attempt and says whether it may go ahead. */
  attempt(address: string, now: Date): Promise<boolean>;
  /** A correct sign-in clears that address's count. */
  clear(address: string): Promise<void>;
}

export class MemoryLoginLimiter implements LoginLimiter {
  private attempts: { address: string; at: number }[] = [];

  async attempt(address: string, now: Date): Promise<boolean> {
    const since = now.getTime() - WINDOW_MINUTES * 60_000;
    this.attempts = this.attempts.filter((a) => a.at > since);
    this.attempts.push({ address, at: now.getTime() });
    return this.attempts.length <= OVERALL && this.attempts.filter((a) => a.address === address).length <= PER_ADDRESS;
  }

  async clear(address: string): Promise<void> {
    this.attempts = this.attempts.filter((a) => a.address !== address);
  }
}

const BUCKET = 'admin-login:';

/** Shared between server instances, so spreading guesses across them does not help. */
export class PostgresLoginLimiter implements LoginLimiter {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async attempt(address: string, now: Date): Promise<boolean> {
    const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000).toISOString();
    await this.db.query('insert into public.rate_limit_buckets (bucket_key, hit_at) values ($1, $2::timestamptz)', [BUCKET + address, now.toISOString()]);
    const { rows } = await this.db.query<{ total: number; mine: number }>(
      `select count(*)::int as total, (count(*) filter (where bucket_key = $1))::int as mine
         from public.rate_limit_buckets where starts_with(bucket_key, $2) and hit_at > $3::timestamptz`,
      [BUCKET + address, BUCKET, since]
    );
    return rows[0].total <= OVERALL && rows[0].mine <= PER_ADDRESS;
  }

  async clear(address: string): Promise<void> {
    await this.db.query('delete from public.rate_limit_buckets where bucket_key = $1', [BUCKET + address]);
  }
}
