/**
 * The stylesheet's phone layout: a narrow screen, or a short one held sideways.
 * Keep this in step with the matching media query in css/styles.css.
 */
export const PHONE_LAYOUT = '(max-width: 640px), (max-height: 500px) and (orientation: landscape)';

export const isPhoneLayout = () => window.matchMedia(PHONE_LAYOUT).matches;

/** Below this, so little room shows that the split may as well be the screen's middle. */
const MIN_BAND_PX = 80;

/** Panels that can cover the room above or below a finger. */
const COVERING_PANELS = ['tv-panel', 'song-panel', 'now-playing'];

/**
 * The middle of the room's visible part straight above and below one point across the screen,
 * between the panels over that column. On an upright phone the TV covers the top and the song
 * sheet the bottom, so the screen's own middle can sit almost on the TV's edge. Going by column
 * keeps it right where panels only cover part of the width: under a TV made smaller it splits
 * the room under the TV, and beside it the open space beside it.
 * @param {Array<{left: number, right: number, top: number, bottom: number}>} panels visible panels' rectangles
 * @param {number} x the column, such as where a finger landed
 * @param {number} height the screen's height
 * @returns {number} a y coordinate in the same pixels as the rectangles
 */
export function visibleRoomMiddle(panels, x, height) {
  let top = 0;
  let bottom = height;
  for (const panel of panels) {
    if (x < panel.left || x > panel.right) continue;
    // A panel belongs to the edge its middle is nearer.
    if (panel.top + panel.bottom < height) top = Math.max(top, panel.bottom);
    else bottom = Math.min(bottom, panel.top);
  }
  return bottom - top < MIN_BAND_PX ? height / 2 : (top + bottom) / 2;
}

/**
 * visibleRoomMiddle for the page as it is now.
 * @param {number} [clientX] the column, by default the middle of the screen
 */
export function currentRoomMiddle(clientX = window.innerWidth / 2) {
  const panels = COVERING_PANELS.map((id) => document.getElementById(id))
    .filter((element) => element && !element.hidden)
    .map((element) => element.getBoundingClientRect());
  return visibleRoomMiddle(panels, clientX, window.innerHeight);
}
