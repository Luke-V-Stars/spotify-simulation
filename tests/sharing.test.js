import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { loadConfig, readPublicOrigin } from '../server/config.js';
import { ROOM_SOCKET_PATH } from '../server/multiplayer.js';
import { createRateLimiter, isAllowedOrigin, isRemote } from '../server/remote.js';
import { MatchCache } from '../server/youtubeMatches.js';
import { INSTALL_HELP, findCloudflared, startTunnel } from '../server/tunnel.js';

// --- Settings -----------------------------------------------------------------------------

test('a public address must be https, and only its origin is kept', () => {
  assert.equal(readPublicOrigin('https://quiet-river-1234.trycloudflare.com/some/path'), 'https://quiet-river-1234.trycloudflare.com');
  assert.equal(readPublicOrigin(' https://vinyl.example.com '), 'https://vinyl.example.com');
  for (const value of [undefined, '', 'your_public_url', 'http://vinyl.example.com', 'not a url', 'javascript:alert(1)']) {
    assert.equal(readPublicOrigin(value), null, String(value));
  }
});

test('the server on this computer knows it is local, and reads PUBLIC_URL', () => {
  const local = loadConfig({ PUBLIC_URL: 'https://abc.trycloudflare.com' });
  assert.equal(local.isLocal, true);
  assert.equal(local.publicOrigin, 'https://abc.trycloudflare.com');
  assert.equal(local.invalidPublicUrl, false);
  assert.equal(loadConfig({ PUBLIC_URL: 'http://plain.example.com' }).invalidPublicUrl, true);
  assert.equal(loadConfig({}).publicOrigin, null);
  assert.equal(loadConfig({ SPOTIFY_REDIRECT_URI: 'https://vinyl.example.com/auth/callback' }).isLocal, false);
});

test('tunnel visitors are told apart by Cloudflare\'s header, or the public host', () => {
  const config = loadConfig({ PUBLIC_URL: 'https://abc.trycloudflare.com' });
  assert.equal(isRemote({ headers: { host: 'localhost:8888' } }, config), false);
  assert.equal(isRemote({ headers: { host: 'localhost:8888', 'cf-connecting-ip': '203.0.113.9' } }, config), true);
  assert.equal(isRemote({ headers: { host: 'abc.trycloudflare.com' } }, config), true);
  const hosted = loadConfig({ SPOTIFY_REDIRECT_URI: 'https://vinyl.example.com/auth/callback' });
  assert.equal(isRemote({ headers: { 'cf-connecting-ip': '203.0.113.9' } }, hosted), false, 'a hosted server has no tunnel rules');

  assert.equal(isAllowedOrigin('http://localhost:8888', config), true);
  assert.equal(isAllowedOrigin('https://abc.trycloudflare.com', config), true);
  assert.equal(isAllowedOrigin('https://evil.example', config), false);
  assert.equal(isAllowedOrigin(undefined, config), false);
  assert.equal(isAllowedOrigin('https://abc.trycloudflare.com', loadConfig({})), false, 'not without a public address');
});

test('rate limits count each visitor separately, and reset after the window', () => {
  let clock = 0;
  const allow = createRateLimiter({ limit: 2, windowMs: 1000, now: () => clock });
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
  clock = 1000;
  assert.equal(allow('a'), true);

  const tiny = createRateLimiter({ limit: 5, windowMs: 1000, now: () => clock, maxKeys: 2 });
  tiny('x');
  tiny('y');
  assert.equal(tiny('z'), false, 'a flood of new visitors is refused rather than remembered');
  clock = 3000;
  assert.equal(tiny('z'), true, 'room is made once old windows have passed');
});

// --- The server, as reached through the tunnel ---------------------------------------------

const TEST_PORT = 18971;
const APP_ORIGIN = `http://localhost:${TEST_PORT}`;
const PUBLIC_ORIGIN = 'https://quiet-river-1234.trycloudflare.com';
const config = loadConfig({
  SPOTIFY_CLIENT_ID: 'test-id',
  SPOTIFY_CLIENT_SECRET: 'test-secret',
  SPOTIFY_REDIRECT_URI: `http://127.0.0.1:${TEST_PORT}/auth/callback`,
  YOUTUBE_API_KEY: 'test-youtube-key',
});

let server;
before(async () => {
  const neverFetch = async () => {
    throw new Error('no network in tests');
  };
  server = createApp(config, neverFetch, { matchCache: new MatchCache({ filePath: null }) });
  await new Promise((resolve) => server.listen(TEST_PORT, '127.0.0.1', resolve));
});
after(() => server.close());

/** A request with the headers given, as fetch() won't set Host. Resolves to {status, headers, body}. */
function send(path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: TEST_PORT, path, method, headers: { host: `localhost:${TEST_PORT}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A visitor through the tunnel: Cloudflare adds their address, and the Host is the public one. */
const visitor = (ip = '203.0.113.7') => ({ host: new URL(PUBLIC_ORIGIN).host, 'cf-connecting-ip': ip, origin: PUBLIC_ORIGIN });

test('status tells a tunnel visitor they can\'t sign in here, and gives the public address', async () => {
  config.publicOrigin = PUBLIC_ORIGIN;
  try {
    const remote = JSON.parse((await send('/auth/status', { headers: { ...visitor(), cookie: 'sp_refresh=stolen' } })).body);
    assert.equal(remote.remote, true);
    assert.equal(remote.authenticated, false, 'a cookie through the tunnel doesn\'t count as signed in');
    assert.equal(remote.publicOrigin, PUBLIC_ORIGIN);
    const local = JSON.parse((await send('/auth/status')).body);
    assert.equal(local.remote, false);
    assert.equal(local.publicOrigin, PUBLIC_ORIGIN, 'the host learns the address for invite links');
  } finally {
    config.publicOrigin = null;
  }
});

test('sign-in is refused through the tunnel, with a reason', async () => {
  const login = await send('/auth/login', { headers: visitor() });
  assert.equal(login.status, 302);
  assert.equal(login.headers.location, '/?auth_error=remote_sign_in', 'not sent to 127.0.0.1, which is their own computer');
  for (const path of ['/auth/token', '/auth/callback?code=x&state=y', '/auth/handoff?code=x']) {
    const response = await send(path, { headers: visitor() });
    assert.equal(response.status, 403, path);
    assert.match(JSON.parse(response.body).error, /only works on the computer running the room/);
  }
});

test('pages through the tunnel are served as they are, never moved to this computer\'s addresses', async () => {
  // Even if cloudflared passed on this computer's own address as the Host.
  const page = await send('/?room=ABCDEF', { headers: { host: `127.0.0.1:${TEST_PORT}`, 'cf-connecting-ip': '203.0.113.7' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-security-policy'], "frame-ancestors 'none'");
  const local = await send('/?room=ABCDEF', { headers: { host: `127.0.0.1:${TEST_PORT}` } });
  assert.equal(local.status, 302, 'on this computer, 127.0.0.1 still moves to localhost');
});

test('a tunnel visitor can open a demo room, but not share a library, and not too many rooms', async (t) => {
  config.publicOrigin = PUBLIC_ORIGIN;
  t.after(() => {
    config.publicOrigin = null;
  });
  const json = { 'content-type': 'application/json' };
  const library = JSON.stringify({ library: [] });
  const shared = await send('/rooms', { method: 'POST', headers: { ...visitor('203.0.113.20'), ...json, cookie: 'sp_refresh=x' }, body: library });
  assert.equal(shared.status, 403);
  assert.match(JSON.parse(shared.body).error, /Only the computer running the room can share/);

  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await send('/rooms', { method: 'POST', headers: visitor('203.0.113.21') })).status);
  // The refused library upload above was from another address, so this one has 5 rooms to open.
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  assert.equal((await send('/rooms', { method: 'POST', headers: visitor('203.0.113.22') })).status, 201, 'other visitors are unaffected');
  assert.equal((await send('/rooms', { method: 'POST', headers: { origin: APP_ORIGIN } })).status, 201, 'the host is never limited');
});

test('rooms can only be opened from this site or its public address', async () => {
  const fromEvil = await send('/rooms', { method: 'POST', headers: { origin: 'https://evil.example' } });
  assert.equal(fromEvil.status, 403);
  const fromPublic = await send('/rooms', { method: 'POST', headers: { origin: PUBLIC_ORIGIN, 'cf-connecting-ip': '203.0.113.30' } });
  assert.equal(fromPublic.status, 403, 'not until the tunnel\'s address is known');
  config.publicOrigin = PUBLIC_ORIGIN;
  try {
    const allowed = await send('/rooms', { method: 'POST', headers: { origin: PUBLIC_ORIGIN, 'cf-connecting-ip': '203.0.113.30' } });
    assert.equal(allowed.status, 201);
  } finally {
    config.publicOrigin = null;
  }
});

test('a tunnel visitor can only look up so many songs on YouTube', async () => {
  // Without a title each lookup is refused (400) before reaching YouTube, but it still counts.
  const statuses = [];
  for (let i = 0; i < 41; i++) statuses.push((await send('/youtube/match', { headers: visitor('203.0.113.40') })).status);
  assert.deepEqual([...new Set(statuses.slice(0, 40))], [400]);
  assert.equal(statuses[40], 429);
  assert.equal((await send('/youtube/match', { headers: visitor('203.0.113.41') })).status, 400, 'another visitor still can');
  assert.equal((await send('/youtube/match')).status, 400, 'the host is never limited');
});

/** Opens a socket from a page at `origin` and resolves to 'open' or the refusal's status. */
function socketFrom(origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}${ROOM_SOCKET_PATH}`, { origin });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
}

test('pages at the public address can join rooms once the tunnel is up, and other sites never can', async () => {
  assert.equal(await socketFrom(APP_ORIGIN), 'open');
  assert.equal(await socketFrom(PUBLIC_ORIGIN), 403);
  config.publicOrigin = PUBLIC_ORIGIN;
  try {
    assert.equal(await socketFrom(PUBLIC_ORIGIN), 'open');
    assert.equal(await socketFrom('https://evil.example'), 403);
  } finally {
    config.publicOrigin = null;
  }
});

// --- The tunnel -----------------------------------------------------------------------------

/** A stand-in for the cloudflared process. */
function fakeCloudflared() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    return child;
  };
  return { child, calls, spawnImpl };
}

function tunnelWith(fake) {
  const urls = [];
  const closes = [];
  const timers = [];
  const tunnel = startTunnel({
    port: 8888,
    onUrl: (url) => urls.push(url),
    onClose: (message) => closes.push(message),
    command: 'cloudflared',
    spawnImpl: fake.spawnImpl,
    setTimer: (callback, ms) => timers.push({ callback, ms }),
  });
  return { tunnel, urls, closes, timers };
}

test('the tunnel points at this server and announces its address once it\'s connected', () => {
  const fake = fakeCloudflared();
  const { urls, closes } = tunnelWith(fake);
  assert.deepEqual(fake.calls[0], { command: 'cloudflared', args: ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8888'] });

  // cloudflared writes its log to stderr, in pieces that can split a line.
  fake.child.stderr.emit('data', '2026-11-30T10:00:00Z INF |  https://quiet-river-');
  fake.child.stderr.emit('data', '1234.trycloudflare.com  |\n');
  assert.deepEqual(urls, [], 'not yet connected');
  fake.child.stderr.emit('data', '2026-11-30T10:00:02Z INF Registered tunnel connection connIndex=0\n');
  assert.deepEqual(urls, ['https://quiet-river-1234.trycloudflare.com']);
  fake.child.stderr.emit('data', 'INF Registered tunnel connection connIndex=1\n');
  assert.equal(urls.length, 1, 'only once');

  fake.child.emit('exit', 1);
  assert.equal(closes.length, 1);
  assert.match(closes[0], /tunnel stopped \(exit code 1\)/);
});

test('if cloudflared never says it\'s connected, the address is announced anyway', () => {
  const fake = fakeCloudflared();
  const { urls, timers } = tunnelWith(fake);
  fake.child.stdout.emit('data', 'Your quick Tunnel has been created! Visit it at https://quiet-river-1234.trycloudflare.com\n');
  assert.equal(timers.length, 1);
  timers[0].callback();
  assert.deepEqual(urls, ['https://quiet-river-1234.trycloudflare.com']);
});

test('without cloudflared, the message says how to install it', () => {
  const fake = fakeCloudflared();
  const { closes } = tunnelWith(fake);
  fake.child.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }));
  fake.child.emit('exit', null);
  assert.deepEqual(closes, [`cloudflared isn't installed. ${INSTALL_HELP}`], 'reported once');
  assert.match(INSTALL_HELP, /winget install --id Cloudflare\.cloudflared/);
});

test('the tunnel runs whatever cloudflared it was given', () => {
  const fake = fakeCloudflared();
  startTunnel({
    port: 8888,
    onUrl: () => {},
    onClose: () => {},
    command: 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    spawnImpl: fake.spawnImpl,
    setTimer: () => {},
  });
  assert.equal(fake.calls[0].command, 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe');
});

/** A Windows computer whose disk holds only these files (compared ignoring case, as Windows does). */
function windowsWith(files, path = 'C:\\Windows\\system32;C:\\Program Files\\nodejs\\') {
  const disk = new Set(files.map((file) => file.toLowerCase()));
  return {
    platform: 'win32',
    env: {
      Path: path,
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local',
    },
    exists: (file) => disk.has(file.toLowerCase()),
  };
}

test('cloudflared on PATH is run by name', () => {
  const computer = windowsWith(
    ['C:\\Tools\\cloudflared.exe', 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe'],
    'C:\\Windows;"C:\\Tools"',
  );
  assert.equal(findCloudflared(computer), 'cloudflared', 'PATH wins over the usual places');
  assert.equal(findCloudflared({ platform: 'linux', env: {}, exists: () => false }), 'cloudflared', 'only Windows looks further');
});

test('a terminal opened before cloudflared was installed still finds it where winget put it', () => {
  // The installer's folder, which an older terminal's PATH doesn't have yet.
  assert.equal(
    findCloudflared(windowsWith(['C:\\Program Files (x86)\\cloudflared\\cloudflared.exe'])),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  );
  assert.equal(
    findCloudflared(windowsWith(['C:\\Program Files\\cloudflared\\cloudflared.exe'])),
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
  );
  // winget's own links folder, used for portable installs.
  assert.equal(
    findCloudflared(windowsWith(['C:\\Users\\someone\\AppData\\Local\\Microsoft\\WinGet\\Links\\cloudflared.exe'])),
    'C:\\Users\\someone\\AppData\\Local\\Microsoft\\WinGet\\Links\\cloudflared.exe',
  );
});

test('when cloudflared is nowhere, its name is run so the install help shows', () => {
  assert.equal(findCloudflared(windowsWith([])), 'cloudflared');
});

test('stopping the tunnel ends cloudflared quietly', () => {
  const fake = fakeCloudflared();
  const { tunnel, closes, urls } = tunnelWith(fake);
  tunnel.stop();
  assert.equal(fake.child.killed, true);
  fake.child.emit('exit', null);
  fake.child.stderr.emit('data', 'https://late-1.trycloudflare.com Registered tunnel connection\n');
  assert.deepEqual(closes, []);
  assert.deepEqual(urls, []);
});
