/**
 * The on-screen TV that holds YouTube's player. YouTube's rules require its player to stay
 * visible and at least 200 × 200 pixels while it plays, so this stays fixed on screen at a
 * size the stylesheet guarantees, with nothing laid over it, from the first song until
 * Spotify takes over again.
 *
 * Within those rules the user can make it smaller (200 × 200, the least allowed), or tuck it
 * away, which YouTubePlayback answers by pausing the song. A Show TV button in the top bar
 * brings it back, and so does anything that starts a song.
 */

const byId = (id) => document.getElementById(id);

const SIZE_STORAGE_KEY = 'vinyl-room:tv-size';

function savedSmall() {
  try {
    return window.localStorage.getItem(SIZE_STORAGE_KEY) === 'small';
  } catch {
    return false;
  }
}

function saveSmall(small) {
  try {
    window.localStorage.setItem(SIZE_STORAGE_KEY, small ? 'small' : 'full');
  } catch {
    // Private windows can refuse storage. The size then lasts only for this visit.
  }
}

export class TvPanel {
  #root = byId('tv-panel');
  #status = byId('tv-status');
  #sizeButton = byId('tv-size');
  #showButton = byId('tv-show');
  /** Between show() and hide(): a song is loaded from YouTube. */
  #needed = false;
  #tucked = false;
  #small = savedSmall();
  #tuckListeners = [];
  #untuckListeners = [];

  constructor() {
    this.#sizeButton.addEventListener('click', () => {
      this.#small = !this.#small;
      saveSmall(this.#small);
      this.#render();
    });
    byId('tv-tuck').addEventListener('click', () => {
      this.#tucked = true;
      this.#render();
      this.#tuckListeners.forEach((listener) => listener());
    });
    this.#showButton.addEventListener('click', () => {
      this.reveal();
      this.#untuckListeners.forEach((listener) => listener());
    });
    this.#render();
  }

  /** The element YouTube's player replaces. Only read once, when the player is created. */
  get mountElement() {
    return byId('tv-player');
  }

  /** Whether the user has put the TV away while a song is loaded. */
  get isTucked() {
    return this.#needed && this.#tucked;
  }

  /** @param {() => void} callback called when the user tucks the TV away */
  onTuck(callback) {
    this.#tuckListeners.push(callback);
  }

  /** @param {() => void} callback called when the user brings the TV back with Show TV */
  onUntuck(callback) {
    this.#untuckListeners.push(callback);
  }

  /**
   * Brings the TV into view, even if tucked away: called as each song starts loading.
   * @param {string} status a line under the screen: what's being found, or what's playing
   */
  show(status) {
    this.setStatus(status);
    this.#needed = true;
    this.#tucked = false;
    this.#render();
  }

  /** Changes the line under the screen without bringing a tucked TV back. */
  setStatus(status) {
    this.#status.textContent = status;
    this.#status.title = status;
  }

  /** Brings back a tucked TV, as something is about to play. */
  reveal() {
    if (!this.#tucked) return;
    this.#tucked = false;
    this.#render();
  }

  hide() {
    this.#needed = false;
    this.#tucked = false;
    this.#render();
  }

  #render() {
    const inView = this.#needed && !this.#tucked;
    this.#root.hidden = !inView;
    this.#showButton.hidden = !this.isTucked;
    document.body.classList.toggle('has-tv', inView);
    // On the root element, where the stylesheet's TV size variables live.
    document.documentElement.classList.toggle('tv-small', this.#small);
    const label = this.#small ? 'Make the TV bigger' : 'Make the TV smaller';
    this.#sizeButton.textContent = this.#small ? 'Bigger' : 'Smaller';
    this.#sizeButton.title = label;
    this.#sizeButton.setAttribute('aria-label', label);
  }
}
