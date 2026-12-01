/**
 * `npm run share`: puts the room on this computer online for friends, through a
 * Cloudflare quick tunnel. cloudflared connects out to Cloudflare, which gives it a
 * public HTTPS address like https://some-words.trycloudflare.com and passes visitors'
 * requests back down the connection. No account or domain is needed, nothing on this
 * computer is opened to the network, and the address is new each time.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
/** cloudflared prints the address before it's connected. This line means visitors can get through. */
const CONNECTED = /Registered tunnel connection/i;
/** If cloudflared's wording ever changes, the address is announced anyway after this long. */
const ANNOUNCE_ANYWAY_MS = 20_000;
const MAX_BUFFERED_OUTPUT = 8192;

export const INSTALL_HELP =
  'Install it with "winget install --id Cloudflare.cloudflared", then open a new terminal and run npm run share again. ' +
  'Other systems: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

/**
 * What to run for cloudflared. Normally just its name, found on PATH. But on Windows,
 * a terminal opened before cloudflared was installed (including every terminal in an
 * editor that was already running) still has the old PATH, so this falls back to the
 * places winget and the installer put it.
 * @returns {string} 'cloudflared', or the full path to cloudflared.exe
 */
export function findCloudflared({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== 'win32') return 'cloudflared';
  const onPath = (env.PATH ?? env.Path ?? '')
    .split(win32.delimiter)
    .map((folder) => folder.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
    .some((folder) => exists(win32.join(folder, 'cloudflared.exe')));
  if (onPath) return 'cloudflared';
  const usualPlaces = [
    env['ProgramFiles(x86)'] && win32.join(env['ProgramFiles(x86)'], 'cloudflared', 'cloudflared.exe'),
    env.ProgramFiles && win32.join(env.ProgramFiles, 'cloudflared', 'cloudflared.exe'),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
  ].filter(Boolean);
  return usualPlaces.find((file) => exists(file)) ?? 'cloudflared';
}

/**
 * @param {object} options
 * @param {number} options.port where this server listens on this computer
 * @param {(url: string) => void} options.onUrl called once, when friends can reach the room at url
 * @param {(message: string) => void} options.onClose called once if the tunnel can't start or stops by itself
 * @param {string} [options.command] what to run; found by findCloudflared() unless given
 * @param {typeof spawn} [options.spawnImpl]
 * @param {(callback: () => void, ms: number) => any} [options.setTimer]
 * @returns {{stop: () => void}}
 */
export function startTunnel({
  port,
  onUrl,
  onClose,
  command = findCloudflared(),
  spawnImpl = spawn,
  // Wrapped: setTimeout must not be called as another object's method.
  setTimer = (callback, ms) => setTimeout(callback, ms),
}) {
  // 127.0.0.1 rather than localhost: the server listens on IPv4 only, and localhost can mean IPv6.
  const child = spawnImpl(command, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  let url = null;
  let announced = false;
  let finished = false;

  const announce = () => {
    if (announced || finished || !url) return;
    announced = true;
    onUrl(url);
  };
  const close = (message) => {
    if (finished) return;
    finished = true;
    onClose(message);
  };

  const read = (chunk) => {
    output = (output + chunk).slice(-MAX_BUFFERED_OUTPUT);
    if (!url) {
      url = TUNNEL_URL.exec(output)?.[0] ?? null;
      if (url) setTimer(announce, ANNOUNCE_ANYWAY_MS)?.unref?.();
    }
    if (url && CONNECTED.test(output)) announce();
  };
  child.stdout?.on('data', read);
  child.stderr?.on('data', read);

  child.on('error', (error) => {
    close(error.code === 'ENOENT' ? `cloudflared isn't installed. ${INSTALL_HELP}` : `The tunnel couldn't start: ${error.message}`);
  });
  child.on('exit', (code) => {
    close(`The tunnel stopped${code === null ? '' : ` (exit code ${code})`}. Friends can't reach the room until you run npm run share again.`);
  });

  return {
    stop() {
      finished = true;
      child.kill();
    },
  };
}
