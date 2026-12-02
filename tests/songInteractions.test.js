/** Tapping and clicking records, with a fake canvas and scene: what counts as a tap. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SongInteractions } from '../public/js/interactions/songInteractions.js';

/** A scene where every point on screen looks at one wall plaque, so any tap lands on its record. */
function setUp() {
  const listeners = {};
  const canvas = {
    style: {},
    addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
  };
  const fire = (type, event) => (listeners[type] ?? []).forEach((listener) => listener(event));
  const record = { shelf: {}, instanceId: 1 };
  const clicked = [];
  new SongInteractions({
    sceneManager: {
      renderer: { domElement: canvas },
      screenRay: () => ({ ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: -1 }),
      onFrame() {},
      invalidate() {},
    },
    shelves: [],
    plaques: [{ x: 0, y: 0, z: -5, width: 100, height: 100, record }],
    vinyl: { setHover() {} },
    onRecordClick: (tapped) => clicked.push(tapped),
    onShelfClick() {},
  });
  const finger = (pointerId, x, y) => ({ pointerId, pointerType: 'touch', button: 0, buttons: 1, clientX: x, clientY: y });
  return { fire, finger, clicked };
}

test('a tap opens the record under it, but a drag does not', () => {
  const { fire, finger, clicked } = setUp();
  fire('pointerdown', finger(1, 100, 100));
  fire('pointerup', finger(1, 102, 101));
  assert.equal(clicked.length, 1);

  fire('pointerdown', finger(1, 100, 100));
  fire('pointerup', finger(1, 160, 100));
  assert.equal(clicked.length, 1);
});

test('a finger held still in a pinch is not a tap, whichever lifts first', () => {
  const { fire, finger, clicked } = setUp();
  // Finger 1 pinches out while finger 2, which landed last, holds still and lifts first.
  fire('pointerdown', finger(1, 100, 300));
  fire('pointerdown', finger(2, 200, 300));
  fire('pointerup', finger(2, 200, 300));
  fire('pointerup', finger(1, 40, 300));
  assert.equal(clicked.length, 0);

  // And the other way round: the moving finger lifts first, then the still one.
  fire('pointerdown', finger(1, 100, 300));
  fire('pointerdown', finger(2, 200, 300));
  fire('pointerup', finger(1, 40, 300));
  fire('pointerup', finger(2, 200, 300));
  assert.equal(clicked.length, 0);

  // Once the screen is clear, a tap works again.
  fire('pointerdown', finger(3, 100, 100));
  fire('pointerup', finger(3, 100, 100));
  assert.equal(clicked.length, 1);
});

test('a press the browser cancels is forgotten', () => {
  const { fire, finger, clicked } = setUp();
  fire('pointerdown', finger(1, 100, 100));
  fire('pointercancel', finger(1, 100, 100));
  fire('pointerdown', finger(2, 100, 100));
  fire('pointerup', finger(2, 100, 100));
  assert.equal(clicked.length, 1, 'the cancelled press doesn\'t make the next tap look like a pinch');
});
