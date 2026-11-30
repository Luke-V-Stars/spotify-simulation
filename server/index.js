/**
 * Server entry point: loads .env, then starts listening.
 * With --share (npm run share), it also opens a Cloudflare tunnel so friends on other
 * computers can join (see tunnel.js).
 */

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { startTunnel } from './tunnel.js';

try {
  process.loadEnvFile();
} catch (error) {
  // No .env yet is fine: the app runs in demo-only mode until credentials exist.
  if (error.code !== 'ENOENT') throw error;
}

const config = loadConfig();
const sharing = process.argv.includes('--share');

createApp(config).listen(config.port, config.host, () => {
  console.log(`Listening room open at ${config.appOrigin}`);
  if (!config.configured) {
    console.log(`Spotify login disabled, demo mode only. Missing in .env: ${config.missing.join(', ')}`);
  }
  if (!config.youtubeConfigured) {
    console.log('YouTube playback disabled. Add YOUTUBE_API_KEY to .env to play songs on the TV.');
  }
  if (config.usesRejectedLocalhost) {
    console.warn('Spotify rejects "localhost" redirect URIs. Use http://127.0.0.1:<port>/... instead.');
  }
  if (config.invalidPublicUrl) {
    console.warn('PUBLIC_URL in .env is ignored: it must be an https:// address.');
  } else if (config.publicOrigin && !sharing) {
    console.log(`Friends can join at ${config.publicOrigin} (from PUBLIC_URL).`);
  }
  if (sharing) share();
});

/** Opens the tunnel, and points invite links at its address while it's up. */
function share() {
  if (!config.isLocal) {
    console.log('npm run share is for a room running on this computer. This server is already hosted online.');
    return;
  }
  console.log('Opening a tunnel so friends on other computers can join…');
  const tunnel = startTunnel({
    port: config.port,
    onUrl: (url) => {
      config.publicOrigin = url;
      console.log('');
      console.log(`  Friends can join at ${url}`);
      console.log(`  Open your room at ${config.appOrigin} and click Invite friends to copy a link for them.`);
      console.log('  The address is new each time you run npm run share. Press Ctrl+C to go offline.');
      console.log('');
    },
    onClose: (message) => {
      config.publicOrigin = null;
      console.warn(message);
    },
  });
  // Take the tunnel down with the server, however it stops.
  process.on('exit', () => tunnel.stop());
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}
