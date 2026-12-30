// util.js — pure helpers shared by the PWA and Node tests. No DOM access.

// Feed/directory URLs are untrusted: only http(s) may become a link
// href (blocks javascript:/data: URLs from a malicious feed).
export function safeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : '';
  } catch { return ''; }
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Seconds -> "1:02:03" or "2:03". */
export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Seconds -> "1h 5m" / "42m" / "30s" for episode rows. */
export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

/** Parse "1:02:03", "02:03" or plain seconds into seconds. NaN if invalid. */
export function parseTimecode(text) {
  const t = String(text || '').trim();
  const m = t.match(/^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/);
  if (m) return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  return NaN;
}

// Matches H:MM:SS or M:SS / MM:SS timecodes that stand alone in text.
// The lookarounds avoid matching inside longer digit/colon runs (e.g. dates
// like 2026-12-23, ratios, or 1:2:3:4). Minutes may exceed 59 only in the
// M:SS form when there is no hours part (e.g. "90:00").
const TIMECODE_RE = /(?<![\d:])(?:(\d{1,2}):([0-5]\d):([0-5]\d)|(\d{1,3}):([0-5]\d))(?![\d:])/g;

/**
 * Split text into segments: { text } for plain runs and
 * { text, seconds } for timecodes. Used to render tappable seek links
 * in show notes without touching markup.
 */
export function splitTimecodes(text) {
  const input = String(text ?? '');
  const segments = [];
  let last = 0;
  TIMECODE_RE.lastIndex = 0;
  let m;
  while ((m = TIMECODE_RE.exec(input)) !== null) {
    const seconds = m[1] !== undefined
      ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
      : Number(m[4]) * 60 + Number(m[5]);
    if (m.index > last) segments.push({ text: input.slice(last, m.index) });
    segments.push({ text: m[0], seconds });
    last = m.index + m[0].length;
  }
  if (last < input.length) segments.push({ text: input.slice(last) });
  return segments;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  const rounded = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '');
  return `${rounded} ${units[i]}`;
}

export function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Bound a timestamped cache object ({ key: { at, ... } }) by age and
 * entry count, keeping the newest entries. Entries without a usable
 * timestamp are dropped: they cannot be aged, and these caches are
 * disposable directory data, never user data. Returns a new object.
 */
export function pruneTimestampedCache(cache, { now = Date.now(), maxEntries = 30, maxAgeMs = Infinity } = {}) {
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) return {};
  const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
  const cutoff = Number.isFinite(maxAgeMs) ? now - maxAgeMs : -Infinity;
  return Object.fromEntries(
    Object.entries(cache)
      .filter(([, entry]) => Number.isFinite(Number(entry?.at)) && Number(entry.at) >= cutoff)
      .sort((a, b) => Number(b[1].at) - Number(a[1].at))
      .slice(0, limit),
  );
}

/**
 * Prune stale playback-progress snapshots without touching anything a
 * listener could still resume. Only entries older than maxAgeMs are
 * removed, and only when the episode is marked played or the saved
 * position is effectively at the end. Recent entries, old unfinished
 * entries, and entries with an unusable timestamp are kept.
 */
export function pruneOldProgress(progress, playedKeys, { now = Date.now(), maxAgeMs = 180 * 24 * 60 * 60 * 1000 } = {}) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return {};
  const played = playedKeys instanceof Set ? playedKeys : new Set(playedKeys || []);
  const cutoff = now - maxAgeMs;
  return Object.fromEntries(Object.entries(progress).filter(([key, entry]) => {
    const updatedAt = Date.parse(entry?.updatedAt || '');
    if (!Number.isFinite(updatedAt) || updatedAt >= cutoff) return true;
    if (played.has(key)) return false;
    const pos = Number(entry?.pos);
    const dur = Number(entry?.dur);
    const effectivelyFinished = Number.isFinite(pos) && Number.isFinite(dur) && dur > 0
      && (pos >= dur - 10 || pos / dur >= 0.98);
    return !effectivelyFinished;
  }));
}

/**
 * Normalize dismissed-Latest data into an episodeKey -> ISO timestamp
 * map. Accepts the current map form and a plain key array (treated as
 * dismissed now) so backups/imports stay forgiving. Invalid entries
 * are dropped.
 */
export function normalizeDismissedLatest(input, now = Date.now()) {
  const out = {};
  if (Array.isArray(input)) {
    for (const key of input) {
      if (typeof key === 'string' && key) out[key] = new Date(now).toISOString();
    }
    return out;
  }
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    if (!key) continue;
    const at = typeof value === 'number' ? value : Date.parse(value || '');
    if (Number.isFinite(at)) out[key] = new Date(at).toISOString();
  }
  return out;
}

/** Drop dismissed-Latest entries older than maxAgeMs (default 180 days). */
export function pruneDismissedLatest(dismissed, { now = Date.now(), maxAgeMs = 180 * 24 * 60 * 60 * 1000 } = {}) {
  const normalized = normalizeDismissedLatest(dismissed, now);
  const cutoff = now - maxAgeMs;
  return Object.fromEntries(
    Object.entries(normalized).filter(([, at]) => Date.parse(at) >= cutoff),
  );
}

/**
 * Filter Latest-episode entries ({ ep, ... }) against the dismissed
 * map. Dismissal is per episode key, so a newer episode from the same
 * feed (a different key) appears normally.
 */
export function filterDismissedLatest(entries, dismissed) {
  const map = normalizeDismissedLatest(dismissed);
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry?.ep && !Object.hasOwn(map, episodeKey(entry.ep)));
}

/**
 * Plain-language storage lines for Settings. Estimate values are the
 * browser's origin-wide usage/quota, so the copy says "available to
 * this app" rather than implying total device capacity. Downloads are
 * reported separately because their IndexedDB size is known exactly.
 */
export function formatStorageStatus({
  usage = null,
  quota = null,
  persisted = null,
  downloadsCount = null,
  downloadsBytes = null,
} = {}) {
  const lines = [];
  if (Number.isFinite(usage) && Number.isFinite(quota) && quota > 0) {
    lines.push(`Storage used: ${formatBytes(usage)} of ${formatBytes(quota)} available to this app.`);
  } else if (Number.isFinite(usage)) {
    lines.push(`Storage used: ${formatBytes(usage)}.`);
  } else {
    lines.push('Storage usage is not available in this browser.');
  }
  if (Number.isFinite(downloadsCount) && Number.isFinite(downloadsBytes)) {
    lines.push(`Downloads: ${downloadsCount} episode${downloadsCount === 1 ? '' : 's'} · ${formatBytes(downloadsBytes)} in IndexedDB.`);
  }
  if (persisted === true) {
    lines.push('Storage is protected from automatic cleanup.');
  } else if (persisted === false) {
    lines.push('Browser may clear unused app data; export a backup.');
  } else {
    lines.push('Browser storage protection status is unavailable; export a backup.');
  }
  return lines;
}

/** Stable key for an episode across sources: guid, else audio URL, else id. */
export function episodeKey(ep) {
  if (!ep) return '';
  return String(ep.guid || ep.audioUrl || ep.episodeId || ep.title || '');
}

/** A play/pause indicator shows "playing" only for the loaded
 * episode while audio is actually running (not paused, not ended). */
export function isPlayingEpisode(currentKey, key, { paused = true, ended = false } = {}) {
  const currents = Array.isArray(currentKey) ? currentKey : [currentKey];
  const keys = Array.isArray(key) ? key : [key];
  return keys.some((k) => k && currents.includes(k)) && !paused && !ended;
}

/** All identity strings for an episode. The same episode arrives with
 * different guids depending on source (RSS guid vs Podcast Index id),
 * so indicators/progress must match on any shared identity: guid,
 * episode id, or audio URL normalized (https, no query/fragment —
 * dynamic-ad hosts vary the query per fetch). */
export function episodeIdentityKeys(ep) {
  if (!ep) return [];
  const keys = [];
  for (const v of [ep.guid, ep.episodeId]) if (v) keys.push(String(v));
  if (ep.audioUrl) {
    keys.push(String(ep.audioUrl));
    try {
      const url = new URL(ep.audioUrl);
      url.protocol = 'https:';
      url.search = '';
      url.hash = '';
      keys.push(url.toString());
    } catch { /* keep raw only */ }
  }
  return [...new Set(keys)];
}

export function episodesMatch(a, b) {
  const bKeys = new Set(episodeIdentityKeys(b));
  return episodeIdentityKeys(a).some((k) => bKeys.has(k));
}

/**
 * Media Session playbackState for the loaded episode. Explicitly
 * reporting 'paused' (instead of leaving the default 'none') is what
 * tells iOS/Android this app still owns the now-playing session while
 * paused, so a car/headset play command resumes here rather than
 * falling through to whichever app played last. 'none' only when no
 * episode is loaded at all.
 */
export function mediaSessionPlaybackState({ hasCurrent = false, paused = true, ended = false } = {}) {
  if (!hasCurrent) return 'none';
  return !paused && !ended ? 'playing' : 'paused';
}

/**
 * Artwork URL for MediaMetadata: must be absolute for iOS lock
 * screen / car displays. Feed artwork is usually absolute already
 * (http upgraded to https); a relative candidate resolves against
 * the app base. Non-http(s) or unparseable -> '' (caller falls back
 * to the app icon).
 */
export function absoluteArtworkUrl(url, base) {
  const upgraded = upgradeArtworkUrl(url);
  if (!upgraded) return '';
  try {
    const resolved = new URL(upgraded, base);
    return /^https?:$/.test(resolved.protocol) ? resolved.href : '';
  } catch {
    return '';
  }
}

/**
 * Decide how a resume attempt should start. Reload first when there
 * is no usable source (networkState EMPTY/NO_SOURCE), the element
 * has an error, or too little data is buffered (readyState <
 * HAVE_FUTURE_DATA). A healthy buffered source resumes plain no
 * matter how long the pause was: the old unconditional ">5s paused
 * -> reload" rule (iOS drops paused streams) replaced a working
 * source unnecessarily — Astra review 2026-12-29. The plain path's
 * stall watchdog still falls back to reload if play() does not
 * actually start, so a genuinely dead stream still recovers.
 * Ended episodes keep plain handling (caller rewinds to 0 first),
 * unless the source is gone/errored/low-buffer as above.
 */
export function resumeDecision({ pausedMs = null, readyState = 0, networkState = 0, ended = false, hasError = false } = {}) {
  if (hasError) {
    return { strategy: 'reload', reason: 'source error' };
  }
  if (networkState === 0 || networkState === 3) {
    return { strategy: 'reload', reason: `no source loaded (networkState ${networkState})` };
  }
  if (readyState < 3) {
    return { strategy: 'reload', reason: `not enough data buffered (readyState ${readyState})` };
  }
  return { strategy: 'plain', reason: 'existing source is ready' };
}

export const LAUNCH_PREFERENCE_VALUES = ['previous', 'show-current', 'show-and-resume'];

/** Validate the launch preference; unknown values mean previous screen. */
export function normalizeLaunchPreference(value) {
  return LAUNCH_PREFERENCE_VALUES.includes(value) ? value : 'previous';
}

/**
 * Parse a resume deep-link hash. '#resume' opens the player paused
 * with Resume focused (no autoplay attempt — iOS may refuse it and
 * the tap is the point); '#resume-play' additionally attempts
 * playback. Anything else is not a resume link.
 */
export function parseResumeHash(hash) {
  const value = String(hash || '').replace(/^#/, '').toLowerCase();
  if (value === 'resume') return { resume: true, attemptPlay: false };
  if (value === 'resume-play') return { resume: true, attemptPlay: true };
  return { resume: false, attemptPlay: false };
}

export const CATEGORY_PAGE_SIZE = 50;

/** Parse a Discover category deep link: #/topic/<name>, #/trending,
 * #/live, #/soma. Returns { kind, topic } or null. */
export function parseCategoryHash(hash) {
  const value = String(hash || '').replace(/^#\/?/, '');
  if (value === 'trending' || value === 'live' || value === 'soma') {
    return { kind: value, topic: '' };
  }
  const m = value.match(/^topic\/(.+)$/);
  if (!m) return null;
  try {
    const topic = decodeURIComponent(m[1]).trim();
    return topic ? { kind: 'topic', topic } : null;
  } catch { return null; }
}

export function categoryHash(kind, topic = '') {
  return kind === 'topic' ? `#/topic/${encodeURIComponent(topic)}` : `#/${kind}`;
}

export const EXECUTION_GAP_LOG_MAX = 20;
export const EXECUTION_GAP_THRESHOLD_MS = 3000;

/** Validate/cap a persisted execution-gap log. */
export function normalizeExecutionGapLog(value, max = EXECUTION_GAP_LOG_MAX) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((e) => e && typeof e === 'object' && Number.isFinite(e.elapsedMs))
    .slice(-max);
}

/**
 * One-line execution diagnostic for Advanced: short document-instance
 * id (changes if iOS evicted/reloaded the document) plus recent
 * >3s timer gaps. Background timer throttling can also cause gaps,
 * so this is supporting evidence of suspension, not proof.
 */
export function formatExecutionDiagnostic(log, documentInstance = '') {
  const entries = normalizeExecutionGapLog(log);
  const instance = documentInstance ? `document ${documentInstance}; ` : '';
  if (!entries.length) return `Execution: ${instance}no timer gaps over 3s recorded.`;
  const last = entries.slice(-4).map((e) => {
    const when = e.at ? new Date(e.at).toLocaleTimeString() : '?';
    return `${(e.elapsedMs / 1000).toFixed(1)}s gap ${when}${e.visibility ? ` (${e.visibility})` : ''}`;
  }).join(', ');
  return `Execution: ${instance}last timer gaps: ${last}.`;
}

export const AUDIO_SESSION_LOG_MAX = 50;

/** Validate/cap a persisted audio-session transition log. */
export function normalizeAudioSessionLog(value, max = AUDIO_SESSION_LOG_MAX) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((e) => e && typeof e === 'object' && typeof e.event === 'string')
    .slice(-max);
}

/**
 * One-line audio-session diagnostic for Advanced: current type/state
 * plus the last few recorded transitions (event + state + time), so
 * a screenshot shows whether iOS deactivated the session after the
 * ~10s WebKit audible-activity grace period.
 */
export function formatAudioSessionDiagnostic(log, current = null) {
  const entries = normalizeAudioSessionLog(log);
  const type = current?.type || entries.at(-1)?.audioSessionType || 'unsupported';
  const state = current?.state || entries.at(-1)?.audioSessionState || 'unsupported';
  if (!entries.length) return `Audio session: type ${type}, state ${state}; no transitions recorded yet.`;
  const last = entries.slice(-4).map((e) => {
    const when = e.at ? new Date(e.at).toLocaleTimeString() : '?';
    return `${e.event}→${e.audioSessionState || '?'} ${when}`;
  }).join(', ');
  return `Audio session: type ${type}, state ${state}; last transitions: ${last}.`;
}

/**
 * Call media.play() and wait until playback actually starts.
 *
 * The play() promise alone is not a reliable signal for a slow
 * Icecast stream: on iOS it can pend for many seconds while the
 * host connects (readyState 1, networkState 2), and the old
 * Promise.race stall watch then rolled to the next host, whose
 * load() aborted the still-pending play() — so every host
 * "failed" and the final diagnostic masked the real stall as
 * AbortError (user report 2026-12-29, Groove Salad, all four
 * SomaFM hosts). Instead:
 *
 * - Success is the 'playing' event, or currentTime actually
 *   advancing while not paused. 'canplay', readyState >= 3 and a
 *   resolved play() are NOT success: Safari fires those for an
 *   Icecast stream that then sits silent/paused, and the attempt
 *   reported "playing" with no audio and no toast (2026-12-29).
 * - An AbortError rejection is not final while the element is
 *   not paused: it means a load()/src change interrupted play(),
 *   and playback may still start. It only fails the wait when
 *   the element is actually paused (the user paused).
 * - The stall deadline is timeoutMs of *no progress* — readyState,
 *   buffered end, or currentTime advancing resets it — capped at
 *   maxMs total. A host is only declared stalled when nothing
 *   has moved for the whole window.
 * - An 'error' event fails immediately; isCurrent() returning
 *   false (a newer attempt superseded this one on the shared
 *   element) rejects as SupersededError so stale waits never
 *   claim the new attempt's events.
 *
 * All listeners/timers are removed on settle, so a later host's
 * load() aborting this play() cannot leak into the next attempt.
 */
export function waitForPlayback(media, timeoutMs = 3000, { maxMs = null, isCurrent = null } = {}) {
  const capMs = Math.max(timeoutMs, maxMs ?? timeoutMs * 3);
  return new Promise((resolve, reject) => {
    let settled = false;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    const progressSignature = () => {
      let bufferedEnd = 0;
      try {
        if (media.buffered?.length) bufferedEnd = media.buffered.end(media.buffered.length - 1);
      } catch { /* buffered ranges can throw mid-load */ }
      return [media.readyState || 0, Math.round(bufferedEnd * 10), Math.round((media.currentTime || 0) * 10)].join(':');
    };
    let signature = progressSignature();
    const noteProgress = () => {
      const next = progressSignature();
      if (next !== signature) {
        signature = next;
        lastProgressAt = Date.now();
      }
    };
    const cleanup = () => {
      clearInterval(timer);
      for (const [type, fn] of listeners) media.removeEventListener(type, fn);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const fail = (name, message) => {
      const err = new Error(message);
      err.name = name;
      settle(reject, err);
    };
    const succeed = () => settle(resolve, true);
    const startTime = media.currentTime || 0;
    const onPlaying = () => succeed();
    const onCanPlay = () => noteProgress();
    const onProgress = () => noteProgress();
    const onError = () => {
      const code = media.error?.code;
      const names = { 1: 'MediaAborted', 2: 'MediaNetworkError', 3: 'MediaDecodeError', 4: 'NotSupportedError' };
      fail(names[code] || 'MediaError', `Media error${code ? ` (code ${code})` : ''}.`);
    };
    const listeners = [
      ['playing', onPlaying],
      ['canplay', onCanPlay],
      ['progress', onProgress],
      ['loadedmetadata', onProgress],
      ['loadeddata', onProgress],
      ['timeupdate', onProgress],
      ['error', onError],
    ];
    for (const [type, fn] of listeners) media.addEventListener(type, fn);
    const tickMs = Math.min(1000, Math.max(10, Math.round(timeoutMs / 10)));
    const timer = setInterval(() => {
      if (isCurrent && !isCurrent()) {
        fail('SupersededError', 'A newer playback attempt superseded this one.');
        return;
      }
      noteProgress();
      if (!media.paused && (media.currentTime || 0) > startTime + 0.2) { succeed(); return; }
      const now = Date.now();
      if (now - lastProgressAt >= timeoutMs || now - startedAt >= capMs) {
        fail('StallTimeout', 'Playback stalled with no progress.');
      }
    }, tickMs);
    let playPromise;
    try {
      playPromise = media.play();
    } catch (e) {
      settle(reject, e);
      return;
    }
    playPromise?.then(() => {
      // A resolved play() is not proof of audio (Safari resolves
      // it for silent Icecast connections); keep waiting for the
      // 'playing' event / advancing currentTime, or the deadline.
      noteProgress();
    }, (e) => {
      if (e?.name === 'AbortError' && !media.paused) {
        // Interrupted by a load()/src change, not by the user:
        // playback may still start, so keep waiting. If it never
        // does, the deadline reports StallTimeout, not AbortError.
        noteProgress();
        return;
      }
      settle(reject, e);
    });
  });
}

/** One-line resume diagnostic for Settings → About (screenshot-able). */
export function formatResumeDiagnostic(diag) {
  if (!diag) return 'Last resume: none recorded yet.';
  const when = diag.at ? new Date(diag.at).toLocaleString() : 'unknown time';
  const err = diag.errorName ? `, error ${diag.errorName}` : '';
  return `Last resume: ${diag.result || 'unknown'} at ${when} `
    + `via ${diag.source || 'app'} `
    + `(${diag.strategy || 'unknown'}: ${diag.reason || 'no reason'}; `
    + `readyState ${diag.readyStateBefore}→${diag.readyStateAfter}, `
    + `networkState ${diag.networkStateBefore}→${diag.networkStateAfter}${err}).`;
}

/** Whether iOS ever delivered a Control Center / lock screen / car
 * play command to the app. 'never' + a failed Control Center resume
 * means iOS dropped the media session before the tap, so the
 * handler never ran — distinct from a handler that ran and failed. */
export function formatMediaSessionPlay(iso) {
  if (!iso) return 'Last media-session play: never (no Control Center / lock screen / car play command has reached the app).';
  return `Last media-session play: ${new Date(iso).toLocaleString()}.`;
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

// ----------------------------------------------------- download retention
// Global policy (Settings) with a per-show override (Show Settings).
// Effective values: 'off' (keep everything), 'after-finishing' (delete
// an episode's download once it is marked played), 'keep-latest' (one
// download per show, the newest by published date). The per-show map
// additionally allows 'global' (no override, the default, stored as
// absence) and 'keep-all' (exempt from both automatic deletions).
export const DOWNLOAD_RETENTION_VALUES = ['off', 'after-finishing', 'keep-latest'];
export const SHOW_DOWNLOAD_RETENTION_VALUES = ['global', 'keep-all', 'after-finishing', 'keep-latest'];

/** Validate a global retention value; anything unknown means Off. */
export function normalizeDownloadRetention(value) {
  return DOWNLOAD_RETENTION_VALUES.includes(value) ? value : 'off';
}

/** Validate a per-show retention value; anything unknown means Use global. */
export function normalizeShowDownloadRetention(value) {
  return SHOW_DOWNLOAD_RETENTION_VALUES.includes(value) ? value : 'global';
}

/**
 * Validate a feedUrl -> per-show retention map (local storage / backup
 * import). 'global' entries are dropped (absence is the default), as
 * are invalid values and empty keys. Keys are kept as given; callers
 * normalize feed URLs before storing.
 */
export function normalizeShowDownloadRetentionMap(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [feedUrl, value] of Object.entries(input)) {
    const key = String(feedUrl || '').trim();
    const normalized = normalizeShowDownloadRetention(value);
    if (key && normalized !== 'global') out[key] = normalized;
  }
  return out;
}

/** Effective policy for a show: per-show override wins over global. */
export function effectiveDownloadRetention(globalValue, showValue) {
  const show = normalizeShowDownloadRetention(showValue);
  return show === 'global' ? normalizeDownloadRetention(globalValue) : show;
}

/**
 * Should marking this episode played delete its download?
 * 'delete' now (after the caller's grace period), 'defer' when it is
 * the currently loaded episode (never delete what is playing/paused),
 * or 'keep' when the policy does not call for deletion.
 */
export function afterFinishingDecision({ globalValue, showValue, key, currentKey = '' } = {}) {
  if (!key) return 'keep';
  if (effectiveDownloadRetention(globalValue, showValue) !== 'after-finishing') return 'keep';
  return key === currentKey ? 'defer' : 'delete';
}

function retentionTime(value) {
  const at = typeof value === 'number' ? value : Date.parse(value || '');
  return Number.isFinite(at) ? at : -Infinity;
}

/**
 * Pick downloads to delete under keep-only-latest. Entries are
 * { key, feedKey, published, downloadedAt } with feedKey pre-normalized
 * by the caller. `retentionForFeed(feedKey)` returns the effective
 * policy for that show; only 'keep-latest' shows are pruned, so
 * 'keep-all' (and 'after-finishing' / 'off') shows are exempt. The
 * newest download per show survives (published date, then download
 * time, then key for determinism); the currently loaded episode is
 * never deleted, even when it is not the newest. Returns entry keys.
 */
export function selectKeepLatestPrune(downloads, { currentKey = '', retentionForFeed = () => 'off' } = {}) {
  const byFeed = new Map();
  for (const entry of Array.isArray(downloads) ? downloads : []) {
    if (!entry?.key || !entry?.feedKey) continue;
    if (!byFeed.has(entry.feedKey)) byFeed.set(entry.feedKey, []);
    byFeed.get(entry.feedKey).push(entry);
  }
  const doomed = [];
  for (const [feedKey, entries] of byFeed) {
    if (effectiveDownloadRetention(retentionForFeed(feedKey), 'global') !== 'keep-latest') continue;
    const sorted = entries.toSorted((a, b) =>
      (retentionTime(b.published) - retentionTime(a.published))
      || (retentionTime(b.downloadedAt) - retentionTime(a.downloadedAt))
      || String(b.key).localeCompare(String(a.key)));
    for (const entry of sorted.slice(1)) {
      if (entry.key !== currentKey) doomed.push(entry.key);
    }
  }
  return doomed;
}

// Per-show volume trim, in decibels. There is deliberately no WebAudio
// gain stage (routing non-CORS audio through an AudioContext silences
// it), so boost is created by reserving headroom on the media element:
// the full +6 dB of boost is held back, meaning a 0 dB trim plays at
// 10^(-6/20) ≈ 0.50 element volume and +6 dB reaches full volume.
// Range is ±6 dB (Sable's call) to keep the reserved-headroom loudness
// cost for untrimmed shows small; every step of the slider still does
// exactly what it says, with no saturation at the top.
// See applyVolume() in app.js.
export const TRIM_MIN_DB = -6;
export const TRIM_MAX_DB = 6;
export const TRIM_RESERVE_DB = 6;

/** Clamp a trim value to the supported ±6 dB range; NaN becomes 0. */
export function clampTrimDb(trimDb) {
  const n = Number(trimDb);
  if (!Number.isFinite(n)) return 0;
  return clamp(n, TRIM_MIN_DB, TRIM_MAX_DB);
}

/** Element volume (0..1) for a per-show trim in dB. */
export function trimToVolume(trimDb) {
  return Math.min(1, 10 ** ((clampTrimDb(trimDb) - TRIM_RESERVE_DB) / 20));
}

/** "+3 dB" / "0 dB" / "-5 dB" label for a trim value. */
export function formatTrimDb(trimDb) {
  const db = Math.round(clampTrimDb(trimDb));
  return `${db > 0 ? '+' : ''}${db} dB`;
}

/**
 * True when a stream URL/type is HLS (m3u8). Safari/iOS play HLS
 * natively; Chromium/Firefox need hls.js (vendored, lazy-loaded).
 * Query strings are ignored; the type wins when present.
 */
export function isHlsStream(audioUrl, audioType) {
  const type = String(audioType || '').toLowerCase();
  if (type.includes('mpegurl') || type.includes('x-mpegurl')) return true;
  if (type && type !== 'application/octet-stream') return false;
  const path = String(audioUrl || '').split(/[?#]/)[0].toLowerCase();
  return path.endsWith('.m3u8');
}

/**
 * Signature of a live-items list (identity + order), used to skip
 * re-rendering Discover when an auto-refresh returns the same shows.
 * Only identity fields count; started-time text drifting does not
 * force a rebuild (which would reset carousel scroll).
 */
export function liveItemsSignature(items) {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => [item?.episodeId ?? '', item?.feedId ?? '', item?.title ?? ''].join('|'))
    .join('\n');
}

/**
 * True when an automatic live refresh should wait because the user
 * interacted with a carousel recently (mid-swipe refreshes reset
 * scroll and feel jumpy). Manual refresh bypasses this.
 */
export function shouldDeferLiveRefresh(lastInteractionAt, now, quietMs = 30 * 1000) {
  if (!Number.isFinite(lastInteractionAt) || lastInteractionAt <= 0) return false;
  return now - lastInteractionAt < quietMs;
}

/**
 * Outcome of a multi-feed refresh from real counts: every feed failed
 * is an error, some failed is partial, none failed is success. A
 * refresh with no targets is an error (nothing was checked).
 */
export function refreshOutcome(total, failures) {
  const t = Number(total) || 0;
  const f = Number(failures) || 0;
  if (t <= 0 || f >= t) return 'error';
  return f > 0 ? 'partial' : 'success';
}

/**
 * Normalize Podcasting 2.0 chapter entries (raw JSON chapters use
 * startTime; the episode view stores start) into a sorted list of
 * { start, title, url, img }. Invalid/negative starts are dropped and
 * duplicate starts keep the first entry, so navigation never lands on
 * two chapters at the same instant.
 */
export function normalizeChapters(chapters) {
  if (!Array.isArray(chapters)) return [];
  const seen = new Set();
  return chapters
    .map((chapter) => {
      const start = Number(chapter?.startTime ?? chapter?.start);
      if (!Number.isFinite(start) || start < 0) return null;
      return {
        start,
        title: String(chapter?.title || '').trim() || formatTime(start),
        url: String(chapter?.url || ''),
        img: String(chapter?.img || ''),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start)
    .filter((chapter) => {
      if (seen.has(chapter.start)) return false;
      seen.add(chapter.start);
      return true;
    });
}

/**
 * Previous-chapter target for a playback position. More than 3 seconds
 * into a chapter restarts that chapter; within the first 3 seconds it
 * goes to the previous chapter. Before/at the first chapter it returns
 * the episode start (with the first chapter's title when that chapter
 * starts at 0). Returns null when there are no usable chapters.
 */
export function previousChapterTarget(chapters, position) {
  const list = normalizeChapters(chapters);
  if (!list.length) return null;
  const pos = Number.isFinite(Number(position)) ? Math.max(0, Number(position)) : 0;
  let currentIndex = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].start <= pos + 0.01) currentIndex = i;
    else break;
  }
  if (currentIndex < 0) return { start: 0, title: '', url: '', img: '' };
  if (pos - list[currentIndex].start > 3) return list[currentIndex];
  if (currentIndex > 0) return list[currentIndex - 1];
  return list[0].start === 0 ? list[0] : { start: 0, title: '', url: '', img: '' };
}

/**
 * Next-chapter target for a playback position: the first chapter that
 * starts after the position. Returns null in the last chapter (or when
 * there are no usable chapters), letting callers fall through to the
 * queue / a "Last chapter" message.
 */
export function nextChapterTarget(chapters, position) {
  const list = normalizeChapters(chapters);
  if (!list.length) return null;
  const pos = Number.isFinite(Number(position)) ? Math.max(0, Number(position)) : 0;
  return list.find((chapter) => chapter.start > pos + 0.01) || null;
}

/**
 * True when a feed URL looks like a private/member feed whose URL
 * itself is a credential (token in the query, userinfo, or a known
 * private-feed host). Such URLs must NEVER be sent to third-party
 * directories (Podcast Robot, Podcast Index, Apple): whoever holds
 * the URL can read the paid feed. The app therefore only ever
 * fetches a private feed directly from its own host.
 *
 * Heuristic, deliberately conservative on the privacy side:
 * - URL userinfo (https://user:pass@host/feed) is always private.
 * - Known private-feed hosts: Memberful, Supercast, Supporting
 *   Cast, Glow; Patreon/Substack only on their RSS/private paths
 *   (their public pages/feeds are not flagged by host alone).
 * - A "private" path segment.
 * - Query parameter names suggesting a credential: token, auth,
 *   key, secret, password, member, private, signature, session,
 *   credential, etc., including compound names (feed_token,
 *   access-token, x-amz-signature). Tracking/format params
 *   (utm_*, format, ...) do not flag.
 * A false positive only costs directory fallbacks for that show;
 * a false negative leaks a paid-feed credential, so ties go to
 * "private". Invalid/empty URLs are not private (nothing to leak).
 */
const PRIVATE_FEED_HOSTS = [
  'memberfulcontent.com',
  'supercast.com',
  'supportingcast.fm',
  'glow.fm',
];
const PRIVATE_PARAM_WORDS = new Set([
  'token', 'auth', 'key', 'secret', 'password', 'passwd', 'pwd',
  'member', 'private', 'signature', 'sig', 'session', 'credential',
  'credentials', 'access', 'apikey', 'authtoken', 'accesstoken',
  'feedtoken',
]);

/**
 * Bring-your-own feed proxy templates look like:
 *   https://my-proxy.example.workers.dev/<secret>/?url={url}
 * The {url} placeholder is replaced with the URI-encoded feed URL.
 * A template may therefore contain a secret path/query value and
 * must be treated as a credential by callers (device-only storage,
 * excluded from backups, never logged or toasted).
 */
export function buildProxyUrl(template, feedUrl) {
  return String(template || '').split('{url}').join(encodeURIComponent(String(feedUrl || '')));
}

function isLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Validate a proxy template without contacting it. HTTPS is required
 * because private feed addresses are credentials; plain HTTP is only
 * accepted for a local development proxy. Returns { ok, template }
 * or { ok: false, error } with copy safe to show the user (it never
 * echoes the template back).
 */
export function validateProxyTemplate(template) {
  const value = String(template || '').trim();
  if (!value) return { ok: false, error: 'Enter a feed proxy URL template, or use Clear to remove it.' };
  if (!value.includes('{url}')) {
    return { ok: false, error: 'The feed proxy URL must contain the {url} placeholder, for example https://my-proxy.example.workers.dev/?url={url}.' };
  }
  let parsed;
  try {
    parsed = new URL(buildProxyUrl(value, 'https://example.com/feed.xml?probe=1'));
  } catch {
    return { ok: false, error: 'That feed proxy URL template is not a valid URL once {url} is replaced.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Do not put a username or password in the feed proxy URL. Use a secret path segment instead.' };
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHostname(parsed.hostname))) {
    return { ok: false, error: 'The feed proxy URL must use HTTPS (plain HTTP is only allowed for localhost during development).' };
  }
  return { ok: true, template: value };
}

export function isProxyConfigured(template) {
  return validateProxyTemplate(template).ok;
}

const FEED_ACCEPT = 'application/rss+xml, application/xml, text/xml, */*';

// Read a response body as text with an optional byte cap. Streaming
// when the platform supports it so an oversized body is refused
// without buffering it whole; the cap error is kind 'too-large'.
// Decoding honors the charset from Content-Type, else the XML
// declaration (published OPML/feeds are not always UTF-8 — e.g.
// ISO-8859-1), else UTF-8.
async function readResponseText(res, maxBytes) {
  const tooLarge = () => Object.assign(
    new Error(`That file is larger than ${Math.round(maxBytes / 1024)} KB, so it was not imported.`),
    { kind: 'too-large' },
  );
  let bytes = null;
  if (typeof res.body?.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes && total > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw tooLarge();
      }
      chunks.push(value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  } else if (typeof res.arrayBuffer === 'function') {
    bytes = new Uint8Array(await res.arrayBuffer());
    if (maxBytes && bytes.byteLength > maxBytes) throw tooLarge();
  }
  if (!bytes) {
    const text = await res.text();
    if (maxBytes && new TextEncoder().encode(text).byteLength > maxBytes) throw tooLarge();
    return text;
  }
  let charset = '';
  const contentType = res.headers?.get?.('content-type') || '';
  charset = /charset=["']?([\w.-]+)/i.exec(contentType)?.[1] || '';
  if (!charset) {
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, 200));
    charset = /<\?xml[^>]*encoding=["']([\w.-]+)["']/i.exec(head)?.[1] || 'utf-8';
  }
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function fetchFeedAttempt(url, { viaProxy, fetchImpl, timeoutMs, maxBytes = 0 }) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { Accept: FEED_ACCEPT },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      // Surface the proxy's scrubbed diagnostic detail when present
      // (sample Worker returns {error, detail} JSON; detail never
      // contains the target URL or secret).
      let detail = '';
      if (viaProxy) {
        try {
          const body = JSON.parse(await res.text());
          if (body?.detail) detail = ` ${String(body.detail).slice(0, 200)}`;
          else if (body?.error) detail = ` ${String(body.error).slice(0, 200)}`;
        } catch { /* non-JSON error body: status alone is enough */ }
      }
      throw Object.assign(
        new Error(`${viaProxy ? 'Your feed proxy' : 'Feed'} returned HTTP ${res.status}.${detail}`),
        { kind: 'http', status: res.status, viaProxy },
      );
    }
    return await readResponseText(res, maxBytes);
  } catch (e) {
    if (e?.kind === 'http' || e?.kind === 'too-large') throw e;
    if (e?.name === 'AbortError') {
      throw Object.assign(
        new Error(viaProxy ? 'Your feed proxy timed out.' : 'Feed fetch timed out.', { cause: e }),
        { kind: 'timeout', viaProxy },
      );
    }
    throw Object.assign(
      new Error(
        viaProxy
          ? 'Your feed proxy could not be reached from the browser (check its URL and secret, or whether you are offline).'
          : 'Feed could not be read directly from the browser (the feed host may not allow browsers to read it, or you may be offline).',
        { cause: e },
      ),
      { kind: 'cors', viaProxy },
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Fetch feed XML text, direct first. Only a network/CORS/timeout
 * failure falls back to the user's own proxy (when configured): an
 * HTTP response from the feed host is authoritative, and a readable
 * public feed never transits the proxy at all. That ordering is the
 * data-minimization rule — a private feed address goes to the user's
 * proxy only when the browser cannot read the feed directly, and it
 * still never goes to Podcast Robot / Podcast Index / Apple.
 *
 * Returns { text, viaProxy }. A proxy failure after a direct failure
 * throws kind 'proxy' with directError/proxyError attached and a
 * message distinguishing the two attempts. `proxyOnly` exists for
 * Settings' Test button, which must prove the proxy path itself.
 */
export async function fetchFeedText(feedUrl, {
  proxyTemplate = '',
  proxyOnly = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000,
  maxBytes = 0,
} = {}) {
  const proxy = validateProxyTemplate(proxyTemplate);
  if (proxyOnly) {
    if (!proxy.ok) throw Object.assign(new Error(proxy.error), { kind: 'proxy-config', viaProxy: true });
    const text = await fetchFeedAttempt(buildProxyUrl(proxy.template, feedUrl), {
      viaProxy: true, fetchImpl, timeoutMs, maxBytes,
    });
    return { text, viaProxy: true };
  }

  try {
    const text = await fetchFeedAttempt(feedUrl, { viaProxy: false, fetchImpl, timeoutMs, maxBytes });
    return { text, viaProxy: false };
  } catch (directError) {
    if (!proxy.ok || directError?.kind === 'http' || directError?.kind === 'too-large') throw directError;
    try {
      const text = await fetchFeedAttempt(buildProxyUrl(proxy.template, feedUrl), {
        viaProxy: true, fetchImpl, timeoutMs, maxBytes,
      });
      return { text, viaProxy: true };
    } catch (proxyError) {
      throw Object.assign(
        new Error(
          `Direct feed fetch failed (${directError.message}) `
          + `Your feed proxy also failed (${proxyError.message})`,
          { cause: proxyError },
        ),
        { kind: 'proxy', directError, proxyError, viaProxy: true },
      );
    }
  }
}

export function isPrivateFeedUrl(feedUrl) {
  let url;
  try {
    url = new URL(String(feedUrl || ''));
  } catch {
    return false;
  }
  if (url.username || url.password) return true;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (PRIVATE_FEED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  if ((host === 'patreon.com' || host.endsWith('.patreon.com')) && path.includes('/rss')) return true;
  if ((host === 'substack.com' || host.endsWith('.substack.com')) && path.includes('private')) return true;
  if (path.split('/').includes('private')) return true;
  for (const [name, value] of url.searchParams) {
    if (!value) continue;
    const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const joined = words.join('');
    if (PRIVATE_PARAM_WORDS.has(joined)) return true;
    if (words.some((w) => PRIVATE_PARAM_WORDS.has(w))) return true;
  }
  return false;
}

// Artwork URLs from feeds/directories are often http:// (e.g. TWiT's
// cachefly cover art). The CSP img-src allows https: only, so an http
// artwork URL renders as a blank tile. Upgrade to https — artwork
// hosts virtually all serve the same file over TLS, and the broken-
// image fallback covers the rare host that does not.
export function upgradeArtworkUrl(url) {
  const s = String(url || '').trim();
  if (/^http:\/\//i.test(s)) return `https://${s.slice(7)}`;
  return s;
}

// First usable artwork candidate, upgraded for CSP. Empty -> ''.
export function pickArtwork(...candidates) {
  for (const c of candidates) {
    const upgraded = upgradeArtworkUrl(c);
    if (upgraded) return upgraded;
  }
  return '';
}

// ------------------------------------------------------- latest-only RSS
// Bulk Library refresh only needs channel artwork/metadata and the
// newest episode. DOMParser-ing a whole feed (often hundreds of items
// with full show notes) for every subscription is the refresh hot
// path, especially in Safari's installed-app process. This scanner
// works on the XML string: it reads channel fields from the head of
// the channel, finds item boundaries, compares only pubDates to pick
// the newest item, and extracts fields from that one item. It is not
// a general XML parser — loadShow/parseRss remain the full-fidelity
// path for show/episode pages. CDATA and XML entities are decoded;
// nested markup inside description/content is preserved as text for
// the same fields parseRss would return (notesHtml is omitted: the
// latest snapshot strips it anyway, and episode pages refetch RSS).
function decodeXmlText(value) {
  let text = String(value ?? '');
  text = text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function xmlTagPattern(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// First <name ...>...</name> or <name .../> in xml. Returns
// { attrs, text } with entity-decoded attribute values and text.
function firstXmlTag(xml, names) {
  for (const name of names) {
    const tag = xmlTagPattern(name);
    const re = new RegExp(`<${tag}(\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tag}\\s*>)`, 'i');
    const match = re.exec(xml);
    if (match) return { attrs: match[1] || '', text: decodeXmlText(match[2] || '') };
  }
  return null;
}

function xmlAttr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${xmlTagPattern(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(String(attrs || ''));
  return match ? decodeXmlText(match[1] ?? match[2] ?? '') : '';
}

function xmlText(xml, names) {
  return firstXmlTag(xml, names)?.text || '';
}

function stripXmlHtml(html) {
  return decodeXmlText(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseLatestDuration(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  const parts = t.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseLatestRss(feedXml, feedUrl) {
  const xml = String(feedXml || '');
  if (!/<(?:rss|feed|channel)[\s>]/i.test(xml)) {
    throw new Error('Feed is not valid XML.');
  }
  const channelStart = xml.search(/<channel[\s>]/i);
  const headStart = channelStart >= 0 ? channelStart : 0;
  const firstItemAt = xml.search(/<item[\s>]/i);
  const head = xml.slice(headStart, firstItemAt >= 0 ? firstItemAt : xml.length);

  const channelImage = xmlAttr(firstXmlTag(head, ['itunes:image'])?.attrs, 'href')
    || xmlText(head, ['url']);
  const fundingTag = firstXmlTag(head, ['podcast:funding']);
  const funding = fundingTag && xmlAttr(fundingTag.attrs, 'url')
    ? { url: xmlAttr(fundingTag.attrs, 'url'), message: fundingTag.text }
    : null;
  const categories = [...head.matchAll(/<itunes:category(\s[^>]*)?\/?>/gi)]
    .map((m) => xmlAttr(m[1], 'text')).filter(Boolean);
  const show = {
    feedId: null,
    podcastGuid: xmlText(head, ['podcast:guid']),
    title: xmlText(head, ['title']) || feedUrl,
    author: xmlText(head, ['itunes:author', 'managingEditor', 'author']),
    feedUrl,
    link: xmlText(head, ['link']),
    description: stripXmlHtml(xmlText(head, ['description', 'itunes:summary'])),
    image: channelImage,
    language: xmlText(head, ['language']),
    categories,
    episodeCount: null,
    newestEpisode: '',
    itunesId: null,
    explicit: /^(yes|true|explicit)$/i.test(xmlText(head, ['itunes:explicit'])),
    funding,
    liveItem: null,
  };

  // Pick the newest item by pubDate without extracting every field
  // from every item. Items without a usable date keep feed order
  // (feeds are conventionally newest-first).
  let best = null;
  let bestTime = -Infinity;
  let itemCount = 0;
  for (const match of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)) {
    itemCount += 1;
    const itemXml = match[1];
    const pub = xmlText(itemXml, ['pubDate', 'dc:date']);
    const time = pub ? Date.parse(pub) : NaN;
    const score = Number.isFinite(time) ? time : -Infinity;
    if (!best || score > bestTime) {
      best = { xml: itemXml, pub, time };
      bestTime = score;
    }
  }
  if (!best) return { show, episode: null, itemCount: 0 };

  const item = best.xml;
  const enclosure = firstXmlTag(item, ['enclosure']);
  const chaptersTag = firstXmlTag(item, ['podcast:chapters']);
  const transcripts = [...item.matchAll(/<podcast:transcript(\s[^>]*)?\/?>/gi)]
    .map((m) => ({
      url: xmlAttr(m[1], 'url'),
      type: xmlAttr(m[1], 'type'),
      language: xmlAttr(m[1], 'language'),
    }))
    .filter((t) => t.url);
  const soundbites = [...item.matchAll(/<podcast:soundbite(\s[^>]*)?(?:\/>|>([\s\S]*?)<\/podcast:soundbite\s*>)/gi)]
    .map((m) => ({
      start: Number(xmlAttr(m[1], 'startTime')),
      duration: Number(xmlAttr(m[1], 'duration')),
      title: decodeXmlText(m[2] || ''),
    }))
    .filter((s) => Number.isFinite(s.start));
  const persons = [...item.matchAll(/<podcast:person(\s[^>]*)?(?:\/>|>([\s\S]*?)<\/podcast:person\s*>)/gi)]
    .map((m) => ({
      name: decodeXmlText(m[2] || ''),
      role: xmlAttr(m[1], 'role'),
      href: xmlAttr(m[1], 'href'),
      img: xmlAttr(m[1], 'img'),
    }))
    .filter((p) => p.name);
  const episode = {
    episodeId: null,
    guid: xmlText(item, ['guid']),
    title: xmlText(item, ['title']) || 'Untitled episode',
    feedUrl,
    published: Number.isFinite(best.time) ? new Date(best.time).toISOString() : '',
    durationSec: parseLatestDuration(xmlText(item, ['itunes:duration'])),
    description: xmlText(item, ['description', 'itunes:summary']),
    audioUrl: xmlAttr(enclosure?.attrs, 'url'),
    audioType: xmlAttr(enclosure?.attrs, 'type'),
    link: xmlText(item, ['link']),
    image: xmlAttr(firstXmlTag(item, ['itunes:image'])?.attrs, 'href') || channelImage,
    episodeNumber: Number(xmlText(item, ['itunes:episode'])) || null,
    persons,
    chaptersUrl: xmlAttr(chaptersTag?.attrs, 'url'),
    transcripts,
    soundbites,
  };
  show.episodeCount = itemCount;
  show.newestEpisode = episode.published;
  return { show, episode, itemCount };
}

// Show-page episode list pagination. The full feed is still fetched
// and parsed on demand; only DOM rendering is capped, so a show with
// hundreds of episodes does not create hundreds of rows up front.
export const EPISODE_PAGE_SIZE = 25;

export function episodePage(total, visibleCount, pageSize = EPISODE_PAGE_SIZE) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const size = Math.max(1, Math.floor(Number(pageSize) || EPISODE_PAGE_SIZE));
  const requested = Math.floor(Number(visibleCount) || size);
  const visible = Math.min(count, Math.max(Math.min(size, count), requested));
  return {
    visible,
    remaining: count - visible,
    nextVisible: Math.min(count, visible + size),
  };
}

// ------------------------------------------------------------- debounce
// Trailing-edge debounce with injectable timers for tests. Returns
// { schedule, cancel, pending }.
export function createDebounced(fn, delayMs, {
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let timer = null;
  return {
    schedule() {
      if (timer !== null) clearTimeoutImpl(timer);
      timer = setTimeoutImpl(() => { timer = null; fn(); }, delayMs);
    },
    cancel() {
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
    },
    pending() { return timer !== null; },
  };
}

// ------------------------------------------------------------ live streams
// Internet-radio streams (SomaFM channels, manual stream URLs) are
// subscriptions of a different kind: no feed, no episodes, just a
// live audio URL played through the live player mode. Pure helpers
// here; app.js owns fetching/storage/UI.

/** Parse a .pls playlist: ordered [{ url, title }] from FileN/TitleN. */
export function parsePls(text) {
  const files = new Map();
  const titles = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.trim().match(/^(File|Title)(\d+)\s*=\s*(.+)$/i);
    if (!m) continue;
    const index = Number(m[2]);
    if (/^file$/i.test(m[1])) files.set(index, m[3].trim());
    else titles.set(index, m[3].trim());
  }
  return [...files.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, url]) => ({ url, title: titles.get(index) || '' }))
    .filter((entry) => entry.url);
}

/** Parse an .m3u playlist (not HLS): [{ url, title }] from #EXTINF. */
export function parseM3u(text) {
  const entries = [];
  let pendingTitle = '';
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      pendingTitle = line.includes(',') ? line.slice(line.indexOf(',') + 1).trim() : '';
      continue;
    }
    if (line.startsWith('#')) continue;
    entries.push({ url: line, title: pendingTitle });
    pendingTitle = '';
  }
  return entries;
}

const STREAM_AUDIO_EXT = /\.(mp3|aac|ogg|oga|opus|m4a|wav|flac)$/i;

/**
 * Classify a user-entered stream URL:
 *  { kind: 'soma', somaId }        SomaFM station page
 *  { kind: 'playlist', format }    .pls / .m3u to fetch + parse
 *  { kind: 'hls' }                 .m3u8 direct
 *  { kind: 'direct' }              direct audio / extensionless stream
 *  { kind: 'invalid', error }      unusable (incl. http: mixed content)
 * HTTPS is required: the app is served over HTTPS, so an http stream
 * is blocked by the browser as mixed content and can never play.
 */
export function classifyStreamUrl(raw) {
  const value = String(raw ?? '').trim();
  let url;
  try { url = new URL(value); } catch {
    return { kind: 'invalid', error: 'That is not a valid URL.' };
  }
  if (url.protocol === 'http:') {
    return {
      kind: 'invalid',
      error: 'That stream uses http://, which browsers block as mixed content on an HTTPS page. Use the https:// version of the stream URL if the station offers one.',
    };
  }
  if (url.protocol !== 'https:') {
    return { kind: 'invalid', error: 'Stream URL must start with https://.' };
  }
  const somaId = parseSomaStationUrl(value);
  if (somaId) return { kind: 'soma', somaId, url: value };
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.pls')) return { kind: 'playlist', format: 'pls', url: value };
  if (path.endsWith('.m3u8')) return { kind: 'hls', url: value };
  if (path.endsWith('.m3u')) return { kind: 'playlist', format: 'm3u', url: value };
  return { kind: 'direct', url: value, audio: STREAM_AUDIO_EXT.test(path) };
}

/**
 * SomaFM station id from a station page URL:
 * somafm.com/player24/station/<id>, somafm.com/<id>/, somafm.com/<id>.
 * Returns '' for anything else (incl. somafm.com itself and paths
 * that are site sections, not stations).
 */
export function parseSomaStationUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? '').trim()); } catch { return ''; }
  const host = url.hostname.toLowerCase();
  if (host !== 'somafm.com' && host !== 'www.somafm.com') return '';
  const parts = url.pathname.split('/').filter(Boolean).map((p) => p.toLowerCase());
  const stationAt = parts.indexOf('station');
  const id = stationAt >= 0 ? parts[stationAt + 1] : (parts.length === 1 ? parts[0] : '');
  if (!id || !/^[a-z0-9-]+$/.test(id)) return '';
  const reserved = new Set(['player24', 'listen', 'about', 'support', 'faq', 'privacy', 'channels.json']);
  return reserved.has(id) ? '' : id;
}

/**
 * Map one channels.json entry to a stream record. The highest-quality
 * MP3 playlist wins (broadest browser support); AAC only if no MP3.
 * streamUrl/streamUrls stay empty until the .pls is pre-resolved
 * when Discover loads (never inside the play tap — iOS drops the
 * user-gesture allowance across the fetch). All playlist hosts are
 * kept as fallbacks.
 */
export function mapSomaChannel(channel) {
  if (!channel?.id || !channel?.title) return null;
  const playlists = Array.isArray(channel.playlists) ? channel.playlists : [];
  const pick = playlists.find((p) => p.format === 'mp3' && p.quality === 'highest')
    || playlists.find((p) => p.format === 'mp3')
    || playlists[0]
    || null;
  return {
    id: `soma:${channel.id}`,
    somaId: String(channel.id),
    title: String(channel.title),
    description: String(channel.description || ''),
    genre: String(channel.genre || ''),
    image: upgradeArtworkUrl(channel.xlimage || channel.largeimage || channel.image || ''),
    playlistUrl: pick?.url || '',
    streamUrl: '',
    streamUrls: [],
    source: 'somafm',
    link: `https://somafm.com/player24/station/${channel.id}`,
    listeners: String(channel.listeners || ''),
    lastPlaying: String(channel.lastPlaying || ''),
  };
}

export function mapSomaChannels(payload) {
  const list = Array.isArray(payload?.channels) ? payload.channels : [];
  return list.map(mapSomaChannel).filter(Boolean);
}

/**
 * SomaFM channels matching a search query: channel title/id/genre/
 * description, plus 'soma'/'somafm'/'radio'/'stream' matching all.
 */
export function somaSearchMatches(channels, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q || !Array.isArray(channels)) return [];
  if (['soma', 'somafm', 'soma fm', 'radio', 'stream', 'streams', 'internet radio'].includes(q)) {
    return [...channels];
  }
  const words = q.split(/\s+/).filter(Boolean);
  return channels.filter((ch) => {
    const hay = `${ch.title} ${ch.somaId} ${ch.genre} ${ch.description}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Dedupe https stream URLs, preserving playlist order (File1..N). */
export function normalizeStreamUrls(urls, primary = '') {
  const out = [];
  for (const raw of [primary, ...(Array.isArray(urls) ? urls : [])]) {
    const url = String(raw || '').trim();
    if (/^https:\/\//i.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

/** All https stream URLs from parsed playlist entries, in order. */
export function playlistStreamUrls(entries) {
  return normalizeStreamUrls((entries || []).map((entry) => entry?.url));
}

/** Hostname for diagnostics, never the full (possibly tokened) URL. */
export function streamHost(url) {
  try { return new URL(String(url || '')).hostname; } catch { return 'unknown host'; }
}

/**
 * True for WebKit browsers that get Icecast-KH's Safari redirect:
 * Safari proper plus iOS browsers (CriOS/FxiOS/EdgiOS are WebKit
 * underneath). Desktop Chrome/Edge/Firefox are excluded — they
 * answer 200 directly and a _ic2 query is unnecessary there.
 */
export function isWebKitSafariUA(ua = '') {
  const s = String(ua || '');
  if (!/AppleWebKit/i.test(s)) return false;
  if (/CriOS|FxiOS|EdgiOS|OPiOS/i.test(s)) return true;
  return !/Chrome|Chromium|Edg\/|Firefox|OPR\//i.test(s);
}

/**
 * Icecast-KH (SomaFM's server) 302-redirects Safari user agents to
 * the same URL plus ?_ic2=<epoch-ms> as a cache workaround, and
 * Safari's media stack can stall on that redirect for a live
 * stream. For WebKit UAs, set a FRESH _ic2 (a stored stale one is
 * rejected) so the server answers 200 directly. For other UAs,
 * strip any stored _ic2. Only SomaFM ice hosts are rewritten.
 *
 * The bigger blocker (verified 2026-12-29): SomaFM 403s stream
 * requests carrying a github.io Referer (hotlink protection) —
 * Chrome then reports NotSupportedError, Safari stalls. The app
 * sets referrerPolicy 'no-referrer' on live attempts; direct
 * navigation worked because it sends no such Referer.
 */
export function icecastDirectUrl(url, now = Date.now(), ua = '') {
  try {
    const u = new URL(String(url || ''));
    if (!/(^|\.)somafm\.com$/i.test(u.hostname)) return url;
    if (!/-\d+-(mp3|aac)$/i.test(u.pathname)) return url;
    if (isWebKitSafariUA(ua)) u.searchParams.set('_ic2', String(now));
    else u.searchParams.delete('_ic2');
    return u.toString();
  } catch { return url; }
}

/**
 * Candidate stream URLs in attempt order. SomaFM's channels.json
 * "highest" MP3 playlist is 256 kbps; the standard 128 kbps mount
 * is tried first, 256k remains a fallback, and the 128k AAC mount
 * (-128-aac, same hosts) is included — first for WebKit/Safari
 * (native AAC, avoids MP3 icecast quirks), last for others.
 */
export function expandStreamCandidates(urls, ua = '') {
  const clean = normalizeStreamUrls(urls);
  const mp3_128 = [];
  const aac_128 = [];
  for (const url of clean) {
    if (!/(^|\.)somafm\.com$/i.test(streamHost(url))) continue;
    const path = new URL(url).pathname;
    if (/-256-mp3$/i.test(path)) {
      mp3_128.push(url.replace(/-256-mp3$/i, '-128-mp3'));
      aac_128.push(url.replace(/-256-mp3$/i, '-128-aac'));
    } else if (/-128-mp3$/i.test(path)) {
      aac_128.push(url.replace(/-128-mp3$/i, '-128-aac'));
    }
  }
  return isWebKitSafariUA(ua)
    ? normalizeStreamUrls([...aac_128, ...mp3_128, ...clean])
    : normalizeStreamUrls([...mp3_128, ...clean, ...aac_128]);
}

/** One-line stream failure/success diagnostic for Advanced. */
export function formatStreamDiagnostic(diag) {
  if (!diag) return 'Last stream attempt: none recorded yet.';
  const when = diag.at ? new Date(diag.at).toLocaleString() : 'unknown time';
  const hosts = (diag.hostsTried || []).join(', ') || 'no host';
  const err = diag.errorName ? `, error ${diag.errorName}` : '';
  // Per-host outcome + duration, so a screenshot shows whether
  // each host stalled, errored, or was aborted, and how long it
  // was given — not just the final error name.
  const perHost = Array.isArray(diag.attempts) && diag.attempts.length
    ? `; ${diag.attempts.map((a) => `${a.host}${a.method ? ` (${a.method})` : ''}: ${a.result}`
      + `${a.errorName ? ` ${a.errorName}` : ''}`
      + `${Number.isFinite(a.durationMs) ? ` ${(a.durationMs / 1000).toFixed(1)}s` : ''}`).join(', ')}`
    : '';
  return `Last stream attempt: ${diag.result || 'unknown'} at ${when} `
    + `(${diag.title || 'stream'}; hosts tried: ${hosts}${perHost}; `
    + `readyState ${diag.readyState}, networkState ${diag.networkState}${err}).`;
}

/**
 * Validate/normalize persisted or backup-imported stream
 * subscriptions. One entry per id (first wins); entries need an id,
 * a title, and a playlist or stream URL.
 */
export function normalizeStreams(value) {
  if (!Array.isArray(value)) return [];
  const byId = new Map();
  for (const item of value) {
    const id = String(item?.id || '').trim();
    const title = String(item?.title || '').trim();
    const streamUrls = normalizeStreamUrls(item?.streamUrls, item?.streamUrl);
    const streamUrl = streamUrls[0] || '';
    const playlistUrl = String(item?.playlistUrl || '').trim();
    if (!id || !title || (!streamUrl && !playlistUrl) || byId.has(id)) continue;
    byId.set(id, {
      id,
      somaId: String(item.somaId || ''),
      title,
      description: String(item.description || ''),
      genre: String(item.genre || ''),
      image: upgradeArtworkUrl(item.image || ''),
      playlistUrl,
      streamUrl,
      streamUrls,
      source: item.source === 'somafm' ? 'somafm' : 'manual',
      link: String(item.link || ''),
      addedAt: String(item.addedAt || ''),
    });
  }
  return [...byId.values()];
}

/** Merge backup streams into local ones; local entries win. */
export function mergeStreams(local, incoming) {
  const merged = normalizeStreams(local);
  const seen = new Set(merged.map((s) => s.id));
  for (const stream of normalizeStreams(incoming)) {
    if (!seen.has(stream.id)) { merged.push(stream); seen.add(stream.id); }
  }
  return merged;
}

/** Stable id for a manual stream from its URL. */
export function manualStreamId(url) {
  return `stream:${String(url ?? '').trim().toLowerCase()}`;
}

/** Search query for a Discover topic row. Bare "macOS" mostly
 *  fuzzy-matches "Maco" in directory search, so query the platform
 *  by its fuller name; the row still displays the user's topic. */
export function topicSearchQuery(topic) {
  const t = String(topic ?? '').trim();
  if (/^mac\s?os$/i.test(t)) return 'Apple Mac macOS';
  return t;
}
