import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { CLOSE_CODES, ROOM_SOCKET_PATH } from '../server/multiplayer.js';
import { cleanName, parseClientMessage, PLAY_COOLDOWN_MS, PLAYER_COLORS, randomRoomCode, ROOM_CODE_PATTERN, RoomRegistry } from '../server/rooms.js';
import { sanitizeLibrary, UNAVAILABLE_URI } from '../server/sharedLibrary.js';
import { MatchCache } from '../server/youtubeMatches.js';
import { planBookshelves } from '../public/js/bookshelves/shelfPlanner.js';
import { DRIFT_LIMIT_MS, findSharedRecord, SharedSong, ServerClock, sharedPosition } from '../public/js/multiplayer/listenTogether.js';
import { easePose, PoseThrottle } from '../public/js/multiplayer/presence.js';
import { createRoom, fetchRoom, RoomClient } from '../public/js/multiplayer/roomClient.js';

// --- Messages and names -------------------------------------------------------------

test('display names are cleaned of control and formatting characters, and kept short', () => {
  assert.equal(cleanName('  Sam   Lee '), 'Sam Lee');
  assert.equal(cleanName('Sam\u0000‮Lee\n'), 'SamLee');
  assert.equal(cleanName('x'.repeat(40)), 'x'.repeat(24));
  assert.equal(cleanName('🎵'.repeat(30)), '🎵'.repeat(24), 'counts characters, not UTF-16 units');
  assert.equal(cleanName(''), 'Guest');
  assert.equal(cleanName('​'), 'Guest');
  assert.equal(cleanName(42), 'Guest');
});

test('room codes are six characters that are hard to misread', () => {
  for (let i = 0; i < 200; i++) assert.match(randomRoomCode(), ROOM_CODE_PATTERN);
  assert.doesNotMatch('ABC10O', ROOM_CODE_PATTERN);
});

test('join and move messages are read, and anything else is refused', () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'join', room: 'abcdef', name: 'Sam', x: 1.234, z: -2, yaw: 7 })), {
    type: 'join',
    room: 'ABCDEF',
    name: 'Sam',
    pose: { x: 1.23, z: -2, yaw: Math.round(Math.atan2(Math.sin(7), Math.cos(7)) * 100) / 100 },
    hostKey: null,
  });
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'join', room: 'ABCDEF' })).pose, null, 'a pose is optional when joining');
  assert.deepEqual(parseClientMessage('{"type":"move","x":0.5,"z":3,"yaw":-1}'), { type: 'move', pose: { x: 0.5, z: 3, yaw: -1 } });

  for (const text of [
    'not json',
    'null',
    '[]',
    '{"type":"shout"}',
    '{"type":"join","room":"AB"}',
    '{"type":"join","room":"ABCDE0"}',
    '{"type":"move","x":"1","z":0,"yaw":0}',
    '{"type":"move","x":1,"z":0}',
    '{"type":"move","x":1e9,"z":0,"yaw":0}',
    JSON.stringify({ type: 'move', x: 1, z: 0, yaw: 0, padding: 'x'.repeat(800) }),
  ]) {
    assert.equal(parseClientMessage(text), null, text.slice(0, 40));
  }
});

test('play messages name a record by shelf, place and song, and anything odd is refused', () => {
  const song = { shelf: '37i9dQZF1DXcBWIGoYBM5M', slot: 3, uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' };
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'play', ...song, extra: 'ignored' })), { type: 'play', song });
  for (const ok of [
    { shelf: 'top-songs', slot: 0, uri: 'spotify:local:Artist:Album:Song+Title:215' },
    { shelf: 'demo-4', slot: 12, uri: 'demo:track:4:12' },
  ]) {
    assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'play', ...ok })), { type: 'play', song: ok });
  }
  for (const bad of [
    { ...song, shelf: '../etc' },
    { ...song, shelf: '' },
    { ...song, slot: -1 },
    { ...song, slot: 1.5 },
    { ...song, slot: '3' },
    { ...song, slot: 30_000 },
    { ...song, uri: 'https://evil.example/track' },
    { ...song, uri: 'spotify:track:<script>' },
    { ...song, uri: 'spotify:local:has space' },
    { shelf: song.shelf, slot: 3 },
  ]) {
    assert.equal(parseClientMessage(JSON.stringify({ type: 'play', ...bad })), null, JSON.stringify(bad));
  }
});

test('pause and resume messages name the shared song by its number', () => {
  assert.deepEqual(parseClientMessage('{"type":"pause","id":3}'), { type: 'pause', id: 3 });
  assert.deepEqual(parseClientMessage('{"type":"resume","id":1}'), { type: 'resume', id: 1 });
  for (const text of ['{"type":"pause"}', '{"type":"pause","id":0}', '{"type":"pause","id":-2}', '{"type":"resume","id":1.5}', '{"type":"resume","id":"1"}', '{"type":"pause","id":1e12}']) {
    assert.equal(parseClientMessage(text), null, text);
  }
});

// --- Rooms ----------------------------------------------------------------------------

/** A registry whose timers are run by hand. */
function testRegistry(options = {}) {
  const timers = [];
  const registry = new RoomRegistry({
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    ...options,
  });
  const runTimers = () => timers.filter((timer) => !timer.cleared).forEach((timer) => timer.callback());
  return { registry, runTimers };
}

/** A player connection that records what it's sent. */
const inbox = () => {
  const messages = [];
  const send = (message) => messages.push(message);
  return { messages, send, last: () => messages.at(-1) };
};

test('joining a room tells you who is there, and tells them about you', () => {
  const { registry } = testRegistry({ now: () => 5000 });
  const code = registry.create()?.code;
  assert.match(code, ROOM_CODE_PATTERN);

  const sam = inbox();
  const samJoin = registry.join(code, { name: 'Sam', pose: { x: 1, z: 2, yaw: 0 } }, sam.send);
  assert.equal(samJoin.ok, true);
  assert.deepEqual(sam.last(), { type: 'welcome', id: samJoin.player.id, room: code, now: 5000, players: [] });

  const alex = inbox();
  const alexJoin = registry.join(code, { name: 'Alex' }, alex.send);
  assert.deepEqual(alex.last().players, [{ id: samJoin.player.id, name: 'Sam', color: PLAYER_COLORS[0], x: 1, z: 2, yaw: 0 }]);
  assert.deepEqual(sam.last(), { type: 'joined', player: { id: alexJoin.player.id, name: 'Alex', color: PLAYER_COLORS[1] } });
  assert.equal(alex.messages.length, 1, 'you aren\'t told about yourself');
});

test('moves reach everyone else in the room, and leaving is announced', () => {
  const { registry } = testRegistry();
  const code = registry.create()?.code;
  const other = registry.create()?.code;
  const sam = inbox();
  const alex = inbox();
  const stranger = inbox();
  const { player: samPlayer } = registry.join(code, { name: 'Sam' }, sam.send);
  registry.join(code, { name: 'Alex' }, alex.send);
  registry.join(other, { name: 'Stranger' }, stranger.send);

  const samBefore = sam.messages.length;
  registry.move(samPlayer, { x: 3, z: 4, yaw: 1 });
  assert.deepEqual(alex.last(), { type: 'moved', id: samPlayer.id, x: 3, z: 4, yaw: 1 });
  assert.equal(sam.messages.length, samBefore, 'your own moves aren\'t echoed back');
  assert.equal(stranger.messages.length, 1, 'other rooms hear nothing');

  registry.leave(samPlayer);
  assert.deepEqual(alex.last(), { type: 'left', id: samPlayer.id });
  registry.move(samPlayer, { x: 9, z: 9, yaw: 0 });
  assert.equal(alex.last().type, 'left', 'a player who left can\'t move');
});

test('a song played for everyone reaches the whole room, chooser included, with the time it started', () => {
  let clock = 10_000;
  const { registry } = testRegistry({ now: () => clock });
  const code = registry.create()?.code;
  const other = registry.create()?.code;
  const sam = inbox();
  const alex = inbox();
  const stranger = inbox();
  const { player: samPlayer } = registry.join(code, { name: 'Sam' }, sam.send);
  const { player: alexPlayer } = registry.join(code, { name: 'Alex' }, alex.send);
  registry.join(other, { name: 'Stranger' }, stranger.send);

  const song = { shelf: 'top-songs', slot: 2, uri: 'spotify:track:abc' };
  registry.play(alexPlayer, song);
  const expected = {
    type: 'song',
    action: 'play',
    by: alexPlayer.id,
    name: 'Alex',
    now: 10_000,
    song: { id: 1, ...song, by: alexPlayer.id, name: 'Alex', at: 10_000, paused: false, positionMs: 0 },
  };
  assert.deepEqual(alex.last(), expected, 'the chooser hears it too, so everyone starts it the same way');
  assert.deepEqual(sam.last(), expected);
  assert.equal(stranger.messages.length, 1, 'other rooms hear nothing');

  // Someone joining later is told what's playing, and the time, so they can join in partway.
  clock = 40_000;
  const late = inbox();
  registry.join(code, { name: 'Late' }, late.send);
  assert.equal(late.last().now, 40_000);
  assert.deepEqual(late.last().song, expected.song);

  // Guests can choose songs too. Each new song gets the next number.
  registry.play(samPlayer, { ...song, slot: 5 });
  assert.equal(alex.last().song.slot, 5);
  assert.equal(alex.last().song.id, 2);
  assert.equal(alex.last().by, samPlayer.id);
});

test('anyone can pause the shared song for everyone, and resuming carries on from there', () => {
  let clock = 0;
  const { registry } = testRegistry({ now: () => clock });
  const code = registry.create()?.code;
  const sam = inbox();
  const alex = inbox();
  const { player: samPlayer } = registry.join(code, { name: 'Sam' }, sam.send);
  const { player: alexPlayer } = registry.join(code, { name: 'Alex' }, alex.send);

  registry.pause(samPlayer, 1);
  assert.equal(sam.last().type, 'joined', 'nothing to pause yet');

  clock = 1_000;
  registry.play(samPlayer, { shelf: 'a', slot: 0, uri: 'spotify:track:x' });
  clock = 31_000;
  registry.pause(alexPlayer, 1);
  assert.deepEqual(
    { action: sam.last().action, by: sam.last().by, name: sam.last().name, paused: sam.last().song.paused, positionMs: sam.last().song.positionMs },
    { action: 'pause', by: alexPlayer.id, name: 'Alex', paused: true, positionMs: 30_000 },
  );
  assert.deepEqual(alex.last(), sam.last(), 'the one who paused hears it too');

  // A second pause, say from two people clicking at once, changes nothing.
  const count = sam.messages.length;
  clock = 33_000;
  registry.pause(samPlayer, 1);
  assert.equal(sam.messages.length, count);

  // A latecomer sees it paused where it stopped.
  const late = inbox();
  registry.join(code, { name: 'Late' }, late.send);
  assert.equal(late.last().song.paused, true);
  assert.equal(late.last().song.positionMs, 30_000);

  // Resuming a minute later picks up at 30 s: it's as if the song started at 61 s - 30 s.
  clock = 91_000;
  registry.resume(samPlayer, 1);
  assert.equal(alex.last().action, 'resume');
  assert.equal(alex.last().song.paused, false);
  assert.equal(alex.last().song.at, 61_000);

  // A click meant for an older song does nothing once a new one is playing.
  clock = 95_000;
  registry.play(alexPlayer, { shelf: 'a', slot: 1, uri: 'spotify:track:y' });
  clock = 97_000;
  const before = sam.messages.length;
  registry.pause(samPlayer, 1);
  assert.equal(sam.messages.length, before, 'stale song number');
  registry.resume(samPlayer, 2);
  assert.equal(sam.messages.length, before, 'not paused, so nothing to resume');
});

test('one player can\'t change the song for everyone faster than once a second', () => {
  let clock = 0;
  const { registry } = testRegistry({ now: () => clock });
  const code = registry.create()?.code;
  const sam = inbox();
  const alex = inbox();
  const { player: samPlayer } = registry.join(code, { name: 'Sam' }, sam.send);
  const { player: alexPlayer } = registry.join(code, { name: 'Alex' }, alex.send);
  const song = { shelf: 'top-songs', slot: 0, uri: 'spotify:track:abc' };

  registry.play(samPlayer, song);
  const before = alex.messages.length;
  clock = PLAY_COOLDOWN_MS - 1;
  registry.play(samPlayer, { ...song, slot: 1 });
  registry.pause(samPlayer, 1);
  assert.equal(alex.messages.length, before, 'too soon: dropped');
  registry.play(alexPlayer, { ...song, slot: 2 });
  assert.equal(sam.last().song.slot, 2, 'the cooldown is per player');
  clock = PLAY_COOLDOWN_MS;
  registry.play(samPlayer, { ...song, slot: 3 });
  assert.equal(alex.last().song.slot, 3);

  const songId = alex.last().song.id;
  registry.leave(samPlayer);
  const afterLeaving = alex.messages.length;
  clock += 10_000;
  registry.play(samPlayer, song);
  registry.pause(samPlayer, songId);
  assert.equal(alex.messages.length, afterLeaving, 'a player who left can\'t change the song');
});

test('a full room, or one that doesn\'t exist, refuses to let you in', () => {
  const { registry } = testRegistry({ maxPlayersPerRoom: 2 });
  const code = registry.create()?.code;
  registry.join(code, { name: 'A' }, () => {});
  registry.join(code, { name: 'B' }, () => {});
  assert.deepEqual(registry.join(code, { name: 'C' }, () => {}), { ok: false, reason: 'full' });
  assert.deepEqual(registry.join('ZZZZZZ', { name: 'D' }, () => {}), { ok: false, reason: 'not_found' });
});

test('players get different colours, and a colour is reused once its player leaves', () => {
  const { registry } = testRegistry();
  const code = registry.create()?.code;
  const first = registry.join(code, { name: 'A' }, () => {}).player;
  const second = registry.join(code, { name: 'B' }, () => {}).player;
  assert.notEqual(first.color, second.color);
  registry.leave(first);
  assert.equal(registry.join(code, { name: 'C' }, () => {}).player.color, first.color);
});

test('an empty room closes after a while, unless someone comes back first', () => {
  const { registry, runTimers } = testRegistry();
  const unused = registry.create()?.code;
  const kept = registry.create()?.code;
  const player = registry.join(kept, { name: 'Host' }, () => {}).player;
  registry.leave(player);
  registry.join(kept, { name: 'Host again' }, () => {}); // a reload, say

  runTimers();
  assert.deepEqual(registry.join(unused, { name: 'Late' }, () => {}), { ok: false, reason: 'not_found' });
  assert.equal(registry.join(kept, { name: 'Friend' }, () => {}).ok, true);
  assert.equal(registry.roomCount, 1);
});

test('the server stops opening rooms at its limit', () => {
  const { registry } = testRegistry({ maxRooms: 2 });
  assert.ok(registry.create());
  assert.ok(registry.create());
  assert.equal(registry.create(), null);
});

test('a room remembers its library, and only its creator\'s key makes them host', () => {
  const { registry } = testRegistry();
  const library = gzipSync('{"kind":"library","library":[]}');
  const room = registry.create({ library });
  assert.match(room.hostKey, /^[0-9a-f]{48}$/);
  assert.deepEqual(registry.get(room.code), { kind: 'library', library });
  assert.deepEqual(registry.get(registry.create().code), { kind: 'demo', library: null });
  assert.equal(registry.get('ZZZZZZ'), null);

  const host = inbox();
  const guest = inbox();
  registry.join(room.code, { name: 'Host', hostKey: room.hostKey }, host.send);
  registry.join(room.code, { name: 'Guest', hostKey: 'f'.repeat(48) }, guest.send);
  assert.equal(guest.last().players[0].host, true);
  assert.equal(host.last().player.host, undefined, 'a wrong key isn\'t host');
});

test('shared libraries have a memory budget, which closing rooms gives back', () => {
  const { registry, runTimers } = testRegistry({ maxLibraryBytes: 100 });
  assert.ok(registry.create({ library: Buffer.alloc(60) }));
  assert.equal(registry.create({ library: Buffer.alloc(60) }), null);
  assert.ok(registry.create(), 'the demo room needs no library');
  runTimers();
  assert.ok(registry.create({ library: Buffer.alloc(60) }));
});

test('join messages carry a host key only when it\'s well-formed', () => {
  const key = 'a'.repeat(48);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'join', room: 'ABCDEF', hostKey: key })).hostKey, key);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'join', room: 'ABCDEF', hostKey: 'nope' })).hostKey, null);
});

// --- Shared libraries ------------------------------------------------------------------

const song = (overrides = {}) => ({
  uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
  title: 'Song',
  artists: ['Artist'],
  album: 'Album',
  durationMs: 200_000,
  releaseDate: '1987-07-27',
  releaseDatePrecision: 'day',
  artThumbUrl: 'https://i.scdn.co/image/ab67616d00004851',
  artFullUrl: 'https://i.scdn.co/image/ab67616d0000b273',
  isLocal: false,
  ...overrides,
});
const shelf = (overrides = {}) => ({ id: 'liked-songs', uri: null, name: 'Liked Songs', status: 'ok', tracks: [song()], ...overrides });

test('a shared library keeps what the room needs, and nothing else', () => {
  const [result] = sanitizeLibrary([shelf({ secret: 'x', tracks: [song({ token: 'x' })] })]);
  assert.deepEqual(result, shelf());
  assert.deepEqual(sanitizeLibrary([shelf({ id: 'abc123', uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' })])[0].uri,
    'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
});

test('covers must come from Spotify, and bad fields fall back rather than fail', () => {
  const [result] = sanitizeLibrary([
    shelf({
      name: 'Mix\u0000\u0007',
      status: 'hacked',
      uri: 'javascript:alert(1)',
      tracks: [
        song({ artThumbUrl: 'https://tracker.example/pixel.png', artFullUrl: 'http://i.scdn.co/image/x', releaseDate: '<b>', durationMs: -5 }),
        song({ artThumbUrl: 'https://mosaic.scdn.co/640/ab', artFullUrl: 'https://image-cdn-ak.spotifycdn.com/image/ab' }),
        song({ uri: 'https://evil.example' }),
        song({ uri: 'spotify:local:Artist:Album:Title:180', isLocal: false }),
        'not a song',
      ],
    }),
  ]);
  assert.equal(result.name, 'Mix');
  assert.equal(result.status, 'ok');
  assert.equal(result.uri, null);
  assert.equal(result.tracks.length, 5, 'every song keeps its place');
  assert.equal(result.tracks[0].artThumbUrl, null);
  assert.equal(result.tracks[0].artFullUrl, null, 'only https');
  assert.equal(result.tracks[0].releaseDate, null);
  assert.equal(result.tracks[0].durationMs, 0);
  assert.equal(result.tracks[1].artThumbUrl, 'https://mosaic.scdn.co/640/ab');
  assert.equal(result.tracks[3].isLocal, true, 'a local file is known by its URI');
  for (const index of [2, 4]) {
    assert.equal(result.tracks[index].uri, UNAVAILABLE_URI, 'what isn\'t a Spotify song stays, unplayable');
    assert.equal(result.tracks[index].isLocal, true);
  }
  assert.equal(result.tracks[2].title, 'Song', 'with what can still be shown');
  assert.equal(result.tracks[4].title, 'Unknown title');
});

test('a local file with a long name keeps its place, so guests\' shelves match the host\'s', () => {
  // A Japanese name is percent-encoded to 9 characters a letter, so its URI can pass the length limit.
  const name = encodeURIComponent('戦場のメリークリスマス オリジナル・サウンドトラック 完全版');
  const longLocal = `spotify:local:${name}:${name}:${name}:245`;
  assert.ok(longLocal.length > 400);
  const tracks = Array.from({ length: 51 }, (_, i) => song({ uri: i === 10 ? longLocal : `spotify:track:t${i}`, title: `Song ${i}` }));
  const [shared] = sanitizeLibrary([shelf({ tracks })]);

  assert.deepEqual(shared.tracks.map((track) => track.title), tracks.map((track) => track.title));
  assert.equal(planBookshelves([shared]).length, planBookshelves([shelf({ tracks })]).length, 'the same shelves');
  assert.equal(shared.tracks[10].uri, UNAVAILABLE_URI);
  assert.equal(shared.tracks[10].isLocal, true, 'shown, but it can\'t be played');
});

test('a library that isn\'t one, or is too big, is refused', () => {
  for (const value of [null, {}, [], 'x', [shelf({ id: '../etc' })], [shelf({ tracks: 'x' })], [null]]) {
    assert.equal(sanitizeLibrary(value), null, JSON.stringify(value)?.slice(0, 40));
  }
  assert.equal(sanitizeLibrary([shelf({ tracks: Array.from({ length: 30_001 }, () => song()) })]), null);
  const longName = sanitizeLibrary([shelf({ name: 'x'.repeat(1000), tracks: [song({ artists: Array(50).fill('A') })] })])[0];
  assert.equal(longName.name.length, 300);
  assert.equal(longName.tracks[0].artists.length, 20);
});

// --- Over a real socket ---------------------------------------------------------------

const TEST_PORT = 18951;
const ORIGIN = `http://localhost:${TEST_PORT}`;
const SOCKET_URL = `ws://127.0.0.1:${TEST_PORT}${ROOM_SOCKET_PATH}`;
const config = loadConfig({ SPOTIFY_REDIRECT_URI: `http://127.0.0.1:${TEST_PORT}/auth/callback` });

let server;
before(async () => {
  server = createApp(config, fetch, { matchCache: new MatchCache({ filePath: null }) });
  await new Promise((resolve) => server.listen(TEST_PORT, '127.0.0.1', resolve));
});
after(() => server.close());

/** A socket client that queues the messages it receives, for awaiting one at a time. */
function connect(origin = ORIGIN) {
  const ws = new WebSocket(SOCKET_URL, { origin });
  const queue = [];
  const waiting = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const waiter = waiting.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  return {
    ws,
    closed,
    opened: new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    }),
    send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiting.push(resolve))),
  };
}

async function openRoom() {
  const response = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, { method: 'POST' });
  assert.equal(response.status, 201);
  return (await response.json()).code;
}

test('two players in a room see each other join, move and leave', async () => {
  const code = await openRoom();
  const sam = connect();
  await sam.opened;
  sam.send({ type: 'join', room: code, name: 'Sam', x: 1, z: 1, yaw: 0 });
  const welcome = await sam.next();
  assert.equal(welcome.type, 'welcome');
  assert.deepEqual(welcome.players, []);

  const alex = connect();
  await alex.opened;
  alex.send({ type: 'join', room: code.toLowerCase(), name: 'Alex' });
  assert.equal((await alex.next()).players[0].name, 'Sam');
  const joined = await sam.next();
  assert.equal(joined.player.name, 'Alex');

  alex.send({ type: 'move', x: 2.5, z: -1, yaw: 0.5 });
  assert.deepEqual(await sam.next(), { type: 'moved', id: joined.player.id, x: 2.5, z: -1, yaw: 0.5 });

  alex.ws.close();
  assert.deepEqual(await sam.next(), { type: 'left', id: joined.player.id });
  sam.ws.close();
  await sam.closed;
});

test('a guest playing and pausing a song for everyone reaches the host over a real socket', async () => {
  const code = await openRoom();
  const host = connect();
  await host.opened;
  host.send({ type: 'join', room: code, name: 'Host' });
  const welcome = await host.next();
  assert.equal(typeof welcome.now, 'number');

  const guest = connect();
  await guest.opened;
  guest.send({ type: 'join', room: code, name: 'Guest' });
  await guest.next();
  await host.next(); // Guest joined

  guest.send({ type: 'play', shelf: 'demo-0', slot: 1, uri: 'demo:track:0:1' });
  const heard = await host.next();
  assert.equal(heard.type, 'song');
  assert.equal(heard.action, 'play');
  assert.equal(heard.name, 'Guest');
  assert.equal(heard.song.uri, 'demo:track:0:1');
  assert.ok(Math.abs(heard.song.at - welcome.now) < 5000);
  assert.deepEqual(await guest.next(), heard);

  host.send({ type: 'pause', id: heard.song.id });
  const paused = await guest.next();
  assert.equal(paused.action, 'pause');
  assert.equal(paused.name, 'Host');
  assert.equal(paused.song.paused, true);
  await host.next();

  guest.send({ type: 'play', shelf: 'demo-0', slot: 1, uri: 'javascript:alert(1)' });
  assert.equal(await guest.closed, CLOSE_CODES.badMessage);
  host.ws.close();
  await host.closed;
});

test('sockets from other sites are refused before they connect', async () => {
  const intruder = connect('https://evil.example');
  await assert.rejects(intruder.opened, /403/);
  const missingOrigin = new WebSocket(SOCKET_URL);
  await assert.rejects(new Promise((resolve, reject) => {
    missingOrigin.on('open', resolve);
    missingOrigin.on('error', reject);
  }), /403/);
});

test('a bad first message, or a room that doesn\'t exist, ends the connection with a reason', async () => {
  const unknown = connect();
  await unknown.opened;
  unknown.send({ type: 'join', room: 'ZZZZZZ', name: 'Lost' });
  assert.equal(await unknown.closed, CLOSE_CODES.notFound);

  const rude = connect();
  await rude.opened;
  rude.send({ type: 'move', x: 0, z: 0, yaw: 0 });
  assert.equal(await rude.closed, CLOSE_CODES.badMessage);

  const garbled = connect();
  await garbled.opened;
  garbled.send('{{{');
  assert.equal(await garbled.closed, CLOSE_CODES.badMessage);
});

test('a client flooding the room is disconnected', async () => {
  const code = await openRoom();
  const flood = connect();
  await flood.opened;
  flood.send({ type: 'join', room: code, name: 'Flood' });
  await flood.next();
  for (let i = 0; i < 200; i++) flood.send({ type: 'move', x: i / 100, z: 0, yaw: 0 });
  assert.equal(await flood.closed, CLOSE_CODES.tooManyMessages);
});

const post = (body, headers = {}) =>
  fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });

test('sharing your own library needs a Spotify session', async () => {
  const response = await post({ library: [shelf()] });
  assert.equal(response.status, 401);
  assert.match((await response.json()).error, /Connect Spotify/);
});

test('a host\'s library is checked, stored and sent to guests compressed', async () => {
  const response = await post({ library: [shelf({ tracks: [song({ extra: 'dropped' })] })] }, { cookie: 'sp_refresh=rt' });
  assert.equal(response.status, 201);
  const { code, hostKey } = await response.json();
  assert.match(hostKey, /^[0-9a-f]{48}$/);

  // node:http, so the raw compressed body can be checked.
  const raw = await new Promise((resolve, reject) => {
    request(`http://127.0.0.1:${TEST_PORT}/rooms/${code.toLowerCase()}`, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
  assert.equal(raw.headers['content-encoding'], 'gzip');
  assert.equal(raw.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(gunzipSync(raw.body)), { kind: 'library', library: [shelf()] });

  const viaFetch = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms/${code}`);
  assert.deepEqual((await viaFetch.json()).library, [shelf()], 'fetch decompresses it, as browsers do');
});

test('room requests that are wrong get a reason, not a crash', async () => {
  assert.equal((await post({ library: 'nope' }, { cookie: 'sp_refresh=rt' })).status, 400);
  assert.equal((await post({ library: [shelf()] }, { cookie: 'sp_refresh=rt', origin: 'https://evil.example' })).status, 403);
  const notJson = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
  assert.equal(notJson.status, 415);
  const garbled = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(garbled.status, 400);
  const missing = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms/ZZZZZZ`);
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /closed, or the link is wrong/);
  const demo = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, { method: 'POST' });
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${TEST_PORT}/rooms/${(await demo.json()).code}`)).json(), { kind: 'demo' });
});

test('an oversized upload is refused without reading it all', async () => {
  const huge = JSON.stringify({ library: [shelf({ name: 'x'.repeat(17 * 1024 * 1024) })] });
  const response = await fetch(`http://127.0.0.1:${TEST_PORT}/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: 'sp_refresh=rt' },
    body: huge,
  }).catch((error) => error);
  // The server may answer 413 or close the connection mid-upload; either way, no room.
  if (response instanceof Response) assert.equal(response.status, 413);
});

test('the host joins with their key, and guests see who the host is', async () => {
  const { code, hostKey } = await (await post({ library: [shelf()] }, { cookie: 'sp_refresh=rt' })).json();
  const host = connect();
  await host.opened;
  host.send({ type: 'join', room: code, name: 'Host', hostKey, x: 0, z: 0, yaw: 0 });
  await host.next();
  const guest = connect();
  await guest.opened;
  guest.send({ type: 'join', room: code, name: 'Guest' });
  const welcome = await guest.next();
  assert.equal(welcome.players[0].host, true);
  assert.equal((await host.next()).player.host, undefined);
  host.ws.close();
  guest.ws.close();
  await Promise.all([host.closed, guest.closed]);
});

// --- Browser side -----------------------------------------------------------------------

test('positions are sent at most 10 times a second, and only when they change', () => {
  const throttle = new PoseThrottle();
  assert.deepEqual(throttle.next({ x: 0, z: 0, yaw: 0 }, 0), { x: 0, z: 0, yaw: 0 });
  assert.equal(throttle.next({ x: 1, z: 0, yaw: 0 }, 50), null, 'too soon');
  assert.deepEqual(throttle.next({ x: 1, z: 0, yaw: 0 }, 100), { x: 1, z: 0, yaw: 0 });
  assert.equal(throttle.next({ x: 1.01, z: 0, yaw: 0.01 }, 500), null, 'too small a change');
  assert.deepEqual(throttle.next({ x: 1, z: 0, yaw: 0.5 }, 600), { x: 1, z: 0, yaw: 0.5 }, 'turning counts');
  throttle.reset();
  assert.ok(throttle.next({ x: 1, z: 0, yaw: 0.5 }, 601), 'after a reset the pose goes out again');
});

test('other players glide to where they are reported, turning the short way round', () => {
  const shown = { x: 0, z: 0, yaw: 3 };
  const target = { x: 2, z: -2, yaw: -3 };
  assert.equal(easePose(shown, target, 1 / 60), true);
  assert.ok(shown.x > 0 && shown.x < 2);
  assert.ok(shown.yaw > 3, 'from 3 to -3 radians is a short turn through π');
  for (let i = 0; i < 300; i++) easePose(shown, target, 1 / 60);
  assert.equal(easePose(shown, target, 1 / 60), false);
  assert.deepEqual(shown, target);
});

/** A stand-in for the browser's WebSocket. */
class FakeSocket {
  static OPEN = 1;
  static instances = [];
  readyState = 0;
  sent = [];
  #listeners = {};
  constructor(url) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  addEventListener(type, callback) {
    (this.#listeners[type] ??= []).push(callback);
  }
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {}
  fire(type, event = {}) {
    if (type === 'open') this.readyState = FakeSocket.OPEN;
    for (const callback of this.#listeners[type] ?? []) callback(event);
  }
}

function testClient() {
  FakeSocket.instances = [];
  const timers = [];
  const client = new RoomClient({
    code: 'ABCDEF',
    name: 'Sam',
    getPose: () => ({ x: 1, z: 2, yaw: 0 }),
    url: 'ws://test/rooms/socket',
    WebSocketImpl: FakeSocket,
    setTimer: (callback, ms) => timers.push({ callback, ms }),
  });
  const statuses = [];
  client.on('status', (status) => statuses.push(status));
  return { client, timers, statuses, socket: () => FakeSocket.instances.at(-1) };
}

test('the room client joins with its position, and passes on what the server says', () => {
  const { client, statuses, socket } = testClient();
  const welcomes = [];
  const moves = [];
  client.on('welcome', (message) => welcomes.push(message));
  client.on('moved', (message) => moves.push(message));
  client.connect();
  client.sendPose({ x: 0, z: 0, yaw: 0 }); // not open yet: dropped, not thrown
  socket().fire('open');
  assert.deepEqual(socket().sent, [{ type: 'join', room: 'ABCDEF', name: 'Sam', x: 1, z: 2, yaw: 0 }]);

  socket().fire('message', { data: JSON.stringify({ type: 'welcome', id: 'p1', players: [] }) });
  socket().fire('message', { data: JSON.stringify({ type: 'moved', id: 'p2', x: 1, z: 1, yaw: 1 }) });
  socket().fire('message', { data: 'garbage' });
  assert.equal(welcomes.length, 1);
  assert.equal(moves[0].id, 'p2');
  assert.deepEqual(statuses, [{ state: 'connected' }]);
});

test('the room client reconnects after a dropped connection, but not after a refusal', () => {
  const { client, timers, statuses, socket } = testClient();
  client.connect();
  socket().fire('open');
  socket().fire('close', { code: 1006 });
  assert.deepEqual(statuses.at(-1), { state: 'reconnecting' });
  assert.equal(timers[0].ms, 1000);
  timers[0].callback();
  assert.equal(FakeSocket.instances.length, 2, 'a new socket was opened');

  socket().fire('close', { code: 1006 });
  assert.equal(timers[1].ms, 2000, 'waits longer each time');

  timers[1].callback();
  socket().fire('close', { code: 4404 });
  assert.equal(statuses.at(-1).state, 'closed');
  assert.match(statuses.at(-1).message, /closed, or the link is wrong/);
  assert.equal(timers.length, 2, 'no retry after the room refused');
});

test('leaving on purpose doesn\'t reconnect', () => {
  const { client, timers, statuses, socket } = testClient();
  client.connect();
  socket().fire('open');
  client.close();
  socket().fire('close', { code: 1000 });
  assert.equal(timers.length, 0);
  assert.deepEqual(statuses, []);
});

test('leaving the page closes the connection quietly, and coming back rejoins', () => {
  const { client, timers, statuses, socket } = testClient();
  let closedWith = null;
  client.connect();
  socket().fire('open');
  socket().fire('message', { data: JSON.stringify({ type: 'welcome', id: 'p1', players: [] }) });
  const first = socket();
  first.close = (code) => {
    closedWith = code;
  };

  client.suspend();
  assert.equal(closedWith, 1000, 'the server is told at once, so the others see you leave');
  first.fire('close', { code: 1000 });
  assert.equal(timers.length, 0, 'no reconnecting while the page is hidden');
  assert.deepEqual(statuses, [{ state: 'connected' }], 'and nothing to show the user');

  client.resume();
  assert.equal(FakeSocket.instances.length, 2);
  socket().fire('open');
  assert.equal(socket().sent[0].type, 'join', 'rejoins with a fresh join');
  client.resume();
  assert.equal(FakeSocket.instances.length, 2, 'resuming twice opens one socket');
});

test('opening a room reports the server\'s reason when it can\'t', async () => {
  const full = async () => new Response(JSON.stringify({ error: 'Too many rooms are open right now.' }), { status: 503 });
  await assert.rejects(createRoom(null, full), /Too many rooms/);
  let sent;
  const ok = async (url, options) => {
    sent = options;
    return new Response(JSON.stringify({ code: 'ABCDEF', hostKey: 'k' }), { status: 201 });
  };
  assert.deepEqual(await createRoom(null, ok), { code: 'ABCDEF', hostKey: 'k' });
  assert.equal(sent.body, undefined, 'the demo room sends no library');
  await createRoom([shelf()], ok);
  assert.deepEqual(JSON.parse(sent.body), { library: [shelf()] });
});

test('fetching a room passes on the server\'s reason, or says the server can\'t be reached', async () => {
  const closed = async () => new Response(JSON.stringify({ error: 'That room has closed.' }), { status: 404 });
  await assert.rejects(fetchRoom('ABCDEF', closed), /That room has closed/);
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(fetchRoom('ABCDEF', offline), /couldn't be reached/);
});

test('the host key goes out with the join, and only when there is one', () => {
  FakeSocket.instances = [];
  const client = new RoomClient({
    code: 'ABCDEF',
    name: 'Host',
    hostKey: 'k'.repeat(48),
    getPose: () => ({ x: 0, z: 0, yaw: 0 }),
    url: 'ws://test',
    WebSocketImpl: FakeSocket,
  });
  client.connect();
  FakeSocket.instances[0].fire('open');
  assert.equal(FakeSocket.instances[0].sent[0].hostKey, 'k'.repeat(48));
  const { client: guest, socket } = testClient();
  guest.connect();
  socket().fire('open');
  assert.equal('hostKey' in socket().sent[0], false);
});

// --- Listening together -----------------------------------------------------------------

test('the room client sends play, pause and resume for everyone, and passes on what it hears', () => {
  const { client, socket } = testClient();
  const songs = [];
  client.on('song', (message) => songs.push(message));
  client.connect();
  assert.equal(client.sendSong({ type: 'play', shelf: 'a', slot: 0, uri: 'spotify:track:x' }), false, 'not connected yet');
  socket().fire('open');
  assert.equal(client.sendSong({ type: 'play', shelf: 'a', slot: 0, uri: 'spotify:track:x', extra: 1 }), true);
  assert.deepEqual(socket().sent.at(-1), { type: 'play', shelf: 'a', slot: 0, uri: 'spotify:track:x' });
  client.sendSong({ type: 'pause', id: 4 });
  assert.deepEqual(socket().sent.at(-1), { type: 'pause', id: 4 });
  const heard = { type: 'song', action: 'resume', by: 'p2', name: 'Alex', song: { id: 4, uri: 'spotify:track:x', at: 123, paused: false, positionMs: 0 } };
  socket().fire('message', { data: JSON.stringify(heard) });
  assert.deepEqual(songs, [heard]);
});

test('the server clock says how long ago a song started, whatever this computer\'s clock says', () => {
  let local = 1_000;
  const clock = new ServerClock(() => local);
  clock.set(50_000); // this computer's clock is 49 s behind the server's
  local = 4_000;
  assert.equal(clock.since(50_000), 3_000);
  assert.equal(clock.since(60_000), 0, 'never negative');
  // A message read 2 s late seems to say the server is behind: the earlier, better reading is kept.
  clock.set(51_000);
  assert.equal(clock.since(50_000), 3_000);
  // A reading that shows the server further ahead is better, and replaces it.
  clock.set(53_500);
  assert.equal(clock.since(50_000), 3_500);
  assert.equal(sharedPosition({ paused: false, at: 47_000, positionMs: 0 }, clock), 6_500);
  assert.equal(sharedPosition({ paused: true, at: 47_000, positionMs: 1_234 }, clock), 1_234, 'frozen while paused');
});

test('a shared song is found on the same shelf and place, or any copy if the room differs', () => {
  const shelfA = { playlist: { id: 'a' } };
  const shelfB = { playlist: { id: 'b' } };
  const records = [
    { instanceId: 0, place: 0, shelf: shelfA, track: { uri: 'spotify:track:x' } },
    { instanceId: 1, place: 0, shelf: shelfB, track: { uri: 'spotify:track:y' } },
    { instanceId: 2, place: 1, shelf: shelfB, track: { uri: 'spotify:track:x' } },
  ];
  assert.equal(findSharedRecord(records, { shelf: 'b', slot: 1, uri: 'spotify:track:x' }).instanceId, 2, 'the exact copy');
  assert.equal(findSharedRecord(records, { shelf: 'b', slot: 9, uri: 'spotify:track:x' }).instanceId, 0, 'any copy');
  assert.equal(findSharedRecord(records, { shelf: 'b', slot: 1, uri: 'spotify:track:z' }), null);
});

test('a song repeated on two shelves of one long playlist is told apart by its place in the playlist', () => {
  // The same song first and 51st in a playlist: first on both of its shelves.
  const playlist = { id: 'long', tracks: Array.from({ length: 60 }, (_, i) => ({ uri: i % 50 === 0 ? 'spotify:track:x' : `spotify:track:${i}` })) };
  const records = planBookshelves([playlist]).flatMap((shelf, s) =>
    shelf.tracks.map((track, slot) => ({ instanceId: s * 100 + slot, slot, place: shelf.firstTrack + slot, shelf, track })),
  );
  const second = records.find((record) => record.place === 50);
  assert.equal(second.slot, 0, 'first on its own shelf');
  assert.equal(findSharedRecord(records, { shelf: 'long', slot: second.place, uri: 'spotify:track:x' }), second);
  assert.equal(findSharedRecord(records, { shelf: 'long', slot: 0, uri: 'spotify:track:x' }).instanceId, 0);
});

/** A shared song whose position is set by the test. */
function shared(overrides = {}) {
  const song = { id: 1, uri: 'u:1', paused: false, durationMs: 200_000, at: 0, ...overrides };
  song.positionMs = () => song.at;
  return song;
}
const playing = (uri, positionMs, extra = {}) => ({ uris: [uri], paused: false, positionMs, durationMs: 200_000, ...extra });

test('a shared song is moved to where everyone else is, once, when it starts playing here', () => {
  const follow = new SharedSong();
  assert.equal(follow.check(playing('u:1', 0)), null, 'nothing shared yet');

  // YouTube took 3.5 s to find and load the video: it jumps ahead to join the others.
  follow.update('play', shared({ at: 3_500 }));
  assert.equal(follow.check(playing('u:0', 50_000)), null, 'still on the last song');
  assert.equal(follow.check(playing('u:1', 0, { paused: true })), null, 'still loading');
  assert.equal(follow.check(null), null);
  assert.deepEqual(follow.check(playing('u:1', 0)), { type: 'seek', positionMs: 3_500 });
  assert.equal(follow.check(playing('u:1', 0)), null, 'only once');

  // Close enough is left alone, and so is a song that has finished.
  follow.update('play', shared({ at: DRIFT_LIMIT_MS - 100 }));
  assert.equal(follow.check(playing('u:1', 0)), null);
  follow.update('play', shared({ at: 250_000 }));
  assert.equal(follow.active, false);
  assert.equal(follow.check(playing('u:1', 0)), null);

  // Choosing another song stops following, until the room plays something new.
  follow.update('play', shared({ at: 90_000 }));
  follow.leave();
  assert.equal(follow.following, false);
  assert.equal(follow.check(playing('u:1', 0)), null);
  follow.update('play', shared({ id: 2, at: 90_000 }));
  assert.deepEqual(follow.check(playing('u:1', 300)), { type: 'seek', positionMs: 90_000 });
});

test('pausing for everyone pauses here, even if the song was still loading', () => {
  const follow = new SharedSong();
  follow.update('play', shared());
  follow.update('pause', shared({ paused: true, at: 1_000 }));
  assert.equal(follow.active, true, 'a paused song can still be resumed');
  assert.equal(follow.check(playing('u:1', 0, { paused: true })), null, 'loading: wait for it to start');
  assert.deepEqual(follow.check(playing('u:1', 200)), { type: 'pause' }, 'started: pause it straight away');
  assert.equal(follow.check(playing('u:1', 300)), null, 'paused once: playing it again yourself is your choice');

  // Pausing yourself before the room does isn't undone later.
  follow.update('play', shared({ id: 2 }));
  follow.update('pause', shared({ id: 2, paused: true }));
  follow.touched();
  assert.equal(follow.check(playing('u:1', 500)), null);
});

test('resuming for everyone resumes here, then lines up with the others', () => {
  const follow = new SharedSong();
  follow.update('play', shared());
  follow.update('pause', shared({ paused: true, at: 30_000 }));
  follow.check(playing('u:1', 30_000)); // paused here
  const resumed = shared({ at: 30_000 });
  follow.update('resume', resumed);
  assert.deepEqual(follow.check(playing('u:1', 30_000, { paused: true })), { type: 'resume' });
  resumed.at = 31_000;
  assert.equal(follow.check(playing('u:1', 30_100)), null, 'within the drift limit');

  // Resuming also brings back someone who'd wandered off to another song.
  follow.leave();
  follow.update('resume', shared({ id: 1, at: 40_000 }));
  assert.equal(follow.following, true);

  // After reconnecting, a pause that happened meanwhile is followed too.
  follow.update('sync', shared({ paused: true }));
  assert.deepEqual(follow.check(playing('u:1', 0)), { type: 'pause' });
});

// --- Setting the clock closer after joining -------------------------------------------

test('a player can ask the server its time, and only they are told', () => {
  assert.deepEqual(parseClientMessage('{"type":"time"}'), { type: 'time' });
  assert.deepEqual(parseClientMessage('{"type":"time","now":1}'), { type: 'time' }, 'extra fields are dropped');

  let now = 5000;
  const { registry } = testRegistry({ now: () => now });
  const code = registry.create().code;
  const sam = inbox();
  const alex = inbox();
  const { player } = registry.join(code, { name: 'Sam' }, sam.send);
  registry.join(code, { name: 'Alex' }, alex.send);
  const alexHeard = alex.messages.length;

  now = 9000;
  registry.time(player);
  assert.deepEqual(sam.last(), { type: 'time', now: 9000 });
  assert.equal(alex.messages.length, alexHeard, 'nobody else is told');

  registry.leave(player);
  const samHeard = sam.messages.length;
  registry.time(player);
  assert.equal(sam.messages.length, samHeard, 'not after leaving');
});

test('the server answers a time request over a real socket', async () => {
  const code = await openRoom();
  const sam = connect();
  await sam.opened;
  sam.send({ type: 'join', room: code, name: 'Sam' });
  const welcome = await sam.next();
  sam.send({ type: 'time' });
  const reply = await sam.next();
  assert.equal(reply.type, 'time');
  assert.ok(reply.now >= welcome.now && reply.now - welcome.now < 5000);
  sam.ws.close();
  await sam.closed;
});

test('the room client asks the server its time, and passes on the answer', () => {
  const { client, socket } = testClient();
  const times = [];
  client.on('time', (message) => times.push(message));
  client.connect();
  client.requestTime(); // not connected yet: nothing sent, nothing thrown
  socket().fire('open');
  client.requestTime();
  assert.deepEqual(socket().sent.at(-1), { type: 'time' });
  assert.equal(socket().sent.filter((message) => message.type === 'time').length, 1);
  socket().fire('message', { data: JSON.stringify({ type: 'time', now: 42 }) });
  assert.deepEqual(times, [{ type: 'time', now: 42 }]);
});

test('the server clock says how far a closer reading moved it', () => {
  let local = 0;
  const clock = new ServerClock(() => local);
  assert.equal(clock.set(10_000), 0, 'the first reading has nothing to correct');
  // The welcome was read 9 s late, while the room was being built: the next reading is 9 s closer.
  local = 1_000;
  assert.equal(clock.set(20_000), 9_000);
  assert.equal(clock.since(19_000), 1_000);
  local = 2_000;
  assert.equal(clock.set(20_500), 0, 'a reading read late is no closer');
});

test('a corrected clock lines the shared song up again', () => {
  const follow = new SharedSong();
  const song = shared({ at: 60_000 });
  follow.update('play', song);
  // Joined late with a clock 9 s behind: it started at 60 s and looked right.
  assert.equal(follow.check(playing('u:1', 60_000)), null);
  song.at = 70_000; // the clock was corrected: everyone is really at 70 s
  assert.equal(follow.check(playing('u:1', 61_000)), null, 'already lined up, so not checked again');
  follow.realign();
  assert.deepEqual(follow.check(playing('u:1', 61_000)), { type: 'seek', positionMs: 70_000 });
  assert.equal(follow.check(playing('u:1', 70_000)), null, 'once');

  // A song paused here, or not playing here, isn't moved.
  follow.realign();
  assert.equal(follow.check(playing('u:1', 0, { paused: true })), null);
  assert.equal(follow.check(playing('u:9', 0)), null);
});
