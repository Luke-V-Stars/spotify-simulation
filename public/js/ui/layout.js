/**
 * The stylesheet's phone layout: a narrow screen, or a short one held sideways.
 * Keep this in step with the matching media query in css/styles.css.
 */
export const PHONE_LAYOUT = '(max-width: 640px), (max-height: 500px) and (orientation: landscape)';

export const isPhoneLayout = () => window.matchMedia(PHONE_LAYOUT).matches;

/** A panel narrower than this share of the screen leaves room visible beside it, so it doesn't count. */
const WIDE_PANEL_SHARE = 0.6;
/** Below this, so little room shows that the split may as well be the screen's middle. */
const MIN_BAND_PX = 80;

/** Panels that can stretch across the screen above or below the room. */
const COVERING_PANELS = ['tv-panel', 'song-panel', 'now-playing'];

/**
 * The middle of the room's visible part, between wide panels across the top and bottom of the
 * screen. On an upright phone the TV covers the top and the song sheet the bottom, so the
 * screen's own middle can sit almost on the TV's edge.
 * @param {Array<{top: number, bottom: number, width: number}>} panels visible panels' rectangles
 * @param {number} width the screen's width
 * @param {number} height the screen's height
 * @returns {number} a y coordinate in the same pixels as the rectangles
 */
export function visibleRoomMiddle(panels, width, height) {
  let top = 0;
  let bottom = height;
  for (const panel of panels) {
    if (panel.width < width * WIDE_PANEL_SHARE) continue;
    // A panel belongs to the edge its middle is nearer.
    if (panel.top + panel.bottom < height) top = Math.max(top, panel.bottom);
    else bottom = Math.min(bottom, panel.top);
  }
  return bottom - top < MIN_BAND_PX ? height / 2 : (top + bottom) / 2;
}

/** visibleRoomMiddle for the page as it is now. */
export function currentRoomMiddle() {
  const panels = COVERING_PANELS.map((id) => document.getElementById(id))
    .filter((element) => element && !element.hidden)
    .map((element) => element.getBoundingClientRect());
  return visibleRoomMiddle(panels, window.innerWidth, window.innerHeight);
}
