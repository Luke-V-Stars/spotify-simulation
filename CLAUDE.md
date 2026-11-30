# CLAUDE.md

Context for Claude Code sessions in this repository. It's read automatically at the start of every new chat. Keep it up to date: when a session makes a decision or learns something non-obvious, add it under **Decisions and lessons** or **Session log**.

## The project

**Vinyl Listening Room**: a 3D room (Three.js) where each Spotify playlist is a walnut bookshelf and each song a vinyl record. Songs play through the Spotify Web Playback SDK (Premium only) or from YouTube on an on-screen TV. The README describes behaviour in detail. Read it before changing features, and update it when they change.

## Commands

```sh
npm start   # server at http://localhost:8888 (sign-in goes through 127.0.0.1:8888)
npm test    # node --test "tests/*.test.js"; needs no credentials or network
```

Requires Node 20.12 or newer. There's no build step: the browser loads ES modules directly, and the server serves Three.js from `node_modules`.

## Layout

- `server/`: plain `node:http`, no framework.
  - `config.js` reads `.env`.
  - `authRoutes.js` runs Spotify OAuth and is the only code that uses the client secret.
  - `youtubeMatches.js` runs YouTube search and the match cache, and is the only code that uses the YouTube key.
  - `app.js` holds the routes and static files.
- `public/js/main.js` is the composition root. Modules only know each other through the interfaces passed in there.
- `public/js/{auth,spotify,youtube,playback,scene,bookshelves,vinyl,interactions,ui}/` contain the feature modules.
- `tests/`: `server.test.js`, `shelves.test.js`, `spotify.test.js`, `youtube.test.js`.

## Conventions

- **Playback interface:** every source (SpotifyPlayback, YouTubePlayback, DemoPlayback and PlaybackSwitch) has `start`, `playTrack(track, playlist, shelfTracks)`, `toggle`, `next`, `previous`, `seek(ms)`, `setVolume(v)`, `onState(cb)` and `onError(cb(message, {fatal}))`.
- **Rendering on demand:** call `sceneManager.invalidate()` after anything visible changes.
- **Dependency injection:** servers and players take injectable `fetchImpl`, `createPlayer` and similar, so tests never reach Spotify or YouTube.
- **Error messages** are written for the user, plainly, and never include secrets.
- **Backslashes in Bash heredocs get mangled** by the tool: `\\` arrives as `\`, so regexes lose escapes and `\b` turns into a backspace character. Write scripts that contain backslashes with the Write tool, using `String.raw` where needed.
- **Line endings are mixed.** `README.md`, `server/authRoutes.js` and `public/js/main.js` use CRLF. Scripted find-and-replace must handle `\r\n`.

## Secrets and safety

- `.env` holds `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI` and `YOUTUBE_API_KEY`. Never print, read out or commit its values. To check a key loaded, report only whether it's set and its length.
- `data/` (the YouTube match cache) is gitignored.
- Never kill every Node process (`taskkill /IM node.exe`, `pkill node`). Stop only the specific PID, for example the one listening on a port.
- The user often has their own `npm start` running on port 8888. Don't stop it. For checks, run a second copy on another port, for example `SPOTIFY_REDIRECT_URI=http://127.0.0.1:8899/auth/callback node server/index.js`.

## Decisions and lessons

- **localhost vs 127.0.0.1:** Spotify rejects `localhost` redirect URIs, so sign-in uses `127.0.0.1`. YouTube refuses to play music videos (error 150) on a page addressed by an IP number, which was confirmed in headless Chrome: the same videos play at `localhost`. So the room is served at `localhost` (`config.appOrigin`), and `127.0.0.1` pages redirect there. After the OAuth callback, the session is handed over through `/auth/handoff` with a one-time, 60-second code bound to a `sp_handoff` nonce cookie. Hosted deployments with a real domain don't hand over.
- **Referrer-Policy is `strict-origin-when-cross-origin`**, because YouTube's embed requires a Referer.
- **YouTube's on-screen TV** must stay visible, at least 200×200 and uncovered, under YouTube's policy. The 3D wall TV shows cover art, because cross-origin iframes can't be drawn into WebGL.
- **YouTube quota:** search costs 100 units against a default of 10,000 a day, so about 100 new songs a day. Matches are cached for 30 days in `data/youtube-matches.json`. Anyone who can reach `/youtube/match` can spend the quota, which matters for a public deployment.
- **YouTube Premium can't remove ads** in embedded players for guests. The user dropped that idea.
- **Spotify Development Mode limits (February 2026):** followed playlists come back without songs, there are 5 allowlisted users, and playback needs Premium for every listener.
- **Demo mode** (`/?demo=1`) uses an invented library and stays silent, even on YouTube.
- **Browser-only bugs Node tests can't catch:**
  - Calling a stored `setTimeout` as a method (`this.#setTimer(...)`) throws "Illegal invocation" in browsers, so wrap it in an arrow function.
  - Chrome's back/forward cache keeps a left page's WebSocket open, so `SharedRoom` suspends the client on `pagehide` and resumes on `pageshow` when `persisted`.
- **Join timeout is 30 s:** a busy page, such as SwiftShader building the room, can delay a socket's `open` event by 20 s or more after the server accepts it.
- **Browser checks:** headless Chrome (`--headless=new --use-angle=swiftshader --enable-unsafe-swiftshader`) with its own `--user-data-dir` in the scratchpad renders the WebGL room. Await every CDP call (an un-awaited `Page.navigate` looked like a bug). Synthetic wheel input to a background tab can stall.
- **Debugging YouTube playback:** a headless Chrome driven over the DevTools protocol (Node's built-in `WebSocket`) can embed the IFrame API on the app's page and log state and error codes for given video IDs. This is how the error-150 cause was found.

## Multiplayer (in progress)

The plan has four stages. Stages 1 and 2 are done.

1. **Shared room (done):**
   - `server/rooms.js` (RoomRegistry, no network code) and `server/multiplayer.js` (`ws` at `/rooms/socket`).
   - Browser side in `public/js/multiplayer/`.
   - Invite links are `/?room=CODE`.
   - Only names and poses `{x, z, yaw}` travel live. Yaw is `camera.rotation.y`.
2. **Guests visit the host's real room (done):**
   - `POST /rooms` with `{library}` needs the `sp_refresh` cookie (a presence check only). It returns `{code, hostKey}`.
   - `server/sharedLibrary.js` rebuilds the library from known fields. It allows only `spotify:track:`/`spotify:local:` URIs and images from `*.scdn.co`/`*.spotifycdn.com`, and caps the size.
   - The library is stored gzipped as the whole `GET /rooms/CODE` response, against a 100 MB total budget.
   - Guests (`startGuestSession` in main.js) build the room from it with `openRoom`, so the layout matches the host's. Dropping a host's songs would shift the layout, and avatars with it.
   - Guests play through YouTube, or `UnavailablePlayback` without a key.
   - `hostKey` lives in the tab's sessionStorage (`vinyl-room:hosting`), so a reload rejoins as host. It's sent in the join message, and the player list marks `host: true`. Stage 3 should use it for host-only messages.
   - The demo library's `demo:track:` URIs would be refused. Browser tests that upload it must rewrite them.
3. **Listen together:** the host sends the song, position, paused flag and time. Guests play it, through YouTube for anyone without Premium, with clock-offset sync, and resync past about 2 s of drift.
4. **Put it online:** this needs HTTPS and a real domain. Locally the server binds to 127.0.0.1, and the WebSocket only accepts `Origin === config.appOrigin`, so LAN guests are refused too.

Limits: 12 players a room, 200 rooms, 1 KB messages, 30 messages a second (more than 120 a second disconnects), and empty rooms close after 10 minutes.

## Ideas discussed, not built

- **Other music sources:** Audius and Jamendo were considered, but their catalogues don't match Spotify's.

## Working with this user

- They want clear, numbered steps when setting things up outside the code, such as the Google Cloud console or the Spotify dashboard.
- Commit and push only when asked. Keep the README current with what's been built.

## Session log

Newest first. Add a line or two for each session that changes something.

- **2026-11-24, stage 2:**
  - Guests now see the host's real room (shared library, host key, guest session, Leave room).
  - Checked in headless Chrome. A second run found and fixed "Illegal invocation" on reconnect, sockets left open by the back/forward cache, and a join timeout too short for slow devices.
  - Tests: 225 passing.
- **2026-11-24, later:**
  - Multiplayer stage 1: shared demo rooms with avatars, an invite button and a name dialog.
  - Added `ws`, pinned to 8.22.1 rather than the 12-day-old 8.23.0. Prefer releases at least 2 weeks old.
  - Checked it with two headless Chrome tabs. Tests: 211 passing.
- **2026-11-24:**
  - Added the YouTube TV playback source, the Play-from toggle, the wall TV and the server-side match cache, committed by the user as d4540fc.
  - Helped create the YouTube Data API v3 key, restricted to that API.
  - Fixed videos cycling through matches (error 150 at `127.0.0.1`) by serving the room at `localhost` with a sign-in handover (c371bc0). Tests: 192 passing.
- **Earlier:** built the room, shelves, records, player bar, wall plaques and graphics, and updated the README (e09abed).
