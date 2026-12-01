/**
 * Spotify OAuth 2.0 Authorization Code flow.
 *
 * The client secret and refresh token stay on this side of the wire. The browser
 * only ever receives short-lived access tokens, which the Web Playback SDK and
 * Web API calls need client-side. The refresh token sits in an HttpOnly cookie
 * so page scripts cannot read it.
 */

import { randomBytes } from 'node:crypto';
import { requestOrigin } from './config.js';
import { isAllowedOrigin, isRemote } from './remote.js';

const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const LOGOUT_URL = 'https://accounts.spotify.com/en/logout';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';

const REFRESH_COOKIE = 'sp_refresh';
const STATE_COOKIE = 'sp_oauth_state';
/** Ties a sign-in handed over to the room's host to the browser that started it. */
const HANDOFF_COOKIE = 'sp_handoff';
const STATE_MAX_AGE_SECONDS = 10 * 60;
const HANDOFF_TTL_MS = 60 * 1000;
const MAX_PENDING_HANDOFFS = 100;
const NONCE_PATTERN = /^[0-9a-f]{48}$/;
const REFRESH_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

export const SCOPES = [
  'playlist-read-private', // list and read the user's private playlists
  'playlist-read-collaborative', // include collaborative playlists
  'user-library-read', // the Liked Songs shelf
  'user-top-read', // the top songs and top artists shelves
  'streaming', // required by the Web Playback SDK
  'user-read-email', // required by the Web Playback SDK
  'user-read-private', // required by the Web Playback SDK
  'user-modify-playback-state', // start playback on the in-browser device
];

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0) {
      cookies[part.slice(0, separator).trim()] = decodeCookieValue(part.slice(separator + 1).trim());
    }
  }
  return cookies;
}

/**
 * A cookie's value, decoded if it's percent-encoded. Browsers send localhost's cookies to
 * every port, so other apps' cookies arrive here too, and theirs may not be encoded at all,
 * such as "50%". Those are kept as they are rather than failing the request.
 */
function decodeCookieValue(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Whether the request carries a Spotify session. It isn't checked with Spotify, so it's a cheap gate, not proof. */
export function hasSession(req) {
  return Boolean(parseCookies(req.headers.cookie)[REFRESH_COOKIE]);
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function redirect(res, location, cookies = []) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': cookies });
  res.end();
}

/**
 * @param {ReturnType<import('./config.js').loadConfig>} config
 * @param {typeof fetch} fetchImpl injectable so tests never reach Spotify
 * @returns route handler resolving to true when it handled the request
 */
export function createAuthRoutes(config, fetchImpl = fetch) {
  const buildCookie = (name, value, maxAgeSeconds) =>
    [
      `${name}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax', // Lax still sends the cookie on Spotify's top-level redirect back
      `Max-Age=${maxAgeSeconds}`,
      ...(config.secureCookies ? ['Secure'] : []),
    ].join('; ');

  const clearCookie = (name) => buildCookie(name, '', 0);

  /**
   * Locally, Spotify returns to 127.0.0.1 but the room runs at localhost (see appOrigin in
   * config.js), and cookies don't cross between the two. So the callback leaves the refresh
   * token here under a one-time code, and the room's host collects it.
   */
  const handsOver = config.appOrigin !== config.canonicalOrigin;
  /** One-time code -> {refreshToken, nonce, expiresAt}. */
  const handoffs = new Map();

  function storeHandoff(refreshToken, nonce) {
    const now = Date.now();
    for (const [code, handoff] of handoffs) {
      if (handoff.expiresAt < now || handoffs.size >= MAX_PENDING_HANDOFFS) handoffs.delete(code);
    }
    const code = randomBytes(24).toString('hex');
    handoffs.set(code, { refreshToken, nonce, expiresAt: now + HANDOFF_TTL_MS });
    return code;
  }

  async function requestToken(params) {
    const credentials = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params),
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, body };
  }

  function handleLogin(req, res, url) {
    if (!config.configured) {
      return redirect(res, '/?auth_error=not_configured');
    }
    // Cookies are per-host, so state set on localhost would be missing when
    // Spotify returns to 127.0.0.1. Move to the redirect URI's host first.
    const origin = requestOrigin(req, config);
    const cookies = [];
    if (handsOver) {
      // Sign-in starts on the room's host, which remembers a nonce for collecting the
      // session afterwards, and then carries on at the redirect URI's host.
      if (origin === config.appOrigin) {
        const nonce = randomBytes(24).toString('hex');
        return redirect(res, `${config.canonicalOrigin}/auth/login?handoff=${nonce}`, [
          buildCookie(HANDOFF_COOKIE, nonce, STATE_MAX_AGE_SECONDS),
        ]);
      }
      const nonce = url.searchParams.get('handoff');
      if (origin !== config.canonicalOrigin || !NONCE_PATTERN.test(nonce ?? '')) {
        return redirect(res, `${config.appOrigin}/auth/login`);
      }
      cookies.push(buildCookie(HANDOFF_COOKIE, nonce, STATE_MAX_AGE_SECONDS));
    } else if (origin !== config.canonicalOrigin) {
      return redirect(res, `${config.canonicalOrigin}/auth/login`);
    }

    const state = randomBytes(24).toString('hex');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      scope: SCOPES.join(' '),
      redirect_uri: config.redirectUri,
      state,
      show_dialog: 'true', // never approve silently, even if the logout below stops working
    });
    // Spotify would otherwise reuse the account this browser is signed in to, so end
    // that session first. `continue` is undocumented, but sends the browser on to authorize.
    const logoutQuery = new URLSearchParams({ continue: `${AUTHORIZE_URL}?${query}` });
    redirect(res, `${LOGOUT_URL}?${logoutQuery}`, [...cookies, buildCookie(STATE_COOKIE, state, STATE_MAX_AGE_SECONDS)]);
  }

  async function handleCallback(req, res, url) {
    const cookies = parseCookies(req.headers.cookie);
    const clearState = [clearCookie(STATE_COOKIE), ...(handsOver ? [clearCookie(HANDOFF_COOKIE)] : [])];
    const failWith = (code) => redirect(res, `/?auth_error=${encodeURIComponent(code)}`, clearState);

    // The state check stops an attacker from logging a victim into the attacker's account.
    const state = url.searchParams.get('state');
    if (!state || state !== cookies[STATE_COOKIE]) return failWith('state_mismatch');
    const nonce = cookies[HANDOFF_COOKIE];
    if (handsOver && !NONCE_PATTERN.test(nonce ?? '')) return failWith('state_mismatch');

    const spotifyError = url.searchParams.get('error');
    if (spotifyError) return failWith(spotifyError);

    const code = url.searchParams.get('code');
    if (!code) return failWith('missing_code');

    let result;
    try {
      result = await requestToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
      });
    } catch {
      return failWith('spotify_unreachable');
    }
    if (!result.ok || !result.body.refresh_token) return failWith('token_exchange_failed');

    if (handsOver) {
      const code = storeHandoff(result.body.refresh_token, nonce);
      return redirect(res, `${config.appOrigin}/auth/handoff?code=${code}`, clearState);
    }
    redirect(res, '/', [
      ...clearState,
      buildCookie(REFRESH_COOKIE, result.body.refresh_token, REFRESH_MAX_AGE_SECONDS),
    ]);
  }

  /** The room's host collects a session from the callback, in the browser that signed in. */
  function handleHandoff(req, res, url) {
    const code = url.searchParams.get('code') ?? '';
    const handoff = handoffs.get(code);
    handoffs.delete(code); // usable once, whatever happens next
    const nonce = parseCookies(req.headers.cookie)[HANDOFF_COOKIE];
    const clearNonce = clearCookie(HANDOFF_COOKIE);
    if (!handoff || handoff.expiresAt < Date.now() || !nonce || nonce !== handoff.nonce) {
      return redirect(res, '/?auth_error=handoff_failed', [clearNonce]);
    }
    redirect(res, '/', [clearNonce, buildCookie(REFRESH_COOKIE, handoff.refreshToken, REFRESH_MAX_AGE_SECONDS)]);
  }

  /** Mints a fresh access token from the refresh cookie. */
  async function handleToken(req, res) {
    const refreshToken = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    if (!refreshToken) return sendJson(res, 401, { error: 'not_authenticated' });

    let result;
    try {
      result = await requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
    } catch {
      return sendJson(res, 502, { error: 'spotify_unreachable' });
    }

    if (!result.ok) {
      // invalid_grant means the token is dead, for example revoked or expired, so
      // sign out. Anything else may be a transient outage: keep the session.
      if (result.body.error === 'invalid_grant') {
        return sendJson(res, 401, { error: 'session_expired' }, { 'Set-Cookie': clearCookie(REFRESH_COOKIE) });
      }
      return sendJson(res, 502, { error: 'token_refresh_failed' });
    }

    // Spotify may rotate the refresh token. Keep the newest one if it does.
    const headers = result.body.refresh_token
      ? { 'Set-Cookie': buildCookie(REFRESH_COOKIE, result.body.refresh_token, REFRESH_MAX_AGE_SECONDS) }
      : {};
    sendJson(res, 200, { accessToken: result.body.access_token, expiresIn: result.body.expires_in }, headers);
  }

  return async function handleAuthRoute(req, res, url) {
    const { pathname } = url;
    const { method } = req;

    const remote = isRemote(req, config);
    if (method === 'GET' && pathname === '/auth/status') {
      sendJson(res, 200, {
        configured: config.configured,
        missing: config.missing,
        youtubeConfigured: config.youtubeConfigured,
        authenticated: !remote && hasSession(req),
        // A visitor through the tunnel can't sign in: Spotify returns to 127.0.0.1, their own computer.
        remote,
        // Where friends on other computers can reach this server, for invite links.
        publicOrigin: config.publicOrigin,
      });
    } else if (remote && pathname.startsWith('/auth/')) {
      if (method === 'GET' && pathname === '/auth/login') redirect(res, '/?auth_error=remote_sign_in');
      else sendJson(res, 403, { error: 'Spotify sign-in only works on the computer running the room.' });
    } else if (method === 'GET' && pathname === '/auth/login') {
      handleLogin(req, res, url);
    } else if (method === 'GET' && pathname === config.callbackPath) {
      await handleCallback(req, res, url);
    } else if (handsOver && method === 'GET' && pathname === '/auth/handoff') {
      handleHandoff(req, res, url);
    } else if (method === 'GET' && pathname === '/auth/token') {
      await handleToken(req, res);
    } else if (method === 'POST' && pathname === '/auth/logout') {
      // Browsers send Origin on POST. Another site's page can't sign the user out with a hidden form.
      if (req.headers.origin && !isAllowedOrigin(req.headers.origin, config)) {
        sendJson(res, 403, { error: 'Sign out from the room itself.' });
      } else {
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie(REFRESH_COOKIE) });
      }
    } else {
      return false;
    }
    return true;
  };
}
