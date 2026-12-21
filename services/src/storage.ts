/**
 * Object storage abstraction for Cloudflare R2 / MinIO / S3 using pure Node crypto SigV4
 * (zero AWS SDK dependency bloat). Also ships a strict in-memory implementation for tests
 * and demo mode that enforces SHA-256 and Object-Lock / WORM semantics.
 */
import crypto from 'node:crypto';
import { sha256Hex } from './evidence.js';

export interface PresignedPut {
  url: string;
  expiresInS: number;
  headers: Record<string, string>;
}

export interface ObjectHead {
  sizeBytes: number;
  contentType: string;
  etag: string | null;
  sha256: string | null;
}

export interface ListedObject {
  key: string;
  sizeBytes: number;
  lastModified: string;
}

export interface ObjectStorage {
  readonly kind: 's3' | 'memory';
  readonly bucket: string;
  presignPut(key: string, contentType: string, maxBytes: number, expiresInS?: number): Promise<PresignedPut>;
  presignGet(key: string, expiresInS?: number): Promise<string>;
  head(key: string): Promise<ObjectHead | null>;
  get(key: string): Promise<{ data: Buffer; contentType: string; sha256: string } | null>;
  put(key: string, data: Buffer, contentType: string, options?: { lock?: boolean }): Promise<{ sha256: string }>;
  copy(sourceKey: string, destKey: string, options?: { lock?: boolean }): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string, maxKeys?: number): Promise<ListedObject[]>;
}

export class ObjectLockedError extends Error {
  constructor(key: string) {
    super(`Object "${key}" is retention-locked and cannot be deleted`);
  }
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string | null;
  forcePathStyle?: boolean;
}

function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map(rfc3986Encode)
    .join('/');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function amzTimestamps(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

/**
 * S3-compatible client verified for Cloudflare R2 and MinIO using AWS Signature Version 4.
 * Supports both presigned query URLs and signed server-side requests.
 */
export class S3ObjectStorage implements ObjectStorage {
  readonly kind = 's3';
  readonly bucket: string;
  private readonly endpointUrl: URL;
  private readonly publicEndpointUrl: URL;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly forcePathStyle: boolean;

  constructor(config: S3Config) {
    this.endpointUrl = new URL(config.endpoint.replace(/\/+$/, ''));
    this.publicEndpointUrl = config.publicBaseUrl
      ? new URL(config.publicBaseUrl.replace(/\/+$/, ''))
      : this.endpointUrl;
    this.region = config.region || 'auto';
    this.bucket = config.bucket;
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.forcePathStyle = config.forcePathStyle ?? true;
  }

  private targetFor(key: string, base: URL = this.endpointUrl): { host: string; pathname: string; url: string } {
    const encodedKey = encodeS3Path(key);
    const basePath = base.pathname.replace(/\/+$/, '');
    if (this.forcePathStyle) {
      const pathname = `${basePath}/${rfc3986Encode(this.bucket)}/${encodedKey}`;
      return {
        host: base.host,
        pathname,
        url: `${base.protocol}//${base.host}${pathname}`
      };
    }
    const host = `${this.bucket}.${base.host}`;
    const pathname = `${basePath}/${encodedKey}`;
    return { host, pathname, url: `${base.protocol}//${host}${pathname}` };
  }

  private presign(method: 'GET' | 'PUT', key: string, expiresInS: number, now = new Date()): string {
    // Sign with the public endpoint host so clients outside Docker/VPC send a matching Host header.
    const { host, pathname, url } = this.targetFor(key, this.publicEndpointUrl);
    const { amzDate, dateStamp } = amzTimestamps(now);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const params: [string, string][] = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.accessKeyId}/${scope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(Math.max(1, Math.min(604_800, Math.floor(expiresInS))))],
      ['X-Amz-SignedHeaders', 'host']
    ];
    params.sort((a, b) => a[0].localeCompare(b[0]));
    const canonicalQuery = params.map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`).join('&');
    const canonicalRequest = [
      method,
      pathname,
      canonicalQuery,
      `host:${host}\n`,
      'host',
      'UNSIGNED-PAYLOAD'
    ].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = hmacSha256(deriveSigningKey(this.secretAccessKey, dateStamp, this.region), stringToSign).toString('hex');
    return `${url}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  private async signedFetch(
    method: 'HEAD' | 'GET' | 'PUT' | 'DELETE',
    key: string,
    {
      body,
      extraHeaders = {}
    }: { body?: Buffer; extraHeaders?: Record<string, string> } = {}
  ): Promise<Response> {
    const { host, pathname, url } = this.targetFor(key);
    const now = new Date();
    const { amzDate, dateStamp } = amzTimestamps(now);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
    const headers: Record<string, string> = {
      host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]))
    };
    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k].trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [method, pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = hmacSha256(deriveSigningKey(this.secretAccessKey, dateStamp, this.region), stringToSign).toString('hex');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    delete headers.host;
    return fetch(url, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
      signal: AbortSignal.timeout(15_000)
    });
  }

  async presignPut(key: string, contentType: string, _maxBytes: number, expiresInS = 300): Promise<PresignedPut> {
    return {
      url: this.presign('PUT', key, expiresInS),
      expiresInS,
      headers: { 'Content-Type': contentType }
    };
  }

  async presignGet(key: string, expiresInS = 900): Promise<string> {
    return this.presign('GET', key, expiresInS);
  }

  async head(key: string): Promise<ObjectHead | null> {
    const res = await this.signedFetch('HEAD', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 HEAD failed (${res.status}) for ${key}`);
    return {
      sizeBytes: Number(res.headers.get('content-length') ?? 0),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      etag: res.headers.get('etag')?.replace(/"/g, '') ?? null,
      sha256: res.headers.get('x-amz-meta-sha256') ?? null
    };
  }

  async get(key: string): Promise<{ data: Buffer; contentType: string; sha256: string } | null> {
    const res = await this.signedFetch('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET failed (${res.status}) for ${key}`);
    const data = Buffer.from(await res.arrayBuffer());
    return {
      data,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      sha256: sha256Hex(data)
    };
  }

  async put(key: string, data: Buffer, contentType: string, options?: { lock?: boolean }): Promise<{ sha256: string }> {
    const sha256 = sha256Hex(data);
    const extraHeaders: Record<string, string> = {
      'content-type': contentType,
      'x-amz-meta-sha256': sha256
    };
    if (options?.lock) extraHeaders['x-amz-meta-retention-lock'] = 'true';
    const res = await this.signedFetch('PUT', key, { body: data, extraHeaders });
    if (!res.ok) throw new Error(`S3 PUT failed (${res.status}) for ${key}: ${(await res.text()).slice(0, 200)}`);
    return { sha256 };
  }

  async copy(sourceKey: string, destKey: string, options?: { lock?: boolean }): Promise<void> {
    const sourcePath = `/${rfc3986Encode(this.bucket)}/${encodeS3Path(sourceKey)}`;
    const extraHeaders: Record<string, string> = {
      'x-amz-copy-source': sourcePath
    };
    if (options?.lock) extraHeaders['x-amz-meta-retention-lock'] = 'true';
    const res = await this.signedFetch('PUT', destKey, { extraHeaders });
    if (!res.ok) throw new Error(`S3 COPY failed (${res.status}) ${sourceKey} -> ${destKey}`);
  }

  async delete(key: string): Promise<void> {
    const res = await this.signedFetch('DELETE', key);
    if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE failed (${res.status}) for ${key}`);
  }

  async list(prefix: string, maxKeys = 200): Promise<ListedObject[]> {
    const base = this.endpointUrl;
    const basePath = base.pathname.replace(/\/+$/, '');
    const host = this.forcePathStyle ? base.host : `${this.bucket}.${base.host}`;
    const pathname = this.forcePathStyle ? `${basePath}/${rfc3986Encode(this.bucket)}` : `${basePath}/`;
    const queryEntries: [string, string][] = [
      ['list-type', '2'],
      ['max-keys', String(Math.max(1, Math.min(1000, maxKeys)))],
      ['prefix', prefix]
    ];
    queryEntries.sort((a, b) => a[0].localeCompare(b[0]));
    const canonicalQuery = queryEntries.map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`).join('&');
    const now = new Date();
    const { amzDate, dateStamp } = amzTimestamps(now);
    const payloadHash = sha256Hex(Buffer.alloc(0));
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = ['GET', pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const signature = hmacSha256(deriveSigningKey(this.secretAccessKey, dateStamp, this.region), stringToSign).toString('hex');
    const url = `${base.protocol}//${host}${pathname}?${canonicalQuery}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-amz-date': amzDate,
        'x-amz-content-sha256': payloadHash,
        authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
      },
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) throw new Error(`S3 LIST failed (${res.status}) for prefix ${prefix}`);
    const xml = await res.text();
    const out: ListedObject[] = [];
    for (const block of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const inner = block[1];
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(inner)?.[1]?.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      const lastModified = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(inner)?.[1] ?? now.toISOString();
      const sizeBytes = Number(/<Size>(\d+)<\/Size>/.exec(inner)?.[1] ?? 0);
      if (key) out.push({ key, sizeBytes, lastModified });
    }
    return out;
  }
}

interface MemoryObject {
  data: Buffer;
  contentType: string;
  sha256: string;
  locked: boolean;
  lastModified: string;
}

/** In-memory object store for tests & local demo. Enforces retention lock strictly. */
export class MemoryObjectStorage implements ObjectStorage {
  readonly kind = 'memory';
  readonly bucket: string;
  readonly objects = new Map<string, MemoryObject>();
  private readonly baseUrl: string;

  constructor(bucket = 'paridhi-memory', baseUrl = 'http://local-object-store.invalid') {
    this.bucket = bucket;
    this.baseUrl = baseUrl;
  }

  async presignPut(key: string, contentType: string, _maxBytes: number, expiresInS = 300): Promise<PresignedPut> {
    return {
      url: `${this.baseUrl}/put/${encodeS3Path(key)}?expiresIn=${expiresInS}`,
      expiresInS,
      headers: { 'Content-Type': contentType }
    };
  }

  async presignGet(key: string, expiresInS = 900): Promise<string> {
    return `${this.baseUrl}/get/${encodeS3Path(key)}?expiresIn=${expiresInS}`;
  }

  async head(key: string): Promise<ObjectHead | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return { sizeBytes: obj.data.length, contentType: obj.contentType, etag: obj.sha256.slice(0, 32), sha256: obj.sha256 };
  }

  async get(key: string) {
    const obj = this.objects.get(key);
    return obj ? { data: Buffer.from(obj.data), contentType: obj.contentType, sha256: obj.sha256 } : null;
  }

  async put(key: string, data: Buffer, contentType: string, options?: { lock?: boolean; lastModified?: string }) {
    const existing = this.objects.get(key);
    if (existing?.locked) throw new ObjectLockedError(key);
    const sha256 = sha256Hex(data);
    this.objects.set(key, {
      data: Buffer.from(data),
      contentType,
      sha256,
      locked: options?.lock ?? false,
      lastModified: options?.lastModified ?? new Date().toISOString()
    });
    return { sha256 };
  }

  async copy(sourceKey: string, destKey: string, options?: { lock?: boolean }) {
    const src = this.objects.get(sourceKey);
    if (!src) throw new Error(`Source object not found: ${sourceKey}`);
    const existing = this.objects.get(destKey);
    if (existing?.locked) throw new ObjectLockedError(destKey);
    this.objects.set(destKey, {
      ...src,
      data: Buffer.from(src.data),
      locked: options?.lock ?? src.locked,
      lastModified: new Date().toISOString()
    });
  }

  async delete(key: string) {
    const obj = this.objects.get(key);
    if (!obj) return;
    if (obj.locked) throw new ObjectLockedError(key);
    this.objects.delete(key);
  }

  async list(prefix: string, maxKeys = 200): Promise<ListedObject[]> {
    const out: ListedObject[] = [];
    for (const [key, obj] of this.objects.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, sizeBytes: obj.data.length, lastModified: obj.lastModified });
        if (out.length >= maxKeys) break;
      }
    }
    return out;
  }
}

/** Allowed image magic-byte signatures for camera frames. */
export const FRAME_MAGIC_CHECKS: Record<string, (buf: Buffer) => boolean> = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) =>
    b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) =>
    b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'video/mp4': (b) => b.length > 12 && b.toString('ascii', 4, 8) === 'ftyp'
};

export const FRAME_SIZE_LIMITS: Record<'probe' | 'keyframe' | 'burst' | 'evidence' | 'crop', number> = {
  probe: 64 * 1024,          // 64 KB
  crop: 512 * 1024,          // 512 KB
  keyframe: 4 * 1024 * 1024, // 4 MB
  burst: 4 * 1024 * 1024,    // 4 MB
  evidence: 20 * 1024 * 1024 // 20 MB (allows short MP4 clip)
};
