/**
 * Mouse and touch interaction with the shelves and wall plaques: hover highlights a record,
 * click selects one, and clicking a shelf outside any record focuses the camera on it.
 */

import { pickPlaque, pickRecord } from './recordPicker.js';

/** Movement past this many pixels is a drag to walk or look, not a click. */
const CLICK_TOLERANCE_PX = 5;

export class SongInteractions {
  #scene;
  #shelves;
  #plaques;
  #vinyl;
  #onRecordClick;
  #onShelfClick;
  #canvas;
  #pointer = null; // latest mouse position awaiting a pick
  /** Where each pointer still down was pressed, by pointerId. */
  #presses = new Map();
  /** Whether more than one finger has been down since the screen was last clear: a pinch or two-finger look, not a tap. */
  #multiTouch = false;
  #hoveredId = -1;

  /**
   * @param {object} options
   * @param {import('../scene/sceneManager.js').SceneManager} options.sceneManager
   * @param {Array} options.shelves placed shelves
   * @param {Array} options.plaques wall plaques, each holding the record it shows
   * @param {import('../vinyl/vinylRecords.js').VinylRecords} options.vinyl
   * @param {(record: object) => void} options.onRecordClick
   * @param {(shelf: object) => void} options.onShelfClick
   */
  constructor({ sceneManager, shelves, plaques, vinyl, onRecordClick, onShelfClick }) {
    this.#scene = sceneManager;
    this.#shelves = shelves;
    this.#plaques = plaques;
    this.#vinyl = vinyl;
    this.#onRecordClick = onRecordClick;
    this.#onShelfClick = onShelfClick;
    this.#canvas = sceneManager.renderer.domElement;

    this.#canvas.addEventListener('pointermove', (event) => this.#handleMove(event));
    this.#canvas.addEventListener('pointerleave', () => this.#setHover(-1));
    this.#canvas.addEventListener('pointerdown', (event) => {
      this.#presses.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.#presses.size > 1) this.#multiTouch = true;
      this.#setHover(-1);
    });
    this.#canvas.addEventListener('pointerup', (event) => this.#handleRelease(event));
    this.#canvas.addEventListener('pointercancel', (event) => this.#endPress(event));

    // Picking at most once per frame keeps fast mouse movement cheap.
    sceneManager.onFrame(() => this.#processPointer());
  }

  #pick(clientX, clientY) {
    const ray = this.#scene.screenRay(clientX, clientY);
    const hit = pickRecord(ray, this.#shelves);
    if (!hit) {
      const record = pickPlaque(ray, this.#plaques);
      return record ? { shelf: record.shelf, record } : null;
    }
    const shelf = this.#shelves[hit.shelfIndex];
    return { shelf, record: hit.slotIndex === null ? null : this.#vinyl.recordAt(shelf, hit.slotIndex) };
  }

  #handleMove(event) {
    // Touch has no hover, and while a button is held the user is walking or looking.
    if (event.pointerType !== 'mouse' || event.buttons !== 0) return;
    this.#pointer = { x: event.clientX, y: event.clientY };
  }

  #processPointer() {
    if (!this.#pointer) return;
    const hit = this.#pick(this.#pointer.x, this.#pointer.y);
    this.#pointer = null;
    this.#setHover(hit?.record?.instanceId ?? -1);
    this.#canvas.style.cursor = hit ? 'pointer' : '';
  }

  #setHover(instanceId) {
    if (instanceId === this.#hoveredId) return;
    this.#hoveredId = instanceId;
    this.#vinyl.setHover(instanceId);
    this.#scene.invalidate();
  }

  /** Forgets a pointer's press. Returns where it was pressed, and whether it was part of a multi-finger gesture. */
  #endPress(event) {
    const pressedAt = this.#presses.get(event.pointerId) ?? null;
    this.#presses.delete(event.pointerId);
    const multiTouch = this.#multiTouch;
    if (this.#presses.size === 0) this.#multiTouch = false;
    return { pressedAt, multiTouch };
  }

  #handleRelease(event) {
    // Each pointer is measured from its own press. A finger held still in a pinch isn't a tap,
    // nor is anything else lifted before the screen is clear again.
    const { pressedAt, multiTouch } = this.#endPress(event);
    if (!pressedAt || multiTouch || event.button !== 0) return;
    const moved = Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y);
    if (moved > CLICK_TOLERANCE_PX) return;

    const hit = this.#pick(event.clientX, event.clientY);
    if (hit?.record) this.#onRecordClick(hit.record);
    else if (hit) this.#onShelfClick(hit.shelf);
  }
}
