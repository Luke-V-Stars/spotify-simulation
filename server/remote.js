/**
 * Visitors from other computers. On a developer's machine the server only listens on
 * this computer, and friends reach it through a Cloudflare Tunnel (`npm run share`),
 * which gives it a public HTTPS address (config.publicOrigin).
 *
 * Tunnel visitors are guests: they can walk around rooms and play songs from YouTube,
 * but they can't sign in to Spotify (sign-in returns to 127.0.0.1, which on their
 * computer is their own machine) and can't share a library. What they can do that costs
 * something is rate-limited per visitor, so a leaked link can't use up the server.
 */

/**
 * Whether a request came through the tunnel. Cloudflare adds CF-Connecting-IP to every
 * request it passes on, and requests made on this computer never have it. A hosted
 * deployment has no tunnel: everyone is a visitor there, under its normal rules.
 */
export function isRemote(req, config) {
  if (!config.isLocal) return false;
  if (typeof req.headers['cf-connecting-ip'] === 'string') return true;
  return config.publicOrigin !== null && req.headers.host === new URL(config.publicOrigin).host;
}

/** The visitor's own address, as Cloudflare saw it, for rate limits. */
export const remoteAddress = (req) => req.headers['cf-connecting-ip'] ?? 'unknown';

/** Whether a page at this origin may use the room: this computer's address, or the public one. */
export function isAllowedOrigin(origin, config) {
  return origin === config.appOrigin || (config.publicOrigin !== null && origin === config.publicOrigin);
}

/**
 * Allows each key (a visitor's address) `limit` uses per window.
 * @returns {(key: string) => boolean} true if this use is allowed
 */
export function createRateLimiter({ limit, windowMs, now = Date.now, maxKeys = 10_000 }) {
  const windows = new Map();
  return (key) => {
    const time = now();
    let window = windows.get(key);
    if (!window || time - window.start >= windowMs) {
      if (!window && windows.size >= maxKeys) {
        for (const [oldKey, old] of windows) if (time - old.start >= windowMs) windows.delete(oldKey);
        // Still full of live windows: something is flooding, so refuse rather than grow.
        if (windows.size >= maxKeys) return false;
      }
      window = { start: time, count: 0 };
      windows.set(key, window);
    }
    window.count++;
    return window.count <= limit;
  };
}
