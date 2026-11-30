/**
 * The network side of shared rooms: a WebSocket at /rooms/socket, POST /rooms to open a
 * room, and GET /rooms/CODE for what it shows. Room logic lives in rooms.js; this file
 * handles HTTP, sockets and abuse.
 *
 * Nothing secret travels over this connection. Players are known only by a display
 * name and a random id, and no cookies or Spotify tokens are read here.
 */

import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { hasSession } from './authRoutes.js';
import { createRateLimiter, isAllowedOrigin, isRemote, remoteAddress } from './remote.js';
import { parseClientMessage, ROOM_CODE_PATTERN } from './rooms.js';
import { sanitizeLibrary } from './sharedLibrary.js';

const gzipAsync = promisify(gzip);

export const ROOM_SOCKET_PATH = '/rooms/socket';

/** WebSocket close codes the browser uses to explain what happened. */
export const CLOSE_CODES = {
  badMessage: 4400,
  wrongOrigin: 4403,
  notFound: 4404,
  joinTimeout: 4408,
  full: 4409,
  tooManyMessages: 4429,
};

const MAX_PAYLOAD_BYTES = 1024;
/** Generous, because a slow device can still be building the room when its socket opens. */
const JOIN_TIMEOUT_MS = 30_000;
const HEARTBEAT_MS = 30_000;
/** Clients send at most 10 moves a second. Extras are dropped, and a flood ends the connection. */
const MESSAGES_PER_SECOND = 30;
const FLOOD_PER_SECOND = 120;
/** A client this far behind on reading isn't sent more moves until it catches up. */
const MAX_BUFFERED_BYTES = 256 * 1024;

/** The largest library upload accepted. A library of 30,000 songs is about 12 MB. */
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const ROOM_PATH = /^\/rooms\/([A-Za-z0-9]{6})$/;
/** Demo rooms a visitor from another computer can open, so a leaked link can't fill the server. */
const REMOTE_ROOMS = { limit: 5, windowMs: 10 * 60 * 1000 };

/** A failure with a status and a message for the user. */
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'The library must be sent as JSON.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) throw new RequestError(413, 'This library is too large to share.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'The library could not be read.');
  }
}

/**
 * POST /rooms opens a room. With no body it's the demo room. With {library} it's the
 * host's own shelves, which needs a Spotify session, so strangers can't fill the
 * server's memory. The answer's hostKey is the creator's proof of being the host.
 */
async function handleCreate(req, res, config, rooms, allowRemoteRoom) {
  // Browsers send Origin on POST. Another site's page can't open rooms on a visitor's behalf.
  if (req.headers.origin && !isAllowedOrigin(req.headers.origin, config)) {
    throw new RequestError(403, 'Rooms can only be opened from this site.');
  }
  const remote = isRemote(req, config);
  if (remote && !allowRemoteRoom(remoteAddress(req))) {
    throw new RequestError(429, 'Too many rooms were opened from your connection. Try again in a few minutes.');
  }
  let library = null;
  if (Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding']) {
    const body = await readJson(req);
    if (body?.library !== undefined) {
      if (remote) throw new RequestError(403, 'Only the computer running the room can share its Spotify library.');
      if (!hasSession(req)) throw new RequestError(401, 'Connect Spotify to share your own room.');
      const playlists = sanitizeLibrary(body.library);
      if (!playlists) throw new RequestError(400, "This library can't be shared: it's empty, too large or not a library.");
      // Stored as the compressed answer guests will be sent: libraries shrink to about a fifth.
      library = await gzipAsync(JSON.stringify({ kind: 'library', library: playlists }));
    }
  }
  const room = rooms.create({ library });
  if (!room) throw new RequestError(503, 'Too many rooms are open right now. Try again in a few minutes.');
  sendJson(res, 201, room);
}

/** GET /rooms/CODE: what the room shows, so a guest can build it before joining. */
function handleGet(res, code, rooms) {
  const room = rooms.get(code.toUpperCase());
  if (!ROOM_CODE_PATTERN.test(code.toUpperCase()) || !room) {
    throw new RequestError(404, 'That room has closed, or the link is wrong. Ask for a new invite link.');
  }
  if (room.kind === 'demo') {
    sendJson(res, 200, { kind: 'demo' });
    return;
  }
  // Stored already compressed, as the whole answer. Every browser accepts gzip.
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Encoding': 'gzip',
    'Content-Length': room.library.length,
    'Cache-Control': 'no-store',
  });
  res.end(room.library);
}

/**
 * The HTTP routes for rooms.
 * @returns route handler resolving to true when it handled the request
 */
export function createRoomRoutes(config, rooms, { now = Date.now } = {}) {
  const allowRemoteRoom = createRateLimiter({ ...REMOTE_ROOMS, now });
  return async function handleRoomRoute(req, res, url) {
    const match = ROOM_PATH.exec(url.pathname);
    const isCreate = req.method === 'POST' && url.pathname === '/rooms';
    const isGet = req.method === 'GET' && match;
    if (!isCreate && !isGet) return false;
    try {
      if (isCreate) await handleCreate(req, res, config, rooms, allowRemoteRoom);
      else handleGet(res, match[1], rooms);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      sendJson(res, error.status, { error: error.message });
    }
    return true;
  };
}

/** Counts messages per one-second window. */
function rateLimiter(now = Date.now) {
  let windowStart = now();
  let count = 0;
  return () => {
    if (now() - windowStart >= 1000) {
      windowStart = now();
      count = 0;
    }
    count++;
    if (count > FLOOD_PER_SECOND) return 'flood';
    return count > MESSAGES_PER_SECOND ? 'drop' : 'ok';
  };
}

/**
 * @param {import('node:http').Server} server
 * @param {{appOrigin: string}} config
 * @param {import('./rooms.js').RoomRegistry} rooms
 */
export function attachMultiplayer(server, config, rooms) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      ({ pathname } = new URL(req.url, 'http://internal'));
    } catch {
      pathname = null;
    }
    // Browsers always send Origin on WebSockets. Checking it stops other sites' pages
    // from connecting on a visitor's behalf. Pages at the public address are allowed too.
    const status =
      pathname !== ROOM_SOCKET_PATH ? '404 Not Found' : !isAllowedOrigin(req.headers.origin, config) ? '403 Forbidden' : null;
    if (status) {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, rooms));
  });

  // Connections that vanish without closing, such as a laptop going to sleep, are found
  // by pinging, so they don't sit in a room forever.
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const ws of sockets.clients) ws.terminate();
  });
}

function handleConnection(ws, rooms) {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  let player = null;
  const allow = rateLimiter();
  const joinTimer = setTimeout(() => ws.close(CLOSE_CODES.joinTimeout, 'join timeout'), JOIN_TIMEOUT_MS);

  const send = (message) => {
    if (ws.readyState !== ws.OPEN) return;
    if (message.type === 'moved' && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    ws.send(JSON.stringify(message));
  };

  ws.on('message', (data, isBinary) => {
    const verdict = allow();
    if (verdict === 'flood') return ws.close(CLOSE_CODES.tooManyMessages, 'too many messages');
    if (verdict === 'drop') return undefined;

    const message = isBinary ? null : parseClientMessage(data.toString());
    if (!message) return ws.close(CLOSE_CODES.badMessage, 'bad message');

    if (!player) {
      if (message.type !== 'join') return ws.close(CLOSE_CODES.badMessage, 'join first');
      const result = rooms.join(message.room, { name: message.name, pose: message.pose, hostKey: message.hostKey }, send);
      if (!result.ok) return ws.close(result.reason === 'full' ? CLOSE_CODES.full : CLOSE_CODES.notFound, result.reason);
      player = result.player;
      clearTimeout(joinTimer);
    } else if (message.type === 'move') {
      rooms.move(player, message.pose);
    } else if (message.type === 'play') {
      rooms.play(player, message.song);
    } else if (message.type === 'pause') {
      rooms.pause(player, message.id);
    } else if (message.type === 'resume') {
      rooms.resume(player, message.id);
    } else if (message.type === 'time') {
      rooms.time(player);
    }
    return undefined;
  });

  ws.on('close', () => {
    clearTimeout(joinTimer);
    if (player) rooms.leave(player);
  });
  ws.on('error', () => {}); // 'close' always follows, and cleans up
}
