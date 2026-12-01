/**
 * HTTP application: OAuth routes plus static files.
 * There is no build step, so the browser loads ES modules directly, with Three.js
 * served out of node_modules at the paths mapped by the import map in index.html.
 */

import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthRoutes } from './authRoutes.js';
import { requestOrigin } from './config.js';
import { attachMultiplayer, createRoomRoutes } from './multiplayer.js';
import { createRateLimiter, isRemote, remoteAddress } from './remote.js';
import { RoomRegistry } from './rooms.js';
import { createYouTubeMatcher, MatchCache, parseMatchQuery, YouTubeMatchError } from './youtubeMatches.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MATCH_CACHE_PATH = join(ROOT, 'data', 'youtube-matches.json');
/** Songs a visitor from another computer can look up: plenty for listening, too few to use up the day's searches. */
const REMOTE_MATCHES = { limit: 40, windowMs: 10 * 60 * 1000 };

/** URL prefix to directory. Only these directories are ever exposed. */
const STATIC_MOUNTS = [
  ['/vendor/three/build/', join(ROOT, 'node_modules/three/build')],
  ['/vendor/three/examples/jsm/', join(ROOT, 'node_modules/three/examples/jsm')],
  ['/', join(ROOT, 'public')],
];

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

/** Maps a URL path to a file, refusing anything that escapes its mount. */
function resolveStaticPath(pathname) {
  const mount = STATIC_MOUNTS.find(([prefix]) => pathname.startsWith(prefix));
  if (!mount) return null;
  const [prefix, directory] = mount;
  const relative = pathname.slice(prefix.length) || 'index.html';
  const filePath = resolve(directory, relative);
  return filePath.startsWith(directory + sep) ? filePath : null;
}

const notFound = (res) => res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');

async function serveStatic(req, res, pathname, openFile) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }

  const filePath = resolveStaticPath(decodedPath);
  const contentType = filePath && CONTENT_TYPES[extname(filePath)];
  const fileInfo = contentType && (await stat(filePath).catch(() => null));
  if (!fileInfo?.isFile()) {
    notFound(res);
    return;
  }

  // Opened before answering, so a file that can't be read after all (renamed since the
  // check, or locked by another program on Windows) gets a 404 rather than half an answer.
  let stream = null;
  if (req.method !== 'HEAD') {
    stream = openFile(filePath);
    try {
      await once(stream, 'open');
    } catch {
      notFound(res);
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': fileInfo.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // YouTube's embedded player requires a Referer naming the site it's on, and refuses to
    // play without one. This policy sends other sites only the origin, never the full URL.
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Other sites can't show the room inside a frame and trick people into clicking it.
    'Content-Security-Policy': "frame-ancestors 'none'",
  });
  if (!stream) {
    res.end();
    return;
  }
  // A read failing partway can only end this answer early: pipeline closes both streams.
  // Unlike pipe(), it never leaves a stream's error unhandled, which would stop the server.
  pipeline(stream, res, () => {});
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** GET /youtube/match?title=…&artist=…&durationMs=…, answering with the videos to try, best first. */
async function handleYouTubeMatch(res, url, findVideos) {
  const song = parseMatchQuery(url.searchParams);
  if (!song) {
    sendJson(res, 400, { error: 'A song title is required.' });
    return;
  }
  try {
    const videos = await findVideos(song);
    sendJson(res, 200, { videos: videos.map(({ id, title, channel }) => ({ id, title, channel })) });
  } catch (error) {
    if (!(error instanceof YouTubeMatchError)) throw error;
    sendJson(res, error.status, { error: error.message });
  }
}

/**
 * @param {ReturnType<import('./config.js').loadConfig>} config
 * @param {typeof fetch} [fetchImpl] injectable so tests never reach Spotify or YouTube
 * @param {{matchCache?: MatchCache, rooms?: RoomRegistry, now?: () => number, openFile?: typeof createReadStream}} [options]
 *   openFile is injectable so tests can make reading a page fail
 */
export function createApp(
  config,
  fetchImpl = fetch,
  {
    matchCache = new MatchCache({ filePath: MATCH_CACHE_PATH }),
    rooms = new RoomRegistry(),
    now = Date.now,
    openFile = createReadStream,
  } = {},
) {
  const handleAuthRoute = createAuthRoutes(config, fetchImpl);
  const findVideos = createYouTubeMatcher(config, { cache: matchCache, fetchImpl });
  const handleRoomRoute = createRoomRoutes(config, rooms, { now });
  const allowRemoteMatch = createRateLimiter({ ...REMOTE_MATCHES, now });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://internal');
      if (await handleAuthRoute(req, res, url)) return;

      if (req.method === 'GET' && url.pathname === '/youtube/match') {
        if (isRemote(req, config) && !allowRemoteMatch(remoteAddress(req))) {
          sendJson(res, 429, { error: 'Too many songs were looked up from your connection. Try again in a few minutes.' });
          return;
        }
        await handleYouTubeMatch(res, url, findVideos);
        return;
      }

      if (await handleRoomRoute(req, res, url)) return;

      if (req.method === 'GET' || req.method === 'HEAD') {
        // Locally, the room runs at localhost rather than 127.0.0.1, where YouTube won't
        // play music (see appOrigin in config.js). Sign-in still uses 127.0.0.1.
        // Never for tunnel visitors: those addresses only exist on this computer.
        const atCanonical = !isRemote(req, config) && requestOrigin(req, config) === config.canonicalOrigin;
        if (config.appOrigin !== config.canonicalOrigin && atCanonical) {
          res.writeHead(302, { Location: `${config.appOrigin}${req.url}`, 'Cache-Control': 'no-store' }).end();
          return;
        }
        await serveStatic(req, res, url.pathname, openFile);
      } else {
        res.writeHead(405).end('Method not allowed');
      }
    } catch (error) {
      // Log only the message: request details could include OAuth codes.
      console.error('Request failed:', error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  attachMultiplayer(server, config, rooms);
  return server;
}
