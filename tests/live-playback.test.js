import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { waitForPlayback, formatStreamDiagnostic } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

// Minimal media-element mock: EventTarget + the state waitForPlayback reads.
class MockMedia extends EventTarget {
  constructor() {
    super();
    this.paused = true;
    this.readyState = 0;
    this.networkState = 2; // NETWORK_LOADING, like a connecting Icecast host
    this.currentTime = 0;
    this.buffered = { length: 0, end: () => 0 };
    this.error = null;
    this.playImpl = () => new Promise(() => {}); // pending, like slow Icecast
  }

  play() {
    this.paused = false;
    return this.playImpl();
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('slow stream: play() pending, playing event later -> success, no abort rollover', async () => {
  const media = new MockMedia();
  const started = Date.now();
  const waiting = waitForPlayback(media, 2000, { maxMs: 5000 });
  // Metadata arrives (readyState 1) well before audio, as in the
  // user's Groove Salad diagnostic; play() stays pending.
  await delay(30);
  media.readyState = 1;
  media.dispatchEvent(new Event('loadedmetadata'));
  await delay(120);
  media.readyState = 3;
  media.dispatchEvent(new Event('playing'));
  assert.equal(await waiting, true);
  assert.ok(Date.now() - started >= 140);
});

test('regression: paused=false while loading still stalls (old race hung forever)', async () => {
  // Browser evidence 2026-12-29: direct ice6 stream plays in
  // Chrome, but Podcaster v1.14.1 hung 32s+ on the busy spinner
  // with no audio and no toast. After play() is called,
  // audio.paused is false even with no data, so the old stall
  // watch (`if (audio.paused) reject`) never fired and the
  // Promise.race never settled. Stall detection must be based
  // on readyState/progress, not the paused flag.
  const media = new MockMedia();
  media.readyState = 1; // metadata only, no audio data
  media.networkState = 2;
  const started = Date.now();
  const waiting = waitForPlayback(media, 150, { maxMs: 1000 });
  assert.equal(media.paused, false, 'play() flips paused false while loading');
  await assert.rejects(waiting, (e) => e.name === 'StallTimeout');
  assert.ok(Date.now() - started < 1000, 'must reject, not hang');
});

test('AbortError while not paused is not final; stall reports StallTimeout, not AbortError', async () => {
  const media = new MockMedia();
  media.readyState = 1;
  media.playImpl = () => Promise.reject(
    Object.assign(new Error('interrupted by load'), { name: 'AbortError' }),
  );
  // Element not paused (our own load interrupted play): keep waiting,
  // then the no-progress deadline names the real failure.
  await assert.rejects(waitForPlayback(media, 120, { maxMs: 1000 }),
    (e) => e.name === 'StallTimeout');
});

test('AbortError after a later playing event still succeeds', async () => {
  const media = new MockMedia();
  media.playImpl = () => Promise.reject(
    Object.assign(new Error('interrupted by load'), { name: 'AbortError' }),
  );
  const waiting = waitForPlayback(media, 2000, { maxMs: 5000 });
  await delay(40);
  media.readyState = 3;
  media.dispatchEvent(new Event('playing'));
  assert.equal(await waiting, true);
});

test('AbortError while paused (user paused) fails promptly as AbortError', async () => {
  const media = new MockMedia();
  media.playImpl = () => {
    media.paused = true; // user pause landed during connecting
    return Promise.reject(Object.assign(new Error('paused'), { name: 'AbortError' }));
  };
  const started = Date.now();
  await assert.rejects(waitForPlayback(media, 5000),
    (e) => e.name === 'AbortError');
  assert.ok(Date.now() - started < 1000, 'must not wait out the stall window');
});

test('progress resets the no-progress deadline, capped by maxMs', async () => {
  const media = new MockMedia();
  const waiting = waitForPlayback(media, 150, { maxMs: 450 });
  // Data keeps arriving (buffered end grows) but playback never
  // starts: deadline extends past 150ms, cap ends it by ~450ms.
  let end = 0;
  media.buffered = { length: 1, end: () => end };
  const drip = setInterval(() => {
    end += 1;
    media.dispatchEvent(new Event('progress'));
  }, 60);
  const started = Date.now();
  await assert.rejects(waiting, (e) => e.name === 'StallTimeout');
  clearInterval(drip);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 400, `cap should bound the wait, got ${elapsed}ms`);
  assert.ok(elapsed < 1500, `wait must terminate, got ${elapsed}ms`);
});

test('error event fails immediately with a media error name', async () => {
  const media = new MockMedia();
  const waiting = waitForPlayback(media, 5000);
  await delay(20);
  media.error = { code: 2 };
  media.dispatchEvent(new Event('error'));
  await assert.rejects(waiting, (e) => e.name === 'MediaNetworkError');
});

test('superseded attempt rejects instead of claiming new events', async () => {
  const media = new MockMedia();
  let current = true;
  const waiting = waitForPlayback(media, 5000, { isCurrent: () => current });
  await delay(20);
  current = false;
  await assert.rejects(waiting, (e) => e.name === 'SupersededError');
});

test('non-abort play() rejection (autoplay block) fails immediately', async () => {
  const media = new MockMedia();
  media.playImpl = () => Promise.reject(
    Object.assign(new Error('blocked'), { name: 'NotAllowedError' }),
  );
  await assert.rejects(waitForPlayback(media, 5000),
    (e) => e.name === 'NotAllowedError');
});

test('per-host diagnostic carries result and duration per host', () => {
  const line = formatStreamDiagnostic({
    at: '2026-12-29T17:13:14Z', title: 'Groove Salad', result: 'failed',
    hostsTried: ['ice6.somafm.com', 'ice4.somafm.com'],
    attempts: [
      { host: 'ice6.somafm.com', result: 'failed', errorName: 'StallTimeout', durationMs: 20100 },
      { host: 'ice4.somafm.com', result: 'playing', errorName: '', durationMs: 3200 },
    ],
    errorName: 'StallTimeout', readyState: 1, networkState: 2,
  });
  assert.match(line, /ice6\.somafm\.com: failed StallTimeout 20\.1s/);
  assert.match(line, /ice4\.somafm\.com: playing 3\.2s/);
});

test('app wiring: coalesced live attempts, generation guard, 20s window', () => {
  assert.match(app, /const LIVE_STALL_MS = 20_000/);
  assert.match(app, /const LIVE_MAX_MS = 60_000/);
  assert.match(app, /waitForPlayback\(audio, timeoutMs, \{ maxMs, isCurrent \}\)/);
  // Same-episode attempts coalesce; double tap cannot abort the first.
  assert.match(app, /if \(liveAttemptInFlight\?\.key === key\) return liveAttemptInFlight\.promise/);
  assert.match(app, /liveAttemptGeneration/);
  assert.match(app, /SupersededError/);
  // Per-host attempts recorded in the diagnostic.
  assert.match(app, /attempts\.push\(\{/);
  assert.match(app, /hostsTried, attempts,/);
  // No Promise.race stall watch remains.
  assert.doesNotMatch(app, /Promise\.race\(\[\s*audio\.play\(\)/);
});

import { icecastDirectUrl, expandStreamCandidates, isWebKitSafariUA } from '../util.js';

const SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const CRIOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1';
const FIREFOX_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';

test('UA matrix: WebKit/Safari detection', () => {
  assert.equal(isWebKitSafariUA(SAFARI_UA), true);
  assert.equal(isWebKitSafariUA(CRIOS_UA), true);
  assert.equal(isWebKitSafariUA(CHROME_UA), false);
  assert.equal(isWebKitSafariUA(FIREFOX_UA), false);
  assert.equal(isWebKitSafariUA(''), false);
});

test('SomaFM _ic2: fresh for WebKit, stripped otherwise', () => {
  assert.equal(
    icecastDirectUrl('https://ice6.somafm.com/groovesalad-128-mp3', 1234567890, SAFARI_UA),
    'https://ice6.somafm.com/groovesalad-128-mp3?_ic2=1234567890');
  // Stale stored _ic2 is refreshed for Safari, stripped for Chrome.
  assert.equal(
    icecastDirectUrl('https://ice6.somafm.com/groovesalad-128-mp3?_ic2=99', 123, SAFARI_UA),
    'https://ice6.somafm.com/groovesalad-128-mp3?_ic2=123');
  assert.equal(
    icecastDirectUrl('https://ice6.somafm.com/groovesalad-128-mp3?_ic2=99', 123, CHROME_UA),
    'https://ice6.somafm.com/groovesalad-128-mp3');
  assert.equal(icecastDirectUrl('https://example.com/stream-128-mp3', 123, SAFARI_UA),
    'https://example.com/stream-128-mp3');
  assert.equal(icecastDirectUrl('https://ice6.somafm.com/groovesalad.pls', 123, SAFARI_UA),
    'https://ice6.somafm.com/groovesalad.pls');
});

test('SomaFM candidates: Safari AAC first, Chrome MP3 128 first', () => {
  const urls = [
    'https://ice6.somafm.com/groovesalad-256-mp3',
    'https://ice2.somafm.com/groovesalad-256-mp3',
  ];
  assert.deepEqual(expandStreamCandidates(urls, CHROME_UA), [
    'https://ice6.somafm.com/groovesalad-128-mp3',
    'https://ice2.somafm.com/groovesalad-128-mp3',
    'https://ice6.somafm.com/groovesalad-256-mp3',
    'https://ice2.somafm.com/groovesalad-256-mp3',
    'https://ice6.somafm.com/groovesalad-128-aac',
    'https://ice2.somafm.com/groovesalad-128-aac',
  ]);
  assert.deepEqual(expandStreamCandidates(urls, SAFARI_UA), [
    'https://ice6.somafm.com/groovesalad-128-aac',
    'https://ice2.somafm.com/groovesalad-128-aac',
    'https://ice6.somafm.com/groovesalad-128-mp3',
    'https://ice2.somafm.com/groovesalad-128-mp3',
    'https://ice6.somafm.com/groovesalad-256-mp3',
    'https://ice2.somafm.com/groovesalad-256-mp3',
  ]);
  assert.deepEqual(
    expandStreamCandidates(['https://example.com/live.mp3'], SAFARI_UA),
    ['https://example.com/live.mp3']);
});

test('canplay / readyState / resolved play() alone are not success', async () => {
  // Safari false-positive: canplay fires, readyState 4, play()
  // resolves, then the stream sits silent. Success requires the
  // playing event or advancing currentTime.
  const media = new MockMedia();
  media.playImpl = () => Promise.resolve();
  const waiting = waitForPlayback(media, 150, { maxMs: 1000 });
  await delay(30);
  media.readyState = 4;
  media.dispatchEvent(new Event('canplay'));
  await assert.rejects(waiting, (e) => e.name === 'StallTimeout');
});

test('advancing currentTime without playing event is success', async () => {
  const media = new MockMedia();
  const waiting = waitForPlayback(media, 2000, { maxMs: 5000 });
  await delay(30);
  media.currentTime = 0.5;
  assert.equal(await waiting, true);
});

test('app wiring: Safari live fixes + toast outcome + coalesced taps', () => {
  assert.match(app, /audio\.src = icecastDirectUrl\(url, Date\.now\(\), navigator\.userAgent\)/);
  // No ineffective audio.referrerPolicy assignment anywhere:
  // HTMLMediaElement does not define that property.
  assert.doesNotMatch(app, /audio\.referrerPolicy/);
  assert.match(app, /audio\.preload = 'none'/);
  assert.match(app, /expandStreamCandidates\(normalizeStreamUrls/);
  // No explicit load() in the live attempt path.
  const attempt = app.slice(app.indexOf('function attemptLiveUrl'), app.indexOf('let liveAttemptInFlight'));
  assert.doesNotMatch(attempt, /audio\.load\(\)/);
  // Toast gated on this attempt's outcome, not a stale diagnostic.
  assert.match(app, /lastLiveOutcome\?\.key === attemptKey/);
  assert.doesNotMatch(app, /lastStreamDiagnostic\?\.result !== 'paused'/);
  // Connecting taps coalesce regardless of the paused flag.
  assert.match(app, /liveAttemptInFlight\?\.key === episodeKey\(current\.ep\)\) \{/);
  assert.doesNotMatch(app, /liveAttemptInFlight\?\.key === key && audio\.paused/);
  // Gesture block stops host rollover immediately.
  assert.match(app, /e\?\.name === 'NotAllowedError'\) \{/);
});
