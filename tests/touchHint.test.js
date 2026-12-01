/** The touch screen's look and walk hint, on a fake page (see support/fakePage.js). */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installFakePage } from './support/fakePage.js';

const { element } = installFakePage();
const { TouchHint } = await import('../public/js/ui/touchHint.js');

const STORAGE_KEY = 'vinyl-room:touch-hint-learned';

function freshHint(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  window.localStorage.removeItem(STORAGE_KEY);
  element('touch-hint').hidden = true;
  return new TouchHint({ splitY: () => 400 });
}

test('the hint goes for good once both looking and walking have been tried', (t) => {
  const hint = freshHint(t);
  hint.show();
  assert.equal(element('touch-hint').hidden, false);

  hint.tried('look');
  hint.tried('tap'); // tapping a record helps, but isn't one of the two
  t.mock.timers.tick(1000);
  assert.equal(element('touch-hint').hidden, false, 'still showing until walking is tried too');
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null);

  hint.tried('walk');
  t.mock.timers.tick(400); // the fade
  assert.equal(element('touch-hint').hidden, true);
  assert.equal(window.localStorage.getItem(STORAGE_KEY), '1');

  // The next visit.
  new TouchHint({ splitY: () => 400 }).show();
  assert.equal(element('touch-hint').hidden, true);
});

test('an ignored hint fades after a while, and comes back next visit', (t) => {
  const hint = freshHint(t);
  hint.show();
  t.mock.timers.tick(24_000);
  assert.equal(element('touch-hint').hidden, false);
  t.mock.timers.tick(1000); // starts the fade...
  t.mock.timers.tick(400); // ...which ends (the mock clock doesn't run a timer set during the same tick)
  assert.equal(element('touch-hint').hidden, true);
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null);

  new TouchHint({ splitY: () => 400 }).show();
  assert.equal(element('touch-hint').hidden, false);
});

test('gestures made while the hint fades, or after it has gone, change nothing', (t) => {
  const hint = freshHint(t);
  hint.show();
  t.mock.timers.tick(25_000); // fading
  hint.tried('look');
  hint.tried('walk');
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null);
  t.mock.timers.tick(400); // gone
  hint.tried('look');
  hint.tried('walk');
  assert.equal(window.localStorage.getItem(STORAGE_KEY), null);
});
