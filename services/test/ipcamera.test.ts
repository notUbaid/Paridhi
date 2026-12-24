import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';
import { LoginVault } from '../src/admin/cameraLinks.js';
import { answerChallenge, connectCamera, type CameraTarget } from '../src/ipcamera/connect.js';
import { CameraError, addressAllowed, normaliseHost, resolveHost } from '../src/ipcamera/network.js';
import { JPEG, httpCamera, rtspCamera } from './fakeCameras.js';

const target = (overrides: Partial<CameraTarget>): CameraTarget => ({
  host: '127.0.0.1',
  port: null,
  method: null,
  path: null,
  tls: false,
  username: 'viewer',
  password: 'secret pass',
  ...overrides
});
const failsWith = (code: string) => (error: unknown) => error instanceof CameraError && error.code === code;
const LOOPBACK = { policy: 'loopback' as const };

/* ---------------------------------------------------------------------------------------- */

describe('Which addresses the server may connect to', () => {
  test('the website reaches public addresses only; your own computer also reaches its own networks', () => {
    for (const address of ['8.8.8.8', '49.36.10.20', '2001:4860:4860::8888']) assert.equal(addressAllowed(address, 'public'), true, address);
    for (const address of ['10.1.2.3', '172.20.0.1', '192.168.1.64', '100.72.1.2', 'fd00::1']) {
      assert.equal(addressAllowed(address, 'public'), false, address);
      assert.equal(addressAllowed(address, 'site'), true, address);
    }
  });

  test('this machine, cloud metadata and reserved ranges are never allowed, however they are written', () => {
    for (const address of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '2002:7f00:1::', 'ff02::1']) {
      for (const policy of ['public', 'site'] as const) assert.equal(addressAllowed(address, policy), false, `${address} ${policy}`);
    }
  });

  test('hosts must be a plain IP address or domain name', () => {
    assert.equal(normaliseHost(' 49.36.10.20 '), '49.36.10.20');
    assert.equal(normaliseHost('[2001:4860:4860::8888]'), '2001:4860:4860::8888');
    assert.equal(normaliseHost('Cam1.Example.com'), 'cam1.example.com');
    for (const bad of ['http://1.2.3.4', '1.2.3.4:80', '1.2.3.4/x', 'user@1.2.3.4', '2130706433', '0x7f000001', '0177.0.0.1', '127.1', 'localhost', 'a b.com', 'x.com\r\nHost: y', 'fe80::1%eth0', '']) {
      assert.throws(() => normaliseHost(bad), failsWith('bad-host'), bad);
    }
  });

  test('a local address is refused before anything is sent to it', async () => {
    const camera = await httpCamera({ auth: 'none' });
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', path: '/pic.jpg' }), { policy: 'public' }), failsWith('private-address'));
    await assert.rejects(resolveHost('localhost.localdomain.invalid', 'public'), CameraError);
    assert.equal(camera.requests.length, 0);
    camera.close();
  });

  test('mail, database and remote-login ports are refused', async () => {
    for (const port of [22, 25, 3306, 5432, 6379]) await assert.rejects(connectCamera(target({ port }), LOOPBACK), failsWith('bad-port'));
  });
});

describe('Connecting to cameras', () => {
  test('takes a picture from a camera with Digest sign-in, without sending the password', async () => {
    const camera = await httpCamera();
    const found = await connectCamera(target({ port: camera.port, method: 'http', path: '/pic.jpg' }), LOOPBACK);
    assert.equal(found.method, 'http');
    assert.deepEqual(found.image?.data, JPEG);
    assert.ok(!camera.requests.some((r) => r.authorization?.startsWith('Basic')));
    camera.close();
  });

  test('takes a picture from a camera with Basic sign-in', async () => {
    const camera = await httpCamera({ auth: 'basic' });
    const found = await connectCamera(target({ port: camera.port, method: 'http', path: '/pic.jpg' }), LOOPBACK);
    assert.deepEqual(found.image?.data, JPEG);
    camera.close();
  });

  test('finds the picture through ONVIF, even with a wrong camera clock, and ignores addresses the camera suggests', async () => {
    const camera = await httpCamera({ auth: 'digest', onvif: true });
    const found = await connectCamera(target({ port: camera.port }), LOOPBACK);
    assert.equal(found.method, 'onvif');
    assert.equal(found.path, '/pic.jpg');
    assert.deepEqual(found.image?.data, JPEG);
    camera.close();
  });

  test('confirms a video stream over RTSP with sign-in', async () => {
    const camera = await rtspCamera();
    const found = await connectCamera(target({ port: camera.port, method: 'rtsp' }), LOOPBACK);
    assert.equal(found.method, 'rtsp');
    assert.equal(found.path, '/stream1');
    assert.equal(found.image, null);
    camera.close();
  });

  test('a wrong password is tried exactly once, so the camera does not lock', async () => {
    const camera = await httpCamera();
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', password: 'wrong' }), LOOPBACK), failsWith('login-wrong'));
    assert.equal(camera.requests.filter((r) => r.authorization).length, 1);
    camera.close();
  });

  test('explains a missing login, a closed port, and pages that are not pictures', async () => {
    const camera = await httpCamera();
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', username: null, password: null }), LOOPBACK), failsWith('login-needed'));
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', path: '/page' }), LOOPBACK), failsWith('no-picture'));
    camera.close();
    const closed = await httpCamera();
    closed.close();
    await assert.rejects(connectCamera(target({ port: closed.port, method: 'http' }), LOOPBACK), failsWith('unreachable'));
  });

  test('never follows a redirect, and cuts off oversized replies', async () => {
    const camera = await httpCamera({ auth: 'none' });
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', path: '/redirect' }), LOOPBACK), failsWith('no-picture'));
    await assert.rejects(connectCamera(target({ port: camera.port, method: 'http', path: '/huge' }), LOOPBACK), failsWith('too-large'));
    camera.close();
  });

  test('paths cannot smuggle extra headers', async () => {
    for (const path of ['/a\r\nX: y', '/a b', 'pic.jpg', '/\u0000']) await assert.rejects(connectCamera(target({ port: 8080, path }), LOOPBACK), failsWith('bad-path'));
  });

  test('matches the published Digest example (RFC 2617)', () => {
    const header = answerChallenge(['Digest realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"'], 'GET', '/dir/index.html', 'Mufasa', 'Circle Of Life');
    assert.match(header!, /response="670fd8c2df070c60b045671b8b24ff02"/);
  });
});

test('camera logins are encrypted, tied to their camera, and tampering is detected', () => {
  const vault = new LoginVault(crypto.randomBytes(32).toString('base64'));
  const sealed = vault.seal('camera-1', { username: 'viewer', password: 'secret pass' });
  assert.ok(!Buffer.from(sealed, 'base64').toString('latin1').includes('secret'));
  assert.deepEqual(vault.open('camera-1', sealed), { username: 'viewer', password: 'secret pass' });
  assert.throws(() => vault.open('camera-2', sealed));
  const tampered = Buffer.from(sealed, 'base64');
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => vault.open('camera-1', tampered.toString('base64')));
  assert.throws(() => new LoginVault('too short'));
});
