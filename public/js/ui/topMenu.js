/**
 * The top bar's ⋯ menu. On phones the stylesheet folds the less-used buttons (Play from,
 * the room button and Sign out) into it. Elsewhere the toggle is hidden and the buttons
 * sit in the bar, so this has nothing to do.
 */

const byId = (id) => document.getElementById(id);

const GAP_PX = 8; // between the bar and the open menu, as in styles.css

export class TopMenu {
  #toggle = byId('menu-toggle');
  #menu = byId('top-menu');

  constructor() {
    this.#toggle.addEventListener('click', () => this.setOpen(!this.isOpen));
    // Choosing an item closes the menu. The item's own click handler has already run by now.
    this.#menu.addEventListener('click', (event) => {
      if (event.target.closest('button')) this.setOpen(false);
    });
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (this.isOpen && !this.#menu.contains(event.target) && !this.#toggle.contains(event.target)) this.setOpen(false);
      },
      true,
    );
    // Captured on the window and stopped there, so Escape closes the menu without also closing the song panel.
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || !this.isOpen) return;
        event.stopPropagation();
        this.setOpen(false);
        this.#toggle.focus();
      },
      true,
    );
    // Turning the phone changes the layout under the menu, and whether it's needed at all.
    window.addEventListener('resize', () => this.setOpen(false));
  }

  get isOpen() {
    return this.#menu.classList.contains('open');
  }

  setOpen(open) {
    if (open === this.isOpen) return;
    this.#menu.classList.toggle('open', open);
    this.#toggle.setAttribute('aria-expanded', String(open));
    // On an upright phone the TV sits just under the bar, and YouTube's player must never be
    // covered, so the stylesheet moves the TV down by the open menu's height.
    const push = open ? this.#menu.offsetHeight + GAP_PX : 0;
    document.documentElement.style.setProperty('--top-menu-push', `${push}px`);
  }
}
