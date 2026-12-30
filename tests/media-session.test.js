import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mediaSessionPlaybackState, absoluteArtworkUrl } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

test('playbackState is explicit: paused while loaded, none only when empty', () => {
  assert.equal(mediaSessionPlaybackState({ hasCurrent: false, paused: true }), 'none');
  assert.equal(mediaSessionPlaybackState({ hasCurrent: true, paused: true }), 'paused');
  assert.equal(mediaSessionPlaybackState({ hasCurrent: true, paused: false }), 'playing');
  assert.equal(mediaSessionPlaybackState({ hasCurrent: true, paused: false, ended: true }), 'paused');
  assert.match(app, /navigator\.mediaSession\.playbackState = mediaSessionPlaybackState/);
});

test('artwork for MediaMetadata is absolute https, icon fallback', () => {
  const base = 'https://sc137.github.io/Podcaster-by-Muse/';
  assert.equal(absoluteArtworkUrl('http://cdn.example.com/art.jpg', base), 'https://cdn.example.com/art.jpg');
  assert.equal(absoluteArtworkUrl('icon-512.png', base), 'https://sc137.github.io/Podcaster-by-Muse/icon-512.png');
  assert.equal(absoluteArtworkUrl('', base), '');
  assert.equal(absoluteArtworkUrl('javascript:alert(1)', base), '');
  assert.match(app, /new URL\('icon-512\.png', location\.href\)/);
});

test('handlers include play/pause/stop/seek/track and play uses recovery', () => {
  for (const action of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack']) {
    assert.match(app, new RegExp(`${action}:`), `missing ${action} handler`);
  }
  assert.match(app, /resumePlayback\('media-session'\)/);
  // Stop keeps the session: pause only, never metadata = null outside erase.
  assert.match(app, /stop: \(\) => audio\.pause\(\)/);
  assert.equal((app.match(/mediaSession\.metadata = null/g) || []).length, 1);
});

test('session re-asserted on pause/background/foreground/pageshow', () => {
  assert.match(app, /addEventListener\('pause', \(\) => \{[\s\S]*?if \(!audio\.ended\) pausedAt = Date\.now\(\);[\s\S]*?saveCurrentProgress\(\); setMediaSession\(\);/);
  assert.match(app, /addEventListener\('play', \(\) => \{ pausedAt = null; setMediaSession\(\);/);
  assert.match(app, /visibilitychange', \(\) => \{\n  recordAudioSessionTransition\('visibility-change'\);\n  if \(document\.hidden\) saveCurrentProgress\(\);[\s\S]*?setMediaSession\(\);\n\}\);/);
  assert.match(app, /addEventListener\('pageshow', \(\) => \{ recordAudioSessionTransition\('pageshow'\); setMediaSession\(\); \}\)/);
  assert.match(app, /addEventListener\('pagehide', \(\) => \{ recordAudioSessionTransition\('pagehide'\); saveCurrentProgress\(\); setMediaSession\(\); \}\)/);
});

test('loaded episode persisted and restored paused on launch, no autoplay', () => {
  assert.match(app, /LS\.set\('nowPlaying'/);
  assert.match(app, /await restoreNowPlaying\(\);/);
  const restore = app.match(/async function restoreNowPlaying\(\) \{([\s\S]*?)\n\}/)[1];
  assert.doesNotMatch(restore, /audio\.play\(\)/);
  assert.match(restore, /setMediaSession\(\)/);
  assert.match(restore, /createObjectURL\(downloaded\.blob\)/);
  // Live streams are never persisted/restored (stale on relaunch).
  assert.match(app, /if \(!current \|\| \(current\.ep\.live && !current\.ep\.stream\)\) return;\n  LS\.set\('nowPlaying'/); // podcast live excluded, radio streams persist
});

test('resume recovers once: rejection/stall reloads source at position', () => {
  assert.match(app, /function playWithStallWatch/);
  // Plain path reload-retries on rejection/stall; long-paused path
  // reloads first (see tests/resume.test.js).
  assert.match(app, /diag\.strategy = 'plain→reload';\n          await reloadCurrentSource\(pos\);\n          await playWithStallWatch\(\);/);
  const reload = app.match(/async function reloadCurrentSource\(pos\) \{([\s\S]*?)\n\}/)[1];
  // Fresh blob URL for downloads (old one may be revoked/dead).
  assert.match(reload, /currentObjectUrl = URL\.createObjectURL\(downloaded\.blob\)/);
  assert.match(reload, /audio\.currentTime = pos/);
  // Toast only after the retry fails.
  assert.match(app, /Playback could not resume/);
  // Mini-player toggle and same-episode tap share the recovery path.
  assert.match(app, /async function togglePlay\(\) \{\n  if \(!current\) return;/);
  assert.match(app, /if \(audio\.paused \|\| audio\.ended\) \{\n    await resumePlayback\(\);/);
});

test('pause paths never unload src (sleep timer, ended, queue empty)', () => {
  // Only erase-all and the hls.js attach path remove src.
  const removals = app.match(/removeAttribute\('src'\)/g) || [];
  assert.equal(removals.length, 2);
  assert.match(app, /sleepTimerId = setTimeout\(\(\) => \{\n      audio\.pause\(\);/);
});
