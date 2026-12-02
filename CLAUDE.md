# CLAUDE.md

Context for Claude Code sessions in this repository. It's read automatically at the start of every new chat. Keep it up to date: when a session makes a decision or learns something non-obvious, add it under **Decisions and lessons** or **Session log**.

## The project

**Vinyl Listening Room**: a 3D room (Three.js) where each Spotify playlist is a walnut bookshelf and each song a vinyl record. Songs play through the Spotify Web Playback SDK (Premium only) or from YouTube on an on-screen TV. The README describes behaviour in detail. Read it before changing features, and update it when they change.

## Commands

```sh
npm start   # server at http://localhost:8888 (sign-in goes through 127.0.0.1:8888)
npm run share  # the same, plus a Cloudflare quick tunnel so friends elsewhere can join (needs cloudflared)
npm test    # node --test "tests/*.test.js"; needs no credentials or network
```

Requires Node 20.12 or newer. There's no build step: the browser loads ES modules directly, and the server serves Three.js from `node_modules`.

## Layout

- `server/`: plain `node:http`, no framework.
  - `config.js` reads `.env`.
  - `authRoutes.js` runs Spotify OAuth and is the only code that uses the client secret.
  - `youtubeMatches.js` runs YouTube search and the match cache, and is the only code that uses the YouTube key.
  - `app.js` holds the routes and static files.
  - `remote.js` holds the rules for tunnel visitors, and `tunnel.js` starts cloudflared for `npm run share`.
- `public/js/main.js` is the composition root. Modules only know each other through the interfaces passed in there.
- `public/js/{auth,spotify,youtube,playback,scene,bookshelves,vinyl,interactions,ui}/` contain the feature modules.
- `tests/`: `server.test.js`, `shelves.test.js`, `spotify.test.js`, `youtube.test.js`, `multiplayer.test.js`, `sharing.test.js`, `sharedRoom.test.js`, `songPanel.test.js`, `touchControls.test.js`, `touchHint.test.js`, `tvPanel.test.js`, `nowPlayingBar.test.js`, `songInteractions.test.js`.
  - `support/fakePage.js` (`installFakePage()`) stubs `document`/`window` so page modules run under Node. Install it before a dynamic `import()` of the module, since some (like `toast.js`) look up elements as they load. Tests using it get files of their own, because the globals must not reach other tests (each test file runs in its own process). It's outside the `tests/*.test.js` glob, so it isn't run as a test.
  - `sharedRoom.test.js` drives `SharedRoom` with the fake page, `t.mock.timers` and an injected `createClient`.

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
  - **Smaller and Hide (user's choice, 2026-12-01):** the user asked for a way to minimize the TV while music plays. A hidden player with audio running breaks YouTube's terms, and so does audio-only playback, so the user chose both options that are allowed.
  - **Smaller** puts `tv-small` on `<html>` (it must outrank the `:root` size variables in media queries). That sets `--tv-width`/`--tv-height` to 200px, and everything placed from those variables follows. The choice is saved as `vinyl-room:tv-size`.
  - **Hide** tucks the TV away (`TvPanel.isTucked`, the Show TV pill `#tv-show` in the top bar). `YouTubePlayback` pauses on `onTuck` and resumes on `onUntuck` only if it was playing.
  - Every start brings the TV back: `show()` on each song (`#playAt`) and `reveal()` in `toggle()`. Remote Play or Resume for all go through these too. A PLAYING or BUFFERING event while tucked can only be a late one, so it's paused again rather than revealed.
  - The buttons sit in `.tv-bar` under the screen, never over it. `--tv-panel-height` includes `--tv-bar-height` (28px, 40px on touch).
- **YouTube quota:** search costs 100 units against a default of 10,000 a day, so about 100 new songs a day. Matches are cached for 30 days in `data/youtube-matches.json`. Anyone who can reach `/youtube/match` can spend the quota, which matters for a public deployment.
- **YouTube Premium can't remove ads** in embedded players for guests. The user dropped that idea.
- **Spotify Development Mode limits (February 2026):** followed playlists come back without songs, there are 5 allowlisted users, and playback needs Premium for every listener.
- **Demo mode** (`/?demo=1`) uses an invented library and stays silent, even on YouTube.
- **Browser-only bugs Node tests can't catch:**
  - Calling a stored `setTimeout` as a method (`this.#setTimer(...)`) throws "Illegal invocation" in browsers, so wrap it in an arrow function.
  - WebGL 2 only promises 256 texture-array layers (many phones), and desktops usually allow 2048. Both texture arrays respect the limit: covers in `vinylRecords.js` and shelf names through `labelLayers()` in `bookshelfGenerator.js` (layer 0 blank; shelves past the limit get a plain header).
  - YouTube reports BUFFERING (not paused, at 0:00) before PLAYING, and `seekTo` can't work until it plays. So `YouTubePlayback` keeps a seek asked for before the video starts (`#pendingSeekMs`) and does it on the first PLAYING. Without that, a latecomer's line-up seek was dropped and never retried. Demo rooms are silent, so browser checks in them never showed it.
  - Chrome's back/forward cache keeps a left page's WebSocket open, so `SharedRoom` suspends the client on `pagehide` and resumes on `pageshow` when `persisted`.
  - **Phones draw symbol characters such as ⏸ ▶ ⏮ ⏭ as colour emoji**, which ignore the button's colour, because their fonts have no plain version and fall back to the emoji font. Windows (and so headless Chrome here, even emulating a phone) draws them plainly, so checks can't show it. Button icons are inline SVGs (`.icon`, `fill: currentColor`, `aria-hidden`). Don't put symbol characters in buttons. The play/pause button holds both icons, and `NowPlayingBar` toggles `is-paused` rather than setting `textContent`, which would wipe them.
- **Phone layout (2026-12-01):**
  - One media query, `(max-width: 640px), (max-height: 500px) and (orientation: landscape)`, defines the phone layout in `styles.css`. `PHONE_LAYOUT` in `public/js/ui/layout.js` must match it.
  - Panels are placed with variables: `--inset-*` (the edge gap plus `env(safe-area-inset-*)`), `--top-clear` (below the top bar), `--vh` (`100dvh` where supported). The song panel fills `--sheet-top` to `--sheet-bottom`, which the `has-tv` / `has-now-playing` body classes set. Change those variables, not fixed pixel offsets, or panels will run under the TV.
  - On phones the song panel joins the top of the player bar as one sheet. Upright, the TV is full width at the top. Sideways, the TV is at the top right and the sheet at the left (`--sheet-width`).
  - The ⋯ menu (`ui/topMenu.js`) holds `#source-toggle`, `#room-button` and `#sign-out` inside `#top-menu`, which is `display: contents` on larger screens so they sit in the bar as before. While it's open upright, it sets `--top-menu-push` so the TV moves down rather than being covered. On short screens the moved TV then covers part of the player bar for as long as the menu is open, which is acceptable. Covering the TV isn't.
  - **Touch controls (user's request):** one finger looks around in the upper half of the room view and walks in the lower half. Mouse rules are unchanged. `WalkControls` gives each press a `role` ('walk', 'look' or null) when it starts. `setTouchSplit(fn)` sets the line, and `fn` gets the press's x. `main.js` passes `currentRoomMiddle(clientX)` (`ui/layout.js`), the middle of the room left visible between the panels over that column (TV, song sheet, player bar), which falls back to the screen's middle under 80px. It goes by column because a rule of "panels at least 60% wide" ignored the Smaller TV (58% of an upright phone), which put the line behind the TV. The touch hint draws the line for the middle column. The screen's middle alone would leave about 30px for looking on an upright phone with the TV up. Touch walking ignores the eye-level rule, so looking up never leaves the lower half dead. Touch looking uses 0.0045 rad/px (mouse 0.0032). Tested in `tests/touchControls.test.js`, which drives the real `WalkControls` with a fake canvas.
  - **Touch hint:** `ui/touchHint.js` (`#touch-hint`, only when `isTouchFirst()`). It has labels above and below a dashed line at `--hint-split`, which it sets from `currentRoomMiddle` and keeps current with a MutationObserver on `class`/`hidden` changes and on resize. `WalkControls.onTouchGesture(cb)` reports 'look' or 'walk' once per touch drag after 12 px, so taps don't count. Two fingers count as looking. Tapping a record marks 'tap'. Once looking and walking have both been tried, it saves `vinyl-room:touch-hint-learned` and fades for good. Otherwise it fades after 25 s and returns next visit. Its state ('hidden' → 'showing' → 'leaving' → 'gone') makes it ignore gestures made during the fade. It's first in the markup with `pointer-events: none`, so every panel and the TV draw over it.
  - `scene/deviceProfile.js` `isTouchFirst()` (`pointer: coarse`) lowers the shadow map to 2048 and the pixel ratio to 1.5.
  - Checked in headless Chrome with `Emulation.setDeviceMetricsOverride` + `setTouchEmulationEnabled` at 375×548, 375×667, 667×375, 844×390 and 1280×800. The script forces the TV, song panel and player bar on and measures overlaps (`mobile-check.mjs` in that session's scratchpad). Touch emulation stays on for later runs on the same page, so check desktop in a separate run.
- **Join timeout is 30 s:** a busy page, such as SwiftShader building the room, can delay a socket's `open` event by 20 s or more after the server accepts it.
- **Browser checks:** headless Chrome (`--headless=new --use-angle=swiftshader --enable-unsafe-swiftshader`) with its own `--user-data-dir` in the scratchpad renders the WebGL room. Await every CDP call (an un-awaited `Page.navigate` looked like a bug). Synthetic wheel input to a background tab can stall. SwiftShader is slow: one 10-step touch drag took about 11 s and a screenshot 2 to 3 s, so real-time timers such as the touch hint's 25 s run out mid-check. Stretch them with `Page.addScriptToEvaluateOnNewDocument` wrapping `setTimeout` (see `hint-slow-check.mjs` in the touch hint session's scratchpad).
- **Debugging YouTube playback:** a headless Chrome driven over the DevTools protocol (Node's built-in `WebSocket`) can embed the IFrame API on the app's page and log state and error codes for given video IDs. This is how the error-150 cause was found.

## Multiplayer

The plan had four stages. All four are built and were tested through a real Cloudflare tunnel.

1. **Shared room (done):**
   - `server/rooms.js` (RoomRegistry, no network code) and `server/multiplayer.js` (`ws` at `/rooms/socket`).
   - Browser side in `public/js/multiplayer/`.
   - Invite links are `/?room=CODE`.
   - Only names and poses `{x, z, yaw}` travel live. Yaw is `camera.rotation.y`.
2. **Guests visit the host's real room (done):**
   - `POST /rooms` with `{library}` needs the `sp_refresh` cookie (a presence check only). It returns `{code, hostKey}`.
   - `server/sharedLibrary.js` rebuilds the library from known fields. It allows only `spotify:track:`/`spotify:local:` URIs and images from `*.scdn.co`/`*.spotifycdn.com`, and caps the size.
   - It never drops a song: one that fails the checks becomes a stand-in with `UNAVAILABLE_URI` (`spotify:local:unavailable`, so unplayable) in the same place. Local files with non-English names are percent-encoded to 9 characters a letter, so their URIs can pass the 400-character limit, and dropping them shifted the guest's records and shelves.
   - The library is stored gzipped as the whole `GET /rooms/CODE` response, against a 100 MB total budget.
   - Guests (`startGuestSession` in main.js) build the room from it with `openRoom`, so the layout matches the host's. Dropping a host's songs would shift the layout, and avatars with it.
   - Guests play through YouTube, or `UnavailablePlayback` without a key.
   - `hostKey` lives in the tab's sessionStorage (`vinyl-room:hosting`), so a reload rejoins as host. It's sent in the join message, and the player list marks `host: true`. Stage 3 should use it for host-only messages.
   - The demo library's `demo:track:` URIs would be refused. Browser tests that upload it must rewrite them.
3. **Listen together (done: Play, Pause and Resume for all):**
   - The user chose to let **anyone** (host or guest) control the shared song, not only the host. Plain **Play** and the plain pause button stay personal.
   - **UI:**
     - In the song panel, the **Play for all** button turns into **Pause for all** or **Resume for all** when the open record's URI is the shared song's.
     - The player bar has `#now-for-all`, shown while you're listening to the shared song.
     - Both buttons show only while connected to a room.
   - **Client → server:** `{type:'play', shelf, slot, uri}`, or `{type:'pause'|'resume', id}`.
     - `slot` is the record's place in its whole **playlist** (`record.place` = `shelf.firstTrack + record.slot`), not on its shelf. A playlist over 50 songs fills several shelves, each numbered from 0, so the shelf index was ambiguous.
     - The server can't read the gzipped library, so it only checks the shape (`SONG_URI` also allows `demo:track:`).
     - There's a 1 s cooldown per player for any of the three (`PLAY_COOLDOWN_MS`).
     - A pause or resume must name the current song's `id` and the right state, so a stale click or a double click from two people does nothing.
   - **Server state:** `room.song = {id, shelf, slot, uri, by, name, at, paused, positionMs}`, a timeline. While playing, the position is `now - at`. Pausing freezes `positionMs`. Resuming sets `at = now - positionMs`. The server broadcasts `{type:'song', action, by, name, now, song}` to everyone, the actor included. `welcome` carries `now` and `song`.
   - **Browser, `multiplayer/listenTogether.js`:**
     - `ServerClock` keeps the **largest** sample of server-minus-local time. A message read late (a busy page) only makes the server look behind, so the max is the best estimate. Measuring only from `welcome` caused a real 5 s mismatch in browser checks.
     - A latecomer hears no server times after `welcome`, which a page still building the room can read seconds late (9 s through the tunnel). So `SharedRoom` sends `{type:'time'}` at `CLOCK_CHECKS_MS` (1 to 60 s) after each welcome, and the server answers only that player with `{type:'time', now}`. A correction of over 250 ms calls `music.realign()`, which re-runs the line-up check. `followRoom` brings `playbackState.positionMs` up to now first, since playback states are snapshots.
     - `SharedSong.check(state)` returns pause, resume or seek. The pending pause or resume is one-shot. `touched()` (local toggle) clears it, and `leave()` (picked another song, next or previous) stops following until the next shared play or resume.
     - It lines up (seeks) once per start or resume, when more than 2 s off.
   - **Wiring:**
     - `openRoom` in main.js returns `{music}` (`setShared`, `leave`, `onRequest`, `song(action, song, details)`, `realign`).
     - `setShared(false)` only hides the "for all" buttons, and is also called while reconnecting. `leave()` stops following the shared song, and is called only on leaving the room for good. They used to be one call, so a dropped connection silently stopped following, and later shared pauses were ignored.
     - `SharedRoom` dedupes by song `id` after a reconnect, and sends a quiet `'sync'` if the song was paused or resumed meanwhile.
     - Resuming a song that isn't loaded here (for example, joined while paused) calls `playTrack`, then lines up.
   - Possible next step: a shared queue, or shared skip.
   - Client messages can be up to 768 characters (`MAX_MESSAGE_LENGTH`), to fit long local-file URIs. The socket's 1 KB cap is unchanged.
4. **Put it online (done: `npm run share`):**
   - **The user's choice (2026-11-30):** host on their own PC with a Cloudflare **quick tunnel**, not Render, Fly.io or a bought domain. It's free and needs no account or domain. The `*.trycloudflare.com` address changes on every run.
   - **Sign-in stays local.** The host uses `http://localhost:8888` and signs in through 127.0.0.1 as before, so the Spotify dashboard needs no change. Only guests use the tunnel.
   - `server/tunnel.js` spawns `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:PORT`. It's 127.0.0.1 because the server binds IPv4 only. It reads the URL from the log and announces it after "Registered tunnel connection", or after 20 s regardless. `index.js --share` then sets `config.publicOrigin` at runtime, which is why config stays mutable and consumers read it per request. ENOENT prints the winget install command. On Windows, `findCloudflared()` runs it by name when it's on PATH, and otherwise uses `Program Files (x86)\cloudflared`, `Program Files\cloudflared` or `%LOCALAPPDATA%\Microsoft\WinGet\Links`. That's because VS Code's terminals keep the PATH from when VS Code started, so even a new terminal tab missed a fresh install.
   - **Tunnel visitors** are detected by the `CF-Connecting-IP` header, or by Host matching `publicOrigin`, and only when `config.isLocal` (`server/remote.js`).
     - They can't use `/auth/*` except `status` (`login` redirects to `/?auth_error=remote_sign_in`, everything else is 403).
     - They can't upload a library.
     - Per IP: 5 demo rooms and 40 `/youtube/match` calls every 10 minutes.
     - The 127.0.0.1 → localhost redirect is skipped for them.
   - **Origins:** the WebSocket and `POST /rooms` accept `appOrigin` or `publicOrigin` (`isAllowedOrigin`).
   - **Browser:** `/auth/status` gains `remote` and `publicOrigin`. Invite links use `publicOrigin` (the `inviteOrigin` option on `SharedRoom`). Without it, the toast says a localhost link only works on this computer. Remote visitors see Connect disabled, with an explanation.
   - `PUBLIC_URL` in `.env` can set a fixed address, for example a named tunnel.
   - Static pages send `Content-Security-Policy: frame-ancestors 'none'`.
   - **A hosted deployment** (non-loopback redirect URI) still works as before. It skips the remote rules.

Limits: 12 players a room, 200 rooms, 1 KB messages, 30 messages a second (more than 120 a second disconnects), and empty rooms close after 10 minutes.

## Ideas discussed, not built

- **Other music sources:** Audius and Jamendo were considered, but their catalogues don't match Spotify's.

## Working with this user

- They want clear, numbered steps when setting things up outside the code, such as the Google Cloud console or the Spotify dashboard.
- Commit and push only when asked. Keep the README current with what's been built.

## Session log

Newest first. Add a line or two for each session that changes something.

- **2026-12-01, third bug sweep:** The user kept all three fixes.
  - Fixed: a still finger in a pinch counted as a tap (`SongInteractions` now tracks presses per pointer and ignores multi-finger gestures).
  - Fixed: with the Smaller TV, the touch split fell behind the TV (now per column, see Touch controls).
  - Fixed: Hide while a song was being found was undone when the video loaded (it's now cued with `cueVideoById` and starts on Show TV; `TvPanel.setStatus` changes the line without revealing).
  - Each new test failed against the old code. Tests: 302 passing.

- **2026-12-01, SVG icons:** The user saw the pause button as an emoji on their phone. Replaced ⏮ ⏸ ▶ ⏭ ✕ ⋯ with inline SVG icons (see browser-only bugs). The fake page's `classList` and attributes now remember what's set. The new `nowPlayingBar.test.js` failed against the old code. Checked visually in headless Chrome, but not yet on a real phone. Tests: 297 passing.

- **2026-12-01, smaller and hidden TV:** Added Smaller (200×200) and Hide (pauses) to the YouTube TV, with Show TV in the top bar (see YouTube's on-screen TV). The 5 new YouTube tests failed against the old `youtubePlayback.js`. Headless Chrome at 4 phone sizes and desktop: a 200×200 player when smaller, no overlaps, and Show TV only while hidden. The demo never shows the TV, so the script imported `/js/ui/tvPanel.js` into the page (`tv-check.mjs` in that session's scratchpad). Tests: 296 passing.

- **2026-12-01, touch hint:** Added the touch screen's look, walk and tap labels (see Phone layout). In headless Chrome: labels placed either side of the split, ticks after each gesture, learned and saved after both, gone after a reload, and never shown on desktop. Tests: 288 passing.

- **2026-12-01, touch look and walk:** One finger now looks around in the upper half of the visible room and walks in the lower half (see Phone layout). New tests were checked against the old controls: the 3 about the change failed, and the 3 about unchanged behaviour passed. A headless Chrome run with real touch events turned, tilted and walked as expected (`touch-check.mjs` in that session's scratchpad). Tests: 284 passing.

- **2026-12-01, mobile layout:** Added the phone layout (see Decisions and lessons): combined song and player sheet, `dvh` and safe areas, the ⋯ menu, 44px touch targets, and lighter shadows and pixel ratio on touch devices. On desktop, the song panel now starts below the top bar instead of covering Sign out. Not yet tried on a real phone. Still to do from the same review: a touch version of the control hint, tap-the-floor-to-walk, and checking whether iOS blocks YouTube songs that start without a tap (next song, Play for all). Tests: 278 passing.

- **2026-12-01, cloudflared fallback:** `npm run share` said cloudflared wasn't installed when it was, because the VS Code terminal had an old PATH. Added `findCloudflared()` (see stage 4) and tests. Tests: 278 passing.

- **2026-12-01, second bug sweep:**
  - Fixed: the shared library dropped malformed songs, shifting guests' layout (now stand-ins, see stage 2); shelf names ignored the GPU's texture-layer limit; demo songs never ended (`DemoPlayback` now plays on and stops at the playlist's end, with injectable `now`/`setTimer`/`clearTimer`); `SpotifyPlayback` failed at once after `not_ready` instead of waiting for `ready` again (`#waitForDevice`, injectable `loadSdk`); Escape in the name dialog also closed the song panel.
  - Added `tests/support/fakePage.js` and `songPanel.test.js`. Each new test was checked by putting its bug back in a scratch copy.
  - Tests: 274 passing.

- **2026-11-30, bug sweep:**
  - Fixed: YouTube guests never lined up with a shared song (see browser-only bugs); a dropped connection stopped following the shared song (see stage 3 wiring); a cookie that isn't percent-encoded, such as another localhost app's `50%`, made `/auth/status`, `/auth/token` and `POST /rooms` answer 500; a static file failing to open or read crashed the server (now opened before answering, then `pipeline`; `openFile` is injectable in `createApp`); the shared song's `slot` was ambiguous across a long playlist's shelves; `POST /auth/logout` accepted other sites' origins.
  - Each new test was checked by putting its bug back in a scratch copy and seeing it fail.
  - Tests: 267 passing.

- **2026-11-30, live tunnel test:**
  - cloudflared was already installed (`C:Program Files (x86)cloudflared`, on the system PATH, but not on PATH in shells opened before it). Ran `--share` on 8899: the host in a local tab, the guest and latecomer joining through the `trycloudflare.com` address. Remote status, sign-in refusal, CSP, the public invite link, Play for all and Pause for all all worked.
  - Found and fixed: the latecomer ran 9 s behind, because its clock came only from a `welcome` read late. Added the `time` request (see stage 3). After that, the rerun had everyone on the same second. The script is `tunnel-check.mjs` in that session's scratchpad.
  - Tests: 257 passing.
- **2026-11-30, stage 4 (sharing online):**
  - Built `npm run share` (Cloudflare quick tunnel), the tunnel-visitor rules and rate limits, public invite links, and `PUBLIC_URL`.
  - cloudflared wasn't installed yet, so the tunnel was tested with a faked process. `--share` without cloudflared was checked by hand: it prints install help and keeps serving locally.
  - Tests: 252 passing.
- **2026-11-30, Pause and Resume for all:**
  - Added a shared pause and resume (see stage 3) and moved the shared song to a server-side timeline.
  - Browser check: three headless Chrome tabs, paused from the host's player bar, a latecomer joining while paused, then a resume from the guest's song panel. Everyone landed on the same second, in two runs. The script is `pause-for-all-check.mjs` in that session's scratchpad. CDP clicks need `Page.bringToFront` first, or they can stall in a background tab.
  - Tests: 237 passing.
- **2026-11-30, Play for all:**
  - Anyone in a shared room can start a song for everyone, with clock sync and catch-up for late joiners (see stage 3 above).
  - Checked with three headless Chrome tabs in a demo room: guest → host worked, and a latecomer landed on the same second as the host. The checker script is `play-for-all-check.mjs` in that session's scratchpad.
  - Tests: 233 passing.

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
