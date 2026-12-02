/**
 * Plays songs from YouTube in the on-screen TV, for anyone Spotify can't play for.
 * It has the same interface as SpotifyPlayback (see playbackService.js), plus stop().
 *
 * Only the sound and picture come from YouTube. The title, artist and artwork shown are
 * the Spotify song's, so the room behaves the same whichever service is playing.
 */

import { createYouTubePlayer } from './youtubeApi.js';
import { findVideos as findVideosOnServer } from './videoMatcher.js';

/** YT.PlayerState values. */
const ENDED = 0;
const PLAYING = 1;
const BUFFERING = 3;

/**
 * Player errors meaning this video can't play here, so the next match is worth trying:
 * 2 bad video ID, 5 the browser's video player failed, 100 removed or private,
 * 101 and 150 the owner doesn't allow it to play on other sites.
 */
const SKIPPABLE_ERRORS = new Set([2, 5, 100, 101, 150]);

/** Stops a run of unplayable songs from skipping through a whole playlist. */
const MAX_SKIPPED_IN_A_ROW = 3;

export class YouTubePlayback {
  #tv;
  #findVideos;
  #createPlayer;
  #player = null;
  #playerReady = null;
  #stateListeners = [];
  #errorListeners = [];

  #queue = [];
  #index = -1;
  #playlist = null;
  #track = null;
  /** Whether the current song was reached by playing on, rather than being chosen. */
  #automatic = false;
  #videos = [];
  #videoIndex = 0;
  #playerState = -1;
  /** Whether the current video has started, so the player's time and duration are its own. */
  #started = false;
  /**
   * Where to go once the video starts, for a seek asked for while it was still loading.
   * YouTube reports buffering before playing, and a player joining a shared song partway
   * through is asked to move during that time, when the player can't seek yet.
   */
  #pendingSeekMs = null;
  /** Bumped for every song, so a slow search for an earlier song is ignored. */
  #request = 0;
  #skippedInARow = 0;
  #volume = 0.6;
  /** Whether the song was playing when the TV was tucked away, so bringing it back carries on. */
  #resumeOnReturn = false;

  /**
   * YouTube's rules say its player must be in view while it plays, so a TV the user tucks
   * away pauses the song, and anything that starts playing brings the TV back first.
   *
   * @param {object} options
   * @param {object} options.tv the on-screen TV (see TvPanel)
   * @param {HTMLElement} options.tv.mountElement
   * @param {(status: string) => void} options.tv.show brings the TV into view with a status line
   * @param {() => void} options.tv.hide puts it away for good, when nothing plays from YouTube
   * @param {() => void} [options.tv.reveal] brings back a TV the user tucked away
   * @param {boolean} [options.tv.isTucked] whether the user has tucked it away
   * @param {(status: string) => void} [options.tv.setStatus] changes the status line, leaving a tucked TV tucked
   * @param {(callback: () => void) => void} [options.tv.onTuck] hears the user tuck it away
   * @param {(callback: () => void) => void} [options.tv.onUntuck] hears the user bring it back
   * @param {typeof findVideosOnServer} [options.findVideos]
   * @param {typeof createYouTubePlayer} [options.createPlayer]
   */
  constructor({ tv, findVideos = findVideosOnServer, createPlayer = createYouTubePlayer }) {
    this.#tv = tv;
    this.#findVideos = findVideos;
    this.#createPlayer = createPlayer;
    tv.onTuck?.(() => {
      this.#resumeOnReturn = this.#isPlaying();
      this.#player?.pauseVideo();
    });
    tv.onUntuck?.(() => {
      if (this.#resumeOnReturn) this.#player?.playVideo();
      this.#resumeOnReturn = false;
    });
  }

  onState(callback) {
    this.#stateListeners.push(callback);
  }

  onError(callback) {
    this.#errorListeners.push(callback);
  }

  /** The player loads on first play instead, so nothing of YouTube's loads until it's used. */
  async start() {}

  /** Plays a song, then carries on through its playlist, or its shelf if that isn't a playlist. */
  async playTrack(track, playlist, shelfTracks = [track]) {
    const list = playlist?.uri ? playlist.tracks : shelfTracks;
    this.#queue = list.filter((candidate) => !candidate.isLocal);
    if (!this.#queue.includes(track)) this.#queue = [track];
    this.#playlist = playlist;
    this.#skippedInARow = 0;
    await this.#playAt(this.#queue.indexOf(track), { automatic: false });
  }

  async toggle() {
    if (!this.#player || this.#videos.length === 0) return;
    if (this.#isPlaying()) {
      this.#player.pauseVideo();
      return;
    }
    this.#tv.reveal?.(); // it can't play out of sight
    this.#resumeOnReturn = false;
    this.#player.playVideo();
  }

  next() {
    if (this.#queue.length === 0) return undefined;
    return this.#playAt((this.#index + 1) % this.#queue.length, { automatic: false });
  }

  previous() {
    if (this.#queue.length === 0) return undefined;
    return this.#playAt((this.#index - 1 + this.#queue.length) % this.#queue.length, { automatic: false });
  }

  async seek(positionMs) {
    if (!this.#track) return;
    if (!this.#started) {
      // Done once the video starts playing (see #handleStateChange).
      this.#pendingSeekMs = positionMs;
      this.#emitState(positionMs);
      return;
    }
    this.#player.seekTo(positionMs / 1000, true);
    // The player reports no state change for a seek, so report the new position here.
    this.#emitState(positionMs);
  }

  setVolume(volume) {
    this.#volume = volume;
    this.#player?.setVolume(Math.round(volume * 100));
  }

  /** Stops playing and puts the TV away, for when Spotify takes over. */
  stop() {
    this.#request++;
    this.#player?.stopVideo();
    this.#queue = [];
    this.#index = -1;
    this.#track = null;
    this.#videos = [];
    this.#pendingSeekMs = null;
    this.#tv.hide();
    this.#emitState();
  }

  async #playAt(index, { automatic }) {
    const request = ++this.#request;
    this.#index = index;
    this.#track = this.#queue[index];
    this.#automatic = automatic;
    this.#videos = [];
    this.#videoIndex = 0;
    this.#started = false;
    this.#pendingSeekMs = null;
    this.#playerState = -1;
    this.#resumeOnReturn = false;
    this.#player?.pauseVideo(); // the last song shouldn't play on while the next is found
    this.#tv.show(`Finding “${this.#track.title}” on YouTube…`); // which brings back a tucked TV
    this.#emitState();

    let videos;
    try {
      [videos] = await Promise.all([this.#findVideos(this.#track), this.#ensurePlayer()]);
    } catch (error) {
      if (request !== this.#request) return;
      this.#tv.show(error.message);
      this.#emitError(error.message);
      return;
    }
    if (request !== this.#request) return;

    if (videos.length === 0) {
      this.#cannotPlay();
      return;
    }
    this.#videos = videos;
    this.#loadVideo();
  }

  #loadVideo() {
    const video = this.#videos[this.#videoIndex];
    const status = `YouTube: ${video.title}${video.channel ? ` · ${video.channel}` : ''}`;
    if (this.#tv.isTucked) {
      // Hidden while the song was being found. It's made ready without playing, since it can't
      // play out of sight, and starts when the TV comes back, as it was on its way to playing.
      this.#tv.setStatus(status);
      this.#resumeOnReturn = true;
      this.#player.cueVideoById(video.id);
      return;
    }
    this.#tv.show(status);
    this.#player.loadVideoById(video.id);
  }

  /** Nothing found will play. A song reached by playing on is skipped; a chosen one isn't. */
  #cannotPlay() {
    const message = `No YouTube video of “${this.#track.title}” can play here.`;
    const hasNext = this.#index < this.#queue.length - 1;
    if (this.#automatic && hasNext && this.#skippedInARow < MAX_SKIPPED_IN_A_ROW) {
      this.#skippedInARow++;
      this.#emitError(`${message} Skipping to the next song.`);
      this.#playAt(this.#index + 1, { automatic: true });
      return;
    }
    this.#videos = [];
    this.#tv.show(message);
    this.#emitError(message);
    this.#emitState();
  }

  #ensurePlayer() {
    this.#playerReady ??= this.#createPlayer(this.#tv.mountElement, {
      onStateChange: (state) => this.#handleStateChange(state),
      onError: (code) => this.#handleError(code),
      onAutoplayBlocked: () => {
        this.#emitError('Your browser blocked autoplay. Press play on the TV or the player bar to start the song.');
      },
    })
      .then((player) => {
        this.#player = player;
        player.setVolume(Math.round(this.#volume * 100));
        return player;
      })
      .catch((error) => {
        this.#playerReady = null; // try loading the player again next time
        throw error;
      });
    return this.#playerReady;
  }

  #handleStateChange(state) {
    // Events from the last song can still arrive while the next is being found.
    if (this.#videos.length === 0) return;
    this.#playerState = state;
    // Everything that starts a song brings the TV back first, so this is only a late event
    // from before it was tucked away. The user asked for it out of sight, so it pauses again.
    if ((state === PLAYING || state === BUFFERING) && this.#tv.isTucked) this.#player.pauseVideo();
    if (state === PLAYING) {
      this.#started = true;
      this.#skippedInARow = 0;
    }
    if (state === ENDED) {
      this.#playOn();
      return;
    }
    if (this.#started && this.#pendingSeekMs !== null) {
      const positionMs = this.#pendingSeekMs;
      this.#pendingSeekMs = null;
      this.#player.seekTo(positionMs / 1000, true);
      // The player's own time still says where it started until the seek lands.
      this.#emitState(positionMs);
      return;
    }
    this.#emitState();
  }

  #handleError(code) {
    if (this.#videos.length === 0) return;
    if (SKIPPABLE_ERRORS.has(code) && this.#videoIndex < this.#videos.length - 1) {
      this.#videoIndex++;
      this.#loadVideo();
      return;
    }
    this.#cannotPlay();
  }

  /** At the end of a song, plays the next one. The list stops at its end, as Spotify's do. */
  #playOn() {
    if (this.#index < this.#queue.length - 1) {
      this.#playAt(this.#index + 1, { automatic: true });
    } else {
      this.#emitState();
    }
  }

  #isPlaying() {
    return this.#playerState === PLAYING || this.#playerState === BUFFERING;
  }

  /** @param {number} [positionMs] overrides the player's position, which lags just after a seek */
  #emitState(positionMs) {
    const track = this.#track;
    let state = null;
    if (track) {
      const videoDurationMs = this.#started ? this.#player.getDuration() * 1000 : 0;
      state = {
        uris: [track.uri],
        title: track.title,
        artist: track.artists.join(', '),
        artUrl: track.artThumbUrl ?? null,
        paused: !this.#isPlaying(),
        contextUri: this.#playlist?.uri ?? null,
        positionMs: positionMs ?? (this.#started ? this.#player.getCurrentTime() * 1000 : (this.#pendingSeekMs ?? 0)),
        // The video's own length, once known: it can differ a little from Spotify's.
        durationMs: videoDurationMs > 0 ? videoDurationMs : track.durationMs,
      };
    }
    this.#stateListeners.forEach((listener) => listener(state));
  }

  #emitError(message) {
    this.#errorListeners.forEach((listener) => listener(message, { fatal: false }));
  }
}
