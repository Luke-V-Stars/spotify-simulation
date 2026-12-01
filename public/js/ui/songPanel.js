/** The song information panel opened by clicking a record. */

import { formatDuration, formatReleaseDate } from './format.js';

const byId = (id) => document.getElementById(id);

export class SongPanel {
  #root = byId('song-panel');
  #play = byId('song-play');
  #playForAll = byId('song-play-all');
  #note = byId('song-note');
  #art = byId('song-art');
  #record = null;
  /** Why songs can't play at all here, such as no Premium subscription. */
  #playbackBlockedReason = null;
  /** Whether this player is in a shared room, so songs can be played for everyone. */
  #shared = false;

  /**
   * @param {object} handlers
   * @param {(record: object) => void} handlers.onPlay
   * @param {(record: object) => void} [handlers.onPlayForAll] plays, pauses or resumes the record for everyone in a shared room
   * @param {() => void} handlers.onClose
   */
  constructor({ onPlay, onPlayForAll = () => {}, onClose }) {
    this.#play.addEventListener('click', () => onPlay(this.#record));
    this.#playForAll.addEventListener('click', () => onPlayForAll(this.#record));
    const close = () => {
      this.close();
      onClose();
    };
    byId('song-close').addEventListener('click', close);
    document.addEventListener('keydown', (event) => {
      // An open dialog, such as the name dialog, takes Escape for itself.
      if (event.key === 'Escape' && !this.#root.hidden && !document.querySelector('dialog[open]')) close();
    });
  }

  get record() {
    return this.#record;
  }

  open(record) {
    const { track } = record;
    this.#record = record;

    // All text goes through textContent: song metadata is untrusted input.
    byId('song-title').textContent = track.title;
    byId('song-artist').textContent = track.artists.join(', ') || 'Unknown artist';
    byId('song-album').textContent = track.album;
    byId('song-duration').textContent = formatDuration(track.durationMs);
    byId('song-release').textContent = formatReleaseDate(track.releaseDate, track.releaseDatePrecision);

    if (track.artFullUrl) this.#art.src = track.artFullUrl;
    else this.#art.removeAttribute('src');
    this.#art.alt = `Album artwork for ${track.album}`;

    this.#refreshPlayability();
    this.#root.hidden = false;
  }

  #refreshPlayability() {
    const isLocal = Boolean(this.#record?.track.isLocal);
    const reason = this.#playbackBlockedReason ?? (isLocal ? 'This is a local file, which Spotify can\'t stream here.' : null);
    this.#play.hidden = reason !== null;
    this.#note.textContent = reason ?? '';
    this.#note.hidden = reason === null;
    // Offered even when this player can't hear it, so they can still pick songs for the others.
    this.#playForAll.hidden = !this.#shared || isLocal;
  }

  /** Names what the "for all" button does for the open record: Play, Pause or Resume for all. */
  setForAllLabel(label) {
    this.#playForAll.textContent = label;
  }

  /** Shows Play for all while this player is in a shared room. */
  setShared(shared) {
    this.#shared = shared;
    this.#refreshPlayability();
  }

  close() {
    this.#root.hidden = true;
    this.#record = null;
  }

  /** Reflects whether the open record is the one currently playing. */
  setPlayState({ isCurrent, paused }) {
    this.#play.textContent = isCurrent && !paused ? 'Pause' : isCurrent ? 'Resume' : 'Play';
  }

  /** Replaces the play button with a lasting explanation, for every song from now on. */
  disablePlayback(reason) {
    this.#playbackBlockedReason = reason;
    this.#refreshPlayability();
  }
}
