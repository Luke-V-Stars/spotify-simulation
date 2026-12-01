# spotify-simulation

**Vinyl Listening Room**: a 3D space where your Spotify library is viewable and can play music.

Every playlist becomes a walnut bookshelf in a wood-panelled listening room sized to your library, and every song a vinyl record in a sleeve showing its album cover. Walk around the room, click a record to see the song's details, and play it right there from a full player bar with seeking and volume: through Spotify with Premium, or from YouTube on a TV for anyone else. Your top 5 songs hang on the wall as gold record awards.

## Quick start

Requires Node 20.12 or newer.

```sh
npm install
npm start
```

Open <http://localhost:8888> and choose **Explore the demo room**. The demo needs no Spotify account: it uses an invented library and silently simulates playback, so everything except the audio can be tried straight away.

## Connecting Spotify

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Add this Redirect URI to the app: `http://127.0.0.1:8888/auth/callback`
3. Under APIs, enable **Web API** and **Web Playback SDK**.
4. Copy `.env.example` to `.env` and fill in the values:

   | Variable | Value |
   | --- | --- |
   | `SPOTIFY_CLIENT_ID` | From the dashboard |
   | `SPOTIFY_CLIENT_SECRET` | From the dashboard. Stays on the server |
   | `SPOTIFY_REDIRECT_URI` | Must exactly match the dashboard |

5. Restart the server and click **Connect Spotify**.

The redirect URI must use `127.0.0.1`, because Spotify no longer accepts `localhost` ones. The room itself runs at `localhost`, though, because YouTube won't play music on a page addressed by an IP number. So signing in passes through `127.0.0.1` and then hands the session back to `localhost`, using a one-time code that expires after a minute and only works in the browser that started signing in. Opening `127.0.0.1:8888` takes you to `localhost` automatically. `.env` is ignored by git, so credentials stay out of the repository.

### Spotify's limits

These come from Spotify's [February 2026 changes](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide) and apply to apps in Development Mode:

- **Followed playlists appear as empty shelves.** Spotify only returns songs for playlists the user owns or collaborates on. The shelf and name still appear, and the app explains why they're empty. Apps with Extended Quota aren't affected.
- **The app owner needs Premium**, and a new app is limited to 5 users, who must be added in the dashboard. Anyone else can log in, but the app then shows an error asking them to get added.
- **Playback requires Premium for each listener**, plus a browser that supports EME (desktop Chrome, Edge or Firefox). Anyone else can still browse the shelves and song details.

Choosing **Connect Spotify** always asks for a Spotify login. To do that it first ends the browser's Spotify session, which also signs that browser out of other Spotify sites such as the web player.

## Playing from YouTube (optional)

Songs can also play from YouTube on a TV in the corner of the screen. This is for listeners Spotify can't play for, such as without Premium or on a phone, and for anyone who chooses it with the **Play from** button in the top bar.

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an API key, and enable **YouTube Data API v3** for its project. Restricting the key to that API is a good idea.
2. Add it to `.env` as `YOUTUBE_API_KEY`, and restart the server.

The key stays on the server, which searches YouTube for each song. Only the video IDs reach the browser.

- **Which video plays:** the server searches for the artist and title, then puts the videos whose length is closest to the Spotify song's first, which favours the studio recording over live versions and long music videos. If a video's owner doesn't allow it to play on other sites, the next match plays instead.
- **Automatic switch:** when Spotify can't play in this session, songs switch to YouTube by themselves and the **Play from** button goes away.
- **The daily limit:** Google's default quota allows about 100 searches a day, and it resets at midnight Pacific time. Each song is searched for only the first time it's played. Matches are saved in `data/youtube-matches.json`, which is ignored by git, and kept for 30 days, so replaying songs or restarting the server costs nothing.
- **Ads** play as they would on YouTube.
- **Use `localhost`:** YouTube refuses to play music videos, with error 150, on a page opened at an IP address such as `127.0.0.1`. The server sends you to `localhost` for this reason. A deployed site with a real domain name isn't affected.
- **The on-screen TV** stays visible, at least 200 × 200 pixels and uncovered, while a song is loaded, as YouTube's rules for embedded players require. The song panel moves below it. Its line underneath shows which video is playing, so a wrong match is easy to spot.
- **Making the TV smaller or hiding it:** the buttons under the screen do this.
  - **Smaller** shrinks it to 200 × 200, the least YouTube allows, while the music keeps playing. **Bigger** undoes it. The size is remembered in this browser.
  - **Hide** puts the TV away and pauses the song, because YouTube doesn't allow its videos to play out of sight. **Show TV** in the top bar brings it back, and carries on with the song if it was playing.
  - Anything that starts a song while the TV is hidden brings the TV back first: pressing play, choosing a record, the next song starting, or someone choosing **Play for all** or **Resume for all**.
- **The TV in the room** hangs on the far wall above the plaques. It shows the cover, title and artist of whatever is playing, from either service. It can't show the video itself, because browsers don't let a page read the picture from another site's player.
- **Next and previous** move through the whole playlist, or through the shelf for Liked Songs, Your Top Songs and Suggested For You. At the end of the list, playback stops. A song with no playable video is skipped when the list reaches it, but not when you chose it yourself.
- **The demo room stays silent:** its songs are invented, so there's nothing to find on YouTube.

## Shared rooms

People can walk around the same room together: yours, or the demo room.

1. In your room, or the demo room, click **Invite friends**, choose the name others will see, and click **Open room**. The invite link, such as `http://localhost:8888/?room=K7QX2M`, is copied.
2. Anyone who opens the link sees the same room: your shelves, Liked Songs, top songs, suggestions and plaques, laid out exactly as you see them. Guests don't need a Spotify account. They choose a name and join.
3. Each player appears to the others as a figure in their own colour, with their name above it and a visor showing which way they face. The host's name tag says **host**.
4. The room button shows the code and how many people are there. Click it to copy the link again.
5. To play a song for everyone, open its record and click **Play for all**. The host and guests can both do this. It starts the song for everyone in the room, through Spotify for the host if they have Premium and through YouTube on the TV for guests. Everyone is told who chose it. **Play** still plays a song just for you.
6. While that song plays, the button becomes **Pause for all**, both on the song's record and in the player bar. Anyone can press it to pause the song for everyone, and then **Resume for all** carries on for everyone from the same point.

### Playing together

- **Staying together:** once the song starts on your computer, it moves to where everyone else is if it's more than 2 seconds off. That covers YouTube taking a moment to find and load the video: YouTube can't jump ahead while the video is still loading, so the move happens as soon as it starts playing. Resuming lines everyone up again in the same way.
- **Joining late:** anyone who joins while a shared song is playing starts it at the point the others have reached. Their browser checks the server's clock a few times in the first minute and moves the song if it started in the wrong place, which can happen when a slow connection makes the room take a while to load. If it's paused, they're told so, and it starts for them when someone resumes it.
- **Your own controls still work.** The plain pause button, skipping, seeking and volume only change what you hear, and the room doesn't undo them. If you pick another song yourself, you stop following the room until the next **Play for all** or **Resume for all**, which bring you back in. When the shared song ends, each person carries on through that shelf on their own player.
- **Losing the connection:** the room reconnects by itself, and you keep listening along. The **for all** buttons are hidden until you're back. If someone paused, resumed or changed the shared song while you were away, you catch up when you reconnect.
- **Two people pressing at once:** only the first press counts, so the song isn't paused and then immediately resumed.
- **Spotify and YouTube can differ slightly.** A video's intro or edit can be a few seconds different from the Spotify recording, so the two can't line up exactly.
- **Limits:** each person can play, pause or resume for everyone at most once a second. Local files can't be played for everyone. A guest who can't hear anything, such as on a server with no YouTube key, can still pick songs for the others.

- **What guests see:** everything on your shelves. The dialog says so before a room opens. They don't see your Spotify account, email or sign-in. Only someone signed in to Spotify can share a library.
- **What guests hear:** songs they play come from YouTube on the TV, if the server has a YouTube key, because your Spotify can't play for them. Their searches count toward the same daily YouTube limit. Without a key, guests can look around but not play.
- **Checks on the shared library:** the server rebuilds it from known fields only, limits its size, and keeps only cover images from Spotify's own image servers, so a room can't make guests' browsers load other sites. A song that fails the checks, such as a local file whose long name makes its ID too long, stays in its place but can't be played, so guests' shelves always match yours.
- **Rooms:** codes are 6 random characters, without look-alikes such as 0 and O. A room holds up to 12 people. It closes 10 minutes after the last person leaves, so a reload rejoins it. A host who reloads stays the host.
- **What's shared live:** each player's chosen name, where they stand, and the song shared with everyone: whether it's playing or paused, and where. A song is sent as its playlist, its place in that playlist and its Spotify ID, which every player already has. Its place counts across all of a long playlist's shelves, so the same song on two of them is never mixed up.

## Inviting friends on other computers

The room runs on your computer. `npm run share` gives it a temporary public address through a free [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/), so friends anywhere can join. You don't need a Cloudflare account or a domain.

**One-time setup:** install cloudflared. On Windows, run this. If a terminal you opened before installing doesn't have cloudflared on its PATH yet, `npm run share` still finds it in the folder winget installed it to:

```sh
winget install --id Cloudflare.cloudflared
```

On other systems, use [Cloudflare's downloads page](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).

**Each time you play together:**

1. Stop `npm start` if it's running, and run `npm run share` instead. After a few seconds it prints an address such as `https://quiet-river-1234.trycloudflare.com`.
2. Open your room at <http://localhost:8888> as usual, and sign in to Spotify if you haven't already.
3. Click **Invite friends** and open a room. The link that's copied uses the public address. Send it to your friends.
4. Friends open the link, choose a name and join. They don't need Spotify. Songs play for them from YouTube on the TV.
5. Press Ctrl+C in the terminal to go offline. Rooms close and the address stops working.

How it works:

- **The address is new each time** you run `npm run share`. Old links stop working when you stop it, so send a fresh invite each session.
- **Your computer must stay on**, with `npm run share` running, for as long as people are in the room.
- **Spotify sign-in only works on your computer.** Visitors through the tunnel can't sign in (Spotify always returns to `127.0.0.1`, which on their computer is their own machine) and can't share a library. They can join your room, or look around the demo room.
- **Limits for visitors:** to stop a leaked link from using up your server, each visitor can look up 40 songs on YouTube and open 5 demo rooms every 10 minutes. You're never limited. Lookups for songs already in the match cache don't spend your YouTube quota.
- **Nothing on your computer is opened to the network.** cloudflared connects out to Cloudflare, and the server itself still only listens on `127.0.0.1`. Only the room's own pages and routes can be reached through the tunnel.
- **A fixed address:** if you set up your own named Cloudflare Tunnel on a domain, put its address in `.env` as `PUBLIC_URL=https://…` and use `npm start`. Invite links will use it.
- **Without `npm run share`**, Invite friends copies a `localhost` link, which only works on your computer. The message says so.

## Controls

| Action | Mouse | Touch |
| --- | --- | --- |
| Walk, by pulling the floor as when dragging a map | Left-drag, starting below eye level | One-finger drag in the lower half of the room view |
| Look around | Right-drag | One-finger drag in the upper half of the room view, or a two-finger drag |
| Walk forward or back | Scroll | Pinch |
| Open a song's details | Click a record | Tap a record |
| Fly to a shelf | Click the shelf, or choose it under **Shelves** | Tap the shelf, or choose it under **Shelves** |

On touch screens, the room view is the part of the screen the room shows in. On an upright phone that's between the TV and the player bar, so the split falls at the middle of that gap rather than the middle of the screen. Where a drag starts decides what it does, so a drag that wanders across the middle carries on as it began. A finger in the lower half walks even while you're looking up.

On a touch screen, labels show where to drag: **Drag here to look around** above a dashed line at the split, **Drag here to walk** below it, and **Tap a record to see the song**. Each label dims with a tick once you've tried it. When you've both looked and walked, the labels fade and don't come back in that browser. If you ignore them, they fade after 25 seconds and return on your next visit. Touches pass through them to the room, and every panel, the TV included, is drawn over them. With a mouse, the hint in the top bar describes the mouse controls instead.

### Player bar

Once a song is playing, a bar along the bottom of the screen shows its cover, title and artist, with:

- **Previous / next** song, and **play / pause**.
- **−10 / +10** buttons to skip back or forward 10 seconds.
- A **timeline** showing elapsed and total time. Drag it to seek: the song only jumps when you let go, and the slider isn't pulled from under you while you hold it.
- A **volume** slider.

The demo room's player simulates the same position, seeking and track changes without any audio. Each song plays on to the next when its time is up, and the playlist stops at its end.

### On phones

The room works on phones, held upright or sideways. Phones play through YouTube, because Spotify's Web Playback SDK doesn't run in mobile browsers.

- **One sheet at the bottom:** the player bar and the song's details join into one panel. While a song plays, the player bar shows alone. Tapping a record opens its details above it, with **Play** first so it stays in view on short screens. The sheet never takes more than 60% of the screen, and never reaches up under the TV.
- **Held upright,** the TV spans the top of the screen. **Held sideways,** it sits at the top right, with the sheet beside it on the left.
- **The ⋯ menu** at the top right holds **Play from**, the room button and **Sign out**. When it opens while the TV is up, the TV moves down out of its way, because YouTube's player must never be covered.
- **The −10 / +10 buttons and volume slider** are hidden: use the phone's own volume buttons. The cover in the player bar makes way for **Pause for all** when that's showing.
- **Buttons are at least 44 pixels** on touch screens, and everything stays clear of notches and the home bar.

To try it on a real phone, use `npm run share` and open the tunnel's address on the phone. Opening your computer's local IP address, such as `192.168.1.20:8888`, won't play YouTube, for the same reason as `127.0.0.1` (see [Playing from YouTube](#playing-from-youtube-optional)).

## How it behaves

- **Shelves:** each holds up to 50 records, with overflow shelves added beside it and labelled by part, such as `Road Trip (2/3)`. Empty playlists still get a shelf.
- **Extra shelves:** Liked Songs comes first and holds every song you've liked, followed by Your Top Songs (your top 50 from about the last 6 months) and Suggested For You. Suggestions are up to 50 songs you don't already have: songs in your top artists' most common genres, then other songs by those artists. They're built from search results because Spotify has deprecated its recommendations endpoint, and the genre part depends on a field Spotify has also marked deprecated, so they aren't Spotify's own personalised picks. Next and previous stay within the shelf on these, as they're played by song rather than as a playlist. If you connected before these shelves were added, restart the server, then sign out and connect again to grant the new permissions.
- **Wall plaques:** your top 5 songs hang on the far wall like gold record awards, with number one at the centre. Clicking one opens that song, as with any record.
- **The room:** a polished oak plank floor, walnut panelling below fabric-covered walls, crown moulding, a beamed ceiling and recessed warm downlights that throw scallops of light on the walls. Every texture is painted on a canvas when the page loads, so the project ships no image files.
- **The shelves:** walnut, with softened edges, a stepped top, raised strips up each side and a lip along each board to keep records in. Each shelf is a slightly different tone, as if cut from a different board, and a hidden warm light strip under each board glows down the back between the records.
- **Room size:** the room is the smallest square that fits every shelf, from 7.5m to 25m across.
- **Placement:** every shelf stands in a freestanding row, like the stacks in a library, either side of a central aisle and clear of the walls (96 in all). Beyond that, all shelves shrink evenly so that nothing is left out.
- **Starting point:** you start against one wall, looking down the central aisle toward your first playlists, which begin at the far end of the rows. Shelves and walls stop you walking through them.
- **Moving and looking up:** facing too far up to see anything below eye level, the mouse, scroll wheel and pinch can't walk until you look back down. A finger dragging in the lower half of a touch screen still can.
- **Shelf names:** each name is engraved in gold into a wooden header board along the top of its shelf.
- **Records:** a hovered record's vinyl peeks out of its sleeve. A selected or playing record's vinyl slides further out, and spins while playing.
- **Skipped items:** podcast episodes in a playlist aren't shown. Local files appear as records but can't be played.
- **Artwork:** up to 2,047 different covers are shown (fewer on GPUs with lower limits). Records beyond that keep a plain sleeve. Covers are stored at 128px, or 64px for libraries with over 512 of them.
- **Shelf names:** the GPU's limit applies to shelf names too: it's usually 2,047 shelves, but can be 255 on some phones. Shelves beyond it have a plain header board.

## Project structure

```
server/                  Node server with no framework
  config.js              Reads and validates environment variables
  authRoutes.js          OAuth 2.0 flow; the only code that uses the client secret
  youtubeMatches.js      Finds each song's YouTube video, and remembers matches; the only code that uses the YouTube key
  rooms.js               Shared rooms: codes, who's in each, and checking every message
  multiplayer.js         Shared rooms over the network: opening and fetching rooms, and the WebSocket, with origin, size and rate limits
  sharedLibrary.js       Checks a library a host shares before any guest sees it
  remote.js              Rules for visitors through the tunnel: who they are, allowed origins, rate limits
  tunnel.js              npm run share: starts a Cloudflare quick tunnel and finds its public address
  app.js                 Routes and static files
  index.js               Entry point: loads .env, listens, and opens the tunnel with --share
public/js/
  main.js                Connects all the modules below
  auth/                  Browser side of authentication
  spotify/               Web API client, library loading, Playback SDK, demo mode
  youtube/               YouTube's player, asking the server for matches, playing through a list
  playback/              Switching between Spotify and YouTube
  multiplayer/           Shared rooms: the live connection, other players' figures, sending your position, playing, pausing and resuming songs for everyone
  scene/                 Renderer, camera, walking controls, the room, the wall TV, painted textures, softened-box woodwork, texture arrays
  bookshelves/           Which shelves exist, the room's size, where they stand, their meshes
  vinyl/                 Instanced sleeves and discs, shader, album art streaming, glow, wall plaques
  interactions/          Hover and click handling, and picking
  ui/                    Panels, drawer, now-playing bar, TV panel, source button, room button and name dialog, the ⋯ menu, overlay, formatting
tests/                   Unit and server tests (npm test)
```

There's no build step: the browser loads ES modules directly, and the server exposes Three.js from `node_modules`. The only other dependency is [`ws`](https://www.npmjs.com/package/ws), the WebSocket server for shared rooms.

### Authentication

The browser never sees the client secret or the refresh token. The server runs the Authorization Code flow, keeps the refresh token in an `HttpOnly` cookie, and hands the browser short-lived access tokens from `/auth/token`, held in memory only. The Web Playback SDK requires those tokens client-side. For a public deployment, use an HTTPS redirect URI, which also turns on `Secure` cookies.

Signing out only works from the room's own pages, so another site can't sign you out. Browsers send cookies set on `localhost` to every port, so other apps you run locally can leave cookies here too. A cookie of theirs that the server can't read is ignored rather than breaking sign-in.

Pages are served with `Referrer-Policy: strict-origin-when-cross-origin`, because YouTube's embedded player refuses to play without a Referer naming the site. Other sites receive only the origin, never a full URL. For a public deployment, note that anyone who can reach the server can use `/youtube/match`, and so spend the day's search quota.

If one of the app's files can't be read, for example because another program has it locked, the server answers that request with "not found" and keeps running.

### Performance

The room is designed so that cost grows slowly with library size:

- **One draw call for all records.** Sleeves and their discs are a single `InstancedMesh`, and covers come from a texture array selected per instance. A disc inside its sleeve isn't drawn.
- **No per-frame data uploads.** Hover, selection, spin and glow are uniforms compared against `gl_InstanceID` in the shader.
- **Picking does no raycasting against triangles.** `recordPicker.js` intersects the ray with each shelf's box and computes the grid cell, so its cost depends on shelf count rather than song count.
- **Rendering on demand.** A still room issues no draw calls at all.
- **All shelves in one mesh.** Every shelf's woodwork, light strip and engraved name is an instance of a shared mesh, so adding shelves barely adds draw calls. `boxBatch.js` builds the woodwork from real-sized boxes whose shared-vertex chamfers read as rounded edges at 44 triangles a box.
- **Few real lights.** Every ceiling fixture glows, but only five are real lights, since each one costs every pixel. A painted environment map supplies the sheen on polished wood and keeps faces turned away from the lamps from going black.
- **Static shadows.** The shadow map is drawn once, since shelves don't move.
- **Lighter on phones.** On touch screens the shadow map is 2048 pixels square rather than 4096, a quarter of the memory, and the room is drawn at no more than 1.5 pixels per screen point rather than 2, about 44% fewer pixels.
- **Simpler shelves when there are many.** Past 200 shelves, each drops its softened edges and small decorative parts, going from about 900 triangles to about 150.
- **Streamed artwork.** Covers load in the background using Spotify's 300px images, scaled down, and upload in batches. The song panel uses the full-size image.

## Tests

```sh
npm test
```

These cover shelf planning and layout, shelf geometry and softened boxes, walking and collisions, picking, Spotify response handling and retries, library error messages, player position and seeking, waiting for the Spotify player to reconnect, the demo player playing on and stopping at the end, shelf names within the GPU's limit, YouTube matching, lining a shared song up on YouTube once its video starts, quota errors and the match cache with YouTube mocked, the YouTube player and switching between services, the OAuth routes and the handover to `localhost` with Spotify mocked, stray cookies from other apps on `localhost`, refusing sign-out from other sites, static file safety and files that can't be read, and shared rooms: checking shared libraries and keeping every song's place, host keys, joining, moving, leaving, playing, pausing and resuming songs for everyone and catching up, refusing bad messages, other sites and floods over a real socket, the browser's reconnecting and smoothing, and the page's side of a room with a fake page: following the shared song through a dropped connection, and leaving for good, and the song panel's Escape key, and sharing: what tunnel visitors may and may not do, their rate limits, and starting the tunnel with cloudflared faked. No credentials or network access are needed.
