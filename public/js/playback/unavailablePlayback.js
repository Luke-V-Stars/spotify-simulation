/**
 * A player for when nothing can play, such as a guest in someone's room on a server
 * without YouTube set up. It has the same interface as SpotifyPlayback, and explains
 * once, at the start, why songs can't be played. The room is still there to walk around.
 */

export class UnavailablePlayback {
  #message;
  #errorListeners = [];

  /** @param {string} message why nothing can play */
  constructor(message) {
    this.#message = message;
  }

  onState() {}

  onError(callback) {
    this.#errorListeners.push(callback);
  }

  async start() {
    for (const listener of this.#errorListeners) listener(this.#message, { fatal: true });
  }

  async playTrack() {
    throw new Error(this.#message);
  }

  async toggle() {}

  next() {
    return undefined;
  }

  previous() {
    return undefined;
  }

  seek() {
    return undefined;
  }

  setVolume() {}
}
