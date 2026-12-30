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
