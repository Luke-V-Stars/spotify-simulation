/** The song panel opened by clicking a record, on a fake page (see support/fakePage.js). */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installFakePage } from './support/fakePage.js';

const { element, fireOnDocument } = installFakePage();
const { SongPanel } = await import('../public/js/ui/songPanel.js');

const record = {
  track: { title: 'Song', artists: ['Band'], album: 'Album', durationMs: 200_000, releaseDate: '1999', releaseDatePrecision: 'year', artFullUrl: null, isLocal: false },
};

test('Escape closes the song panel, but not while a dialog is taking it', () => {
  let closed = 0;
  const panel = new SongPanel({ onPlay() {}, onClose: () => closed++ });
  panel.open(record);
  assert.equal(element('song-panel').hidden, false);

  // Such as cancelling the name dialog, opened from Invite friends with a song open.
  element('name-dialog').showModal();
  fireOnDocument('keydown', { key: 'Escape' });
  assert.equal(element('song-panel').hidden, false, 'the song stays open');
  assert.equal(closed, 0);

  element('name-dialog').fire('close');
  fireOnDocument('keydown', { key: 'Escape' });
  assert.equal(element('song-panel').hidden, true);
  assert.equal(closed, 1);
  assert.equal(panel.record, null);

  fireOnDocument('keydown', { key: 'Escape' });
  assert.equal(closed, 1, 'nothing to close once it\'s closed');
});
