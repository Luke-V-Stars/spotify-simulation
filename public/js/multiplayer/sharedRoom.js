/**
 * Shared rooms in the page: opening one or joining from an invite link, showing the
 * other players, and sending this player's position as they walk.
 *
 * A room shows its host's shelves, or the demo room, whose library is generated from a
 * fixed seed so everyone sees the same shelves in the same places. Guests are sent the
 * host's library by the server and build the same room from it (see main.js).
 *
 * Anyone in the room can play, pause and resume a song for everyone (see
 * listenTogether.js). The room passes those changes to `music`, which openRoom in
 * main.js provides.
 */

import { askForName, RoomButton, savedName } from '../ui/roomControls.js';
import { showToast } from '../ui/toast.js';
import { Avatars } from './avatars.js';
import { CLOCK_CHECKS_MS, ServerClock, sharedPosition } from './listenTogether.js';
import { PoseThrottle } from './presence.js';
import { createRoom, RoomClient } from './roomClient.js';

const ROOM_PARAM = 'room';
const CODE_PATTERN = /^[A-Z0-9]{6}$/;
const HOSTING_KEY = 'vinyl-room:hosting';
/** A clock correction smaller than this isn't worth lining the song up again for. */
const CLOCK_CORRECTION_MS = 250;

/** The room code in an invite link, if there's a well-formed one. */
export function roomCodeFrom(params) {
  const code = params.get(ROOM_PARAM)?.trim().toUpperCase();
  return code && CODE_PATTERN.test(code) ? code : null;
}

/**
 * The room this tab is hosting, if it's `code`. Kept per tab, so a reload rejoins as host
 * while a second tab, or anyone the link is sent to, joins as a guest.
 * @returns {{code: string, hostKey: string, kind: 'demo'|'library'}|null}
 */
export function hostedRoom(code) {
  try {
    const hosting = JSON.parse(window.sessionStorage.getItem(HOSTING_KEY) ?? 'null');
    return hosting?.code === code ? hosting : null;
  } catch {
    return null;
  }
}

function rememberHosting(hosting) {
  try {
    window.sessionStorage.setItem(HOSTING_KEY, JSON.stringify(hosting));
  } catch {
    // Without storage, a reload rejoins as a guest. Everything else still works.
  }
}

function forgetHosting() {
  try {
    window.sessionStorage.removeItem(HOSTING_KEY);
  } catch {
    // Nothing was stored.
  }
}

/**
 * What the room needs from the record player.
 * @typedef {object} RoomMusic
 * @property {(shared: boolean) => void} setShared whether the "for all" buttons can be offered. False
 *   while reconnecting too, which keeps following the shared song.
 * @property {() => void} leave this player left the room for good, so stop following its song
 * @property {(callback: (request: {type: 'play', shelf: string, slot: number, uri: string} | {type: 'pause'|'resume', id: number}) => void) => void} onRequest
 *   gives music the way to ask the room to play, pause or resume for everyone
 * @property {(action: 'play'|'pause'|'resume'|'sync', song: object, details: SongDetails) => void} song
 *   the shared song changed. 'sync' is a quiet catch-up after reconnecting.
 * @property {() => void} realign the room's clock was corrected, so the shared song should be lined up again
 *
 * @typedef {object} SongDetails
 * @property {string|null} by who did it, or null for this player
 * @property {boolean} late whether this player is joining a song already going
 * @property {() => number} positionMs how far into the song everyone is, right now
 */

/** For a room without music, such as in tests. */
const NO_MUSIC = { setShared() {}, leave() {}, onRequest() {}, song() {}, realign() {} };

/**
 * Where invite links point, and whether they only work on this computer.
 * @typedef {() => Promise<{origin: string, localOnly: boolean}>} InviteOrigin
 */

/** @type {InviteOrigin} */
const THIS_PAGE = async () => ({ origin: window.location.origin, localOnly: false });

export class SharedRoom {
  #sceneManager;
  #avatars;
  #button;
  #library;
  #homeUrl;
  #throttle = new PoseThrottle();
  /** @type {RoomClient|null} */
  #client = null;
  /** Other players' names, for saying who left. */
  #names = new Map();
  #busy = false;
  #music;
  #inviteOrigin;
  #createClient;
  #clock = new ServerClock();
  /** Timers for asking the server its time again after joining. */
  #clockChecks = [];
  /** This player's id in the room, to tell their own songs from others'. */
  #playerId = null;
  /** The shared song as last heard, so a reconnect doesn't start it over. */
  #song = null;

  /**
   * @param {object} options
   * @param {import('../scene/sceneManager.js').SceneManager} options.sceneManager
   * @param {string|null} [options.joinCode] from an invite link, to join as a guest
   * @param {{code: string, hostKey: string}|null} [options.hosting] a room this tab opened, to rejoin as host
   * @param {Array<object>|null} [options.library] the shelves to share when opening a room, or null for the demo room
   * @param {string} options.homeUrl where the address bar goes on leaving a room
   * @param {RoomMusic} [options.music]
   * @param {InviteOrigin} [options.inviteOrigin] where invite links point, such as the public address while sharing
   * @param {(options: object) => RoomClient} [options.createClient] injectable so tests need no real socket
   */
  constructor({
    sceneManager,
    joinCode = null,
    hosting = null,
    library = null,
    homeUrl,
    music = NO_MUSIC,
    inviteOrigin = THIS_PAGE,
    createClient = (options) => new RoomClient(options),
  }) {
    this.#sceneManager = sceneManager;
    this.#library = library;
    this.#homeUrl = homeUrl;
    this.#music = music;
    this.#inviteOrigin = inviteOrigin;
    this.#createClient = createClient;
    music.onRequest((request) => {
      if (!this.#client?.sendSong(request)) showToast('You\'re not connected to the room right now, so nobody else would hear it.');
    });
    this.#avatars = new Avatars(sceneManager.scene);
    this.#button = new RoomButton({ onClick: () => this.#handleButton() });
    sceneManager.onFrame((delta) => this.#frame(delta));
    // Leaving the page closes the connection, and coming Back to it rejoins.
    window.addEventListener('pagehide', () => this.#client?.suspend());
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) this.#client?.resume();
    });
    if (hosting) this.#rejoinAsHost(hosting);
    else if (joinCode) this.#joinFromLink(joinCode);
  }

  async #rejoinAsHost({ code, hostKey }) {
    const name =
      savedName() ||
      (await askForName({
        title: 'Back in your room',
        text: `You opened room ${code}. Choose the name the others will see.`,
        confirmLabel: 'Rejoin',
      }));
    if (name) this.#join(code, name, hostKey);
    else this.#setLink(null);
  }

  async #joinFromLink(code) {
    const name = await askForName({
      title: 'Join the room',
      text: `You've been invited to room ${code}. Choose the name the others will see.`,
      confirmLabel: 'Join',
    });
    if (name) this.#join(code, name);
    else this.#setLink(null);
  }

  async #handleButton() {
    if (this.#client) {
      this.#copyInvite(this.#client.code);
      return;
    }
    if (this.#busy) return;
    const sharing = this.#library
      ? 'Anyone with the link can walk around your room: your playlists, Liked Songs, top songs and suggestions. They can\'t see your Spotify account.'
      : 'Anyone with the link can join and walk around with you.';
    const name = await askForName({
      title: 'Invite friends',
      text: `This opens a shared room and copies a link to it. ${sharing} Choose the name the others will see.`,
      confirmLabel: 'Open room',
    });
    if (!name) return;

    this.#busy = true;
    this.#button.showBusy('Opening room…');
    try {
      const { code, hostKey } = await createRoom(this.#library);
      rememberHosting({ code, hostKey, kind: this.#library ? 'library' : 'demo' });
      this.#join(code, name, hostKey);
      this.#copyInvite(code);
    } catch (error) {
      this.#button.showIdle();
      showToast(error.message);
    } finally {
      this.#busy = false;
    }
  }

  #join(code, name, hostKey = null) {
    const client = this.#createClient({ code, name, hostKey, getPose: () => this.#pose() });
    this.#client = client;
    this.#setLink(code);
    this.#button.showBusy('Joining…');

    client.on('welcome', ({ id, now, players, song }) => {
      this.#playerId = id;
      if (typeof now === 'number') this.#clock.set(now);
      this.#checkClock(client);
      this.#music.setShared(true);
      if (song) this.#catchUpWith(song);
      this.#names = new Map(players.map((player) => [player.id, player.name]));
      this.#avatars.reset(players);
      this.#throttle.reset();
      this.#refresh();
    });
    client.on('joined', (player) => {
      this.#names.set(player.id, player.name);
      this.#avatars.add(player);
      showToast(`${player.name} joined the room.`);
      this.#refresh();
    });
    client.on('moved', ({ id, x, z, yaw }) => {
      this.#avatars.move(id, { x, z, yaw });
      this.#sceneManager.invalidate();
    });
    client.on('left', ({ id }) => {
      const name = this.#names.get(id);
      this.#names.delete(id);
      this.#avatars.remove(id);
      if (name) showToast(`${name} left the room.`);
      this.#refresh();
    });
    client.on('time', ({ now }) => {
      if (typeof now !== 'number') return;
      // Moved by more than a moment: the song may have started in the wrong place.
      if (this.#clock.set(now) > CLOCK_CORRECTION_MS && this.#song) this.#music.realign();
    });
    client.on('song', ({ action, by, name, now, song }) => {
      if (typeof now === 'number') this.#clock.set(now);
      this.#follow(action, song, { by: by === this.#playerId ? null : name, late: false });
    });
    client.on('status', ({ state, message }) => {
      if (state === 'reconnecting') {
        // Still following the shared song: the welcome on reconnecting catches up with it.
        this.#music.setShared(false);
        this.#button.showBusy('Reconnecting…');
        showToast('Lost the connection to the room. Reconnecting…');
      } else if (state === 'closed') {
        if (hostKey) forgetHosting();
        this.#leave();
        showToast(message, 9000);
      }
    });
    client.connect();
  }

  /**
   * The shared song as it is on joining. A new one is joined partway through. The same
   * one, after reconnecting, is only brought up to date if it was paused or resumed meanwhile.
   */
  #catchUpWith(song) {
    const previous = this.#song;
    if (previous?.id !== song.id) {
      this.#follow('play', song, { by: song.by === this.#playerId ? null : song.name, late: true });
    } else if (previous.paused !== song.paused || previous.at !== song.at) {
      this.#follow('sync', song, { by: null, late: true });
    }
  }

  #follow(action, song, { by, late }) {
    this.#song = song;
    this.#music.song(action, song, { by, late, positionMs: () => sharedPosition(song, this.#clock) });
  }

  /** Asks the server its time a few more times, to set this player's clock closer than the welcome did. */
  #checkClock(client) {
    this.#stopClockChecks();
    this.#clockChecks = CLOCK_CHECKS_MS.map((ms) => setTimeout(() => client.requestTime(), ms));
  }

  #stopClockChecks() {
    this.#clockChecks.forEach(clearTimeout);
    this.#clockChecks = [];
  }

  #leave() {
    this.#stopClockChecks();
    this.#client?.close();
    this.#client = null;
    this.#music.setShared(false);
    this.#music.leave();
    // Another room numbers its songs from 1 too, so this one's mustn't be taken for its.
    this.#song = null;
    this.#playerId = null;
    this.#names.clear();
    this.#avatars.reset([]);
    this.#button.showIdle();
    this.#setLink(null);
    this.#sceneManager.invalidate();
  }

  #refresh() {
    if (this.#client) this.#button.showRoom(this.#client.code, this.#avatars.count + 1);
    this.#sceneManager.invalidate();
  }

  #pose() {
    const { camera } = this.#sceneManager;
    return { x: camera.position.x, z: camera.position.z, yaw: camera.rotation.y };
  }

  #frame(delta) {
    if (this.#client) {
      const pose = this.#throttle.next(this.#pose(), performance.now());
      if (pose) this.#client.sendPose(pose);
    }
    return this.#avatars.update(delta);
  }

  async #copyInvite(code) {
    const { origin, localOnly } = await this.#inviteOrigin().catch(() => THIS_PAGE());
    const link = `${origin}/?${ROOM_PARAM}=${code}`;
    // A localhost link means nothing on anyone else's computer, so say how to fix that.
    const note = localOnly ? '. It only works on this computer. To invite friends elsewhere, run npm run share.' : '';
    try {
      await navigator.clipboard.writeText(link);
      showToast(`Invite link copied: ${link}${note}`, localOnly ? 12000 : undefined);
    } catch {
      showToast(`Share this invite link: ${link}${note}`, 15000);
    }
  }

  /** Keeps the address bar's link to this room, so a reload rejoins it. */
  #setLink(code) {
    window.history.replaceState(null, '', code ? `/?${ROOM_PARAM}=${code}` : this.#homeUrl);
  }
}
