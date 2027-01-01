import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { topicSearchQuery } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../examples/cloudflare-worker.js', import.meta.url), 'utf8');

test('ranking hints are opt-in, default off', () => {
  assert.match(app, /shareFollows: false/);
  assert.match(app, /topics: settings\.shareFollows \? settings\.topics : \[\]/);
  assert.match(app, /follows: settings\.shareFollows \? subscriptions/);
  assert.match(app, /Share topics and followed shows for ranking/);
});

test('README and worker point at the current domain', () => {
  assert.match(readme, /\[Open the player\]\(https:\/\/podcaster\.scivx\.net\/\)/);
  assert.doesNotMatch(readme, /\(https:\/\/sc137\.github\.io/);
  assert.match(worker, /ALLOWED_ORIGIN \|\| 'https:\/\/podcaster\.scivx\.net'/);
});

test('SomaFM playlists are not bulk-prefetched on Discover load', () => {
  const load = app.slice(app.indexOf('async function loadSomaChannels'), app.indexOf('function applyStreamUrls'));
  assert.doesNotMatch(load, /prefetchStreamUrls\(somaState\.channels\)/);
  assert.match(app, /pointerdown.*focusin|intentEvent/);
});

test('macOS topic query is tightened', () => {
  assert.equal(topicSearchQuery('macOS'), 'Apple Mac macOS');
  assert.equal(topicSearchQuery('Mac OS'), 'Apple Mac macOS');
  assert.equal(topicSearchQuery('technology'), 'technology');
});

test('queue and download icons show state', () => {
  assert.match(app, /function isQueued\(ep\)/);
  assert.match(app, /aria-pressed="\$\{isQueued\(ep\)\}"/);
  assert.match(app, /downloadedKeys\.has\(key\) \? '✓'/);
  assert.match(app, /✓ Queued/);
});

test('CORS-blocked downloads retry through own proxy', () => {
  assert.match(app, /buildProxyUrl\(settings\.feedProxyUrl, ep\.audioUrl\)/);
  assert.match(worker, /MAX_CONTENT_LENGTH = 500_000_000/);
});

test('Library: Streams under podcast list, Latest first', () => {
  const lib = app.slice(app.indexOf('function libraryView'), app.indexOf('// ------------------------------------------------------- category pages'));
  assert.ok(lib.indexOf('Latest episodes') < lib.indexOf('data-scroll-key="subscriptions"'));
  assert.ok(lib.indexOf('data-scroll-key="subscriptions"') < lib.lastIndexOf('${streamsHtml}'));
});

test('chapter seek uses cross-source identity and honors explicit startAt', () => {
  assert.match(app, /episodesMatch\(current\.ep, ep\)/);
  assert.match(app, /if \(startAt !== null\) \{\n      if \(!audio\.duration \|\| resumeAt < audio\.duration\) audio\.currentTime = resumeAt;/);
  assert.match(app, /audio\.readyState >= 1\) applyResumeAt\(\)/);
});
