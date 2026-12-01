/** The on-screen TV's Smaller, Hide and Show TV buttons, on a fake page (see support/fakePage.js). */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installFakePage } from './support/fakePage.js';

const { element } = installFakePage();
const { TvPanel } = await import('../public/js/ui/tvPanel.js');

function freshTv() {
  window.localStorage.removeItem('vinyl-room:tv-size');
  const tv = new TvPanel();
  const heard = [];
  tv.onTuck(() => heard.push('tuck'));
  tv.onUntuck(() => heard.push('untuck'));
  return { tv, heard };
}

test('Hide puts the TV away behind a Show TV button, which brings it back', () => {
  const { tv, heard } = freshTv();
  tv.show('YouTube: Song');
  assert.equal(element('tv-panel').hidden, false);
  assert.equal(element('tv-show').hidden, true);

  element('tv-tuck').fire('click');
  assert.equal(element('tv-panel').hidden, true);
  assert.equal(element('tv-show').hidden, false);
  assert.equal(tv.isTucked, true);

  element('tv-show').fire('click');
  assert.equal(element('tv-panel').hidden, false);
  assert.equal(element('tv-show').hidden, true);
  assert.equal(tv.isTucked, false);
  assert.deepEqual(heard, ['tuck', 'untuck']);
});

test('the next song brings a hidden TV back by itself, and hide() clears everything', () => {
  const { tv, heard } = freshTv();
  tv.show('YouTube: Song 1');
  element('tv-tuck').fire('click');
  tv.show('Finding "Song 2" on YouTube…');
  assert.equal(element('tv-panel').hidden, false);
  assert.equal(element('tv-show').hidden, true);
  assert.deepEqual(heard, ['tuck'], 'only the user bringing it back counts as untucking');

  element('tv-tuck').fire('click');
  tv.hide(); // Spotify took over
  assert.equal(element('tv-panel').hidden, true);
  assert.equal(element('tv-show').hidden, true, 'nothing to bring back');
  assert.equal(tv.isTucked, false);
});

test('Smaller and Bigger switch the size, which is remembered for next time', () => {
  freshTv();
  assert.equal(element('tv-size').textContent, 'Smaller');
  element('tv-size').fire('click');
  assert.equal(element('tv-size').textContent, 'Bigger');
  assert.equal(window.localStorage.getItem('vinyl-room:tv-size'), 'small');

  new TvPanel(); // the next visit
  assert.equal(element('tv-size').textContent, 'Bigger');
});
