import crypto from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { fakeJpeg } from './helpers.js';

export const JPEG = Buffer.concat([fakeJpeg('camera'), Buffer.alloc(200, 7)]);
const md5 = (text: string) => crypto.createHash('md5').update(text).digest('hex');

const listen = (server: net.Server) => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

export interface FakeCamera {
  port: number;
  requests: { method: string; url: string; authorization?: string }[];
  close: () => void;
}

/** An HTTP camera with Digest sign-in, a picture at /pic.jpg, and optionally ONVIF. */
export async function httpCamera({ auth = 'digest', onvif = false }: { auth?: 'digest' | 'basic' | 'none'; onvif?: boolean } = {}): Promise<FakeCamera> {
  const requests: FakeCamera['requests'] = [];
  const allowed = (method: string, url: string, header?: string) => {
    if (auth === 'none') return true;
    if (auth === 'basic') return header === `Basic ${Buffer.from('viewer:secret pass').toString('base64')}`;
    const f = Object.fromEntries([...(header ?? '').matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]));
    return f.response === md5(`${md5('viewer:Cam:secret pass')}:n0nce:${f.nc}:${f.cnonce}:auth:${md5(`${method}:${url}`)}`);
  };
  const server = http.createServer((req, res) => {
    const url = req.url!;
    requests.push({ method: req.method!, url, authorization: req.headers.authorization });
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (onvif && url.startsWith('/onvif/')) {
        const soap = (inner: string) => res.end(`<s:Envelope xmlns:s="x"><s:Body>${inner}</s:Body></s:Envelope>`);
        if (body.includes('GetSystemDateAndTime')) {
          return soap('<tds:GetSystemDateAndTimeResponse><tt:UTCDateTime><tt:Time><tt:Hour>1</tt:Hour><tt:Minute>2</tt:Minute><tt:Second>3</tt:Second></tt:Time><tt:Date><tt:Year>2020</tt:Year><tt:Month>1</tt:Month><tt:Day>1</tt:Day></tt:Date></tt:UTCDateTime></tds:GetSystemDateAndTimeResponse>');
        }
        const nonce = /<Nonce>([^<]+)/.exec(body)?.[1] ?? '';
        const created = /<Created[^>]*>([^<]+)/.exec(body)?.[1] ?? '';
        const digest = crypto.createHash('sha1').update(Buffer.from(nonce, 'base64')).update(created).update('secret pass').digest('base64');
        // The camera's clock is wrong (2020), and it only accepts sign-ins dated by it.
        if (!body.includes(digest) || !created.startsWith('2020-01-01')) return soap('<s:Fault>ter:NotAuthorized</s:Fault>');
        if (body.includes('GetCapabilities')) return soap('<tt:Media><tt:XAddr>http://169.254.169.254/onvif/media</tt:XAddr></tt:Media>');
        if (body.includes('GetProfiles')) return soap('<trt:Profiles fixed="true" token="main&amp;1"><tt:Name>x</tt:Name></trt:Profiles>');
        if (body.includes('<ProfileToken>main&#38;1</ProfileToken>')) return soap('<trt:MediaUri><tt:Uri>http://10.0.0.9/pic.jpg</tt:Uri></trt:MediaUri>');
      }
      if (!allowed(req.method!, url, req.headers.authorization)) {
        res.writeHead(401, { 'WWW-Authenticate': auth === 'basic' ? 'Basic realm="Cam"' : 'Digest realm="Cam", nonce="n0nce", qop="auth", algorithm=MD5' }).end();
      } else if (url === '/pic.jpg') res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(JPEG);
      else if (url === '/redirect') res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' }).end();
      else if (url === '/huge') res.end(Buffer.alloc(6 * 1024 * 1024, 1));
      else if (url === '/page') res.end('<html>not a picture, but long enough to be mistaken for one if nobody checks</html>'.repeat(5));
      else res.writeHead(404).end();
    });
  });
  const port = await listen(server);
  return { port, requests, close: () => (server.closeAllConnections(), server.close()) };
}

export async function rtspCamera(): Promise<FakeCamera> {
  const requests: FakeCamera['requests'] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      const [line] = chunk.toString().split('\r\n');
      const [method, url] = line.split(' ');
      const authorization = /^authorization: (.*)$/im.exec(chunk.toString())?.[1];
      requests.push({ method, url, authorization });
      const expected = md5(`${md5('viewer:Cam:secret pass')}:n0nce:${md5(`DESCRIBE:${url}`)}`);
      if (!url.endsWith('/stream1')) socket.end('RTSP/1.0 404 Not Found\r\nCSeq: 1\r\n\r\n');
      else if (!authorization?.includes(expected)) socket.end('RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Digest realm="Cam", nonce="n0nce"\r\n\r\n');
      else socket.end('RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 4\r\n\r\nv=0\n');
    });
  });
  return { port: await listen(server), requests, close: () => server.close() };
}
