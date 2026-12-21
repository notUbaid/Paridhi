/**
 * Structured JSON logger with automatic redaction of credentials, tokens, signatures, and
 * presigned URLs so secrets never leak into log aggregators.
 */

const REDACTED_KEYS = new Set([
  'authorization',
  'token',
  'secret',
  'password',
  'uploadurl',
  'signature',
  'apikey',
  'privatekey',
  'cookie',
  'x-paridhi-worker-key',
  'credential'
]);

function redact(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[redacted]';
      } else if (typeof v === 'string' && /^https?:\/\/.*[?&](X-Amz-Signature|sig)=/i.test(v)) {
        out[k] = '[presigned-url-redacted]';
      } else {
        out[k] = redact(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export class Logger {
  private readonly service: string;
  private readonly silent: boolean;

  constructor(service: string, { silent = false } = {}) {
    this.service = service;
    this.silent = silent;
  }

  private emit(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (this.silent) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      service: this.service,
      msg: message,
      ...(context ? (redact(context) as Record<string, unknown>) : {})
    };
    const line = JSON.stringify(entry);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }

  debug(msg: string, ctx?: Record<string, unknown>): void {
    this.emit('debug', msg, ctx);
  }
  info(msg: string, ctx?: Record<string, unknown>): void {
    this.emit('info', msg, ctx);
  }
  warn(msg: string, ctx?: Record<string, unknown>): void {
    this.emit('warn', msg, ctx);
  }
  error(msg: string, ctx?: Record<string, unknown>): void {
    this.emit('error', msg, ctx);
  }
}

export const logger = new Logger('paridhi-api');
