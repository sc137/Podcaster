import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMseLivePlayer, mseMimeCandidates, pickMseMime } from '../mse-live.js';
import { formatStreamDiagnostic } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('mime candidates: soma mounts, extensions, extensionless', () => {
  assert.deepEqual(mseMimeCandidates('https://ice6.somafm.com/groovesalad-128-mp3'), ['audio/mpeg']);
  assert.equal(mseMimeCandidates('https://ice6.somafm.com/groovesalad-128-aac')[0], 'audio/aac');
  assert.deepEqual(mseMimeCandidates('https://example.com/live.mp3'), ['audio/mpeg']);
  assert.equal(mseMimeCandidates('https://example.com/live.aac')[0], 'audio/aac');
  assert.equal(mseMimeCandidates('https://example.com/stream')[0], 'audio/mpeg');
  assert.equal(pickMseMime('https://example.com/live.aac',
    (m) => m === 'audio/mp4'), 'audio/mp4');
  assert.equal(pickMseMime('https://example.com/live.mp3', () => false), '');
});

// --- mocked MediaSource / SourceBuffer / fetch -------------------

class MockSourceBuffer extends EventTarget {
  constructor(mime) {
    super();
    this.mime = mime;
    this.updating = false;
    this.appended = [];
    this.buffered = { length: 0, start: () => 0, end: () => 0 };
  }

  appendBuffer(chunk) {
    this.appended.push(chunk);
    this.updating = true;
    setTimeout(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    }, 1);
  }

  remove() {
    this.updating = true;
    setTimeout(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    }, 1);
  }
}

class MockMediaSource extends EventTarget {
  static isTypeSupported(mime) { return mime === 'audio/mpeg' || mime === 'audio/aac'; }

  constructor() {
    super();
    this.readyState = 'closed';
    this.sourceBuffers = [];
    setTimeout(() => {
      this.readyState = 'open';
      this.dispatchEvent(new Event('sourceopen'));
    }, 1);
  }

  addSourceBuffer(mime) {
    const sb = new MockSourceBuffer(mime);
    this.sourceBuffers.push(sb);
    return sb;
  }

  removeSourceBuffer(sb) {
    this.sourceBuffers = this.sourceBuffers.filter((b) => b !== sb);
  }

  endOfStream() { this.readyState = 'ended'; }
}

function mockAudio() {
  return {
    paused: false, currentTime: 0, src: '', srcObject: null,
    disableRemotePlayback: false,
  };
}

function chunkStream(chunks, { hangAfter = true } = {}) {
  let i = 0;
  return {
    getReader() {
      return {
        async read() {
          if (i < chunks.length) return { done: false, value: chunks[i++] };
          if (hangAfter) return new Promise(() => {});
          return { done: true, value: undefined };
        },
        async cancel() {},
      };
    },
  };
}

const mockUrl = {
  createObjectURL: () => 'blob:mock-ms',
  revokeObjectURL: () => {},
};

test('MSE start: fetch no-referrer, chunks appended, stop aborts', async () => {
  const audio = mockAudio();
  let fetchOpts = null;
  let aborted = false;
  const fetchImpl = async (url, opts) => {
    fetchOpts = opts;
    opts.signal.addEventListener('abort', () => { aborted = true; });
    return {
      ok: true, status: 200,
      body: chunkStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]),
    };
  };
  const player = createMseLivePlayer(audio, {
    env: { fetch: fetchImpl, MediaSource: MockMediaSource, URL: mockUrl },
  });
  assert.equal(player.supported('https://ice6.somafm.com/groovesalad-128-mp3'), true);
  await player.start('https://ice6.somafm.com/groovesalad-128-mp3');
  assert.equal(fetchOpts.referrerPolicy, 'no-referrer');
  assert.equal(fetchOpts.credentials, 'omit');
  assert.equal(audio.src, 'blob:mock-ms');
  await delay(30);
  player.stop();
  assert.equal(aborted, true);
  assert.equal(player.active, false);
});

test('MSE fetch CORS failure flags native fallback', async () => {
  const player = createMseLivePlayer(mockAudio(), {
    env: {
      fetch: async () => { throw new TypeError('Failed to fetch'); },
      MediaSource: MockMediaSource, URL: mockUrl,
    },
  });
  await assert.rejects(player.start('https://example.com/live.mp3'),
    (e) => e.name === 'MseFetchError' && e.mseFallback === true);
  player.stop();
});

test('MSE HTTP 403 flags native fallback with status', async () => {
  const player = createMseLivePlayer(mockAudio(), {
    env: {
      fetch: async () => ({ ok: false, status: 403, body: null }),
      MediaSource: MockMediaSource, URL: mockUrl,
    },
  });
  await assert.rejects(player.start('https://ice6.somafm.com/groovesalad-128-mp3'),
    (e) => e.name === 'MseHttpError' && e.status === 403 && e.mseFallback === true);
  player.stop();
});

test('MSE unsupported type flags native fallback', async () => {
  class NoTypes extends MockMediaSource {
    static isTypeSupported() { return false; }
  }
  const player = createMseLivePlayer(mockAudio(), {
    env: { fetch: async () => ({}), MediaSource: NoTypes, URL: mockUrl },
  });
  assert.equal(player.supported('https://example.com/live.mp3'), false);
  await assert.rejects(player.start('https://example.com/live.mp3'),
    (e) => e.name === 'MseUnsupported' && e.mseFallback === true);
});

test('stream end after markPlaying interrupts once for reconnect', async () => {
  const reasons = [];
  const player = createMseLivePlayer(mockAudio(), {
    onInterrupt: (reason) => reasons.push(reason),
    env: {
      fetch: async () => ({
        ok: true, status: 200,
        body: chunkStream([new Uint8Array([1])], { hangAfter: false }),
      }),
      MediaSource: MockMediaSource, URL: mockUrl,
    },
  });
  await player.start('https://example.com/live.mp3');
  player.markPlaying();
  await delay(40);
  assert.deepEqual(reasons, ['ended']);
  player.stop();
});

test('diagnostic carries method per attempt', () => {
  const line = formatStreamDiagnostic({
    at: '2026-12-29T17:40:00Z', title: 'Groove Salad', result: 'playing',
    hostsTried: ['ice6.somafm.com'],
    attempts: [
      { host: 'ice6.somafm.com', method: 'native', result: 'failed', errorName: 'StallTimeout', durationMs: 8100 },
      { host: 'ice6.somafm.com', method: 'mse', result: 'playing', errorName: '', durationMs: 900 },
    ],
    errorName: '', readyState: 4, networkState: 2,
  });
  assert.match(line, /ice6\.somafm\.com \(native\): failed StallTimeout 8\.1s, ice6\.somafm\.com \(mse\): playing 0\.9s/);
});

test('app wiring: native first, MSE fallback, reconnect, pause stops fetch', () => {
  assert.match(app, /import \{ createMseLivePlayer \} from '\.\/mse-live\.js'/);
  // Native first per host (document no-referrer), MSE fallback on
  // the same host, then next host repeats the order.
  assert.match(app, /const methods = isHlsStream\(url, ep\.audioType\) \? \['native'\] : \['native', 'mse'\]/);
  assert.doesNotMatch(app, /\['mse', 'native'\]/);
  // Native stall window is the short one; MSE keeps 20s.
  assert.match(app, /const LIVE_NATIVE_STALL_MS = 8_000/);
  assert.match(app, /playWithStallWatch\(LIVE_NATIVE_STALL_MS/);
  assert.match(app, /playWithStallWatch\(LIVE_STALL_MS, \{ maxMs: LIVE_MAX_MS, isCurrent \}\)/);
  assert.match(app, /function handleMseInterrupt\(key, failedUrl, reason\)/);
  assert.match(app, /playLiveWithFallbacks\(current\.ep, \{ startIndex \}\)/);
  assert.match(app, /if \(msePlayer\?\.playing\) destroyMse\(\)/);
  assert.match(app, /attempts\.push\(\{\s*\n\s*host, method,/);
  // Live podcast items share the radio path.
  assert.match(app, /Podcast live items share the radio path/);
});
