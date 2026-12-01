/**
 * Playing, pausing and resuming a song for everyone in a shared room. Anyone in the room
 * can do it. The server keeps the shared song's timeline and sends each change to every
 * player, and each player's browser follows it with its own player: Spotify, or YouTube
 * on the TV.
 *
 * Players start a little apart: YouTube has to find and load the video, and someone
 * joining late arrives partway through. So once the song is playing here, it's moved
 * to where everyone else is, if it's more than DRIFT_LIMIT_MS away.
 */

export const DRIFT_LIMIT_MS = 2000;

/**
 * How long after joining a player asks the server's time again, to set their clock
 * closer. The welcome often reaches a page late, while it's still building the room.
 */
export const CLOCK_CHECKS_MS = [1000, 3000, 7000, 15000, 30000, 60000];

/**
 * The server's clock, from the times it sends. A message read late, such as while the
 * page is busy building the room, makes the server seem behind by however late it was,
 * and never ahead. So the most-ahead reading so far is the closest, and it's kept.
 */
export class ServerClock {
  #offsetMs = -Infinity;
  #now;

  /** @param {() => number} [now] this browser's clock */
  constructor(now = () => Date.now()) {
    this.#now = now;
  }

  /**
   * Takes in a server time just received.
   * @returns {number} how far ahead the clock moved, in ms: 0 for the first reading, or one that's no closer
   */
  set(serverNowMs) {
    const previous = this.#offsetMs;
    this.#offsetMs = Math.max(previous, serverNowMs - this.#now());
    return Number.isFinite(previous) ? this.#offsetMs - previous : 0;
  }

  /** How long ago something happened, given its server time. */
  since(serverMs) {
    const offset = Number.isFinite(this.#offsetMs) ? this.#offsetMs : 0;
    return Math.max(0, this.#now() + offset - serverMs);
  }
}

/**
 * How far into the shared song everyone is now: frozen while paused, and otherwise the
 * time since it (in effect) started.
 * @param {{paused: boolean, positionMs: number, at: number}} song
 */
export const sharedPosition = (song, clock) => (song.paused ? song.positionMs : clock.since(song.at));

/**
 * The record a shared song refers to: the one in the same playlist and in the same place,
 * or any copy of the song if the room somehow differs.
 *
 * `slot` is the record's place in its whole playlist (`record.place`), not on its shelf: a
 * long playlist fills several shelves, and each shelf's places start again from 0.
 * @param {Array<{track: {uri: string}, shelf: {playlist: {id: string}}, place: number}>} records
 * @param {{shelf: string, slot: number, uri: string}} song
 */
export function findSharedRecord(records, { shelf, slot, uri }) {
  return (
    records.find((record) => record.place === slot && record.shelf.playlist.id === shelf && record.track.uri === uri) ??
    records.find((record) => record.track.uri === uri) ??
    null
  );
}

/**
 * Keeps this player's own player in step with the shared song. Each change the room
 * sends goes to update(); each playback state goes to check(), which says what to do
 * to follow the room: pause, resume, seek, or nothing.
 *
 * This player's own controls win. Pausing or playing by themselves isn't undone, and
 * picking another song stops following the room until the next shared play or resume.
 */
export class SharedSong {
  /** @type {{id: number, uri: string, paused: boolean, durationMs: number, positionMs: () => number}|null} */
  #song = null;
  #following = false;
  /** A pause or resume the room asked for that hasn't been done here yet. */
  #pending = null;
  /** Whether the song has been lined up with everyone since it last started or resumed. */
  #lined = false;

  get current() {
    return this.#song;
  }

  /** Whether there's a shared song that can still be paused or resumed, rather than one that's finished. */
  get active() {
    const song = this.#song;
    return Boolean(song) && (song.paused || song.positionMs() < song.durationMs);
  }

  /** Whether this player is listening along with the room. */
  get following() {
    return this.#following;
  }

  /**
   * @param {'play'|'pause'|'resume'|'sync'} action what the room did. 'sync' is a quiet
   *   catch-up after reconnecting, which follows the new state without forcing it.
   * @param {{id: number, uri: string, paused: boolean, durationMs: number, positionMs: () => number}} song
   */
  update(action, song) {
    this.#song = song;
    this.#lined = false;
    if (action === 'play' || action === 'resume') this.#following = true;
    this.#pending = action === 'pause' || action === 'resume' ? action : null;
    if (action === 'sync') this.#pending = song.paused ? 'pause' : 'resume';
  }

  /** This player chose another song: stop following until the room plays or resumes again. */
  leave() {
    this.#following = false;
    this.#pending = null;
  }

  /** This player paused or played by themselves: keep following, but don't undo it. */
  touched() {
    this.#pending = null;
  }

  /** The room's clock was corrected: line the song up with everyone again on the next check. */
  realign() {
    this.#lined = false;
  }

  /**
   * @param {{uris: string[], paused: boolean, positionMs: number}|null} state this player's playback
   * @returns {{type: 'pause'} | {type: 'resume'} | {type: 'seek', positionMs: number} | null}
   */
  check(state) {
    const song = this.#song;
    // Still on another song, or still finding this one: wait.
    if (!song || !this.#following || !state || !state.uris.includes(song.uri)) return null;
    if (this.#pending === 'pause') {
      // Waits while it's loading, so a song paused before it started here doesn't then start.
      if (state.paused) return null;
      this.#pending = null;
      return { type: 'pause' };
    }
    if (this.#pending === 'resume') {
      this.#pending = null;
      if (state.paused && !song.paused) return { type: 'resume' };
    }
    if (song.paused || state.paused || this.#lined) return null;
    this.#lined = true;
    const expected = song.positionMs();
    if (expected >= song.durationMs) return null;
    return Math.abs(expected - state.positionMs) > DRIFT_LIMIT_MS ? { type: 'seek', positionMs: Math.round(expected) } : null;
  }
}
