/**
 * Checks a library a host shares with their room, before any guest sees it.
 *
 * The upload comes from a browser, so it could contain anything. Each playlist and song
 * is rebuilt from known fields only. Text is length-limited, and cover images must come
 * from Spotify's image servers, so a room can't make guests' browsers load other sites.
 */

const MAX_PLAYLISTS = 1000;
const MAX_TRACKS = 30_000;
const MAX_ARTISTS = 20;
const MAX_NAME = 300;
const MAX_URI = 400;
const MAX_URL = 500;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

const PLAYLIST_STATUSES = new Set(['ok', 'restricted', 'failed', 'reconnect']);
const DATE_PRECISIONS = new Set(['year', 'month', 'day']);
const SHELF_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PLAYLIST_URI = /^spotify:playlist:[A-Za-z0-9]{1,64}$/;
const TRACK_URI = /^spotify:(track:[A-Za-z0-9]{1,64}|local:\S+)$/;
const RELEASE_DATE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

/** Hosts Spotify serves cover art from. */
const isSpotifyImageHost = (hostname) =>
  hostname === 'i.scdn.co' || hostname.endsWith('.scdn.co') || hostname.endsWith('.spotifycdn.com');

/** Text safe to show: a string with no control characters, cut to length. */
function text(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/\p{Cc}/gu, ' ').trim();
  return Array.from(cleaned).slice(0, MAX_NAME).join('') || fallback;
}

function imageUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_URL) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && isSpotifyImageHost(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Stands in for a song that isn't a well-formed Spotify song, such as a local file whose
 * name makes its URI too long. It's a local file as far as the room is concerned, so it's
 * shown but can't be played.
 */
export const UNAVAILABLE_URI = 'spotify:local:unavailable';

/**
 * A song, rebuilt from its known fields. One that isn't a well-formed Spotify song is kept
 * as an unplayable stand-in rather than left out: guests build the room from this library,
 * and one song fewer would move every record after it, and every shelf after a full one.
 */
function readTrack(value) {
  const raw = typeof value === 'object' && value !== null ? value : {};
  const wellFormed = typeof raw.uri === 'string' && raw.uri.length <= MAX_URI && TRACK_URI.test(raw.uri);
  const uri = wellFormed ? raw.uri : UNAVAILABLE_URI;
  const durationMs = Number.isInteger(raw.durationMs) && raw.durationMs >= 0 && raw.durationMs <= MAX_DURATION_MS ? raw.durationMs : 0;
  return {
    uri,
    title: text(raw.title, 'Unknown title'),
    artists: (Array.isArray(raw.artists) ? raw.artists : [])
      .slice(0, MAX_ARTISTS)
      .map((artist) => text(artist, ''))
      .filter(Boolean),
    album: text(raw.album, 'Unknown album'),
    durationMs,
    releaseDate: typeof raw.releaseDate === 'string' && RELEASE_DATE.test(raw.releaseDate) ? raw.releaseDate : null,
    releaseDatePrecision: DATE_PRECISIONS.has(raw.releaseDatePrecision) ? raw.releaseDatePrecision : 'day',
    artThumbUrl: imageUrl(raw.artThumbUrl),
    artFullUrl: imageUrl(raw.artFullUrl),
    isLocal: uri.startsWith('spotify:local:'),
  };
}

/**
 * Rebuilds a shared library from its known fields, or returns null if it isn't a library
 * or is too large. Songs that aren't well-formed keep their place as stand-ins (see readTrack),
 * rather than failing the lot.
 * @returns {Array<object>|null}
 */
export function sanitizeLibrary(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PLAYLISTS) return null;
  let trackCount = 0;
  const playlists = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || !Array.isArray(raw.tracks)) return null;
    if (typeof raw.id !== 'string' || !SHELF_ID.test(raw.id)) return null;
    trackCount += raw.tracks.length;
    if (trackCount > MAX_TRACKS) return null;
    playlists.push({
      id: raw.id,
      uri: typeof raw.uri === 'string' && PLAYLIST_URI.test(raw.uri) ? raw.uri : null,
      name: text(raw.name, 'Untitled playlist'),
      status: PLAYLIST_STATUSES.has(raw.status) ? raw.status : 'ok',
      tracks: raw.tracks.map(readTrack),
    });
  }
  return playlists;
}
