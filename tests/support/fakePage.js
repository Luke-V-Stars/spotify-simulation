/**
 * Just enough of a browser page for the page's modules to run under Node: elements by id
 * that remember their listeners, storage, and the parts of `document` and `window` the
 * modules use. Install it before importing them, since some look up elements as they load.
 *
 * It sets globals, which is safe because node --test runs each test file in its own process.
 */

/** A stand-in for a page element, which remembers listeners so a test can fire events. */
function fakeElement() {
  const listeners = {};
  return {
    hidden: true,
    open: false,
    textContent: '',
    title: '',
    value: '',
    returnValue: '',
    src: '',
    alt: '',
    classList: { add() {}, remove() {}, toggle() {} },
    style: { setProperty() {} },
    setAttribute() {},
    removeAttribute() {},
    showModal() {
      this.open = true;
    },
    select() {},
    addEventListener(type, callback, options) {
      (listeners[type] ??= []).push({ callback, once: options?.once });
    },
    fire(type, event = {}) {
      if (type === 'close') this.open = false;
      const current = listeners[type] ?? [];
      listeners[type] = current.filter((listener) => !listener.once);
      for (const { callback } of current) callback(event);
    },
  };
}

function fakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
  };
}

/**
 * @param {{localStorage?: Record<string, string>}} [options] what this browser has stored
 * @returns {{element: (id: string) => object, fireOnDocument: (type: string, event?: object) => void}}
 */
export function installFakePage({ localStorage = {} } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement());
    return elements.get(id);
  };
  const documentListeners = {};

  globalThis.document = {
    getElementById: element,
    body: fakeElement(),
    documentElement: fakeElement(),
    addEventListener(type, callback) {
      (documentListeners[type] ??= []).push(callback);
    },
    querySelector(selector) {
      // Only what the modules ask for. Any element can stand in for the dialog.
      if (selector !== 'dialog[open]') throw new Error(`The fake page can't find "${selector}".`);
      return [...elements.values()].find((candidate) => candidate.open) ?? null;
    },
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    history: { replaceState() {} },
    localStorage: fakeStorage(localStorage),
    sessionStorage: fakeStorage(),
    location: { origin: 'http://localhost:8888', protocol: 'http:', host: 'localhost:8888', hostname: 'localhost' },
  };

  const fireOnDocument = (type, event = {}) => {
    for (const callback of documentListeners[type] ?? []) callback(event);
  };
  return { element, fireOnDocument };
}
