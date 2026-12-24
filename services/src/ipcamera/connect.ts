import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { CameraMethod } from '../../../shared/admin.js';
import { CameraError, assertPort, resolveHost, type NetworkPolicy } from './network.js';

/*
 * Connects to an IP camera and, where the camera allows it, takes a picture. Three ways in, which
 * between them cover most IP cameras: ONVIF (the industry standard), a plain HTTP picture address,
 * and RTSP (the video stream).
 */

export interface CameraTarget {
  host: string;
  /** Null tries the usual camera ports. */
  port: number | null;
  /** Null tries the usual ways in and remembers the one that worked. */
  method: CameraMethod | null;
  /** The picture or stream path, when known. */
  path: string | null;
  tls: boolean;
  username: string | null;
  password: string | null;
}

export interface CameraImage {
  contentType: 'image/jpeg' | 'image/png';
  data: Buffer;
}

export interface CameraConnection {
  method: CameraMethod;
  port: number;
  path: string;
  tls: boolean;
  /** Null when the camera answers but only offers video, which needs ffmpeg to turn into a picture. */
  image: CameraImage | null;
}

export interface ConnectOptions {
  policy: NetworkPolicy;
  /** Where ffmpeg is, for pictures from video-only cameras. Null when it isn't available. */
  ffmpeg?: string | null;
  timeoutMs?: number;
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const HTTP_PORTS = [80, 8080, 8000, 2020, 8899, 443];
const RTSP_PORTS = [554, 8554];
/** Picture addresses used by common makes. */
const PICTURE_PATHS = [
  '/ISAPI/Streaming/channels/101/picture',
  '/cgi-bin/snapshot.cgi',
  '/axis-cgi/jpg/image.cgi',
  '/snapshot.jpg',
  '/image.jpg',
  '/snap.jpg',
  '/onvif/snapshot'
];
const STREAM_PATHS = ['/Streaming/Channels/101', '/cam/realmonitor?channel=1&subtype=0', '/h264Preview_01_main', '/stream1', '/live', '/'];

export function assertPath(path: string): string {
  // Printable ASCII only: no spaces or line breaks that could add headers to a request.
  if (path.length > 300 || !/^\/[\x21-\x7e]*$/.test(path)) throw new CameraError('bad-path', 'The path must start with / and contain no spaces.');
  return path;
}

/* ---------- HTTP, with Digest or Basic sign-in ---------- */

interface Reply {
  status: number;
  body: Buffer;
  challenges: string[];
}

interface Dial {
  /** The address already checked by resolveHost. */
  address: string;
  host: string;
  port: number;
  tls: boolean;
  deadline: number;
}

const remaining = (deadline: number) => {
  const left = deadline - Date.now();
  if (left <= 0) throw new CameraError('timeout', 'The camera did not answer in time. Check the address, port and that the camera is online.');
  return left;
};

function send(dial: Dial, method: 'GET' | 'POST', path: string, headers: Record<string, string>, body: string | null, limit: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      host: dial.address,
      port: dial.port,
      method,
      path,
      agent: false,
      headers: {
        Host: `${net.isIPv6(dial.host) ? `[${dial.host}]` : dial.host}:${dial.port}`,
        'User-Agent': 'Paridhi',
        Connection: 'close',
        ...(body !== null ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
        ...headers
      },
      // Cameras on a bare IP address can only have self-made certificates; a domain's is checked.
      ...(dial.tls ? { servername: net.isIP(dial.host) ? '' : dial.host, rejectUnauthorized: net.isIP(dial.host) === 0 } : {})
    };
    const req = (dial.tls ? https : http).request(options, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) req.destroy(new CameraError('too-large', 'The camera sent more data than a picture should be.'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const challenges: string[] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) if (/^www-authenticate$/i.test(res.rawHeaders[i])) challenges.push(res.rawHeaders[i + 1]);
        // Redirects are never followed: they could point the server somewhere that wasn't checked.
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), challenges });
      });
    });
    const timer = setTimeout(
      () => req.destroy(new CameraError('timeout', 'The camera did not answer in time. Check the address, port and that the camera is online.')),
      Math.min(remaining(dial.deadline), 8000)
    );
    req.on('close', () => clearTimeout(timer));
    req.on('error', (error) => reject(error instanceof CameraError ? error : new CameraError('unreachable', 'Could not connect to the camera at this address and port.')));
    req.end(body ?? undefined);
  });
}

const hash = (algorithm: string, text: string) => crypto.createHash(algorithm).update(text).digest('hex');

/** The Authorization header answering a camera's challenge. Digest is preferred: it never sends the password itself. */
export function answerChallenge(challenges: string[], method: string, uri: string, username: string, password: string): string | null {
  const digests = challenges.filter((c) => /^\s*digest\s/i.test(c)).map((c) => {
    const fields = Object.fromEntries([...c.matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/gi)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]));
    return fields as Record<string, string | undefined>;
  });
  const supported = (algorithm = 'MD5') => ({ MD5: 'md5', 'SHA-256': 'sha256' })[algorithm.toUpperCase()];
  const pick = digests.find((d) => supported(d.algorithm) === 'sha256') ?? digests.find((d) => supported(d.algorithm) === 'md5');
  if (pick?.nonce !== undefined && pick.realm !== undefined && !/["\\\r\n]/.test(username)) {
    const algorithm = supported(pick.algorithm)!;
    const ha1 = hash(algorithm, `${username}:${pick.realm}:${password}`);
    const ha2 = hash(algorithm, `${method}:${uri}`);
    const qop = pick.qop?.split(',').map((q) => q.trim()).includes('auth');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const response = hash(algorithm, qop ? `${ha1}:${pick.nonce}:00000001:${cnonce}:auth:${ha2}` : `${ha1}:${pick.nonce}:${ha2}`);
    return (
      `Digest username="${username}", realm="${pick.realm}", nonce="${pick.nonce}", uri="${uri}", response="${response}"` +
      (pick.algorithm ? `, algorithm=${pick.algorithm}` : '') +
      (pick.opaque !== undefined ? `, opaque="${pick.opaque}"` : '') +
      (qop ? `, qop=auth, nc=00000001, cnonce="${cnonce}"` : '')
    );
  }
  if (challenges.some((c) => /^\s*basic\b/i.test(c))) return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  return null;
}

/** Sends a request, signing in only if the camera asks. One try only: cameras lock out after a few wrong passwords. */
async function sendSignedIn(dial: Dial, target: CameraTarget, method: 'GET' | 'POST', path: string, headers: Record<string, string>, body: string | null, limit: number): Promise<Reply> {
  const first = await send(dial, method, path, headers, body, limit);
  if (first.status !== 401) return first;
  if (!target.username) throw new CameraError('login-needed', 'The camera asks for a username and password.');
  const authorization = answerChallenge(first.challenges, method, path, target.username, target.password ?? '');
  if (!authorization) throw new CameraError('login-unsupported', 'The camera asks for a kind of sign-in that is not supported.');
  const second = await send(dial, method, path, { ...headers, Authorization: authorization }, body, limit);
  if (second.status === 401) throw new CameraError('login-wrong', 'The camera rejected this username or password.');
  return second;
}

export function readImage(data: Buffer): CameraImage | null {
  if (data.length > 100 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { contentType: 'image/jpeg', data };
  if (data.length > 100 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { contentType: 'image/png', data };
  return null;
}

async function takePicture(dial: Dial, target: CameraTarget, path: string): Promise<CameraImage | null> {
  const reply = await sendSignedIn(dial, target, 'GET', assertPath(path), { Accept: 'image/*' }, null, MAX_IMAGE_BYTES);
  return reply.status === 200 ? readImage(reply.body) : null;
}

/* ---------- ONVIF ---------- */

const escapeXml = (text: string) => text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const unescapeXml = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, name: string) => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([^<]*)<`).exec(xml)?.[1].trim();

/** Only the path: the camera's own idea of its address is often wrong, and must not steer the server elsewhere. */
function pathOf(url: string | undefined): string | null {
  try {
    const parsed = new URL(unescapeXml(url ?? ''));
    return assertPath(parsed.pathname + parsed.search);
  } catch {
    return null;
  }
}

async function onvifPicturePath(dial: Dial, target: CameraTarget): Promise<string | null> {
  let clockOffset = 0;
  const call = async (path: string, action: string, signed = true): Promise<string> => {
    let security = '';
    if (signed && target.username) {
      const nonce = crypto.randomBytes(16);
      const created = new Date(Date.now() + clockOffset).toISOString();
      const digest = crypto.createHash('sha1').update(nonce).update(created).update(target.password ?? '').digest('base64');
      security =
        '<s:Header><Security xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken>' +
        `<Username>${escapeXml(target.username)}</Username>` +
        `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>` +
        `<Nonce>${nonce.toString('base64')}</Nonce>` +
        `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>` +
        '</UsernameToken></Security></s:Header>';
    }
    const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${security}<s:Body>${action}</s:Body></s:Envelope>`;
    const reply = await sendSignedIn(dial, target, 'POST', path, { 'Content-Type': 'application/soap+xml; charset=utf-8' }, body, MAX_TEXT_BYTES);
    const xml = reply.body.toString('utf8');
    if (/NotAuthorized|FailedAuthentication/.test(xml)) {
      throw target.username
        ? new CameraError('login-wrong', 'The camera rejected this username or password.')
        : new CameraError('login-needed', 'The camera asks for a username and password.');
    }
    return reply.status === 200 ? xml : '';
  };

  const device = '/onvif/device_service';
  const time = await call(device, '<GetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl"/>', false);
  if (!/GetSystemDateAndTimeResponse/.test(time)) return null;
  // Sign-in includes the time, so match the camera's clock when it is set wrong.
  const utc = /UTCDateTime\b[\s\S]*?UTCDateTime>/.exec(time)?.[0] ?? '';
  const part = (name: string) => Number(tag(utc, name));
  const cameraClock = Date.UTC(part('Year'), part('Month') - 1, part('Day'), part('Hour'), part('Minute'), part('Second'));
  if (Number.isFinite(cameraClock)) clockOffset = cameraClock - Date.now();

  const capabilities = await call(device, '<GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>Media</Category></GetCapabilities>');
  const media = pathOf(/Media\b[\s\S]*?XAddr>([^<]+)</.exec(capabilities)?.[1]) ?? '/onvif/media_service';
  const profiles = await call(media, '<GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>');
  const token = /<(?:[\w-]+:)?Profiles\b[^>]*\btoken="([^"]+)"/.exec(profiles)?.[1];
  if (!token) return null;
  const uri = await call(media, `<GetSnapshotUri xmlns="http://www.onvif.org/ver10/media/wsdl"><ProfileToken>${escapeXml(unescapeXml(token))}</ProfileToken></GetSnapshotUri>`);
  return pathOf(tag(uri, 'Uri'));
}

/* ---------- RTSP ---------- */

function rtspRequest(dial: Dial, path: string, authorization: string | null): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: dial.address, port: dial.port });
    let text = '';
    const finish = (action: () => void) => {
      clearTimeout(timer);
      socket.destroy();
      action();
    };
    const timer = setTimeout(
      () => finish(() => reject(new CameraError('timeout', 'The camera did not answer in time. Check the address, port and that the camera is online.'))),
      Math.min(remaining(dial.deadline), 6000)
    );
    const uri = rtspUri(dial, path);
    socket.on('connect', () =>
      socket.write(`DESCRIBE ${uri} RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: Paridhi\r\nAccept: application/sdp\r\n${authorization ? `Authorization: ${authorization}\r\n` : ''}\r\n`)
    );
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      if (text.length > MAX_TEXT_BYTES) return finish(() => reject(new CameraError('too-large', 'The camera sent an unexpected reply.')));
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = text.slice(0, end);
      const status = /^RTSP\/1\.\d (\d{3})/.exec(head);
      if (!status) return finish(() => reject(new CameraError('not-rtsp', 'This port is not a camera video stream.')));
      const challenges = [...head.matchAll(/^www-authenticate:\s*(.+)$/gim)].map((m) => m[1].trim());
      finish(() => resolve({ status: Number(status[1]), body: Buffer.from(text.slice(end + 4), 'latin1'), challenges }));
    });
    socket.on('error', () => finish(() => reject(new CameraError('unreachable', 'Could not connect to the camera at this address and port.'))));
    socket.on('close', () => finish(() => reject(new CameraError('not-rtsp', 'The camera closed the connection without answering.'))));
  });
}

const rtspUri = (dial: Dial, path: string) => `rtsp://${net.isIPv6(dial.address) ? `[${dial.address}]` : dial.address}:${dial.port}${path}`;

async function rtspStreamExists(dial: Dial, target: CameraTarget, path: string): Promise<boolean> {
  assertPath(path);
  const first = await rtspRequest(dial, path, null);
  if (first.status !== 401) return first.status === 200;
  if (!target.username) throw new CameraError('login-needed', 'The camera asks for a username and password.');
  const authorization = answerChallenge(first.challenges, 'DESCRIBE', rtspUri(dial, path), target.username, target.password ?? '');
  if (!authorization) throw new CameraError('login-unsupported', 'The camera asks for a kind of sign-in that is not supported.');
  const second = await rtspRequest(dial, path, authorization);
  if (second.status === 401) throw new CameraError('login-wrong', 'The camera rejected this username or password.');
  return second.status === 200;
}

/** One frame of video as a picture. ffmpeg gets its arguments directly, never through a shell. */
function frameFromStream(ffmpeg: string, dial: Dial, target: CameraTarget, path: string): Promise<CameraImage | null> {
  const login = target.username ? `${encodeURIComponent(target.username)}:${encodeURIComponent(target.password ?? '')}@` : '';
  const url = rtspUri(dial, path).replace('rtsp://', `rtsp://${login}`);
  const args = ['-nostdin', '-loglevel', 'quiet', '-protocol_whitelist', 'rtsp,rtp,tcp', '-rtsp_transport', 'tcp', '-i', url, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-'];
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) child.kill();
      else chunks.push(chunk);
    });
    child.on('error', () => resolve(null));
    child.on('close', () => resolve(size <= MAX_IMAGE_BYTES ? readImage(Buffer.concat(chunks)) : null));
  });
}

/* ---------- Connecting ---------- */

function portOpen(address: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    const done = (open: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

/** Problems that trying another way in won't fix, or that could lock the camera if repeated. */
const STOP = new Set(['login-wrong', 'login-needed', 'login-unsupported', 'private-address', 'bad-port', 'bad-path']);

/** Connects to the camera, finding the way in when it isn't known, and takes a picture if it can. */
export async function connectCamera(target: CameraTarget, options: ConnectOptions): Promise<CameraConnection> {
  const deadline = Date.now() + (options.timeoutMs ?? 25_000);
  const address = await resolveHost(target.host, options.policy);
  if (target.port !== null) assertPort(target.port);
  if (target.path !== null) assertPath(target.path);
  const dialTo = (port: number, tls: boolean): Dial => ({ address, host: target.host, port, tls, deadline });

  const viaHttp = async (dial: Dial): Promise<CameraConnection | null> => {
    if (target.method !== 'http') {
      const path = await onvifPicturePath(dial, target);
      const image = path ? await takePicture(dial, target, path) : null;
      if (path && image) return { method: 'onvif', port: dial.port, path, tls: dial.tls, image };
      if (target.method === 'onvif') return null;
    }
    for (const path of target.path ? [target.path] : PICTURE_PATHS) {
      const image = await takePicture(dial, target, path);
      if (image) return { method: 'http', port: dial.port, path, tls: dial.tls, image };
    }
    return null;
  };
  const viaRtsp = async (dial: Dial): Promise<CameraConnection | null> => {
    for (const path of target.path ? [target.path] : STREAM_PATHS) {
      if (!(await rtspStreamExists(dial, target, path))) continue;
      const image = options.ffmpeg ? await frameFromStream(options.ffmpeg, dial, target, path) : null;
      return { method: 'rtsp', port: dial.port, path, tls: false, image };
    }
    return null;
  };

  const ports = target.port !== null ? [target.port] : target.method === 'rtsp' ? RTSP_PORTS : target.method ? HTTP_PORTS : [...HTTP_PORTS, ...RTSP_PORTS];
  const open = (await Promise.all(ports.map(async (port) => ((await portOpen(address, port, 4000)) ? port : null)))).filter((port) => port !== null);
  if (open.length === 0) {
    throw new CameraError(
      'unreachable',
      target.port !== null
        ? `Nothing answered at this address on port ${target.port}. Check that the camera is online and that its router forwards the port.`
        : 'Nothing answered at this address on the usual camera ports. Check that the camera is online and that its router forwards a port to it.'
    );
  }

  let problem: CameraError | null = null;
  for (const port of open) {
    const ways =
      target.method === 'rtsp' || (target.method === null && RTSP_PORTS.includes(port))
        ? [viaRtsp]
        : target.method === null && target.port !== null
          ? [viaHttp, viaRtsp]
          : [viaHttp];
    for (const way of ways) {
      try {
        const found = await way(dialTo(port, way === viaHttp && (target.tls || port === 443)));
        if (found) return found;
      } catch (error) {
        if (!(error instanceof CameraError)) throw error;
        if (STOP.has(error.code)) throw error;
        problem = error;
      }
    }
  }
  throw problem ?? new CameraError('no-picture', 'The camera answered, but no picture or video was found. Enter its picture or stream path from the manual.');
}
