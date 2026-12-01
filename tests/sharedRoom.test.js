/**
 * SharedRoom, the page's side of a shared room, with a fake page around it: just enough
 * of `document` and `window` for its buttons, dialog, toasts and storage. These globals
 * only exist in this file's own process, so they can't affect the other test files.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

/** A stand-in for a page element, which remembers listeners so a test can fire events. */
function fakeElement() {
  const listeners = {};
  return {
    hidden: true,
    textContent: '',
    title: '',
    value: '',
    returnValue: '',
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    showModal() {},
    select() {},
    addEventListener(type, callback, options) {
      (listeners[type] ??= []).push({ callback, once: options?.once });
    },
    fire(type) {
      const current = listeners[type] ?? [];
      listeners[type] = current.filter((listener) => !listener.once);
      for (const { callback } of current) callback({});
    },
  };
}

function fakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
  };
}

const elements = new Map();
const element = (id) => {
  if (!elements.has(id)) elements.set(id, fakeElement());
  return elements.get(id);
};
globalThis.document = { getElementById: element, body: fakeElement() };
globalThis.window = {
  addEventListener() {},
  history: { replaceState() {} },
  localStorage: fakeStorage({ 'vinyl-room:display-name': 'Sam' }),
  sessionStorage: fakeStorage(),
  location: { origin: 'http://localhost:8888', protocol: 'http:', host: 'localhost:8888', hostname: 'localhost' },
};

// Loaded once the fake page exists: the toast module looks up its element as it loads.
const { SharedRoom } = await import('../public/js/multiplayer/sharedRoom.js');
const { RoomClient } = await import('../public/js/multiplayer/roomClient.js');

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

const socket = () => FakeSocket.instances.at(-1);
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A SharedRoom rejoining a room it hosts, with music that records what the room asks of it. */
function hostedRoom() {
  FakeSocket.instances = [];
  const calls = [];
  const music = {
    setShared: (shared) => calls.push(['setShared', shared]),
    leave: () => calls.push(['leave']),
    onRequest() {},
    realign: () => calls.push(['realign']),
    song: (action, song) => calls.push(['song', action, song.id]),
  };
  const sceneManager = {
    scene: { add() {}, remove() {} },
    camera: { position: { x: 0, z: 0 }, rotation: { y: 0 } },
    onFrame() {},
    invalidate() {},
  };
  new SharedRoom({
    sceneManager,
    hosting: { code: 'ABCDEF', hostKey: 'k'.repeat(48) },
    homeUrl: '/',
    music,
    createClient: (options) => new RoomClient({ ...options, url: 'ws://test/rooms/socket', WebSocketImpl: FakeSocket }),
  });
  return { calls };
}

const sharedSong = (overrides = {}) => ({
  id: 1, shelf: 'liked-songs', slot: 0, uri: 'spotify:track:a', by: 'p2', name: 'Alex', at: 1000, paused: false, positionMs: 0, ...overrides,
});

/** Opens the latest socket and welcomes this player, with the room's song if there is one. */
function welcome(song) {
  socket().fire('open');
  socket().fire('message', { data: JSON.stringify({ type: 'welcome', id: 'p1', room: 'ABCDEF', now: 5000, players: [], ...(song ? { song } : {}) }) });
}

test('a dropped connection keeps following the shared song, and catches up on reconnecting', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls } = hostedRoom();
  welcome(sharedSong());
  assert.deepEqual(calls, [['setShared', true], ['song', 'play', 1]], 'joins the song already playing');

  calls.length = 0;
  socket().fire('close', { code: 1006 });
  assert.deepEqual(calls, [['setShared', false]], 'the "for all" buttons go, but following the song doesn\'t stop');

  t.mock.timers.tick(1000);
  welcome(sharedSong());
  assert.deepEqual(calls, [['setShared', false], ['setShared', true]], 'the same song, unchanged: nothing to do');

  // Paused by someone else while this player was away: caught up quietly.
  calls.length = 0;
  socket().fire('close', { code: 1006 });
  t.mock.timers.tick(1000);
  welcome(sharedSong({ paused: true, positionMs: 3000 }));
  assert.deepEqual(calls, [['setShared', false], ['setShared', true], ['song', 'sync', 1]]);
});

test('leaving a room for good stops following its song, and a new room\'s songs aren\'t taken for it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls } = hostedRoom();
  welcome(sharedSong());

  calls.length = 0;
  socket().fire('close', { code: 4404 }); // the room closed
  assert.deepEqual(calls, [['setShared', false], ['leave']]);

  // Open a new room. Its first song is numbered 1 too, and must be joined as a new song.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 'GHJKMN', hostKey: 'k'.repeat(48) }), { status: 201 });
  try {
    element('room-button').fire('click');
    element('name-dialog').returnValue = 'ok';
    element('name-dialog').fire('close');
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
  calls.length = 0;
  welcome(sharedSong({ at: 90_000, by: 'p7', name: 'Kim' }));
  assert.deepEqual(calls, [['setShared', true], ['song', 'play', 1]]);
});
