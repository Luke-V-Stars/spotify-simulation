/** The player bar's play and pause button, on a fake page (see support/fakePage.js). */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installFakePage } from './support/fakePage.js';

const { element } = installFakePage();
globalThis.performance ??= { now: () => Date.now() };
const { NowPlayingBar } = await import('../public/js/ui/nowPlayingBar.js');

const state = (paused) => ({
  uris: ['spotify:track:1'],
  title: 'Song',
  artist: 'Band',
  artUrl: null,
  paused,
  contextUri: null,
  positionMs: 0,
  durationMs: 200_000,
});

test('the play button swaps its SVG icons by class, and never has its contents replaced', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the bar's clock, which would keep the test running
  const bar = new NowPlayingBar({ onToggle() {}, onNext() {}, onPrevious() {}, onSeek() {}, onVolume() {} });
  const toggle = element('now-toggle');

  bar.update(state(false));
  assert.equal(toggle.classList.contains('is-paused'), false, 'shows the pause icon');
  assert.equal(toggle.getAttribute('aria-label'), 'Pause');

  bar.update(state(true));
  assert.equal(toggle.classList.contains('is-paused'), true, 'shows the play icon');
  assert.equal(toggle.getAttribute('aria-label'), 'Play');

  // Setting textContent would wipe out the icons in the real page, as it once held ⏸ and ▶ as text.
  assert.equal(toggle.textContent, '');
});
