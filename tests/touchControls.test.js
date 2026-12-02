/** Touch and mouse dragging in WalkControls, and where the touch screen splits looking from walking. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { WalkControls } from '../public/js/scene/walkControls.js';
import { visibleRoomMiddle } from '../public/js/ui/layout.js';

const WIDTH = 400;
const HEIGHT = 600;

/** A canvas stand-in that records listeners, so tests can fire pointer events at it. */
function fakeCanvas() {
  const listeners = {};
  return {
    addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: WIDTH, height: HEIGHT }),
    fire: (type, event) => (listeners[type] ?? []).forEach((listener) => listener({ preventDefault() {}, ...event })),
  };
}

function setUp({ lookAtY = 1.6 } = {}) {
  const canvas = fakeCanvas();
  const camera = new THREE.PerspectiveCamera(55, WIDTH / HEIGHT, 0.05, 60);
  const controls = new WalkControls(camera, canvas);
  controls.jumpTo({ x: 0, y: 1.6, z: 0 }, { x: 0, y: lookAtY, z: -5 });
  controls.update(0);
  return { canvas, camera, controls };
}

/** Drags 60 pixels right and 40 down from (200, y), then lets the camera settle. */
function drag({ canvas, controls }, y, { pointerType = 'touch', buttons = 1 } = {}) {
  const at = (dx, dy) => ({ pointerId: 1, pointerType, buttons, button: 0, clientX: 200 + dx, clientY: y + dy });
  canvas.fire('pointerdown', at(0, 0));
  canvas.fire('pointermove', at(60, 40));
  canvas.fire('pointerup', at(60, 40));
  for (let i = 0; i < 40; i++) controls.update(0.1);
}

/** What a drag changed: whether the viewer turned, and whether they moved. */
function outcome({ camera }, before) {
  return {
    looked: Math.abs(camera.rotation.y - before.yaw) > 1e-3 || Math.abs(camera.rotation.x - before.pitch) > 1e-3,
    walked: camera.position.distanceTo(before.position) > 1e-3,
  };
}

const snapshot = ({ camera }) => ({ yaw: camera.rotation.y, pitch: camera.rotation.x, position: camera.position.clone() });

test('one finger in the upper half looks around, without moving', () => {
  const setup = setUp();
  const before = snapshot(setup);
  drag(setup, 100);
  assert.deepEqual(outcome(setup, before), { looked: true, walked: false });
  // The room follows the finger: dragging right turns left, dragging down tilts up.
  assert.ok(setup.camera.rotation.y > before.yaw);
  assert.ok(setup.camera.rotation.x > before.pitch);
});

test('one finger in the lower half walks, without turning', () => {
  const setup = setUp();
  const before = snapshot(setup);
  drag(setup, 450);
  assert.deepEqual(outcome(setup, before), { looked: false, walked: true });
});

test('the finger still walks in the lower half while looking up, where the old eye-level rule went dead', () => {
  // Looking up, so a press just below the middle is above eye level.
  const setup = setUp({ lookAtY: 3.4 });
  const before = snapshot(setup);
  drag(setup, 320);
  assert.deepEqual(outcome(setup, before), { looked: false, walked: true });
});

test('the caller can move the split line, as panels cover part of a phone screen', () => {
  const setup = setUp();
  setup.controls.setTouchSplit(() => 500);
  const before = snapshot(setup);
  drag(setup, 450); // below the canvas middle, but above the given line
  assert.deepEqual(outcome(setup, before), { looked: true, walked: false });
});

test('the mouse keeps its own rules: left-drag walks only from below eye level, right-drag looks', () => {
  const above = setUp();
  let before = snapshot(above);
  drag(above, 100, { pointerType: 'mouse' });
  assert.deepEqual(outcome(above, before), { looked: false, walked: false });

  const below = setUp();
  before = snapshot(below);
  drag(below, 450, { pointerType: 'mouse' });
  assert.deepEqual(outcome(below, before), { looked: false, walked: true });

  const right = setUp();
  before = snapshot(right);
  drag(right, 450, { pointerType: 'mouse', buttons: 2 });
  assert.deepEqual(outcome(right, before), { looked: true, walked: false });
});

test('each touch drag reports once whether it looked or walked, but taps and the mouse report nothing', () => {
  const setup = setUp();
  const heard = [];
  setup.controls.onTouchGesture((kind) => heard.push(kind));

  drag(setup, 100);
  drag(setup, 450);
  drag(setup, 450, { pointerType: 'mouse' });
  assert.deepEqual(heard, ['look', 'walk']);

  // A tap that wobbles a few pixels, then a long drag in several moves.
  const touch = (x, y) => ({ pointerId: 2, pointerType: 'touch', buttons: 1, button: 0, clientX: x, clientY: y });
  setup.canvas.fire('pointerdown', touch(200, 100));
  setup.canvas.fire('pointermove', touch(205, 104));
  setup.canvas.fire('pointerup', touch(205, 104));
  setup.canvas.fire('pointerdown', touch(200, 100));
  for (let x = 220; x <= 300; x += 20) setup.canvas.fire('pointermove', touch(x, 100));
  setup.canvas.fire('pointerup', touch(300, 100));
  assert.deepEqual(heard, ['look', 'walk', 'look']);
});

test('the split is the middle of the room visible above and below the finger, between panels', () => {
  // Nothing covering: the screen's middle.
  assert.equal(visibleRoomMiddle([], 187, 667), 333.5);
  // An upright phone, as measured in Chrome: the TV across the top, the player bar across the bottom.
  const tv = { left: 10, right: 365, top: 64, bottom: 326 };
  const playerBar = { left: 10, right: 365, top: 569, bottom: 657 };
  assert.equal(visibleRoomMiddle([tv, playerBar], 187, 667), 447.5);
  // A song open as well leaves a sliver too thin to split, so the screen's middle is used.
  const songSheet = { left: 10, right: 365, top: 336, bottom: 569 };
  assert.equal(visibleRoomMiddle([tv, songSheet, playerBar], 187, 667), 333.5);

  // The TV made smaller sits at the right. Under it, the room under it is split; beside it, the whole height is open.
  const smallTv = { left: 147, right: 365, top: 64, bottom: 326 };
  assert.equal(visibleRoomMiddle([smallTv, playerBar], 250, 667), 447.5);
  assert.equal(visibleRoomMiddle([smallTv, playerBar], 80, 667), 284.5);

  // Sideways: the TV at the top right, the player bar at the bottom left.
  const sidewaysTv = { left: 460, right: 834, top: 10, bottom: 272 };
  const sidewaysBar = { left: 10, right: 450, top: 292, bottom: 380 };
  assert.equal(visibleRoomMiddle([sidewaysTv, sidewaysBar], 640, 390), 331); // under the TV
  assert.equal(visibleRoomMiddle([sidewaysTv, sidewaysBar], 200, 390), 146); // above the player bar
});

test('the split is asked for at the column where the finger lands', () => {
  const setup = setUp();
  const asked = [];
  setup.controls.setTouchSplit((x) => {
    asked.push(x);
    return x < 200 ? 50 : 550; // say, a panel over the left half's top
  });
  const before = snapshot(setup);
  drag(setup, 300); // lands at x 200: above that column's line
  assert.deepEqual(outcome(setup, before), { looked: true, walked: false });
  assert.deepEqual(asked, [200]);
});
