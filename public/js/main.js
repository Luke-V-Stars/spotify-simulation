/**
 * Composition root: decides how the session starts, then wires authentication,
 * Spotify services, the 3D scene and the UI together. Modules don't know about each
 * other beyond the interfaces passed in here.
 */

import { AuthClient, AuthExpiredError } from './auth/authClient.js';
import { buildBookshelves, shelfFocusView } from './bookshelves/bookshelfGenerator.js';
import { layoutBookshelves } from './bookshelves/shelfLayout.js';
import { planBookshelves } from './bookshelves/shelfPlanner.js';
import { SongInteractions } from './interactions/songInteractions.js';
import { findSharedRecord, SharedSong } from './multiplayer/listenTogether.js';
import { fetchRoom } from './multiplayer/roomClient.js';
import { hostedRoom, roomCodeFrom, SharedRoom } from './multiplayer/sharedRoom.js';
import { PlaybackSwitch } from './playback/playbackSwitch.js';
import { UnavailablePlayback } from './playback/unavailablePlayback.js';
import { isTouchFirst } from './scene/deviceProfile.js';
import { buildRoom } from './scene/room.js';
import { buildRoomTv } from './scene/roomTv.js';
import { SceneManager } from './scene/sceneManager.js';
import { SpotifyApiClient } from './spotify/apiClient.js';
import { createDemoLibrary, DemoPlayback } from './spotify/demoLibrary.js';
import { fetchAssembledShelves, fetchLibrary, libraryFailureMessage, TOP_SONGS_ID } from './spotify/libraryService.js';
import { SpotifyPlayback } from './spotify/playbackService.js';
import { currentRoomMiddle } from './ui/layout.js';
import { NowPlayingBar } from './ui/nowPlayingBar.js';
import { ShelfDrawer } from './ui/shelfDrawer.js';
import { SongPanel } from './ui/songPanel.js';
import { savedSource, SourceToggle } from './ui/sourceToggle.js';
import { showToast } from './ui/toast.js';
import { TopMenu } from './ui/topMenu.js';
import { TouchHint } from './ui/touchHint.js';
import { TvPanel } from './ui/tvPanel.js';
import { WelcomeOverlay } from './ui/welcomeOverlay.js';
import { PlayingGlow } from './vinyl/playingGlow.js';
import { VinylRecords } from './vinyl/vinylRecords.js';
import { buildWallPlaques } from './vinyl/wallPlaques.js';
import { YouTubePlayback } from './youtube/youtubePlayback.js';

/** Size of the room shown behind the welcome screen, before the library has loaded. */
const WELCOME_ROOM_SHELVES = 16;
const PLAQUE_COUNT = 5;

const AUTH_ERROR_MESSAGES = {
  access_denied: 'Spotify access was declined. Connect again whenever you\'re ready.',
  not_configured: 'Spotify credentials aren\'t set up on the server yet.',
  state_mismatch: 'That sign-in attempt could not be verified. Please try again.',
  handoff_failed: 'Signing in took too long to finish, or was started in another browser. Please try again.',
  remote_sign_in: 'Spotify sign-in only works on the computer running the room. Ask whoever sent you here for an invite link to their room.',
};

const REMOTE_VISITOR_MESSAGE =
  'You\'re visiting a room running on someone else\'s computer. Open the invite link they sent you to join their room, or look around the demo room.';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where invite links point: the public address while the room is shared (npm run share),
 * or this page's own address, which only works on this computer if it's localhost.
 */
async function inviteOrigin() {
  const status = await auth.getStatus().catch(() => null);
  if (status?.publicOrigin) return { origin: status.publicOrigin, localOnly: false };
  return { origin: window.location.origin, localOnly: LOCAL_HOSTS.has(window.location.hostname) };
}

const auth = new AuthClient();
const welcome = new WelcomeOverlay({
  onConnect: () => auth.login(),
  onDemo: () => window.location.assign('/?demo=1'),
});

/**
 * Builds the room's contents for a library and connects them to playback and the UI.
 * @param {{badge: string|null, signOutLabel: string, drawerTitle: string, onSignOut: () => void}} chrome
 */
function openRoom(sceneManager, playlists, playback, { badge, signOutLabel, drawerTitle, onSignOut }) {
  const plannedShelves = planBookshelves(playlists);
  const layout = layoutBookshelves(plannedShelves.length);
  buildRoom(sceneManager.scene, sceneManager.renderer, layout);
  const shelves = buildBookshelves(sceneManager.scene, sceneManager.renderer, plannedShelves, layout);
  sceneManager.enterRoom(layout);
  sceneManager.refreshShadows();

  const vinyl = new VinylRecords(sceneManager.scene, sceneManager.renderer, shelves);
  const glow = new PlayingGlow(sceneManager.scene, vinyl);

  // The plaques show the top of the top songs shelf, so each is one of that shelf's records.
  const topSongsShelf = shelves.find((shelf) => shelf.playlist.id === TOP_SONGS_ID);
  const plaqueRecords = topSongsShelf
    ? topSongsShelf.tracks.slice(0, PLAQUE_COUNT).map((_, slot) => vinyl.recordAt(topSongsShelf, slot))
    : [];
  const plaques = buildWallPlaques(sceneManager.scene, sceneManager.renderer, plaqueRecords, layout.roomSize, () =>
    sceneManager.invalidate(),
  );
  const roomTv = buildRoomTv(sceneManager.scene, sceneManager.renderer, layout.roomSize, () =>
    sceneManager.invalidate(),
  );

  sceneManager.onFrame((delta) => {
    const changed = vinyl.update(delta);
    glow.update();
    return changed;
  });

  let playbackState = null;
  /** When playbackState came in, since its position is from then. */
  let playbackStateAt = 0;
  /** The record the user just asked to play, so the right copy of a duplicated song lights up. */
  let requestedRecord = null;

  const isOpenRecordCurrent = () => songPanel.record !== null && vinyl.playingRecord === songPanel.record;
  const refreshPanelState = () =>
    songPanel.setPlayState({
      isCurrent: isOpenRecordCurrent(),
      paused: playbackState?.paused ?? true,
    });
  const reportFailure = (error) => showToast(error.message);

  /** The song shared with everyone in the room, which this player's player follows. */
  const sharedSong = new SharedSong();
  /** Whether this player is connected to a shared room, so the "for all" buttons can be offered. */
  let inRoom = false;
  /** Set when playback can never work here, so shared songs don't each report it again. */
  let playbackBlocked = false;
  let requestForAll = () => {};

  const playRecord = (record) => {
    requestedRecord = record;
    playback.playTrack(record.track, record.shelf.playlist, record.shelf.tracks).catch(reportFailure);
  };

  /** Does what following the room needs now: pause, resume, or move to where everyone is. */
  const followRoom = () => {
    // The position as of now, not as of the last state, which can be a while ago when the room's clock is corrected.
    const playing = playbackState && !playbackState.paused;
    const state = playing ? { ...playbackState, positionMs: playbackState.positionMs + performance.now() - playbackStateAt } : playbackState;
    const step = sharedSong.check(state);
    if (step?.type === 'seek') Promise.resolve(playback.seek(step.positionMs)).catch(reportFailure);
    else if (step) playback.toggle().catch(reportFailure);
  };

  /** The shared song, while it can still be paused or resumed. */
  const activeShared = () => (inRoom && sharedSong.active ? sharedSong.current : null);

  /** Plays the record for everyone, or pauses or resumes it if it's the shared song already. */
  const askForAll = (record = null) => {
    const shared = activeShared();
    if (shared && (!record || record.track.uri === shared.uri)) {
      requestForAll({ type: shared.paused ? 'resume' : 'pause', id: shared.id });
    } else if (record) {
      // Its place in the whole playlist, which may fill several shelves (see findSharedRecord).
      requestForAll({ type: 'play', shelf: record.shelf.playlist.id, slot: record.place, uri: record.track.uri });
    }
  };

  const songPanel = new SongPanel({
    onPlay: (record) => {
      if (isOpenRecordCurrent()) {
        sharedSong.touched();
        playback.toggle().catch(reportFailure);
      } else {
        sharedSong.leave();
        playRecord(record);
      }
    },
    onPlayForAll: (record) => askForAll(record),
    onClose: () => {
      vinyl.setSelected();
      sceneManager.invalidate();
    },
  });

  const nowPlaying = new NowPlayingBar({
    onToggle: () => {
      sharedSong.touched();
      return playback.toggle().catch(reportFailure);
    },
    onNext: () => {
      sharedSong.leave();
      return playback.next()?.catch(reportFailure);
    },
    onPrevious: () => {
      sharedSong.leave();
      return playback.previous()?.catch(reportFailure);
    },
    onSeek: (positionMs) => playback.seek(positionMs)?.catch(reportFailure),
    onVolume: (volume) => playback.setVolume(volume),
    onForAll: () => askForAll(),
  });

  /** Labels the "for all" buttons: Pause or Resume for the shared song, Play for any other record. */
  const refreshForAll = () => {
    const shared = activeShared();
    const label = shared ? (shared.paused ? 'Resume for all' : 'Pause for all') : null;
    songPanel.setForAllLabel(shared && songPanel.record?.track.uri === shared.uri ? label : 'Play for all');
    nowPlaying.setForAll(shared && playbackState?.uris.includes(shared.uri) ? label : null);
  };

  const resolvePlayingInstance = (state) => {
    if (requestedRecord && state.uris.includes(requestedRecord.track.uri)) {
      return requestedRecord.instanceId;
    }
    const current = vinyl.playingRecord;
    if (current && state.uris.includes(current.track.uri)) return current.instanceId;
    return vinyl.findInstance(state.uris, state.contextUri);
  };

  playback.onState((state) => {
    playbackState = state;
    playbackStateAt = performance.now();
    nowPlaying.update(state);
    roomTv.show(state);
    if (state) vinyl.setPlaying(resolvePlayingInstance(state), state.paused);
    else vinyl.setPlaying();
    refreshPanelState();
    refreshForAll();
    sceneManager.invalidate();
    followRoom();
  });

  playback.onError((message, { fatal }) => {
    showToast(message, 9000);
    if (fatal) {
      playbackBlocked = true;
      songPanel.disablePlayback(message);
    }
  });

  const focusShelf = (shelf) => sceneManager.focusOn(shelfFocusView(shelf));

  // Touch screens get labels showing where one finger looks and where it walks. The mouse's are in the top bar.
  const touchHint = isTouchFirst() ? new TouchHint({ splitY: currentRoomMiddle }) : null;
  if (touchHint) sceneManager.controls.onTouchGesture((kind) => touchHint.tried(kind));

  new SongInteractions({
    sceneManager,
    shelves,
    plaques,
    vinyl,
    onRecordClick: (record) => {
      touchHint?.tried('tap');
      songPanel.open(record);
      vinyl.setSelected(record.instanceId);
      refreshPanelState();
      refreshForAll();
      sceneManager.invalidate();
    },
    onShelfClick: focusShelf,
  });

  const drawer = new ShelfDrawer({ onSignOut, signOutLabel, badge, title: drawerTitle });
  drawer.render(shelves, focusShelf);
  new TopMenu();

  playback.start();
  welcome.hide();
  touchHint?.show();

  /** @type {import('./multiplayer/sharedRoom.js').RoomMusic} */
  const music = {
    setShared: (shared) => {
      inRoom = shared;
      songPanel.setShared(shared);
      refreshForAll();
    },
    // Only on leaving the room for good. A dropped connection keeps following the shared
    // song, so a pause or resume heard after reconnecting is still followed here.
    leave: () => sharedSong.leave(),
    onRequest: (callback) => {
      requestForAll = callback;
    },
    realign: () => {
      sharedSong.realign();
      followRoom();
    },
    song: (action, song, { by, late, positionMs }) => {
      const record = findSharedRecord(vinyl.records, song);
      if (!record) {
        if (action === 'play') showToast(`${by ?? 'Someone'} played a song for everyone that isn't in this room.`);
        return;
      }
      sharedSong.update(action, { id: song.id, uri: record.track.uri, paused: song.paused, durationMs: record.track.durationMs, positionMs });
      refreshForAll();
      const title = `“${record.track.title}”`;
      const isPlayingHere = playbackState?.uris.includes(record.track.uri) ?? false;

      if (action === 'play') {
        if (late && !sharedSong.active) {
          sharedSong.leave(); // joined after it ended: nothing to join in with
          return;
        }
        const chosenBy = by ? `, chosen by ${by}` : '';
        if (song.paused) {
          showToast(`${title} is paused for everyone${chosenBy}. It starts when someone clicks Resume for all on its record.`, 9000);
          return;
        }
        showToast(late ? `Joining the song playing for everyone: ${title}${chosenBy}.` : by ? `${by} played ${title} for everyone.` : `Playing ${title} for everyone.`);
        if (!playbackBlocked) playRecord(record);
        return;
      }

      if (action === 'pause' || action === 'resume') {
        const done = action === 'pause' ? 'paused' : 'resumed';
        showToast(by ? `${by} ${done} ${title} for everyone.` : `${done[0].toUpperCase()}${done.slice(1)} ${title} for everyone.`);
      }
      // Resuming a song that isn't loaded here, such as one paused before this player joined, starts it.
      const startHere = !song.paused && !isPlayingHere && !playbackBlocked && (action === 'resume' || (action === 'sync' && sharedSong.following));
      if (startHere) {
        sharedSong.touched(); // a song just started plays by itself, so there's nothing to resume
        playRecord(record);
      } else {
        followRoom();
      }
    },
  };
  return { music };
}

function reportUnreadableShelves(playlists, assembled) {
  const restricted = playlists.filter((playlist) => playlist.status === 'restricted').length;
  const failed = playlists.filter((playlist) => playlist.status === 'failed').length;
  const notes = [];
  if (assembled.needsReconnect) {
    notes.push('Sign out and connect Spotify again to add your Liked Songs, top songs and suggestions.');
  } else if (assembled.failed > 0) {
    notes.push('Your Liked Songs, top songs or suggestions could not all be loaded. Reload to retry.');
  }
  if (restricted > 0) {
    notes.push(
      `Spotify only shares songs from playlists you own or collaborate on, so ${restricted} followed ${restricted === 1 ? 'playlist is an empty shelf' : 'playlists are empty shelves'}.`,
    );
  }
  if (failed > 0) {
    notes.push(`${failed} ${failed === 1 ? 'playlist' : 'playlists'} could not be loaded. Reload to retry.`);
  }
  if (notes.length > 0) showToast(notes.join(' '), 12000);
}

/**
 * Spotify's player, or, when the server can search YouTube, a switch between it and
 * YouTube on the TV. YouTube also takes over by itself if Spotify can't play here.
 */
function createSpotifyPlayback(api, getToken, { youtubeConfigured }) {
  const spotify = new SpotifyPlayback(api, getToken);
  if (!youtubeConfigured) return spotify;
  const playback = new PlaybackSwitch({
    spotify,
    youtube: new YouTubePlayback({ tv: new TvPanel() }),
    source: savedSource(),
  });
  new SourceToggle(playback);
  return playback;
}

/**
 * @param {{code: string, hostKey: string}|null} hosting a room this tab opened, to rejoin as host after a reload
 */
async function startSpotifySession(sceneManager, status, hosting) {
  const getToken = (options) => auth.getAccessToken(options);
  const api = new SpotifyApiClient(getToken);

  welcome.showProgress('Finding your playlists…');
  const playlists = await fetchLibrary(api, (loaded, total) => {
    welcome.showProgress(`Pulling records from ${loaded} of ${total} playlists…`, total ? loaded / total : 0);
  });

  welcome.showProgress('Adding your Liked Songs, top songs and suggestions…');
  const assembled = await fetchAssembledShelves(api, playlists);

  // These go first, so Liked Songs is at the far end of the rows, ahead of the playlists.
  const library = [...assembled.shelves, ...playlists];
  const playback = createSpotifyPlayback(api, getToken, status);
  const { music } = openRoom(sceneManager, library, playback, {
    badge: null,
    signOutLabel: 'Sign out',
    drawerTitle: 'Your playlists',
    onSignOut: async () => {
      await auth.logout();
      window.location.assign('/');
    },
  });
  new SharedRoom({ sceneManager, hosting, library, homeUrl: '/', music, inviteOrigin });
  reportUnreadableShelves(playlists, assembled);
}

/**
 * The demo room, explored alone or shared.
 * @param {{joinCode?: string|null, hosting?: object|null}} [room] a shared room to join or rejoin
 */
function startDemoSession(sceneManager, { joinCode = null, hosting = null } = {}) {
  const { music } = openRoom(sceneManager, createDemoLibrary(), new DemoPlayback(), {
    badge: 'Demo: no audio',
    signOutLabel: 'Exit demo',
    drawerTitle: 'Your playlists',
    onSignOut: () => window.location.assign('/'),
  });
  new SharedRoom({ sceneManager, joinCode, hosting, homeUrl: '/?demo=1', music, inviteOrigin });
}

/**
 * A guest arriving from an invite link: builds the room the server says it shows, the
 * host's shelves or the demo room, then joins it. Guests need no Spotify account.
 */
async function startGuestSession(sceneManager, code) {
  welcome.showProgress('Opening the room…');
  const status = await auth.getStatus().catch(() => ({ configured: false, youtubeConfigured: false }));
  let room;
  try {
    room = await fetchRoom(code);
  } catch (error) {
    window.history.replaceState(null, '', '/');
    welcome.showChoices({ canConnect: status.configured && !status.remote });
    welcome.showMessage(error.message);
    return;
  }
  if (room.kind === 'demo') {
    startDemoSession(sceneManager, { joinCode: code });
    return;
  }

  // A guest's songs play from YouTube on the TV, since the host's Spotify can't play for them.
  const playback = status.youtubeConfigured
    ? new YouTubePlayback({ tv: new TvPanel() })
    : new UnavailablePlayback('Songs can\'t be played in someone else\'s room, because YouTube isn\'t set up on this server.');
  const { music } = openRoom(sceneManager, room.library, playback, {
    badge: 'Guest',
    signOutLabel: 'Leave room',
    drawerTitle: 'Shelves in this room',
    onSignOut: () => window.location.assign('/'),
  });
  new SharedRoom({ sceneManager, joinCode: code, homeUrl: '/', music, inviteOrigin });
}

/** Removes the one-shot auth result from the URL, so a reload doesn't show it again. */
function takeAuthError(params) {
  const code = params.get('auth_error');
  if (code) window.history.replaceState(null, '', window.location.pathname);
  return code;
}

async function main() {
  const params = new URLSearchParams(window.location.search);
  const authError = takeAuthError(params);

  let sceneManager;
  try {
    sceneManager = new SceneManager(document.getElementById('scene-root'));
    // One finger looks above the middle of the visible room and walks below it.
    sceneManager.controls.setTouchSplit(currentRoomMiddle);
    const welcomeRoom = layoutBookshelves(WELCOME_ROOM_SHELVES);
    buildRoom(sceneManager.scene, sceneManager.renderer, welcomeRoom);
    sceneManager.enterRoom(welcomeRoom);
  } catch (error) {
    console.error(error);
    welcome.showChoices({ canConnect: false });
    welcome.showMessage('This browser or device can\'t display the 3D room because WebGL 2 is unavailable.');
    return;
  }

  if (params.has('demo')) {
    startDemoSession(sceneManager);
    return;
  }

  // A room link is a guest's invite, unless this tab opened that room and is reloading.
  const joinCode = roomCodeFrom(params);
  const hosting = joinCode ? hostedRoom(joinCode) : null;
  if (joinCode && !hosting) {
    await startGuestSession(sceneManager, joinCode);
    return;
  }
  if (hosting?.kind === 'demo') {
    startDemoSession(sceneManager, { hosting });
    return;
  }

  let status;
  try {
    status = await auth.getStatus();
  } catch (error) {
    welcome.showChoices({ canConnect: false });
    welcome.showMessage(error.message);
    return;
  }

  if (!status.authenticated) {
    if (hosting) window.history.replaceState(null, '', '/'); // signed out since opening it
    welcome.showChoices({ canConnect: status.configured && !status.remote });
    if (authError) {
      welcome.showMessage(AUTH_ERROR_MESSAGES[authError] ?? `Spotify sign-in failed (${authError}).`);
    } else if (status.remote) {
      welcome.showMessage(REMOTE_VISITOR_MESSAGE);
    } else if (!status.configured) {
      welcome.showMessage(`To connect Spotify, add ${status.missing.join(' and ')} to .env and restart the server.`);
    }
    return;
  }

  try {
    await startSpotifySession(sceneManager, status, hosting);
  } catch (error) {
    console.error(error);
    welcome.showChoices({ canConnect: status.configured });
    welcome.showMessage(error instanceof AuthExpiredError ? error.message : libraryFailureMessage(error));
  }
}

main();
