/**
 * The touch screen's instructions: "look" above the line where one finger stops looking and
 * starts walking, "walk" below it, and tapping a record. Each label dims with a tick once
 * tried. When both looking and walking have been tried, the hint fades and never returns
 * in this browser. Ignored, it fades after a while and comes back next visit.
 */

const byId = (id) => document.getElementById(id);

const STORAGE_KEY = 'vinyl-room:touch-hint-learned';
const SHOW_MS = 25_000;
const FADE_MS = 400; // as the transition in styles.css

function hasLearned() {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function saveLearned() {
  try {
    window.localStorage.setItem(STORAGE_KEY, '1');
  } catch {
    // Private windows can refuse storage. The hint then shows again next visit.
  }
}

export class TouchHint {
  #root = byId('touch-hint');
  #labels = { look: byId('touch-hint-look'), walk: byId('touch-hint-walk'), tap: byId('touch-hint-tap') };
  #tried = new Set();
  /** Only 'showing' takes gestures: not while fading out, nor once gone. */
  #state = 'hidden';
  #splitY;
  #hideTimer = null;
  #observer = null;
  #reposition = () => this.#root.style.setProperty('--hint-split', `${Math.round(this.#splitY())}px`);

  /** @param {{splitY: () => number}} options splitY gives the dividing line's client y, as WalkControls uses */
  constructor({ splitY }) {
    this.#splitY = splitY;
  }

  show() {
    if (hasLearned() || this.#state !== 'hidden') return;
    this.#state = 'showing';
    this.#reposition();
    this.#root.classList.remove('leaving');
    this.#root.hidden = false;
    // The line moves when the TV, the song panel or the player bar comes or goes, or the phone turns.
    window.addEventListener('resize', this.#reposition);
    if (typeof MutationObserver !== 'undefined') {
      this.#observer = new MutationObserver(this.#reposition);
      // From the root element, whose classes set the TV's size.
      this.#observer.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    this.#hideTimer = setTimeout(() => this.#hide(), SHOW_MS);
  }

  /** @param {'look'|'walk'|'tap'} gesture one the user has just made */
  tried(gesture) {
    if (this.#state !== 'showing' || this.#tried.has(gesture)) return;
    this.#tried.add(gesture);
    this.#labels[gesture].classList.add('done');
    if (this.#tried.has('look') && this.#tried.has('walk')) {
      saveLearned();
      this.#hide();
    }
  }

  #hide() {
    this.#state = 'leaving';
    clearTimeout(this.#hideTimer);
    window.removeEventListener('resize', this.#reposition);
    this.#observer?.disconnect();
    this.#root.classList.add('leaving');
    setTimeout(() => {
      this.#root.hidden = true;
      this.#state = 'gone';
    }, FADE_MS);
  }
}
