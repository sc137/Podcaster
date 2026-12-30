// MSE live-radio playback, modeled on SomaFM's player24 approach
// (IcecastMetadataPlayer): fetch the stream with no Referer and
// feed the bytes into a MediaSource SourceBuffer, instead of
// pointing the <audio> element straight at the stream URL.
//
// Why: SomaFM's icecast hosts hotlink-block requests carrying a
// github.io Referer (403 text/html), and the media element's
// referrerpolicy attribute is not honored/effective for media
// loads in Chrome (verified 2026-12-29: 12 attempts, all
// NotSupportedError in 0.4s). fetch() honors
// referrerPolicy:'no-referrer' exactly, and the stream hosts send
// Access-Control-Allow-Origin:*, so the fetch+MSE path connects
// where the native element path cannot. It also sidesteps
// Safari's stall on Icecast-KH's _ic2 redirect: fetch follows
// redirects normally.
//
// Own minimal implementation (no vendored dependency): append
// queue serialized on updateend, backpressure, buffer trimming
// behind the playhead, quota recovery, abort on stop, and a
// stall/end watchdog that reports interruptions so the caller can
// reconnect on the next host. No ICY metadata parsing: we do not
// send Icy-MetaData, so the stream is pure audio (a custom header
// would also force a CORS preflight manual streams may not pass).

const MIME_BY_EXT = [
  [/\.(mp3)$/i, ['audio/mpeg']],
  [/\.(aac)$/i, ['audio/aac', 'audio/mp4', 'audio/x-aac']],
  [/\.(m4a|mp4)$/i, ['audio/mp4', 'audio/aac']],
  [/\.(ogg|oga)$/i, ['audio/ogg']],
  [/\.(opus)$/i, ['audio/ogg; codecs="opus"', 'audio/ogg']],
  [/\.(wav)$/i, ['audio/wav', 'audio/x-wav']],
  [/\.(flac)$/i, ['audio/flac', 'audio/x-flac']],
];

/** MIME candidates for a stream URL, most likely first. */
export function mseMimeCandidates(url) {
  let path = '';
  try { path = new URL(String(url || '')).pathname; } catch { path = String(url || ''); }
  // SomaFM mounts are extensionless: .../groovesalad-128-mp3 / -128-aac.
  if (/-\d+-aac$/i.test(path)) return ['audio/aac', 'audio/mp4', 'audio/x-aac'];
  if (/-\d+-mp3$/i.test(path)) return ['audio/mpeg'];
  for (const [pattern, mimes] of MIME_BY_EXT) {
    if (pattern.test(path)) return [...mimes];
  }
  // Extensionless icecast/shoutcast mount: MP3 is the common case.
  return ['audio/mpeg', 'audio/aac', 'audio/mp4'];
}

/** First MIME the given isTypeSupported accepts, or ''. */
export function pickMseMime(url, isTypeSupported) {
  if (typeof isTypeSupported !== 'function') return '';
  for (const mime of mseMimeCandidates(url)) {
    try { if (isTypeSupported(mime)) return mime; } catch { /* keep trying */ }
  }
  return '';
}

function namedError(name, message, extra = {}) {
  const err = new Error(message);
  err.name = name;
  Object.assign(err, extra);
  return err;
}

const MAX_QUEUE_BYTES = 2 * 1024 * 1024; // pause reading past this
const TRIM_BEHIND_SEC = 60; // start trimming when this far behind
const KEEP_BEHIND_SEC = 30; // keep this much behind the playhead
const STALL_MS = 20_000; // no chunks for this long = interrupted

/**
 * Create one MSE live session bound to an audio element.
 * env injects fetch/MediaSource/URL for tests; defaults are the
 * browser globals. ManagedMediaSource (iOS 17.1+) is preferred
 * when present; it requires disableRemotePlayback on the element.
 *
 * start(url) is synchronous up to assigning the MediaSource and
 * kicking off fetch, so the caller's play() stays inside the tap
 * gesture. It returns a promise that resolves once the first
 * chunk is queued for append (or rejects with a named error:
 * MseUnsupported / MseFetchError / MseHttpError / MseSourceError,
 * each flagged mseFallback when a native attempt is worthwhile).
 * Actual audibility is the caller's waitForPlayback concern.
 *
 * onInterrupt(reason) fires once, only after markPlaying(), when
 * the stream ends/errors/stalls mid-playback — the caller
 * reconnects (next host) or toasts.
 */
export function createMseLivePlayer(audio, { onInterrupt = null, env = {} } = {}) {
  const fetchImpl = env.fetch || globalThis.fetch?.bind(globalThis);
  const ManagedMS = env.ManagedMediaSource || globalThis.ManagedMediaSource || null;
  const PlainMS = env.MediaSource || globalThis.MediaSource || null;
  const MS = ManagedMS || PlainMS;
  const urlImpl = env.URL || globalThis.URL;

  let stopped = false;
  let playing = false; // markPlaying() called: interruptions matter
  let interrupted = false;
  let mediaSource = null;
  let sourceBuffer = null;
  let objectUrl = '';
  let abortController = null;
  let reader = null;
  let queue = [];
  let queueBytes = 0;
  let appending = false;
  let drainWaiters = [];
  let lastChunkAt = 0;
  let watchdog = null;
  const startedAt = Date.now();

  const supported = (url) => Boolean(
    MS && fetchImpl && audio && pickMseMime(url, MS.isTypeSupported?.bind(MS)),
  );

  function notifyDrain() {
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function interrupt(reason, error = null) {
    if (stopped || interrupted || !playing) return;
    interrupted = true;
    try { onInterrupt?.(reason, error); } catch { /* caller owns recovery */ }
  }

  function trimBuffer(keepBehind = KEEP_BEHIND_SEC) {
    if (!sourceBuffer || sourceBuffer.updating) return false;
    try {
      const buffered = sourceBuffer.buffered;
      if (!buffered?.length) return false;
      const start = buffered.start(0);
      const removeEnd = Math.min((audio.currentTime || 0) - keepBehind, buffered.end(buffered.length - 1));
      if (removeEnd > start + 1) {
        sourceBuffer.remove(start, removeEnd);
        return true; // updateend will resume the queue
      }
    } catch { /* ranges can throw mid-teardown */ }
    return false;
  }

  function processQueue() {
    if (stopped || appending || !sourceBuffer) return;
    if (sourceBuffer.updating) return;
    // Trim old audio before appending more (keeps memory bounded
    // on an endless stream); remove() fires updateend, which
    // re-enters here.
    try {
      const buffered = sourceBuffer.buffered;
      if (buffered?.length && (audio.currentTime || 0) - buffered.start(0) > TRIM_BEHIND_SEC) {
        if (trimBuffer()) return;
      }
    } catch { /* fall through to append */ }
    const chunk = queue[0];
    if (!chunk) { notifyDrain(); return; }
    appending = true;
    try {
      sourceBuffer.appendBuffer(chunk);
      queue.shift();
      queueBytes -= chunk.byteLength;
    } catch (e) {
      appending = false;
      if (e?.name === 'QuotaExceededError') {
        // Free space aggressively, then retry this chunk once the
        // remove lands; if even that fails, drop the chunk rather
        // than wedge the queue (a gap beats silence).
        if (trimBuffer(5)) return;
        queue.shift();
        queueBytes -= chunk.byteLength;
        processQueue();
        return;
      }
      interrupt('source-error', e);
      failStart(namedError('MseSourceError', `SourceBuffer append failed: ${e?.message || e}`, { mseFallback: true }));
    }
  }

  let startSettle = null;
  function failStart(err) {
    if (startSettle) { const { reject } = startSettle; startSettle = null; reject(err); }
  }
  function succeedStart() {
    if (startSettle) { const { resolve } = startSettle; startSettle = null; resolve(true); }
  }

  async function pump(url) {
    let response;
    try {
      response = await fetchImpl(url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: abortController.signal,
      });
    } catch (e) {
      if (stopped || e?.name === 'AbortError') return;
      // CORS failure / network down: native element may still work
      // (it needs no CORS), so flag the fallback.
      failStart(namedError('MseFetchError', `Stream fetch failed: ${e?.message || e}`, { mseFallback: true }));
      interrupt('fetch-error', e);
      return;
    }
    if (stopped) return;
    if (!response?.ok || !response.body?.getReader) {
      const status = response?.status || 0;
      failStart(namedError('MseHttpError', `Stream host answered HTTP ${status || 'error'}.`, {
        mseFallback: true, status,
      }));
      interrupt('http-error');
      return;
    }
    reader = response.body.getReader();
    try {
      for (;;) {
        if (stopped) return;
        // Backpressure: do not buffer an endless stream in memory
        // faster than it plays.
        while (queueBytes > MAX_QUEUE_BYTES && !stopped) {
          await new Promise((resolve) => drainWaiters.push(resolve));
        }
        if (stopped) return;
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) {
          interrupt('ended');
          failStart(namedError('MseFetchError', 'Stream ended before playback started.', { mseFallback: true }));
          return;
        }
        if (value?.byteLength) {
          lastChunkAt = Date.now();
          queue.push(value);
          queueBytes += value.byteLength;
          processQueue();
          succeedStart();
        }
      }
    } catch (e) {
      if (stopped || e?.name === 'AbortError') return;
      interrupt('read-error', e);
      failStart(namedError('MseFetchError', `Stream read failed: ${e?.message || e}`, { mseFallback: true }));
    }
  }

  function start(url) {
    const mime = MS ? pickMseMime(url, MS.isTypeSupported?.bind(MS)) : '';
    if (!MS || !fetchImpl || !mime) {
      return Promise.reject(namedError('MseUnsupported',
        'MediaSource live playback is not supported for this stream in this browser.',
        { mseFallback: true }));
    }
    abortController = new AbortController();
    mediaSource = new MS();
    const started = new Promise((resolve, reject) => { startSettle = { resolve, reject }; });
    const sourceOpenTimeout = setTimeout(() => {
      failStart(namedError('MseSourceError', 'MediaSource did not open.', { mseFallback: true }));
    }, 5000);
    mediaSource.addEventListener('sourceopen', () => {
      clearTimeout(sourceOpenTimeout);
      if (stopped) return;
      try {
        sourceBuffer = mediaSource.addSourceBuffer(mime);
      } catch (e) {
        failStart(namedError('MseSourceError', `addSourceBuffer failed: ${e?.message || e}`, { mseFallback: true }));
        return;
      }
      try { sourceBuffer.mode = 'sequence'; } catch { /* mode is best-effort */ }
      sourceBuffer.addEventListener('updateend', () => {
        appending = false;
        if (queueBytes <= MAX_QUEUE_BYTES / 2) notifyDrain();
        processQueue();
      });
      sourceBuffer.addEventListener('error', () => {
        interrupt('source-error');
        failStart(namedError('MseSourceError', 'SourceBuffer error.', { mseFallback: true }));
      });
      processQueue();
    }, { once: true });

    // Assign synchronously so the caller's play() is in-gesture.
    try {
      if (ManagedMS && mediaSource instanceof ManagedMS) {
        try { audio.disableRemotePlayback = true; } catch { /* older engines */ }
        audio.srcObject = mediaSource;
      } else {
        objectUrl = urlImpl.createObjectURL(mediaSource);
        audio.src = objectUrl;
      }
    } catch (e) {
      clearTimeout(sourceOpenTimeout);
      return Promise.reject(namedError('MseSourceError',
        `Could not attach MediaSource: ${e?.message || e}`, { mseFallback: true }));
    }
    lastChunkAt = Date.now();
    watchdog = setInterval(() => {
      if (stopped || !playing || audio.paused) return;
      if (Date.now() - lastChunkAt > STALL_MS) interrupt('stall');
    }, 5000);
    pump(url);
    return started;
  }

  function markPlaying() { playing = true; }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    try { abortController?.abort(); } catch { /* already aborted */ }
    try { reader?.cancel()?.catch?.(() => {}); } catch { /* already closed */ }
    queue = [];
    queueBytes = 0;
    notifyDrain();
    try {
      if (sourceBuffer && mediaSource?.readyState === 'open') {
        mediaSource.removeSourceBuffer(sourceBuffer);
      }
    } catch { /* teardown races are fine */ }
    try {
      if (mediaSource?.readyState === 'open') mediaSource.endOfStream();
    } catch { /* already ended */ }
    sourceBuffer = null;
    mediaSource = null;
    if (objectUrl) {
      try { urlImpl.revokeObjectURL(objectUrl); } catch { /* already revoked */ }
      objectUrl = '';
    }
    try { if (audio.srcObject) audio.srcObject = null; } catch { /* not set */ }
  }

  return {
    supported,
    start,
    stop,
    markPlaying,
    get active() { return !stopped; },
    get playing() { return playing; },
    get startedAt() { return startedAt; },
  };
}
