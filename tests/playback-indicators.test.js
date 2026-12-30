import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isPlayingEpisode } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

test('isPlayingEpisode requires current match and running audio', () => {
  assert.equal(isPlayingEpisode('a', 'a', { paused: false }), true);
  assert.equal(isPlayingEpisode('a', 'a', { paused: true }), false);
  assert.equal(isPlayingEpisode('a', 'a', { paused: false, ended: true }), false);
  assert.equal(isPlayingEpisode('a', 'b', { paused: false }), false);
  assert.equal(isPlayingEpisode('', '', { paused: false }), false);
  assert.equal(isPlayingEpisode('a', '', { paused: false }), false);
});

test('play/pause/ended events sync page indicators in place', () => {
  assert.match(app, /addEventListener\('play', \(\) => \{ pausedAt = null; setMediaSession\(\); updatePlayerUi\(\); syncPlaybackIndicators\(\); \}\)/);
  assert.match(app, /addEventListener\('pause', \(\) => \{[\s\S]*?if \(!audio\.ended\) pausedAt = Date\.now\(\);[\s\S]*?saveCurrentProgress\(\); setMediaSession\(\); updatePlayerUi\(\); syncPlaybackIndicators\(\);/);
  assert.match(app, /addEventListener\('ended', async \(\) => \{\s+syncPlaybackIndicators\(\);/);
  // In-place sync: no full render (scroll/focus/notes position preserved).
  const sync = app.match(/function syncPlaybackIndicators\(\) \{([\s\S]*?)\n\}/)[1];
  assert.doesNotMatch(sync, /render\(\)/);
  assert.match(sync, /querySelectorAll\('\.ep-play\[data-key\]'\)/);
  assert.match(sync, /querySelectorAll\('\[data-play-state-key\]'\)/);
});

test('every indicator surface derives from episodeIsPlaying', () => {
  // Episode rows (Library/show/Continue), live card, live banner,
  // downloads, queue, play-latest, episode page primary.
  const uses = app.match(/episodeIsPlaying\(/g) || [];
  assert.ok(uses.length >= 7, `expected >=7 episodeIsPlaying uses, got ${uses.length}`);
  assert.match(app, /data-play-state-key=.*data-play-label=.\$\{prog/s);
  assert.match(app, /data-pause-label="❚❚ Pause live"/);
  assert.match(app, /data-pause-label="❚❚ Pause latest episode"/);
  // No stale derivation left: current-match && !audio.paused inline.
  assert.doesNotMatch(app, /episodeKey\(current\.ep\) === (key|d\.key) && !audio\.paused/);
});

test('queue-play and play-latest toggle the loaded episode', () => {
  assert.match(app, /case 'queue-play': \{\s+const item = queue\[Number\(el\.dataset\.index\)\];\s+if \(item && current && episodeKey\(current\.ep\) === episodeKey\(item\.ep\)\) \{\s+togglePlay\(\);/);
  assert.match(app, /case 'play-latest': \{[\s\S]*?episodeKey\(current\.ep\) === episodeKey\(eps\[0\]\)\) togglePlay\(\);/);
});

import { episodeIdentityKeys, episodesMatch } from '../util.js';

test('same episode from different sources matches by audio identity', () => {
  // RSS guid vs Podcast Index id, dynamic-ad query differs.
  const rss = { guid: 'art19-ep-123', audioUrl: 'https://dts.podtrac.com/redirect.mp3/art19/ep.mp3?x=1' };
  const robot = { guid: '999888', audioUrl: 'http://dts.podtrac.com/redirect.mp3/art19/ep.mp3?x=2' };
  assert.equal(episodesMatch(rss, robot), true);
  assert.equal(isPlayingEpisode(episodeIdentityKeys(robot),
    ['art19-ep-123', ...episodeIdentityKeys(rss)], { paused: false }), true);
  assert.equal(episodesMatch(rss, { guid: 'other', audioUrl: 'https://x/other.mp3' }), false);
});

test('sync uses alternate audio identity and progress matches by identity', () => {
  assert.match(app, /btn\.dataset\.playAudio/);
  assert.match(app, /function progressFor\(ep\)/);
  const audioAttrs = app.match(/data-play-audio=/g) || [];
  assert.ok(audioAttrs.length >= 6, `expected >=6 data-play-audio, got ${audioAttrs.length}`);
});
