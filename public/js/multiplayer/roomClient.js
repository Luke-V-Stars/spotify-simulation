/**
 * The browser's live connection to a shared room. It joins, passes on what the server
 * says about other players, and reconnects by itself after a dropped connection.
 */

const SOCKET_PATH = '/rooms/socket';
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
const MAX_RETRIES = 8;

/** Closes that retrying can't fix, with what to tell the user. These match server/multiplayer.js. */
const FINAL_CLOSES = {
  4400: 'The room connection was refused. Reload the page to try again.',
  4403: 'This page isn\'t allowed to connect to the room.',
  4404: 'That room has closed, or the link is wrong. Ask for a new invite link.',
  4409: 'That room is full.',
  4429: 'The room connection was sending too much, so it was closed. Reload the page to rejoin.',
};

/**
 * Opens a room on the server: the demo room, or the host's own shelves.
 * @param {Array<object>|null} library the playlists to share, or null for the demo room
 * @returns {Promise<{code: string, hostKey: string}>}
 */
export async function createRoom(library = null, fetchImpl = fetch) {
  const response = await fetchImpl(
    '/rooms',
    library
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ library }) }
      : { method: 'POST' },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.code) throw new Error(body.error ?? 'The room could not be opened. Try again in a moment.');
  return { code: body.code, hostKey: body.hostKey };
}

/**
 * What a room shows, before joining it.
 * @returns {Promise<{kind: 'demo'} | {kind: 'library', library: Array<object>}>}
 */
export async function fetchRoom(code, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(`/rooms/${encodeURIComponent(code)}`);
  } catch {
    throw new Error('The room couldn\'t be reached. Check your connection and reload.');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? 'The room couldn\'t be opened. Reload to try again.');
  return body;
}

export function socketUrl(location = window.location) {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${SOCKET_PATH}`;
}

export class RoomClient {
  #code;
  #name;
  #hostKey;
  #getPose;
  #url;
  #WebSocket;
  #setTimer;
  #socket = null;
  #retries = 0;
  #retryTimer = null;
  #closed = false;
  #suspended = false;
  #listeners = { welcome: [], joined: [], moved: [], left: [], song: [], time: [], status: [] };

  /**
   * @param {object} options
   * @param {string} options.code
   * @param {string} options.name
   * @param {string|null} [options.hostKey] given to whoever opened the room
   * @param {() => {x: number, z: number, yaw: number}} options.getPose where this player stands when joining
   * @param {string} [options.url]
   * @param {typeof WebSocket} [options.WebSocketImpl]
   * @param {typeof setTimeout} [options.setTimer]
   */
  constructor({
    code,
    name,
    hostKey = null,
    getPose,
    url = socketUrl(),
    WebSocketImpl = WebSocket,
    // Wrapped: browsers throw "Illegal invocation" if setTimeout is called as another object's method.
    setTimer = (callback, ms) => setTimeout(callback, ms),
  }) {
    this.#code = code;
    this.#name = name;
    this.#hostKey = hostKey;
    this.#getPose = getPose;
    this.#url = url;
    this.#WebSocket = WebSocketImpl;
    this.#setTimer = setTimer;
  }

  get code() {
    return this.#code;
  }

  /**
   * welcome({id, now, players, song?}), joined(player), moved({id, x, z, yaw}), left({id}),
   * song({action, by, name, now, song}), the song shared with everyone was played, paused or resumed,
   * time({now}), the server's time, after requestTime(),
   * status({state: 'connected'|'reconnecting'|'closed', message?})
   */
  on(event, callback) {
    this.#listeners[event].push(callback);
  }

  connect() {
    this.#closed = false;
    const socket = new this.#WebSocket(this.#url);
    this.#socket = socket;
    socket.addEventListener('open', () => {
      const hostKey = this.#hostKey ? { hostKey: this.#hostKey } : {};
      socket.send(JSON.stringify({ type: 'join', room: this.#code, name: this.#name, ...hostKey, ...this.#getPose() }));
    });
    socket.addEventListener('message', (event) => this.#receive(event.data));
    socket.addEventListener('close', (event) => {
      if (socket !== this.#socket) return;
      this.#socket = null;
      this.#handleClose(event.code);
    });
  }

  sendPose(pose) {
    if (this.#socket?.readyState !== this.#WebSocket.OPEN) return;
    this.#socket.send(JSON.stringify({ type: 'move', ...pose }));
  }

  /**
   * Asks the server to play, pause or resume a song for everyone in the room, this player included.
   * @param {{type: 'play', shelf: string, slot: number, uri: string} | {type: 'pause'|'resume', id: number}} request
   * @returns {boolean} false when not connected, so nothing was sent
   */
  sendSong(request) {
    if (this.#socket?.readyState !== this.#WebSocket.OPEN) return false;
    const message =
      request.type === 'play'
        ? { type: 'play', shelf: request.shelf, slot: request.slot, uri: request.uri }
        : { type: request.type, id: request.id };
    this.#socket.send(JSON.stringify(message));
    return true;
  }

  /** Asks the server its time, which comes back as a `time` event. Does nothing when not connected. */
  requestTime() {
    if (this.#socket?.readyState !== this.#WebSocket.OPEN) return;
    this.#socket.send(JSON.stringify({ type: 'time' }));
  }

  /**
   * Leaves for now, without telling listeners, for when the page is hidden. Browsers can
   * keep a page you've left alive so Back is instant, and its socket would stay open,
   * so the others would still see you in the room.
   */
  suspend() {
    if (this.#closed || this.#suspended) return;
    this.#suspended = true;
    clearTimeout(this.#retryTimer);
    const socket = this.#socket;
    this.#socket = null; // so its close isn't taken for a dropped connection
    socket?.close(1000);
  }

  /** Rejoins after suspend(), when the page is shown again. */
  resume() {
    if (!this.#suspended) return;
    this.#suspended = false;
    this.#retries = 0;
    this.connect();
  }

  /** Leaves the room for good. */
  close() {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#socket?.close(1000);
    this.#socket = null;
  }

  #receive(data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.type === 'welcome') {
      this.#retries = 0;
      this.#emit('status', { state: 'connected' });
      this.#emit('welcome', message);
    } else if (message.type === 'joined') {
      this.#emit('joined', message.player);
    } else if (message.type === 'moved' || message.type === 'left') {
      this.#emit(message.type, message);
    } else if (message.type === 'song' || message.type === 'time') {
      this.#emit(message.type, message);
    }
  }

  #handleClose(code) {
    if (this.#closed) return;
    const finalMessage = FINAL_CLOSES[code];
    if (finalMessage || this.#retries >= MAX_RETRIES) {
      this.#closed = true;
      this.#emit('status', { state: 'closed', message: finalMessage ?? 'Lost the connection to the room.' });
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(this.#retries, RETRY_DELAYS_MS.length - 1)];
    this.#retries++;
    this.#emit('status', { state: 'reconnecting' });
    this.#retryTimer = this.#setTimer(() => this.connect(), delay);
  }

  #emit(event, value) {
    for (const listener of this.#listeners[event]) listener(value);
  }
}
