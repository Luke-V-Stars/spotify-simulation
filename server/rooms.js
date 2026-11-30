/**
 * Shared rooms: who is in each one and where they stand.
 *
 * This knows nothing about the network. Each player comes with a `send` function, and
 * multiplayer.js connects that to a WebSocket. Everything a client sends is checked
 * here, because anyone can open a socket and send anything.
 */

import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** No 0/O or 1/I/L, so a code read aloud or copied by hand can't be mistyped. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
export const ROOM_CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

const MAX_NAME_LENGTH = 24;
const DEFAULT_NAME = 'Guest';
/** Rooms are at most 25 m across, so anything much further out is nonsense. */
const MAX_COORDINATE = 100;
/** Room for a play message naming a long local-file URI. The socket itself caps messages at 1 KB. */
const MAX_MESSAGE_LENGTH = 768;
const HOST_KEY_PATTERN = /^[0-9a-f]{48}$/;
/** Shelf ids and song URIs as shared libraries (sharedLibrary.js) and the demo room have them. */
const SHELF_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SONG_URI = /^(?:spotify:track:[A-Za-z0-9]{1,64}|spotify:local:\S{1,400}|demo:track:\d{1,4}:\d{1,5})$/;
const MAX_SLOT = 30_000;
/** How soon one player can play, pause or resume for everyone again, so a room can't be spammed. */
export const PLAY_COOLDOWN_MS = 1000;
const MAX_SONG_ID = 2 ** 31;

/** Avatar colours, handed out in order so everyone in a room looks different. */
export const PLAYER_COLORS = [
  '#e8bd78', '#7cc4e8', '#e87c9a', '#8fd18a', '#c79bf0', '#f0a35e',
  '#5ed1c1', '#f07c6c', '#a8b4f5', '#d9d36a', '#f5a8d8', '#9ccfa8',
];

/** A random room code from a cryptographic source, so codes can't be guessed. */
export function randomRoomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** A display name made safe to show: no control characters, trimmed, and not too long. */
export function cleanName(value) {
  if (typeof value !== 'string') return DEFAULT_NAME;
  // Control and formatting characters (including bidi overrides) could disguise a name.
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('') || DEFAULT_NAME;
}

const round = (value) => Math.round(value * 100) / 100;

/** Compares host keys without leaking, through timing, how much of a guess was right. */
function sameKey(a, b) {
  return typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** A position and facing, or null if any part is missing or out of range. */
function readPose({ x, z, yaw }) {
  const valid = [x, z, yaw].every((value) => typeof value === 'number' && Number.isFinite(value));
  if (!valid || Math.abs(x) > MAX_COORDINATE || Math.abs(z) > MAX_COORDINATE) return null;
  // Facing is kept between -π and π, however many turns the client has made.
  return { x: round(x), z: round(z), yaw: round(Math.atan2(Math.sin(yaw), Math.cos(yaw))) };
}

/**
 * Reads one message from a client, or returns null if it isn't one this server accepts.
 * @returns {{type: 'join', room: string, name: string, pose: object|null, hostKey: string|null} | {type: 'move', pose: object} | {type: 'play', song: {shelf: string, slot: number, uri: string}} | {type: 'pause'|'resume', id: number} | null}
 */
export function parseClientMessage(text) {
  if (typeof text !== 'string' || text.length > MAX_MESSAGE_LENGTH) return null;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof message !== 'object' || message === null) return null;

  if (message.type === 'join') {
    const room = typeof message.room === 'string' ? message.room.toUpperCase() : '';
    if (!ROOM_CODE_PATTERN.test(room)) return null;
    const hostKey = typeof message.hostKey === 'string' && HOST_KEY_PATTERN.test(message.hostKey) ? message.hostKey : null;
    return { type: 'join', room, name: cleanName(message.name), pose: readPose(message), hostKey };
  }
  if (message.type === 'move') {
    const pose = readPose(message);
    return pose ? { type: 'move', pose } : null;
  }
  if (message.type === 'play') {
    // A record in the room: its shelf, its place on the shelf, and the song, to check it's the same one.
    const { shelf, slot, uri } = message;
    const valid =
      typeof shelf === 'string' && SHELF_ID.test(shelf) &&
      Number.isInteger(slot) && slot >= 0 && slot < MAX_SLOT &&
      typeof uri === 'string' && SONG_URI.test(uri);
    return valid ? { type: 'play', song: { shelf, slot, uri } } : null;
  }
  if (message.type === 'pause' || message.type === 'resume') {
    // Names the shared song it's meant for, so a click on a song that's since changed does nothing.
    const { id } = message;
    return Number.isInteger(id) && id > 0 && id < MAX_SONG_ID ? { type: message.type, id } : null;
  }
  if (message.type === 'time') return { type: 'time' };
  return null;
}

/** What other players are told about someone. Never includes their connection. */
const describe = ({ id, name, color, host, pose }) => ({ id, name, color, ...(host ? { host: true } : {}), ...(pose ?? {}) });

export class RoomRegistry {
  /** @type {Map<string, {code: string, hostKey: string, library: Buffer|null, players: Map<string, object>, song: object|null, songCount: number, expiry: any}>} */
  #rooms = new Map();
  #nextPlayer = 1;
  #libraryBytes = 0;
  #options;

  /**
   * @param {object} [options]
   * @param {number} [options.maxRooms]
   * @param {number} [options.maxPlayersPerRoom]
   * @param {number} [options.emptyRoomTtlMs] how long an empty room waits for someone, such as its host reloading
   * @param {number} [options.maxLibraryBytes] memory all shared libraries may take together
   * @param {() => string} [options.randomCode]
   * @param {typeof setTimeout} [options.setTimer]
   * @param {typeof clearTimeout} [options.clearTimer]
   * @param {() => number} [options.now] the server's clock, which players set theirs by
   */
  constructor(options = {}) {
    this.#options = {
      maxRooms: 200,
      maxPlayersPerRoom: PLAYER_COLORS.length,
      emptyRoomTtlMs: 10 * 60 * 1000,
      maxLibraryBytes: 100 * 1024 * 1024,
      randomCode: randomRoomCode,
      setTimer: setTimeout,
      clearTimer: clearTimeout,
      now: Date.now,
      ...options,
    };
  }

  get roomCount() {
    return this.#rooms.size;
  }

  /**
   * Opens a new, empty room: the demo room, or a host's own library.
   * @param {{library?: Buffer|null}} [options] the library, already checked and compressed
   * @returns {{code: string, hostKey: string}|null} null if the server has no room for it
   */
  create({ library = null } = {}) {
    if (this.#rooms.size >= this.#options.maxRooms) return null;
    const bytes = library?.length ?? 0;
    if (this.#libraryBytes + bytes > this.#options.maxLibraryBytes) return null;
    let code;
    do code = this.#options.randomCode();
    while (this.#rooms.has(code));
    // Whoever holds this key is the room's host. Only the room's creator is given it.
    const hostKey = randomBytes(24).toString('hex');
    const room = { code, hostKey, library, players: new Map(), song: null, songCount: 0, expiry: null };
    this.#rooms.set(code, room);
    this.#libraryBytes += bytes;
    this.#closeWhenEmpty(room);
    return { code, hostKey };
  }

  /** What a room shows, for guests about to join it, or null if there's no such room. */
  get(code) {
    const room = this.#rooms.get(code);
    return room ? { kind: room.library ? 'library' : 'demo', library: room.library } : null;
  }

  /**
   * Adds a player to a room, telling them who's there and telling everyone else about them.
   * @param {(message: object) => void} send delivers a message to this player
   * @returns {{ok: true, player: object} | {ok: false, reason: 'not_found'|'full'}}
   */
  join(code, { name, pose = null, hostKey = null }, send) {
    const room = this.#rooms.get(code);
    if (!room) return { ok: false, reason: 'not_found' };
    if (room.players.size >= this.#options.maxPlayersPerRoom) return { ok: false, reason: 'full' };

    const usedColors = new Set([...room.players.values()].map((player) => player.color));
    const player = {
      id: `p${this.#nextPlayer++}`,
      name: cleanName(name),
      color: PLAYER_COLORS.find((color) => !usedColors.has(color)) ?? PLAYER_COLORS[0],
      host: sameKey(hostKey, room.hostKey),
      pose,
      room,
      send,
      lastSongAt: -Infinity,
    };
    this.#options.clearTimer(room.expiry);
    room.expiry = null;

    // `now` sets the player's clock by the server's. The song shared with everyone, if
    // there is one, lets them join in partway through.
    send({
      type: 'welcome',
      id: player.id,
      room: code,
      now: this.#options.now(),
      players: [...room.players.values()].map(describe),
      ...(room.song ? { song: room.song } : {}),
    });
    this.#broadcast(room, { type: 'joined', player: describe(player) });
    room.players.set(player.id, player);
    return { ok: true, player };
  }

  move(player, pose) {
    if (!player.room.players.has(player.id)) return;
    player.pose = pose;
    this.#broadcast(player.room, { type: 'moved', id: player.id, ...pose }, player);
  }

  /**
   * Starts a song for everyone in the room, the one who chose it included, so every
   * player starts it the same way. The server can't read the library, so each player
   * checks the song is in their room.
   *
   * The shared song is a timeline: while playing, it's `now - at` into the song, by the
   * server's clock. Pausing freezes it at `positionMs`, and resuming moves `at` so it
   * carries on from there.
   */
  play(player, { shelf, slot, uri }) {
    if (!this.#mayChangeSong(player)) return;
    const { room } = player;
    room.songCount++;
    room.song = { id: room.songCount, shelf, slot, uri, by: player.id, name: player.name, at: this.#options.now(), paused: false, positionMs: 0 };
    this.#announceSong(player, 'play');
  }

  /** Pauses the shared song for everyone. `id` must be the song playing now. */
  pause(player, id) {
    const song = player.room.song;
    if (!song || song.id !== id || song.paused || !this.#mayChangeSong(player)) return;
    song.positionMs = this.#options.now() - song.at;
    song.paused = true;
    this.#announceSong(player, 'pause');
  }

  /** Resumes the shared song for everyone, from where it was paused. */
  resume(player, id) {
    const song = player.room.song;
    if (!song || song.id !== id || !song.paused || !this.#mayChangeSong(player)) return;
    song.at = this.#options.now() - song.positionMs;
    song.paused = false;
    this.#announceSong(player, 'resume');
  }

  /**
   * Tells one player the server's time. The welcome's time can reach a page late, such
   * as while it's still building the room, so players ask again to set their clocks closer.
   */
  time(player) {
    if (!player.room.players.has(player.id)) return;
    player.send({ type: 'time', now: this.#options.now() });
  }

  /** Whether a player in the room may change the shared song now, which also starts their cooldown. */
  #mayChangeSong(player) {
    if (!player.room.players.has(player.id)) return false;
    const now = this.#options.now();
    if (now - player.lastSongAt < PLAY_COOLDOWN_MS) return false;
    player.lastSongAt = now;
    return true;
  }

  /** Tells everyone, the player who did it included, what happened to the shared song and its state now. */
  #announceSong(player, action) {
    // `now` lets players keep their clocks set by the server's (see ServerClock).
    this.#broadcast(player.room, { type: 'song', action, by: player.id, name: player.name, now: this.#options.now(), song: { ...player.room.song } });
  }

  leave(player) {
    const { room } = player;
    if (!room.players.delete(player.id)) return;
    this.#broadcast(room, { type: 'left', id: player.id });
    if (room.players.size === 0) this.#closeWhenEmpty(room);
  }

  #closeWhenEmpty(room) {
    room.expiry = this.#options.setTimer(() => {
      if (room.players.size > 0 || this.#rooms.get(room.code) !== room) return;
      this.#rooms.delete(room.code);
      this.#libraryBytes -= room.library?.length ?? 0;
    }, this.#options.emptyRoomTtlMs);
    room.expiry?.unref?.(); // never keeps the process alive on its own
  }

  #broadcast(room, message, except = null) {
    for (const player of room.players.values()) {
      if (player !== except) player.send(message);
    }
  }
}
