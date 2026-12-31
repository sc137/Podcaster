// Podcast Robot Player — a local-first podcast PWA.
// No build step, no accounts, no analytics. All user data stays in
// localStorage / IndexedDB on this device.
//
// Data sources:
//   - Podcast Robot MCP (https://podcastindexrobot.com/mcp) — keyless
//     Podcast Index data: search, trending, show metadata, and live
//     shows (live_now), tried first for those. Browser access is
//     per-origin allow-listed; the former https://sc137.github.io
//     origin was added 2026-12-23, while https://podcaster.scivx.net
//     is pending allow-listing after the domain move. See robot.js
//     for protocol details and the domain-move caveat.
//   - Each show's RSS feed directly — tried FIRST for episode lists
//     (freshest: directories crawl feeds on their own schedule and can
//     lag days behind a new episode; richest: full show notes,
//     chapters, transcripts, persons) when the feed host allows CORS.
//     Robot covers CORS-blocked feeds and fills metadata gaps.
//   3. Podcast Index API directly (https://api.podcastindex.org) when
//      the user has pasted their own free API key+secret into Settings
//      (optional fallback; stored only in localStorage, excluded from
//      JSON backups). The API sends CORS headers allowing browser
//      calls (verified 2026-12-23).
//   4. Apple Podcasts search/lookup API (CORS-enabled) for search and,
//      when RSS is CORS-blocked, episode lists. Apple episodes lack the
//      RSS-only extras; the UI says so when this fallback serves a list.
// This app is static files only: no server of its own and no push
// backend. Advanced settings optionally accept the user's OWN feed
// proxy (e.g. a personal Cloudflare Worker) as a CORS fallback; see
// fetchFeedText in util.js for the direct-first privacy ordering.

import { parseOPML, parseOPMLDocument, generateOPML, mergeSubscriptions, normalizeFeedUrl, buildOpmlPreviewRows, normalizeFollowedOpmlLists, mergeFollowedOpmlLists, OPML_PREVIEW_LIMIT, splitPublicSubscriptions, opmlPublishSignature, githubGistPayload, githubGistUrls } from './opml.js';
import { findAppleMatch, appleIdOf, mapAppleLookup, isCacheFresh } from './apple.js';
import { createPodcastIndexClient } from './podcastindex.js';
import { createRobotClient } from './robot.js';
import { createMseLivePlayer } from './mse-live.js';
import {
  DEFAULT_ONBOARDING_TOPICS, PRESET_TOPICS, shouldShowOnboarding,
  detectPlatform, installInstructions, normalizeTopics, parseTopicInput,
} from './onboarding.js';
import { escapeHtml as esc, formatTime, formatDuration, formatBytes, formatDate, splitTimecodes, episodeKey, isPlayingEpisode, episodeIdentityKeys, episodesMatch, mediaSessionPlaybackState, absoluteArtworkUrl, resumeDecision, formatResumeDiagnostic, formatMediaSessionPlay, waitForPlayback, clamp, isHlsStream, clampTrimDb, trimToVolume, formatTrimDb, TRIM_MIN_DB, TRIM_MAX_DB, liveItemsSignature, shouldDeferLiveRefresh, refreshOutcome, normalizeChapters, previousChapterTarget, nextChapterTarget, pruneTimestampedCache, pruneOldProgress, formatStorageStatus, normalizeDismissedLatest, pruneDismissedLatest, filterDismissedLatest, normalizeDownloadRetention, normalizeShowDownloadRetention, normalizeShowDownloadRetentionMap, effectiveDownloadRetention, afterFinishingDecision, selectKeepLatestPrune, isPrivateFeedUrl, safeHttpUrl, upgradeArtworkUrl, pickArtwork, validateProxyTemplate, isProxyConfigured, buildProxyUrl, fetchFeedText, parseLatestRss, EPISODE_PAGE_SIZE, episodePage, createDebounced, parsePls, parseM3u, classifyStreamUrl, mapSomaChannels, somaSearchMatches, normalizeStreams, mergeStreams, manualStreamId, normalizeStreamUrls, playlistStreamUrls, streamHost, formatStreamDiagnostic, icecastDirectUrl, expandStreamCandidates, normalizeAudioSessionLog, formatAudioSessionDiagnostic, normalizeLaunchPreference, parseResumeHash, normalizeExecutionGapLog, formatExecutionDiagnostic, EXECUTION_GAP_THRESHOLD_MS, parseCategoryHash, categoryHash, CATEGORY_PAGE_SIZE, topicSearchQuery } from './util.js';

const $ = (sel, root = document) => root.querySelector(sel);
const viewEl = $('#view');
const audio = $('#audio');

const APP_VERSION = '1.16.11';
// Featured in Settings -> About, under the version line.
const FEATURED_SHOW = {
  title: 'Beyond the Headlines',
  feedUrl: 'https://sc137.github.io/beyond-the-headlines/feed.xml',
};
const DEFAULT_TOPICS = DEFAULT_ONBOARDING_TOPICS;

// ---------------------------------------------------------------- storage
// Disposable Apple directory caches are the first thing sacrificed if
// localStorage fills up; the callback is registered once those caches
// exist (below). User data itself is never pruned to make room.
let pruneDisposableCaches = null;
let storageQuotaWarned = false;
function warnStorageQuota() {
  if (storageQuotaWarned) return;
  storageQuotaWarned = true;
  toast('Browser storage is full or unavailable, so the latest change may not be saved. Export a JSON backup from Settings → Your Data.', 9000, { error: true });
}
const LS = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`prp.${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    const serialized = JSON.stringify(value);
    try {
      localStorage.setItem(`prp.${key}`, serialized);
      return true;
    } catch {
      // Prune lookup/resolve caches first, then retry this write once.
      // If the failing write is itself a cache, the pruned in-memory
      // cache is what gets retried by the caller on its next write;
      // do not resurrect the oversized value here.
      let pruned = false;
      try { pruned = Boolean(pruneDisposableCaches?.()); } catch { /* keep running */ }
      if (pruned && key !== 'appleLookupCache' && key !== 'appleResolveCache') {
        try {
          localStorage.setItem(`prp.${key}`, serialized);
          return true;
        } catch { /* still full: warn below */ }
      }
      warnStorageQuota();
      return false;
    }
  },
  remove(key) {
    try { localStorage.removeItem(`prp.${key}`); } catch { /* unavailable */ }
  },
};

let subscriptions = LS.get('subscriptions', []);
let settings = Object.assign({
  topics: DEFAULT_TOPICS,
  skipBack: 15,
  skipForward: 30,
  speed: 1,
  autoCheck: true,
  backgroundCheck: true,
  // Car/headset next/previous-track buttons skip within the episode
  // instead of changing episode (AVRCP head units send track buttons).
  carSkip: true,
  // Opt-in: send topics + followed shows to Podcast Robot as ranking
  // hints. Default off — neither leaves the device as prefs (topic
  // rows still search by their own topic, which is the row itself).
  shareFollows: false,
  // Download retention: 'off' | 'after-finishing' | 'keep-latest'.
  // Per-show overrides live in showDownloadRetention (Show Settings).
  downloadRetention: 'off',
  // On launch: 'previous' | 'show-current' | 'show-and-resume'
  // (attempt playback; explicit opt-in, iOS may refuse autoplay).
  launchPreference: 'previous',
  piApiKey: '',
  piApiSecret: '',
  // Optional bring-your-own CORS proxy URL template ({url} placeholder).
  // May contain a secret path segment: device-only, excluded from
  // JSON backups, never logged/toasted. See Settings -> Advanced.
  feedProxyUrl: '',
  onboarded: false,
}, LS.get('settings', {}));
let progress = LS.get('progress', {});       // episodeKey -> {pos, dur, updatedAt, ep, show}
let played = new Set(LS.get('played', []));  // episodeKeys
let queue = LS.get('queue', []);             // [{ep, show}]
let latestByFeed = LS.get('latest', {});     // feedUrl -> episode snapshot
let ackedLatest = LS.get('ackedLatest', {}); // feedUrl -> episodeKey last seen in Library
let dismissedLatest = normalizeDismissedLatest(LS.get('dismissedLatest', {})); // episodeKey -> dismissed-at ISO
let lastCheckAt = LS.get('lastCheckAt', null);
let feedCheckAt = LS.get('feedCheckAt', {}); // normalized feedUrl -> epoch ms of last latest check
// Automatic latest-episode checks (app open, foreground, reconnect)
// re-check a feed at most every 2 minutes. The lightweight
// latest-only RSS scan makes this cheap; the previous 15-minute
// window left just-published episodes invisible on open when the
// app had checked shortly before publication. Manual checks and
// single-feed checks always run immediately.
const AUTO_CHECK_MIN_INTERVAL_MS = 2 * 60 * 1000;
let volumeTrims = LS.get('volumeTrims', {}); // normalized feedUrl -> trim dB (-6..+6)
settings.downloadRetention = normalizeDownloadRetention(settings.downloadRetention);
settings.launchPreference = normalizeLaunchPreference(settings.launchPreference);
// normalized feedUrl -> 'keep-all' | 'after-finishing' | 'keep-latest'
// (absence = use the global setting)
let showDownloadRetention = normalizeShowDownloadRetentionMap(
  Object.fromEntries(Object.entries(LS.get('showDownloadRetention', {}) || {})
    .map(([feedUrl, value]) => [normalizeFeedUrl(feedUrl), value])));
// Published OPML lists imported from a URL and followed for new
// shows: [{ url, title, lastImportAt, lastCheckedAt, seenFeedUrls }].
let followedOpmlLists = normalizeFollowedOpmlLists(LS.get('followedOpmlLists', []));
// Live-stream subscriptions (SomaFM channels, manual stream URLs),
// stored apart from podcast subscriptions: no feed, no episodes.
let streams = normalizeStreams(LS.get('streams', []));
// Auto-save OPML config. Local file is the standard export; a
// public GitHub Gist is the optional advanced publish target. The
// Gist token is a secret: device-only, never in JSON backups,
// erased with all local data. The local-file handle lives in
// IndexedDB.
const defaultAutoSaveOpml = () => ({
  gist: { enabled: false, token: '', gistId: '', owner: '' },
  local: { enabled: false, fileName: '' },
  lastSavedAt: '',
  lastStatus: '',
  lastSignature: '',
});
let autoSaveOpml = (() => {
  const saved = LS.get('autoSaveOpml', null) || {};
  const base = defaultAutoSaveOpml();
  // v1.13.1 dropped GitHub-repo and Worker OPML publishing: any
  // orphaned worker/github config (incl. secrets) is discarded here
  // and the cleaned shape is persisted below.
  return {
    gist: { ...base.gist, ...(saved.gist || {}) },
    local: { ...base.local, ...(saved.local || {}) },
    lastSavedAt: saved.lastSavedAt || '',
    lastStatus: saved.lastStatus || '',
    lastSignature: saved.lastSignature || '',
  };
})();
const saveAutoSaveOpml = () => LS.set('autoSaveOpml', autoSaveOpml);
// Persist the cleaned config if a pre-1.13.1 save carried removed
// destinations, so their secrets do not linger in local storage.
if (LS.get('autoSaveOpml', null)?.worker || LS.get('autoSaveOpml', null)?.github) {
  saveAutoSaveOpml();
}

const saveSubs = () => { LS.set('subscriptions', subscriptions); mirrorToIdb(); scheduleOpmlAutoSave(); };
const saveSettings = () => { LS.set('settings', settings); mirrorToIdb(); };
const saveProgress = () => LS.set('progress', progress);
const savePlayed = () => LS.set('played', [...played]);
const saveQueue = () => LS.set('queue', queue);
const saveLatest = () => { LS.set('latest', latestByFeed); mirrorToIdb(); };
const saveDismissedLatest = () => LS.set('dismissedLatest', dismissedLatest);
const saveVolumeTrims = () => LS.set('volumeTrims', volumeTrims);
const saveShowDownloadRetention = () => LS.set('showDownloadRetention', showDownloadRetention);
const saveFollowedOpmlLists = () => LS.set('followedOpmlLists', followedOpmlLists);
const saveStreams = () => LS.set('streams', streams);

function toast(msg, ms = 3600, { error = false, actionLabel = '', onAction = null } = {}) {
  const el = $('#toast');
  el.replaceChildren(document.createTextNode(msg));
  if (actionLabel && typeof onAction === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = actionLabel;
    button.addEventListener('click', () => {
      clearTimeout(toast._t);
      el.classList.add('hidden');
      onAction();
    }, { once: true });
    el.appendChild(button);
  }
  el.classList.toggle('error', error);
  el.setAttribute('role', error ? 'alert' : 'status');
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

// Persistent storage is a request, not a guarantee: browsers may deny
// it, and clearing site data / deleting an installed app can still
// remove local data. Ask silently at moments that show real use
// (first subscription, install acceptance, installed launch), at most
// once per such milestone, and record the outcome for Settings.
let storagePersistRecord = LS.get('storagePersist', null);
let storagePersistRequest = null;
const storagePersistReasonsTried = new Set();
let storageStatus = {
  usage: null,
  quota: null,
  persisted: storagePersistRecord?.status === 'granted' ? true
    : storagePersistRecord?.status === 'denied' ? false : null,
  downloadsCount: null,
  downloadsBytes: null,
  checkedAt: 0,
  loading: false,
};

function recordStoragePersist(status, reason) {
  storagePersistRecord = { status, reason, at: new Date().toISOString() };
  storageStatus.persisted = status === 'granted' ? true : status === 'denied' ? false : null;
  LS.set('storagePersist', storagePersistRecord);
}

async function refreshStorageStatus({ force = false } = {}) {
  if (storageStatus.loading) return storageStatus;
  if (!force && storageStatus.checkedAt && Date.now() - storageStatus.checkedAt < 30 * 1000) {
    return storageStatus;
  }
  storageStatus.loading = true;
  try {
    const storage = navigator.storage;
    const [estimate, persisted] = await Promise.all([
      typeof storage?.estimate === 'function'
        ? storage.estimate().catch(() => null) : Promise.resolve(null),
      typeof storage?.persisted === 'function'
        ? storage.persisted().catch(() => null) : Promise.resolve(null),
    ]);
    storageStatus.usage = Number.isFinite(estimate?.usage) ? estimate.usage : null;
    storageStatus.quota = Number.isFinite(estimate?.quota) ? estimate.quota : null;
    if (typeof persisted === 'boolean') storageStatus.persisted = persisted;
    storageStatus.downloadsCount = downloadedKeys.size;
    storageStatus.downloadsBytes = [...downloadedKeys.values()]
      .reduce((sum, size) => sum + (Number.isFinite(size) ? size : 0), 0);
  } catch {
    // Unsupported/failed estimate: Settings shows the graceful
    // unavailable line plus the exact download count/size if known.
    storageStatus.downloadsCount = downloadedKeys.size;
    storageStatus.downloadsBytes = [...downloadedKeys.values()]
      .reduce((sum, size) => sum + (Number.isFinite(size) ? size : 0), 0);
  } finally {
    storageStatus.checkedAt = Date.now();
    storageStatus.loading = false;
  }
  if (route.name === 'settings') render();
  return storageStatus;
}

async function requestPersistentStorage(reason) {
  if (storagePersistRequest) return storagePersistRequest;
  if (storagePersistReasonsTried.has(reason)) return storageStatus.persisted;
  // A denied request is not retried on every installed launch. A new
  // milestone (first subscription / install acceptance) may ask again,
  // because browser engagement/install state has materially changed.
  if (storagePersistRecord?.status === 'denied'
    && storagePersistRecord.reason === reason) return false;
  if (storagePersistRecord?.status === 'unsupported') return null;
  storagePersistReasonsTried.add(reason);
  storagePersistRequest = (async () => {
    const storage = navigator.storage;
    try {
      if (typeof storage?.persisted === 'function'
        && await storage.persisted().catch(() => false)) {
        recordStoragePersist('granted', reason);
        return true;
      }
      if (typeof storage?.persist !== 'function') {
        recordStoragePersist('unsupported', reason);
        return null;
      }
      const granted = await storage.persist();
      recordStoragePersist(granted ? 'granted' : 'denied', reason);
      return granted;
    } catch {
      recordStoragePersist('error', reason);
      return null;
    } finally {
      storagePersistRequest = null;
      refreshStorageStatus({ force: true }).catch(() => {});
    }
  })();
  return storagePersistRequest;
}

function requestPersistentStorageAfterFirstSubscription(previousCount, addedCount = 1) {
  if (previousCount === 0 && addedCount > 0) {
    requestPersistentStorage('first-subscription').catch(() => {});
  }
}

// ------------------------------------------------------- refresh feedback
// One state machine for every refresh affordance (app-bar icon, Library
// "Check now", Live now Refresh, show-page Refresh, Settings update
// check) so a tap always shows something: spinning while in flight,
// a brief check / warning / error state when it lands, then back to
// idle. State lives here, not in the DOM, so background re-renders
// (which rebuild #view) cannot lose it or leave a stuck spinner.
const REFRESH_FEEDBACK_MS = 1400;
const REFRESH_LABELS = {
  latest: { idle: 'Check now', busy: 'Checking…', success: 'Checked', partial: 'Checked with errors', error: 'Check failed' },
  live: { idle: 'Refresh', busy: 'Refreshing…', success: 'Refreshed', partial: 'Refreshed', error: 'Refresh failed' },
  show: { idle: 'Refresh', busy: 'Refreshing…', success: 'Refreshed', partial: 'Refreshed', error: 'Refresh failed' },
  update: { idle: 'Check for updates', busy: 'Checking…', success: 'Reloading…', partial: 'Reloading…', error: 'Check failed' },
};
const refreshFeedback = {
  latest: { status: 'idle', timer: null, seq: 0, restoreFocus: false },
  live: { status: 'idle', timer: null, seq: 0, restoreFocus: false },
  show: { status: 'idle', timer: null, seq: 0, restoreFocus: false, feedUrl: '' },
  update: { status: 'idle', timer: null, seq: 0, restoreFocus: false },
};
function refreshStatusFor(kind, feedUrl = '') {
  const state = refreshFeedback[kind];
  if (!state) return 'idle';
  // A show refresh in flight for a different show must not mark this
  // show's button busy/successful.
  if (kind === 'show' && feedUrl && state.feedUrl !== feedUrl) return 'idle';
  return state.status;
}

// Inline SVG circular-arrow icons: ↻/↺ text glyphs render as a fish
// hook in some Linux fonts (Omarchy), so refresh/skip are drawn.
const REFRESH_ICON = '<svg class="circ-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M21 3v5h-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SKIP_BACK_ICON = '<svg class="circ-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M3 3v5h5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SKIP_FWD_ICON = REFRESH_ICON;
function refreshIconFor(status) {
  if (status === 'success') return '✓';
  if (status === 'partial' || status === 'error') return '!';
  return REFRESH_ICON;
}
function paintRefreshButton(el, kind, status) {
  const labels = REFRESH_LABELS[kind];
  if (!el || !labels) return;
  el.classList.toggle('is-busy', status === 'busy');
  el.classList.toggle('is-success', status === 'success');
  el.classList.toggle('is-partial', status === 'partial');
  el.classList.toggle('is-error', status === 'error');
  el.disabled = status !== 'idle';
  el.setAttribute('aria-busy', status === 'busy' ? 'true' : 'false');
  el.dataset.refreshStatus = status;
  if (el.id === 'refreshBtn') {
    const icon = el.querySelector('.refresh-icon');
    if (icon) icon.innerHTML = refreshIconFor(status);
    const label = status === 'busy' ? 'Checking for new episodes…'
      : status === 'success' ? 'Checked for new episodes'
      : status === 'partial' ? 'Checked for new episodes, some feeds failed'
      : status === 'error' ? 'Checking for new episodes failed'
      : 'Check for new episodes';
    el.setAttribute('aria-label', label);
    el.title = label;
  } else {
    el.innerHTML = `<span class="refresh-icon" aria-hidden="true">${refreshIconFor(status)}</span><span>${labels[status] || labels.idle}</span>`;
  }
}
function syncRefreshUi() {
  paintRefreshButton($('#refreshBtn'), 'latest', refreshStatusFor('latest'));
  document.querySelectorAll('[data-refresh-kind]').forEach((el) => {
    paintRefreshButton(el, el.dataset.refreshKind,
      refreshStatusFor(el.dataset.refreshKind, el.dataset.feed || ''));
  });
  // The "last checked / updated" line flashes once when a refresh
  // lands, then the class comes off with the button state.
  const latestDone = ['success', 'partial'].includes(refreshStatusFor('latest'));
  document.querySelectorAll('.last-checked').forEach((el) => el.classList.toggle('just-updated', latestDone));
  const liveDone = refreshStatusFor('live') === 'success';
  document.querySelectorAll('.live-updated').forEach((el) => el.classList.toggle('just-updated', liveDone));
}
function refreshButtonHtml(kind, action, { feedUrl = '', className = 'btn small refresh-btn' } = {}) {
  const status = refreshStatusFor(kind, feedUrl);
  const labels = REFRESH_LABELS[kind];
  return `<button class="${className}" data-action="${action}" data-refresh-kind="${kind}"${feedUrl ? ` data-feed="${esc(feedUrl)}"` : ''}
    ${status !== 'idle' ? 'disabled' : ''} aria-busy="${status === 'busy' ? 'true' : 'false'}">
    <span class="refresh-icon" aria-hidden="true">${refreshIconFor(status)}</span><span>${labels[status] || labels.idle}</span></button>`;
}
function setRefreshState(kind, status, { feedUrl, announce = '', restoreFocus = false } = {}) {
  const state = refreshFeedback[kind];
  if (!state) return;
  clearTimeout(state.timer);
  state.timer = null;
  state.seq += 1;
  const seq = state.seq;
  state.status = status;
  if (feedUrl !== undefined) state.feedUrl = feedUrl;
  if (status === 'busy' || restoreFocus) state.restoreFocus = restoreFocus;
  if (announce) {
    const live = $('#refreshStatus');
    if (live) live.textContent = announce;
  }
  syncRefreshUi();
  if (['success', 'partial', 'error'].includes(status)) {
    state.timer = setTimeout(() => {
      if (state.seq !== seq) return; // a newer refresh superseded this one
      state.status = 'idle';
      state.timer = null;
      syncRefreshUi();
      // Disabling the tapped button drops focus to <body>; give it
      // back when the button re-enables, unless the user moved on.
      if (state.restoreFocus && document.activeElement === document.body) {
        const el = kind === 'latest'
          ? ($('#refreshBtn')?.dataset.refreshStatus === 'idle' ? document.querySelector('[data-refresh-kind="latest"]') || $('#refreshBtn') : null)
          : document.querySelector(`[data-refresh-kind="${kind}"]`);
        el?.focus?.();
      }
      state.restoreFocus = false;
    }, REFRESH_FEEDBACK_MS);
  }
}

// ------------------------------------------------------------- API layer
function prefs() {
  return {
    topics: settings.shareFollows ? settings.topics : [],
    // Feed IDs must be strings: Robot returns an empty response for
    // every tool when follows contains numbers (verified 2026-12-24 —
    // this silently killed Live now, which has no fallback source).
    // Private/member feed URLs are credentials: never send them to
    // Robot as ranking hints. Public follows are opt-in only
    // (Settings -> Discover, default off): a subscription list next
    // to an IP is personal data, so it stays on device unless the
    // user explicitly enables sharing it for ranking.
    follows: settings.shareFollows ? subscriptions
      .map((s) => s.feedId || (isPrivateFeedUrl(s.feedUrl) ? null : s.feedUrl))
      .filter(Boolean).map(String) : [],
  };
}

// Keyless default source. The client serializes + throttles calls and
// latches shut for the session if this origin is ever rejected (403),
// so every caller can simply fall through to the next source.
const robot = createRobotClient({ prefs: () => prefs(), appVersion: APP_VERSION });

// --------------------------- feed proxy (optional, user's own)
function proxyConfigured() {
  return isProxyConfigured(settings.feedProxyUrl);
}

// --------------------------------- Podcast Index (optional own key)
function piConfigured() {
  return Boolean(settings.piApiKey?.trim() && settings.piApiSecret?.trim());
}
function piClient() {
  return createPodcastIndexClient({
    apiKey: settings.piApiKey.trim(),
    apiSecret: settings.piApiSecret.trim(),
  });
}

function normalizeShow(raw) {
  if (!raw) return null;
  return {
    feedId: raw.feedId ?? null,
    podcastGuid: raw.podcastGuid || '',
    title: raw.title || raw.collectionName || 'Untitled show',
    author: raw.author || raw.artistName || '',
    feedUrl: raw.feedUrl || '',
    link: raw.link || raw.collectionViewUrl || '',
    description: stripHtml(raw.description || ''),
    image: raw.image || raw.artworkUrl600 || raw.artworkUrl100 || '',
    language: raw.language || '',
    categories: raw.categories || (raw.genres ? raw.genres : []),
    episodeCount: raw.episodeCount ?? raw.trackCount ?? null,
    newestEpisode: raw.newestEpisode || raw.releaseDate || '',
    itunesId: raw.itunesId ?? raw.collectionId ?? null,
    explicit: Boolean(raw.explicit),
    funding: raw.funding && raw.funding.url ? { url: raw.funding.url, message: raw.funding.message || '' } : null,
  };
}

function normalizeEpisode(raw, show) {
  return {
    episodeId: raw.episodeId ?? null,
    guid: raw.guid || '',
    title: raw.title || 'Untitled episode',
    feedUrl: raw.feedUrl || show?.feedUrl || '',
    published: raw.published || raw.pubDate || '',
    durationSec: raw.durationSec ?? null,
    description: raw.description || '',
    audioUrl: raw.audioUrl || '',
    audioType: raw.audioType || '',
    link: raw.link || '',
    image: raw.image || show?.image || '',
    episodeNumber: raw.episodeNumber ?? null,
    persons: raw.persons || [],
  };
}

async function itunesSearch(term, limit = 25) {
  const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=${limit}&term=${encodeURIComponent(term)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Apple Podcasts search returned HTTP ${res.status}.`);
  const data = await res.json();
  return (data.results || []).map(normalizeShow).filter((s) => s.feedUrl);
}

// ------------------------------------------- Apple lookup episode fallback
// Lookup results are cached in localStorage (30 min) and in-flight requests
// deduped, to stay friendly to Apple's rate limits. Resolution of a feed
// URL to an Apple collectionId is cached too (including "no confident
// match", for a day) so OPML libraries do not re-search on every check.
const APPLE_LOOKUP_TTL = 30 * 60 * 1000;
const APPLE_RESOLVE_TTL = 24 * 60 * 60 * 1000;
// Hard bounds so disposable directory data cannot crowd out user data
// in localStorage's small quota. Lookup entries are only fresh for
// 30 minutes; keep a day for stale-while-revalidate-style reuse.
// Resolve entries are fresh for a day; a week bounds growth while
// avoiding repeat searches for a stable library.
const APPLE_LOOKUP_CACHE_MAX = 30;
const APPLE_LOOKUP_CACHE_MAX_AGE = 24 * 60 * 60 * 1000;
const APPLE_RESOLVE_CACHE_MAX = 200;
const APPLE_RESOLVE_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
let appleLookupCache = LS.get('appleLookupCache', {});   // itunesId -> {at, track, episodes}
let appleResolveCache = LS.get('appleResolveCache', {}); // feedUrl -> {at, itunesId|null}
const appleInFlight = new Map(); // cache key -> promise

function pruneAppleCache({ onlyIfChanged = false } = {}) {
  const before = Object.keys(appleLookupCache).length;
  appleLookupCache = pruneTimestampedCache(appleLookupCache, {
    maxEntries: APPLE_LOOKUP_CACHE_MAX,
    maxAgeMs: APPLE_LOOKUP_CACHE_MAX_AGE,
  });
  if (!onlyIfChanged || Object.keys(appleLookupCache).length !== before) {
    LS.set('appleLookupCache', appleLookupCache);
  }
}
function pruneAppleResolveCache({ onlyIfChanged = false } = {}) {
  const before = Object.keys(appleResolveCache).length;
  appleResolveCache = pruneTimestampedCache(appleResolveCache, {
    maxEntries: APPLE_RESOLVE_CACHE_MAX,
    maxAgeMs: APPLE_RESOLVE_CACHE_MAX_AGE,
  });
  if (!onlyIfChanged || Object.keys(appleResolveCache).length !== before) {
    LS.set('appleResolveCache', appleResolveCache);
  }
}
// Quota recovery: drop both disposable caches entirely (in memory and
// on disk) so LS.set can retry the user-data write that failed.
pruneDisposableCaches = () => {
  const hadEntries = Object.keys(appleLookupCache).length > 0
    || Object.keys(appleResolveCache).length > 0;
  appleLookupCache = {};
  appleResolveCache = {};
  LS.remove('appleLookupCache');
  LS.remove('appleResolveCache');
  return hadEntries;
};

/** Persist a resolved itunesId (and any Apple metadata) on the subscription. */
function persistItunesId(feedUrl, itunesId, appleShow = null) {
  if (!itunesId) return;
  const idx = subscriptions.findIndex((s) => normalizeFeedUrl(s.feedUrl) === normalizeFeedUrl(feedUrl));
  if (idx >= 0 && subscriptions[idx].itunesId !== itunesId) {
    subscriptions[idx] = { ...subscriptions[idx], itunesId };
    // Fill gaps only; never overwrite metadata the user/feed already gave.
    if (appleShow) {
      for (const field of ['author', 'image', 'description', 'link']) {
        if (!subscriptions[idx][field] && appleShow[field]) subscriptions[idx][field] = appleShow[field];
      }
    }
    saveSubs();
  }
  const registered = showRegistry.get(feedUrl);
  if (registered) registered.itunesId = itunesId;
}

/**
 * Resolve a show's Apple collectionId. Known id wins; otherwise search
 * Apple by title and accept only an exact feedUrl match (scheme/trailing
 * slash normalized). No confident match -> null, never a guess.
 */
async function resolveItunesId(show) {
  // Private feeds are never matched against directories: the lookup
  // would need the credential-bearing URL, and public episodes are
  // not a substitute for the member feed anyway.
  if (isPrivateFeedUrl(show?.feedUrl)) return null;
  if (show?.itunesId) return show.itunesId;
  const feedUrl = show?.feedUrl;
  if (!feedUrl) return null;
  const sub = subscriptions.find((s) => normalizeFeedUrl(s.feedUrl) === normalizeFeedUrl(feedUrl));
  if (sub?.itunesId) return sub.itunesId;
  const cached = appleResolveCache[feedUrl];
  if (isCacheFresh(cached, Date.now(), APPLE_RESOLVE_TTL)) return cached.itunesId;
  const title = (show.title || sub?.title || '').trim();
  if (!title || title === feedUrl) return null;
  const key = `resolve:${feedUrl}`;
  if (!appleInFlight.has(key)) {
    appleInFlight.set(key, (async () => {
      const results = await itunesSearch(title, 25);
      const match = findAppleMatch(results, feedUrl);
      const itunesId = appleIdOf(match);
      appleResolveCache[feedUrl] = { at: Date.now(), itunesId };
      pruneAppleResolveCache();
      if (itunesId) persistItunesId(feedUrl, itunesId, match);
      return itunesId;
    })().finally(() => appleInFlight.delete(key)));
  }
  return appleInFlight.get(key);
}

/**
 * Episodes + show metadata from Apple lookup. Throws when the show cannot
 * be resolved to an Apple id or Apple returns no episodes.
 */
async function appleEpisodes(showHint, { force = false } = {}) {
  const itunesId = await resolveItunesId(showHint);
  if (!itunesId) {
    throw new Error('Show not matched in the Apple Podcasts directory (no result with this exact feed URL).');
  }
  const cached = appleLookupCache[itunesId];
  // A manual refresh may bypass a stale-ish cache, but not hammer Apple
  // more than once per 5 minutes per show.
  const ttl = force ? 5 * 60 * 1000 : APPLE_LOOKUP_TTL;
  if (isCacheFresh(cached, Date.now(), ttl) && cached.episodes?.length) {
    return {
      track: cached.track,
      episodes: cached.episodes.map((ep) => ({ ...ep, feedUrl: showHint.feedUrl })),
      itunesId,
    };
  }
  const key = `lookup:${itunesId}`;
  if (!appleInFlight.has(key)) {
    appleInFlight.set(key, (async () => {
      const url = `https://itunes.apple.com/lookup?id=${itunesId}&entity=podcastEpisode&limit=100`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Apple Podcasts lookup returned HTTP ${res.status}.`);
      const data = await res.json();
      const { track, episodes } = mapAppleLookup(data.results, showHint);
      if (!episodes.length) throw new Error('Apple Podcasts returned no episodes for this show.');
      const entry = { at: Date.now(), track, episodes };
      appleLookupCache[itunesId] = entry;
      pruneAppleCache();
      return { track, episodes, itunesId };
    })().finally(() => appleInFlight.delete(key)));
  }
  return appleInFlight.get(key);
}

/**
 * Search shows: Podcast Robot (keyless) -> Podcast Index (own key, if
 * configured) -> Apple Podcasts directory. Returns { shows, source, note };
 * note is set only when a fallback served the results.
 */
async function searchShows(query, limit = 25) {
  try {
    const shows = await robot.search(query, limit);
    return { shows, source: 'Podcast Robot', note: '' };
  } catch (robotErr) {
    if (piConfigured()) {
      try {
        const shows = await piClient().searchByTerm(query, limit);
        return {
          shows,
          source: 'Podcast Index',
          note: 'Podcast Robot is unavailable right now, so search is using your Podcast Index key.',
        };
      } catch { /* fall through to Apple */ }
    }
    const shows = await itunesSearch(query, limit);
    return {
      shows,
      source: 'Apple Podcasts',
      note: robotErr.kind === 'origin'
        ? 'Podcast Robot does not accept browser requests from this site, so search is using the Apple Podcasts directory.'
        : 'Podcast Robot is unavailable right now, so search is using the Apple Podcasts directory.',
    };
  }
}

/**
 * Trending shows: Podcast Robot (keyless) -> Podcast Index (own key, if
 * configured). Throws only when both are unavailable.
 */
async function trendingShows(limit = 20) {
  try {
    return await robot.trending(limit);
  } catch (robotErr) {
    if (piConfigured()) return piClient().trending(limit);
    throw robotErr;
  }
}

// ------------------------------------------------------------------- RSS
function stripHtml(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function childText(el, names) {
  for (const name of names) {
    const nodes = el.getElementsByTagName(name);
    // Only direct-ish matches matter here; feeds are flat enough in practice,
    // but prefer a direct child when one exists.
    for (const node of nodes) {
      if (node.parentNode === el) return (node.textContent || '').trim();
    }
    if (nodes.length && name.includes(':')) return (nodes[0].textContent || '').trim();
  }
  return '';
}

function parseDuration(text) {
  if (!text) return null;
  const t = text.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const parts = t.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function parseRss(xmlText, feedUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Feed is not valid XML.');
  const channel = doc.querySelector('channel') || doc.documentElement;
  const imageEl = channel.getElementsByTagName('itunes:image')[0];
  const channelImage = imageEl?.getAttribute('href')
    || channel.querySelector(':scope > image > url')?.textContent?.trim() || '';
  let funding = null;
  const fundingEl = channel.getElementsByTagName('podcast:funding')[0];
  if (fundingEl?.getAttribute('url')) {
    funding = { url: fundingEl.getAttribute('url'), message: (fundingEl.textContent || '').trim() };
  }
  const show = {
    feedId: null,
    podcastGuid: childText(channel, ['podcast:guid']),
    title: childText(channel, ['title']) || feedUrl,
    author: childText(channel, ['itunes:author', 'managingEditor', 'author']),
    feedUrl,
    link: childText(channel, ['link']),
    description: stripHtml(childText(channel, ['description', 'itunes:summary'])),
    image: channelImage,
    language: childText(channel, ['language']),
    categories: [...channel.getElementsByTagName('itunes:category')].map((c) => c.getAttribute('text')).filter(Boolean),
    episodeCount: null,
    newestEpisode: '',
    itunesId: null,
    explicit: /^(yes|true|explicit)$/i.test(childText(channel, ['itunes:explicit'])),
    funding,
  };
  // Podcasting 2.0 live streams: <podcast:liveItem status="live"
  // start="..." end="..."> with title/enclosure/link children, a direct
  // child of <channel> (not an <item>, so it never enters the episode
  // list). Only a currently-live item is surfaced; scheduled/ended
  // items are parsed but not shown as live.
  const liveItems = [...channel.getElementsByTagName('podcast:liveItem')]
    .filter((el) => el.parentNode === channel)
    .map((el) => {
      const enclosure = el.getElementsByTagName('enclosure')[0];
      const start = el.getAttribute('start') || '';
      const end = el.getAttribute('end') || '';
      return {
        status: (el.getAttribute('status') || '').toLowerCase(),
        start,
        end,
        title: childText(el, ['title']) || 'Live show',
        guid: childText(el, ['guid']),
        description: stripHtml(childText(el, ['description'])),
        audioUrl: enclosure?.getAttribute('url') || '',
        audioType: enclosure?.getAttribute('type') || '',
        link: childText(el, ['link']),
        image: el.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || channelImage,
        feedUrl,
        published: start,
        durationSec: null,
        persons: [],
        live: true,
        source: 'rss-live',
      };
    })
    .filter((item) => item.audioUrl);
  const nowMs = Date.now();
  show.liveItem = liveItems.find((item) => item.status === 'live'
    && (!item.end || Number.isNaN(Date.parse(item.end)) || Date.parse(item.end) > nowMs)) || null;
  const episodes = [...channel.getElementsByTagName('item')].map((item) => {
    const enclosure = item.getElementsByTagName('enclosure')[0];
    const epImage = item.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || channelImage;
    const chaptersEl = item.getElementsByTagName('podcast:chapters')[0];
    const transcripts = [...item.getElementsByTagName('podcast:transcript')]
      .map((t) => ({ url: t.getAttribute('url'), type: t.getAttribute('type') || '', language: t.getAttribute('language') || '' }))
      .filter((t) => t.url);
    const soundbites = [...item.getElementsByTagName('podcast:soundbite')]
      .map((s) => ({ start: Number(s.getAttribute('startTime')), duration: Number(s.getAttribute('duration')), title: (s.textContent || '').trim() }))
      .filter((s) => Number.isFinite(s.start));
    const persons = [...item.getElementsByTagName('podcast:person')]
      .map((p) => ({ name: (p.textContent || '').trim(), role: p.getAttribute('role') || '', href: p.getAttribute('href') || '', img: p.getAttribute('img') || '' }))
      .filter((p) => p.name);
    const pub = childText(item, ['pubDate', 'dc:date']);
    return {
      episodeId: null,
      guid: childText(item, ['guid']),
      title: childText(item, ['title']) || 'Untitled episode',
      feedUrl,
      published: pub ? new Date(pub).toISOString() : '',
      durationSec: parseDuration(childText(item, ['itunes:duration'])),
      description: childText(item, ['description', 'itunes:summary']),
      notesHtml: childText(item, ['content:encoded']) || childText(item, ['description']),
      audioUrl: enclosure?.getAttribute('url') || '',
      audioType: enclosure?.getAttribute('type') || '',
      link: childText(item, ['link']),
      image: epImage,
      episodeNumber: Number(childText(item, ['itunes:episode'])) || null,
      persons,
      chaptersUrl: chaptersEl?.getAttribute('url') || '',
      transcripts,
      soundbites,
    };
  }).filter((ep) => ep.audioUrl || ep.title);
  if (episodes.length) {
    show.episodeCount = episodes.length;
    show.newestEpisode = episodes[0].published;
  }
  return { show, episodes };
}

/**
 * Fetch + parse a feed. Direct first, always: a readable public feed
 * never transits the user's proxy, and a private feed address reaches
 * that proxy only when the browser cannot read the feed directly
 * (CORS/network/timeout) and the user configured one in Advanced.
 * cache: 'no-store' — feed hosts like GitHub Pages send max-age=600,
 * and the HTTP cache must not serve a stale feed (hiding a
 * just-published episode) for up to 10 minutes. Each attempt has its
 * own timeout so a hanging host/proxy cannot delay fallbacks forever.
 * Returns parseRss output plus viaProxy for accurate source labels.
 */
async function fetchRss(feedUrl) {
  const { text, viaProxy } = await fetchFeedText(feedUrl, {
    proxyTemplate: settings.feedProxyUrl,
  });
  return { ...parseRss(text, feedUrl), viaProxy };
}

// When a configured proxy was tried and also failed (fetchFeedText
// kind 'proxy'), notices must say so — otherwise a directory fallback
// looks like the proxy was never attempted. Includes the worker's
// scrubbed error detail when present; plain language, no jargon.
function proxyTriedNote(rssError) {
  if (rssError?.kind !== 'proxy') return '';
  const detail = rssError.proxyError?.message || rssError.message || '';
  return ` Your feed proxy was tried but could not fetch it either${detail ? ` (${detail})` : ''}.`
    + " Check your worker's host allowlist and logs, and re-paste the current sample worker if it is older"
    + ' (Settings → Advanced has the proxy setup).';
}

const episodeCache = new Map(); // feedUrl -> {show, episodes, source, rssError}

// Fill empty metadata fields on `merged` from a directory show record
// (Robot / Podcast Index). Existing values always win.
function fillShowGaps(merged, record, feedUrl) {
  if (!record) return merged;
  for (const field of ['feedId', 'podcastGuid', 'funding', 'itunesId', 'image', 'author', 'description', 'link', 'categories', 'episodeCount']) {
    if ((!merged[field] || (Array.isArray(merged[field]) && !merged[field].length)) && record[field]) {
      merged[field] = record[field];
    }
  }
  if (!merged.title || merged.title === feedUrl) merged.title = record.title;
  return merged;
}


// Persist show metadata learned from RSS/directories back into the
// subscription record. OPML imports carry only title+feedUrl, so
// without this the Library has no artwork/author for imported shows
// (episode rows then fall back to the fox icon). Existing non-empty
// subscription fields win except image/author/description/link,
// which refresh from the feed. Private feeds reach here only via
// their own RSS (loadShow never sends them to directories).
function persistShowMetadata(merged, feedUrl, { deferSave = false } = {}) {
  const idx = subscriptions.findIndex((sub) => normalizeFeedUrl(sub.feedUrl) === normalizeFeedUrl(feedUrl));
  if (idx < 0 || !merged) return false;
  const sub = subscriptions[idx];
  const snap = snapshotShow(merged);
  const next = { ...sub };
  let changed = false;
  for (const field of ['feedId', 'podcastGuid', 'itunesId', 'funding']) {
    if (!next[field] && snap[field]) { next[field] = snap[field]; changed = true; }
  }
  for (const field of ['image', 'author', 'description', 'link']) {
    if (snap[field] && snap[field] !== next[field]) { next[field] = snap[field]; changed = true; }
  }
  if ((!next.title || next.title === feedUrl) && snap.title && snap.title !== feedUrl) {
    next.title = snap.title; changed = true;
  }
  if (changed) {
    next.feedUrl = sub.feedUrl; // keep the URL the user imported
    next.category = sub.category || '';
    subscriptions[idx] = next;
    if (!deferSave) saveSubs();
  }
  return changed;
}

// Artwork for an episode row: episode image, then the show object,
// then the subscription record for that feed (OPML-imported shows
// may have artwork only there after enrichment), then the fox icon.
function episodeArtwork(ep, show) {
  const feedUrl = show?.feedUrl || ep?.feedUrl || '';
  const sub = feedUrl
    ? subscriptions.find((s2) => normalizeFeedUrl(s2.feedUrl) === normalizeFeedUrl(feedUrl))
    : null;
  return pickArtwork(ep?.image, show?.image, sub?.image) || 'icon.svg';
}

const showHasGaps = (show) => !show.feedId || !show.funding || !show.itunesId || !show.image || !show.author;

// Feeds whose Robot metadata enrichment was already attempted this
// session, so a show that genuinely has no funding/feedId on record
// does not re-trigger a background call on every library check.
const robotEnrichAttempted = new Set();

/**
 * Episodes for a show, in fallback order:
 *   1. RSS, direct first (freshest — a just-published episode is in
 *      the feed before any directory crawls it — and richest: full
 *      notes, chapters, transcripts, persons). On a CORS/network
 *      failure only, fetchRss retries through the user's own proxy
 *      when one is configured in Advanced.
 *   2. Podcast Robot (keyless; covers CORS-blocked feeds. Skipped
 *      instantly once an Origin rejection is seen for this session)
 *   3. Podcast Index API episodes (only when the user configured a key)
 *   4. Apple Podcasts lookup (CORS-enabled; no RSS-only extras)
 * Private/member feeds (isPrivateFeedUrl) skip every directory
 * fallback: their URL is a credential and only ever goes to the
 * feed host itself, plus the user's own proxy when direct fetching
 * fails and they configured one.
 * Search/trending/live remain Robot-first; only episode lists are
 * RSS-first, because directories lag the feed (observed 2026-12-24:
 * Robot's latest episode was 4 days behind the feed).
 * Returns { show, episodes, source, rssError }. rssError is set whenever
 * the RSS feed itself could not be read, so the UI can explain why
 * notes/chapters/transcripts are missing even when a fallback served
 * the episode list. When a fallback serves the list, the episode page
 * still tries RSS directly for notes/extras (see loadEpisodeNotes).
 */
async function loadShow(showHint, { force = false } = {}) {
  const feedUrl = showHint.feedUrl;
  if (!force && episodeCache.has(feedUrl)) return episodeCache.get(feedUrl);
  // Private/member feed: the URL is a credential. Only the feed host
  // itself (and the user's own proxy, as a direct-fetch fallback) may
  // ever see it — no Robot/PI/Apple fallback, no directory enrichment.
  const privateFeed = isPrivateFeedUrl(feedUrl);
  const errors = [];

  // 1. RSS, direct first (own proxy only on CORS/network failure).
  let rssError = null;
  try {
    const { show, episodes, viaProxy } = await fetchRss(feedUrl);
    if (episodes.length) {
      const merged = { ...showHint, ...Object.fromEntries(Object.entries(show).filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length))) };
      if (showHint.funding && !merged.funding) merged.funding = showHint.funding;
      if (showHint.feedId) merged.feedId = showHint.feedId;
      if (showHint.itunesId) merged.itunesId = showHint.itunesId;
      persistShowMetadata(merged, feedUrl);
      const result = { show: merged, episodes, source: viaProxy ? 'RSS feed (via your proxy)' : 'RSS feed', rssError: null };
      episodeCache.set(feedUrl, result);
      // Fill directory-only gaps (feedId, funding, itunesId, ...) from
      // Robot in the background — never delay the episode list for
      // metadata. Updates the cached result in place when it lands.
      if (!privateFeed && showHasGaps(merged) && !robot.blocked && !robotEnrichAttempted.has(feedUrl)) {
        robotEnrichAttempted.add(feedUrl);
        robot.podcast(merged.feedId || merged.podcastGuid || feedUrl)
          .then((robotShow) => {
            if (!robotShow) return;
            fillShowGaps(merged, robotShow, feedUrl);
            registerShows([merged]);
            const idx = subscriptions.findIndex((sub) => normalizeFeedUrl(sub.feedUrl) === normalizeFeedUrl(feedUrl));
            if (idx >= 0) {
              subscriptions[idx] = { ...subscriptions[idx], ...snapshotShow(merged), category: subscriptions[idx].category || '' };
              saveSubs();
            }
            if (route.name === 'show' && route.feedUrl === feedUrl) render();
          })
          .catch(() => { /* enrichment is best-effort */ });
      }
      return result;
    }
    rssError = new Error('Feed contained no episodes.');
    errors.push(`RSS: ${rssError.message}`);
  } catch (e) {
    rssError = e;
    errors.push(`RSS: ${e.message}`);
  }

  if (privateFeed) {
    const proxyNote = proxyConfigured()
      ? 'Your feed proxy was tried after the direct fetch failed; check its URL template, secret, and host allowlist in Settings → Advanced. '
        + 'The private address went only to your proxy — it was not sent to Podcast Robot, Podcast Index, or Apple Podcasts.'
      : 'For your privacy, the private feed address was not sent to Podcast Robot, Podcast Index, or Apple Podcasts — '
        + 'whoever holds that address can read the paid feed. Options: add your own feed proxy in Settings → Advanced '
        + '(for example a free Cloudflare Worker you control), subscribe to the public version of this show instead, '
        + 'or keep this feed in an app that can fetch it server-side.';
    throw Object.assign(
      new Error(
        'This is a private (member) feed, and its host does not allow browsers to read it directly, '
        + `so episodes cannot load here. ${proxyNote} `
        + `(${rssError ? rssError.message : 'Feed contained no episodes.'})`,
        { cause: rssError || undefined },
      ),
      { kind: 'private-feed', rssError },
    );
  }
  // 2. Podcast Robot (keyless). Covers CORS-blocked feeds; its episode
  // descriptions are truncated, so the episode page still prefers RSS
  // notes/extras whenever the feed itself loads (see loadEpisodeNotes).
  if (!robot.blocked) {
    try {
      const feedRef = showHint.feedId || showHint.podcastGuid || feedUrl;
      const episodes = await robot.episodes(feedRef, showHint, 100);
      if (episodes.length) {
        const merged = { ...showHint };
        // Fill metadata gaps (funding, feedId, itunesId, image, author)
        // from the Robot show record; best-effort, never blocks episodes.
        if (showHasGaps(merged)) {
          try {
            fillShowGaps(merged, await robot.podcast(feedRef), feedUrl);
          } catch { /* enrichment is best-effort */ }
        }
        persistShowMetadata(merged, feedUrl);
        const result = { show: merged, episodes, source: 'Podcast Robot', rssError };
        episodeCache.set(feedUrl, result);
        return result;
      }
      errors.push('Podcast Robot: no episodes returned');
    } catch (e) {
      errors.push(`Podcast Robot: ${e.message}`);
    }
  }

  // 3. Podcast Index API, when the user configured a key.
  if (piConfigured()) {
    try {
      const client = piClient();
      const episodes = await client.episodesByFeedUrl(feedUrl, showHint, 100);
      if (episodes.length) {
        const merged = { ...showHint };
        // Enrich gaps (funding, feedId, itunesId, image, author, ...) from
        // the Podcast Index record; best-effort, never blocks episodes.
        if (!merged.feedId || !merged.funding || !merged.image || !merged.author) {
          try {
            const piShow = await client.podcastByFeedUrl(feedUrl);
            if (piShow) {
              for (const field of ['feedId', 'podcastGuid', 'funding', 'itunesId', 'image', 'author', 'description', 'link', 'categories', 'episodeCount']) {
                if ((!merged[field] || (Array.isArray(merged[field]) && !merged[field].length)) && piShow[field]) {
                  merged[field] = piShow[field];
                }
              }
              if (!merged.title || merged.title === feedUrl) merged.title = piShow.title;
            }
          } catch { /* enrichment is best-effort */ }
        }
        persistShowMetadata(merged, feedUrl);
        const result = { show: merged, episodes, source: 'Podcast Index', rssError };
        episodeCache.set(feedUrl, result);
        return result;
      }
      errors.push('Podcast Index: no episodes returned');
    } catch (e) {
      errors.push(`Podcast Index: ${e.message}`);
    }
  }

  // 4. Apple Podcasts lookup.
  try {
    const { track, episodes, itunesId } = await appleEpisodes(showHint, { force });
    const appleShow = track ? normalizeShow(track) : null;
    persistItunesId(feedUrl, itunesId, appleShow);
    const merged = { ...showHint, itunesId };
    if (appleShow) {
      for (const field of ['author', 'image', 'description', 'link', 'categories']) {
        if ((!merged[field] || (Array.isArray(merged[field]) && !merged[field].length)) && appleShow[field]) {
          merged[field] = appleShow[field];
        }
      }
      if (!merged.title || merged.title === feedUrl) merged.title = appleShow.title;
    }
    persistShowMetadata(merged, feedUrl);
    const result = { show: merged, episodes, source: 'Apple Podcasts', rssError };
    episodeCache.set(feedUrl, result);
    return result;
  } catch (appleErr) {
    errors.push(`Apple Podcasts: ${appleErr.message}`);
    throw Object.assign(
      new Error(`Episodes unavailable. ${errors.join(' ')}`, { cause: appleErr }),
      { kind: 'unavailable', rssError },
    );
  }
}

// -------------------------------------------------------------- downloads
const IDB_NAME = 'podcast-robot-player';
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('downloads')) db.createObjectStore('downloads', { keyPath: 'key' });
      // 'kv' mirrors subscriptions/latest for the service worker, which
      // cannot read localStorage. Used by Periodic Background Sync checks.
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbOp(mode, fn, store = 'downloads') {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  });
}
const downloadsAll = () => idbOp('readonly', (s) => s.getAll()).catch(() => []);
const downloadGet = (key) => idbOp('readonly', (s) => s.get(key)).catch(() => null);
const downloadPut = (rec) => idbOp('readwrite', (s) => s.put(rec));
const downloadDelete = (key) => idbOp('readwrite', (s) => s.delete(key));

let downloadedKeys = new Map(); // episodeKey -> size
async function refreshDownloadIndex() {
  const all = await downloadsAll();
  downloadedKeys = new Map(all.map((d) => [d.key, d.size]));
  return all;
}

const downloading = new Set();
async function downloadEpisode(ep, show) {
  if (ep.live) { toast('Live shows cannot be downloaded — they are only on now.'); return; }
  const key = episodeKey(ep);
  if (downloading.has(key) || downloadedKeys.has(key)) return;
  downloading.add(key);
  render();
  try {
    let res;
    try {
      res = await fetch(ep.audioUrl);
    } catch (e) {
      // CORS-blocked audio host: retry through the user's own feed
      // proxy when configured (direct first, same rule as feeds).
      // Only the audio URL transits their Worker, never a third party.
      if (!proxyConfigured()) {
        throw new Error('Download blocked: the audio host does not allow browsers to download this file. Streaming still works. (A feed proxy in Settings → Advanced can fetch it for you.)', { cause: e });
      }
      toast('Direct download blocked — retrying through your feed proxy…');
      try {
        res = await fetch(buildProxyUrl(settings.feedProxyUrl, ep.audioUrl), {
          credentials: 'omit', referrerPolicy: 'no-referrer',
        });
      } catch (proxyErr) {
        throw new Error('Download blocked directly and through your feed proxy. Streaming still works. If your Worker predates audio downloads, re-paste the current sample Worker and redeploy.', { cause: proxyErr });
      }
      if (!res.ok) {
        throw new Error(`Download through your feed proxy failed: HTTP ${res.status}. If your Worker predates audio downloads (20 MB cap), re-paste the current sample Worker and redeploy. Streaming still works.`);
      }
    }
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}.`);
    const blob = await res.blob();
    await downloadPut({
      key,
      ep: snapshotEpisode(ep),
      show: snapshotShow(show),
      blob,
      size: blob.size,
      type: blob.type || ep.audioType || 'audio/mpeg',
      downloadedAt: new Date().toISOString(),
    });
    downloadedKeys.set(key, blob.size);
    // Keep-only-latest: a completed download prunes older downloads
    // of the same show (never the currently loaded episode).
    const pruned = await pruneKeepLatestDownloads(show?.feedUrl || ep.feedUrl);
    // Downloading an already-played episode under after-finishing
    // schedules its deletion after the same grace period.
    if (played.has(key)) scheduleRetentionDelete(key).catch(() => {});
    refreshStorageStatus({ force: true }).catch(() => {});
    toast(pruned.length
      ? `Downloaded (${formatBytes(blob.size)}). Deleted ${pruned.length} older download${pruned.length === 1 ? '' : 's'} of this show (keep only latest).`
      : `Downloaded (${formatBytes(blob.size)}).`, pruned.length ? 6000 : 3600);
  } catch (e) {
    toast(e.message, 6000);
  } finally {
    downloading.delete(key);
    render();
  }
}

function snapshotShow(show) {
  if (!show) return null;
  const { feedId, podcastGuid, title, author, feedUrl, link, description, image, itunesId, funding } = show;
  return { feedId, podcastGuid, title, author, feedUrl, link, description, image: upgradeArtworkUrl(image), itunesId, funding };
}
function snapshotEpisode(ep) {
  const { notesHtml, ...rest } = ep;
  return rest;
}

// --------------------------------------------------- download retention
// Global policy in Settings -> Your Data, per-show override in Show
// Settings. 'after-finishing' deletes an episode's download a short
// grace period after it is marked played (finished, dismissed, or
// manual), so Undo / mark-unplayed can cancel it; the currently
// loaded episode is never deleted — deletion defers until another
// episode loads. 'keep-latest' keeps one download per show (newest
// by published date), pruned when a download completes and
// immediately when the user selects it. 'keep-all' per show exempts
// that show from both. Decision logic lives in util.js.
const RETENTION_GRACE_MS = 10 * 1000;
const pendingRetentionDeletes = new Map(); // episodeKey -> {timer, feedUrl, title}
const deferredRetentionDeletes = new Map(); // episodeKey -> {feedUrl, title}

function showRetentionForFeed(feedUrl) {
  if (!feedUrl) return 'global';
  return normalizeShowDownloadRetention(showDownloadRetention[normalizeFeedUrl(feedUrl)]);
}

function effectiveRetentionForFeed(feedUrl) {
  return effectiveDownloadRetention(settings.downloadRetention, showRetentionForFeed(feedUrl));
}

function retentionLabel(value) {
  return {
    off: 'Off',
    'keep-all': 'Keep all',
    'after-finishing': 'Delete after finishing',
    'keep-latest': 'Keep only latest',
  }[value] || 'Off';
}

/** Delete downloads by key, protecting the loaded episode. Returns deleted keys. */
async function deleteDownloadsByKey(keys) {
  const currentKey = current ? episodeKey(current.ep) : '';
  const deleted = [];
  for (const key of keys) {
    if (!key || key === currentKey || !downloadedKeys.has(key)) continue;
    cancelRetentionDelete(key);
    await downloadDelete(key).catch(() => {});
    downloadedKeys.delete(key);
    deleted.push(key);
  }
  if (deleted.length) {
    downloadsList = await refreshDownloadIndex();
    refreshStorageStatus({ force: true }).catch(() => {});
    updatePlayerUi();
    render();
  }
  return deleted;
}

/**
 * Keep-only-latest prune. With a feedUrl, only that show is
 * considered (download completed / per-show setting chosen); without
 * one, every show whose effective policy is keep-latest (global
 * setting chosen). Shows set to keep-all / after-finishing are exempt
 * via the effective-policy check in selectKeepLatestPrune.
 */
async function pruneKeepLatestDownloads(feedUrl = '') {
  const all = await downloadsAll();
  const wantedFeed = feedUrl ? normalizeFeedUrl(feedUrl) : '';
  const entries = all
    .map((d) => ({
      key: d.key,
      feedKey: normalizeFeedUrl(d.show?.feedUrl || d.ep?.feedUrl || ''),
      published: d.ep?.published,
      downloadedAt: d.downloadedAt,
    }))
    .filter((entry) => entry.feedKey && (!wantedFeed || entry.feedKey === wantedFeed));
  const doomed = selectKeepLatestPrune(entries, {
    currentKey: current ? episodeKey(current.ep) : '',
    retentionForFeed: (feedKey) => effectiveRetentionForFeed(feedKey),
  });
  return deleteDownloadsByKey(doomed);
}

function cancelRetentionDelete(key) {
  const pending = pendingRetentionDeletes.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingRetentionDeletes.delete(key);
  }
  deferredRetentionDeletes.delete(key);
}

function cancelAllRetentionDeletes() {
  for (const pending of pendingRetentionDeletes.values()) clearTimeout(pending.timer);
  pendingRetentionDeletes.clear();
  deferredRetentionDeletes.clear();
}

async function runRetentionDelete(key, { feedUrl = '', title = '' } = {}) {
  pendingRetentionDeletes.delete(key);
  // Recheck everything at fire time: policy may have changed, the
  // episode may have been marked unplayed, or it may be loaded now.
  if (!played.has(key) || !downloadedKeys.has(key)) return;
  const decision = afterFinishingDecision({
    globalValue: settings.downloadRetention,
    showValue: showRetentionForFeed(feedUrl),
    key,
    currentKey: current ? episodeKey(current.ep) : '',
  });
  if (decision === 'keep') return;
  if (decision === 'defer') {
    deferredRetentionDeletes.set(key, { feedUrl, title });
    return;
  }
  const deleted = await deleteDownloadsByKey([key]);
  if (deleted.length) {
    toast(title ? `Deleted download: ${title}.` : 'Deleted download of finished episode.', 5000);
  }
}

/** Called when an episode is marked played; schedules after-finishing deletion. */
async function scheduleRetentionDelete(key) {
  if (!key || !downloadedKeys.has(key) || pendingRetentionDeletes.has(key)) return;
  const rec = await downloadGet(key);
  if (!rec || !played.has(key)) return;
  const feedUrl = rec.show?.feedUrl || rec.ep?.feedUrl || '';
  const decision = afterFinishingDecision({
    globalValue: settings.downloadRetention,
    showValue: showRetentionForFeed(feedUrl),
    key,
    currentKey: '', // grace runs first; loaded-episode check happens at fire time
  });
  if (decision !== 'delete') return;
  const title = rec.ep?.title || '';
  const timer = setTimeout(() => {
    runRetentionDelete(key, { feedUrl, title }).catch(() => {});
  }, RETENTION_GRACE_MS);
  pendingRetentionDeletes.set(key, { timer, feedUrl, title });
}

/** A different episode just loaded: run deletions deferred while loaded. */
function processDeferredRetentionDeletes() {
  const currentKey = current ? episodeKey(current.ep) : '';
  for (const [key, info] of [...deferredRetentionDeletes]) {
    if (key === currentKey) continue;
    deferredRetentionDeletes.delete(key);
    runRetentionDelete(key, info).catch(() => {});
  }
}

/**
 * Apply a global retention choice. Selecting keep-only-latest prunes
 * existing downloads immediately (explicit user action) and reports
 * the count; after-finishing applies to episodes marked played from
 * now on, never retroactively.
 */
async function setGlobalDownloadRetention(value) {
  settings.downloadRetention = normalizeDownloadRetention(value);
  saveSettings();
  syncTrimUi(); // refresh "Use global (...)" labels
  if (settings.downloadRetention === 'keep-latest') {
    const pruned = await pruneKeepLatestDownloads();
    toast(pruned.length
      ? `Keep only latest per show: deleted ${pruned.length} older download${pruned.length === 1 ? '' : 's'}. Shows set to Keep all were not touched.`
      : 'Keep only latest per show: no older downloads to delete.', 6000);
  } else if (settings.downloadRetention === 'after-finishing') {
    toast('Downloads will be deleted after episodes are marked played.', 5000);
  } else {
    toast('Automatic download deletion is off.');
  }
  render();
}

/** Apply a per-show retention override; keep-only-latest prunes that show now. */
async function setShowDownloadRetention(feedUrl, value) {
  if (!feedUrl) return;
  const key = normalizeFeedUrl(feedUrl);
  const normalized = normalizeShowDownloadRetention(value);
  if (normalized === 'global') delete showDownloadRetention[key];
  else showDownloadRetention[key] = normalized;
  saveShowDownloadRetention();
  syncTrimUi();
  if (normalized === 'keep-latest') {
    const pruned = await pruneKeepLatestDownloads(feedUrl);
    toast(pruned.length
      ? `Keep only latest for this show: deleted ${pruned.length} older download${pruned.length === 1 ? '' : 's'}.`
      : 'Keep only latest for this show: no older downloads to delete.', 6000);
  } else {
    toast(normalized === 'global'
      ? `Downloads for this show follow the global setting (${retentionLabel(settings.downloadRetention)}).`
      : `Downloads for this show: ${retentionLabel(normalized)}.`, 5000);
  }
  render();
}

// ----------------------------------------------------------------- player
let current = null; // {ep, show}
let pausedAt = null; // ms epoch when playback last paused (resume decision)
let resumeBusy = false; // a resume/recovery attempt is in flight
let lastResumeDiagnostic = LS.get('lastResumeDiagnostic', null);
let lastMediaSessionPlayAt = LS.get('lastMediaSessionPlayAt', null);
let lastStreamDiagnostic = LS.get('lastStreamDiagnostic', null);
let audioSessionLog = normalizeAudioSessionLog(LS.get('audioSessionLog', []));
// Execution-gap monitor (Astra round 2): a 1s timer that records
// gaps >3s, with a short per-document instance id. If iOS suspends
// or evicts the web app after the ~10s audible-activity grace, gaps
// (and a changed instance id on return) are supporting evidence —
// background timer throttling can also cause gaps, so not proof.
const documentInstance = (() => {
  try { return crypto.randomUUID().slice(0, 8); } catch { return Math.random().toString(36).slice(2, 10); }
})();
let executionGapLog = normalizeExecutionGapLog(LS.get('executionGapLog', []));
let lastExecutionTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const elapsedMs = now - lastExecutionTick;
  lastExecutionTick = now;
  if (elapsedMs <= EXECUTION_GAP_THRESHOLD_MS) return;
  executionGapLog = normalizeExecutionGapLog([...executionGapLog, {
    at: new Date(now).toISOString(),
    event: 'execution-gap',
    elapsedMs,
    documentInstance,
    visibility: document.visibilityState,
    audioSessionState: 'audioSession' in navigator ? navigator.audioSession.state : 'unsupported',
    mediaSessionState: 'mediaSession' in navigator ? navigator.mediaSession.playbackState : 'unsupported',
    paused: audio.paused,
    readyState: audio.readyState,
    networkState: audio.networkState,
  }]);
  LS.set('executionGapLog', executionGapLog);
}, 1000);

// Audio Session API (Safari 17+): classify as 'playback' — this is a
// dedicated podcast/radio player. Experiment per Astra review
// 2026-12-29 / WebKit bug 323022: explicit 'playback' may improve
// interruption/background recovery. It does not guarantee Now
// Playing retention: WebKit releases its audible-activity process
// assertion ~10s after audio stops (audibleActivityClearDelay).
function configureAudioSession() {
  if (!('audioSession' in navigator)) return;
  try { navigator.audioSession.type = 'playback'; } catch { /* unsupported value */ }
}
configureAudioSession();

function recordAudioSessionTransition(event) {
  const session = 'audioSession' in navigator ? navigator.audioSession : null;
  audioSessionLog = normalizeAudioSessionLog([...audioSessionLog, {
    at: new Date().toISOString(),
    event,
    audioSessionType: session?.type || 'unsupported',
    audioSessionState: session?.state || 'unsupported',
    mediaSessionState: 'mediaSession' in navigator ? navigator.mediaSession.playbackState : 'unsupported',
    visibility: document.visibilityState,
    paused: audio.paused,
    readyState: audio.readyState,
    networkState: audio.networkState,
    position: Number.isFinite(audio.currentTime) ? Math.round(audio.currentTime) : 0,
  }]);
  LS.set('audioSessionLog', audioSessionLog);
}
if ('audioSession' in navigator) {
  try {
    navigator.audioSession.addEventListener('statechange',
      () => recordAudioSessionTransition('audio-session-change'));
  } catch { /* older engines */ }
}
let currentObjectUrl = null;
let sleepTimerId = null;
let sleepAtEpisodeEnd = false;
let lastProgressSave = 0;
// Manual volume slider (player sheet, hidden on iOS). Kept separate so
// it multiplies with the per-show trim instead of overwriting it.
let userVolume = 1;
// Chapters for the playing episode, loaded in the background from the
// feed-provided chaptersUrl (or reused from the episode page). When a
// non-empty list is present, the ⏮/⏭ transport buttons navigate
// chapters; otherwise they keep restart-episode / next-in-queue.
const chapterCache = new Map(); // episodeKey -> normalized chapters (may be [])
const chapterLoads = new Map(); // episodeKey -> in-flight Promise
let currentChaptersKey = '';
let currentChapters = [];

function cacheChapters(ep, chapters) {
  const key = episodeKey(ep);
  const normalized = normalizeChapters(chapters);
  if (key) chapterCache.set(key, normalized);
  if (current && key && episodeKey(current.ep) === key && !current.ep.live) {
    currentChaptersKey = key;
    currentChapters = normalized;
    updatePlayerUi();
  }
  return normalized;
}

function chaptersForCurrent() {
  if (!current || current.ep.live) return [];
  return currentChaptersKey === episodeKey(current.ep) ? currentChapters : [];
}

/**
 * Load chapters for an episode without blocking playback. The
 * chaptersUrl comes from the episode's own RSS item (for a private
 * feed, that item arrived via the user's proxy); the chapters file
 * itself is fetched directly — the private feed URL is never sent
 * anywhere. Any failure is silent and leaves the fallback
 * restart/queue behavior in place.
 */
function loadChaptersForEpisode(ep) {
  if (!ep || ep.live) return Promise.resolve([]);
  const key = episodeKey(ep);
  if (!key) return Promise.resolve([]);
  // Reuse chapters the episode page already loaded for this episode.
  if (episodeState?.ep && episodeKey(episodeState.ep) === key && episodeState.chapters?.length) {
    return Promise.resolve(cacheChapters(ep, episodeState.chapters));
  }
  if (chapterCache.has(key)) {
    const cached = chapterCache.get(key);
    if (current && episodeKey(current.ep) === key && !current.ep.live) {
      currentChaptersKey = key;
      currentChapters = cached;
      updatePlayerUi();
    }
    return Promise.resolve(cached);
  }
  if (chapterLoads.has(key)) return chapterLoads.get(key);
  if (current && episodeKey(current.ep) === key) {
    currentChaptersKey = key;
    currentChapters = [];
  }
  if (!ep.chaptersUrl) {
    chapterCache.set(key, []);
    return Promise.resolve([]);
  }
  const load = (async () => {
    try {
      const url = new URL(ep.chaptersUrl, ep.feedUrl || window.location.href);
      if (!/^https?:$/.test(url.protocol)) throw new Error('unsupported chapters URL');
      const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error(`chapters HTTP ${response.status}`);
      const json = await response.json();
      return cacheChapters(ep, json?.chapters);
    } catch {
      return cacheChapters(ep, []);
    } finally {
      chapterLoads.delete(key);
    }
  })();
  chapterLoads.set(key, load);
  return load;
}

function seekToChapter(chapter) {
  if (!current || current.ep.live || !chapter) return;
  audio.currentTime = chapter.start;
  toast(chapter.title || 'Start of episode');
  updatePlayerUi();
}

/** ⏮ button: previous chapter when chapters exist, else restart. */
function playPrevious() {
  if (!current || current.ep.live) return;
  const target = previousChapterTarget(chaptersForCurrent(), audio.currentTime || 0);
  if (target) {
    seekToChapter(target);
  } else {
    audio.currentTime = 0;
    updatePlayerUi();
  }
}

/**
 * ⏭ button: next chapter when chapters exist; in the last chapter it
 * advances the queue when something is queued, else says so. Without
 * chapters it is next-in-queue, as before.
 */
async function playNext() {
  if (!current || current.ep.live) return;
  const chapters = chaptersForCurrent();
  if (!chapters.length) {
    await playNextInQueue();
    return;
  }
  const target = nextChapterTarget(chapters, audio.currentTime || 0);
  if (target) {
    seekToChapter(target);
  } else if (queue.length) {
    await playNextInQueue();
  } else {
    toast('Last chapter');
  }
}

/**
 * Sync a native range input's filled-track position for WebKit/Blink,
 * which have no ::-moz-range-progress equivalent. The value itself and
 * keyboard/pointer behavior remain entirely native.
 */
function syncSliderProgress(slider) {
  if (!slider) return;
  const min = Number(slider.min || 0);
  const max = Number(slider.max || 100);
  const value = Number(slider.value || 0);
  const pct = max > min ? clamp(((value - min) / (max - min)) * 100, 0, 100) : 0;
  slider.style.setProperty('--slider-progress', `${pct}%`);
  slider.style.setProperty('--control-value', String(value));
  slider.style.setProperty('--attr-min', String(min));
  slider.style.setProperty('--attr-max', String(max));
}

function syncVolumeUi() {
  const slider = $('#volume');
  if (!slider) return;
  const pct = Math.round(clamp(Number(slider.value) || 0, 0, 1) * 100);
  syncSliderProgress(slider);
  slider.setAttribute('aria-valuetext', `${pct} percent`);
  const output = $('#volumeValue');
  if (output) output.textContent = `${pct}%`;
}

// ------------------------------------------------------- per-show volume
// Trim is keyed by normalized feed URL. Live items from Podcast Robot
// carry no feed URL, so fall back to a subscription with the same
// feedId when the show itself cannot be identified by URL.
function trimFeedUrlFor(show, ep) {
  const feedUrl = show?.feedUrl || ep?.feedUrl || '';
  if (feedUrl) return feedUrl;
  const feedId = show?.feedId ?? ep?.feedId;
  if (feedId != null) {
    const sub = subscriptions.find((s) => String(s.feedId) === String(feedId));
    if (sub) return sub.feedUrl;
  }
  return '';
}

function trimDbForFeed(feedUrl) {
  if (!feedUrl) return 0;
  return clampTrimDb(volumeTrims[normalizeFeedUrl(feedUrl)] ?? 0);
}

function setTrimDbForFeed(feedUrl, trimDb) {
  if (!feedUrl) return;
  const key = normalizeFeedUrl(feedUrl);
  const db = Math.round(clampTrimDb(trimDb));
  if (db === 0) delete volumeTrims[key];
  else volumeTrims[key] = db;
  saveVolumeTrims();
  // Applies immediately when the trimmed show is the one playing
  // (including paused: the element volume is set now, heard on resume).
  if (current && normalizeFeedUrl(trimFeedUrlFor(current.show, current.ep)) === key) {
    applyVolume();
  }
  syncTrimUi();
}

/**
 * Set the element volume from the manual slider × the current show's
 * trim. Trim reserves 6 dB of headroom (see trimToVolume in util.js):
 * 0 dB trim ≈ 0.50 element volume, +6 dB = full volume. No WebAudio
 * gain stage — that would silence non-CORS audio. Note iOS Safari
 * ignores scripted volume on iPhone, so trim has no effect there.
 */
function applyVolume() {
  const trimDb = current ? trimDbForFeed(trimFeedUrlFor(current.show, current.ep)) : 0;
  audio.volume = clamp(userVolume * trimToVolume(trimDb), 0, 1);
}

/** Keep every trim slider/label on screen in step with stored values. */
function syncTrimUi() {
  document.querySelectorAll('[data-trim-slider]').forEach((slider) => {
    const db = trimDbForFeed(slider.dataset.feed);
    if (Number(slider.value) !== db) slider.value = String(db);
    syncSliderProgress(slider);
    slider.setAttribute('aria-valuetext', formatTrimDb(db));
    const label = slider.closest('.trimrow')?.querySelector('[data-trim-value]');
    if (label) label.textContent = formatTrimDb(db);
    const reset = slider.closest('.trimrow')?.querySelector('[data-action="reset-trim"]');
    if (reset) reset.disabled = db === 0;
  });
  const sheetSlider = $('#sheetTrim');
  if (sheetSlider && current) {
    const feedUrl = trimFeedUrlFor(current.show, current.ep);
    const db = trimDbForFeed(feedUrl);
    sheetSlider.disabled = !feedUrl;
    if (Number(sheetSlider.value) !== db) sheetSlider.value = String(db);
    syncSliderProgress(sheetSlider);
    sheetSlider.setAttribute('aria-valuetext', feedUrl ? formatTrimDb(db) : 'Unavailable');
    $('#sheetTrimValue').textContent = feedUrl ? formatTrimDb(db) : '—';
    $('#sheetTrimReset').disabled = !feedUrl || db === 0;
  }
  // Download-retention selects (show page + player sheet) follow the
  // stored per-show override; "Use global" names the global policy.
  document.querySelectorAll('[data-retention-select]').forEach((select) => {
    const value = showRetentionForFeed(select.dataset.feed);
    if (select.value !== value) select.value = value;
    const globalOption = select.querySelector('option[value="global"]');
    if (globalOption) {
      globalOption.textContent = `Use global (${retentionLabel(settings.downloadRetention)})`;
    }
  });
  const sheetRetention = $('#sheetRetention');
  if (sheetRetention && current) {
    const feedUrl = trimFeedUrlFor(current.show, current.ep);
    sheetRetention.disabled = !feedUrl;
    sheetRetention.value = feedUrl ? showRetentionForFeed(feedUrl) : 'global';
    const globalOption = sheetRetention.querySelector('option[value="global"]');
    if (globalOption) {
      globalOption.textContent = `Use global (${retentionLabel(settings.downloadRetention)})`;
    }
  }
}

function retentionOptionsHtml(selected) {
  const options = [
    ['global', `Use global (${retentionLabel(settings.downloadRetention)})`],
    ['keep-all', 'Keep all'],
    ['after-finishing', 'Delete after finishing'],
    ['keep-latest', 'Keep only latest'],
  ];
  return options.map(([value, label]) =>
    `<option value="${value}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

// Show-page trim lives in a collapsed disclosure at the bottom of the
// episode list: useful, but not the first thing on a show's homepage.
// The summary is intentionally just "Show Settings"; the trim
// value appears only inside the expanded disclosure.
function trimDisclosureHtml(feedUrl) {
  const db = trimDbForFeed(feedUrl);
  return `<details class="trim-disclosure" data-disclosure-key="show-settings">
      <summary>Show Settings</summary>
      <div class="trimrow">
        <label for="showTrim">Volume for this show</label>
        <input id="showTrim" class="fader-slider trim-slider" type="range" min="${TRIM_MIN_DB}" max="${TRIM_MAX_DB}" step="1"
          value="${db}" data-trim-slider data-feed="${esc(feedUrl)}"
          aria-label="Volume trim for this show, in decibels" aria-valuetext="${esc(formatTrimDb(db))}"
          style="--slider-progress: ${((db - TRIM_MIN_DB) / (TRIM_MAX_DB - TRIM_MIN_DB)) * 100}%">
        <span class="trimvalue" data-trim-value>${esc(formatTrimDb(db))}</span>
        <button class="btn small" data-action="reset-trim" data-feed="${esc(feedUrl)}"
          ${db === 0 ? 'disabled' : ''}>Reset</button>
        <p class="hint">Per-show volume trim, −6 to +6 dB. To make room for
          boost, overall level is lowered a little: 0 dB plays below full
          volume and +6 dB reaches it. Turn the device volume up to compensate.</p>
      </div>
      <div class="field retention-field">
        <label for="showRetention">Downloads for this show</label>
        <select id="showRetention" data-retention-select data-feed="${esc(feedUrl)}">
          ${retentionOptionsHtml(showRetentionForFeed(feedUrl))}
        </select>
        <p class="hint">Overrides the global Delete downloads setting
          (Settings → Your Data) for this show only. Keep all exempts
          this show from automatic deletion.</p>
      </div>
    </details>`;
}

// Live streams: audio/mpeg plays directly. HLS (application/x-mpegURL,
// .m3u8) plays natively in Safari/iOS; Chromium/Firefox need hls.js,
// vendored pinned at vendor/hls.min.js (v1.7.5, Apache-2.0, license in
// vendor/hls.js-LICENSE.txt) and lazy-loaded only when an HLS stream is
// actually played, so the ~625 KB library costs nothing otherwise. It
// is deliberately not in the service-worker precache; the worker's
// runtime cache keeps a copy after first use.
let hlsInstance = null;
let hlsScriptPromise = null;
function destroyHls() {
  if (hlsInstance) {
    try { hlsInstance.destroy(); } catch { /* already gone */ }
    hlsInstance = null;
  }
}

// MSE live-radio session (mse-live.js), modeled on SomaFM's own
// player: fetch with no Referer + MediaSource. It is the fallback
// when a native attempt fails (see playLiveWithFallbacks); native
// goes first now that the document-level no-referrer meta keeps
// the github.io Referer — which SomaFM hotlink-blocks with a 403 —
// off media requests. (HTMLMediaElement has no referrerPolicy
// property or attribute; the meta tag is what controls it.) One
// session at a time on the shared element; destroyMse() runs
// wherever the source changes (episode play, native attempt,
// pause, erase).
let msePlayer = null;
let mseReconnects = 0; // rapid-interruption guard, reset on long play
function destroyMse() {
  if (msePlayer) {
    try { msePlayer.stop(); } catch { /* already stopped */ }
    msePlayer = null;
  }
}
function loadHlsScript() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/hls.min.js';
      script.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('HLS library did not load.')));
      script.onerror = () => { hlsScriptPromise = null; reject(new Error('HLS library could not be loaded.')); };
      document.head.appendChild(script);
    });
  }
  return hlsScriptPromise;
}
const nativeHls = () => Boolean(
  audio.canPlayType('application/vnd.apple.mpegurl')
  || audio.canPlayType('application/x-mpegURL'),
);

/**
 * Point the audio element at a stream/episode URL, attaching hls.js
 * when needed. Throws with a user-readable message when this browser
 * cannot play the stream at all.
 */
async function attachAudioSource(ep) {
  destroyHls();
  destroyMse();
  if (!isHlsStream(ep.audioUrl, ep.audioType) || nativeHls()) {
    audio.src = ep.audioUrl;
    return;
  }
  const Hls = await loadHlsScript().catch(() => null);
  if (!Hls || !Hls.isSupported()) {
    throw new Error('This live stream uses HLS, which this browser cannot play.');
  }
  audio.removeAttribute('src');
  hlsInstance = new Hls({ enableWorker: true });
  hlsInstance.on(Hls.Events.ERROR, (event, data) => {
    if (!data?.fatal) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      // Transient network trouble is common on live streams; retry the
      // manifest/segments before giving up.
      try { hlsInstance?.startLoad(); return; } catch { /* fall through */ }
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      try { hlsInstance?.recoverMediaError(); return; } catch { /* fall through */ }
    }
    toast('Live stream interrupted. It may have ended, or the connection dropped.', 5000);
    updatePlayerUi();
  });
  hlsInstance.loadSource(ep.audioUrl);
  hlsInstance.attachMedia(audio);
  // Wait briefly for the manifest so audio.play() has something to
  // play; on timeout/error, fall through and let play() surface it.
  const instance = hlsInstance;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 10000);
    instance.once(Hls.Events.MANIFEST_PARSED, () => { clearTimeout(timer); resolve(); });
    instance.once(Hls.Events.ERROR, (event, data) => {
      if (data?.fatal) { clearTimeout(timer); resolve(); }
    });
  });
}

function isSubscribed(feedUrl) {
  const key = normalizeFeedUrl(feedUrl);
  return subscriptions.some((s) => normalizeFeedUrl(s.feedUrl) === key);
}

async function playEpisode(ep, show, { startAt = null } = {}) {
  if (!ep?.audioUrl && !downloadedKeys.has(episodeKey(ep))) {
    toast('This episode has no audio URL.');
    return;
  }
  const key = episodeKey(ep);
  if (current && episodeKey(current.ep) === key) {
    if (startAt !== null) { audio.currentTime = startAt; }
    // Pick up chapters if this copy of the episode carries a
    // chaptersUrl the playing snapshot lacked (e.g. RSS vs directory).
    if (!current.ep.chaptersUrl && ep.chaptersUrl) current.ep.chaptersUrl = ep.chaptersUrl;
    loadChaptersForEpisode(current.ep);
    // Same recovery path as mini-player/lock screen: a dead stream
    // or revoked blob URL after backgrounding reloads once.
    await resumePlayback();
    updatePlayerUi();
    return;
  }
  saveCurrentProgress();
  if (!ep.live) audio.preload = 'auto';
  current = { ep: snapshotEpisode(ep), show: snapshotShow(show) };
  // The previously loaded episode is unloaded now, so any
  // after-finishing deletion deferred while it was loaded can run.
  processDeferredRetentionDeletes();
  currentChaptersKey = key;
  currentChapters = chapterCache.get(key) || [];
  loadChaptersForEpisode(current.ep);
  if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
  destroyHls();
  destroyMse();
  if (ep.live) {
    // Podcast live items share the radio path: native first per
    // host, MSE fallback, host rollover, diagnostics, toast.
    if (progress[key]) { delete progress[key]; saveProgress(); }
    setMediaSession();
    const ok = await playLiveWithFallbacks(current.ep);
    const outcome = lastLiveOutcome?.key === key ? lastLiveOutcome.result : '';
    if (!ok && outcome !== 'paused' && outcome !== 'superseded') {
      toast('Live stream could not start. It may have ended, or the stream host is unreachable.', 6000);
    }
    setMediaSession();
    persistNowPlaying();
    updatePlayerUi();
    render();
    return;
  }
  const downloaded = await downloadGet(key);
  try {
    if (downloaded?.blob) {
      currentObjectUrl = URL.createObjectURL(downloaded.blob);
      audio.src = currentObjectUrl;
    } else {
      await attachAudioSource(ep);
    }
  } catch (e) {
    toast(e.message || 'This stream cannot be played in this browser.', 5000);
    updatePlayerUi();
    render();
    return;
  }
  // Live streams have no position to resume or save; clear any stale
  // progress entry so Continue listening never shows a bogus position.
  if (ep.live && progress[key]) { delete progress[key]; saveProgress(); }
  audio.playbackRate = ep.live ? 1 : (settings.speed || 1);
  applyVolume(); // per-show trim for the new show (stream, download, or live)
  const resumeAt = ep.live ? 0 : (startAt ?? progress[key]?.pos ?? 0);
  const onMeta = () => {
    audio.removeEventListener('loadedmetadata', onMeta);
    if (resumeAt > 5 && (!audio.duration || resumeAt < audio.duration - 10)) {
      audio.currentTime = resumeAt;
    }
    updatePlayerUi();
  };
  audio.addEventListener('loadedmetadata', onMeta);
  // Assert the session before play() so lock screen/car controls
  // exist even if this play attempt fails.
  setMediaSession();
  try {
    await audio.play();
  } catch (e) {
    toast(ep.live
      ? 'Live stream could not start. It may have ended, or the stream host is unreachable.'
      : `Playback failed: ${e.message || 'the audio host may be unreachable.'}`, 5000);
  }
  setMediaSession();
  persistNowPlaying();
  updatePlayerUi();
  render();
}

function saveCurrentProgress() {
  persistNowPlaying();
  if (!current || current.ep.live || !Number.isFinite(audio.currentTime)) return;
  const key = episodeKey(current.ep);
  if (audio.currentTime > 3) {
    progress[key] = {
      pos: audio.currentTime,
      dur: Number.isFinite(audio.duration) ? audio.duration : (current.ep.durationSec || null),
      updatedAt: new Date().toISOString(),
      ep: current.ep,
      show: current.show,
    };
    saveProgress();
  }
}

async function togglePlay() {
  if (!current) return;
  // Connecting to a live stream: a second tap waits for the
  // in-flight attempt instead of starting a competing resume
  // (whose load() would abort the first attempt's play()).
  if (current.ep.live && liveAttemptInFlight?.key === episodeKey(current.ep)) {
    // Connecting: audio.paused is already false, so falling through
    // to the pause branch would kill the attempt the user just
    // started (e.g. tapping the sheet play button while spinning).
    await liveAttemptInFlight.promise;
    updatePlayerUi();
    syncPlaybackIndicators();
    return;
  }
  if (audio.paused || audio.ended) {
    await resumePlayback();
  } else {
    audio.pause();
  }
  updatePlayerUi();
  syncPlaybackIndicators();
}

function seekBy(delta) {
  if (!current || current.ep.live) return;
  audio.currentTime = clamp(audio.currentTime + delta, 0, audio.duration || Infinity);
  updatePlayerUi();
}

function markPlayed(key, value = true) {
  if (value) {
    played.add(key);
    delete progress[key];
  } else {
    played.delete(key);
    // Marking unplayed within the grace period cancels the
    // after-finishing download deletion.
    cancelRetentionDelete(key);
  }
  savePlayed();
  saveProgress();
  if (value) scheduleRetentionDelete(key).catch(() => {});
}

/**
 * Dismiss an episode from Continue listening and/or Latest
 * episodes. Dismissal also marks it played, so a partially heard /
 * skipped episode leaves both lists; the episode remains on its
 * show page with a played badge. Undo restores the exact prior
 * dismissed/played/progress state. Dismissal is per episode key:
 * the next episode from the same feed appears in Latest normally.
 * `context` names the list the user dismissed from, for the
 * announcement and focus fallback.
 */
function dismissEpisode(key, title = '', context = 'Latest episodes') {
  if (!key) return;
  const wasDismissedAt = dismissedLatest[key] || null;
  const wasPlayed = played.has(key);
  const previousProgress = progress[key] ? { ...progress[key] } : null;
  // Focus management: if focus is inside a row being removed, move
  // it to the next dismiss button in the same list (or previous, or
  // the other list, or the section heading) after the re-render
  // instead of dropping it to <body>. The same episode can appear
  // in both Continue and Latest; both rows vanish, so candidates
  // exclude the dismissed key.
  let focusTarget = null; // { key, context }
  let focusHeading = null;
  const rows = [...document.querySelectorAll('.swipe-row[data-dismiss-key]')];
  const row = rows.find((r) => r.dataset.dismissKey === key
    && r.dataset.dismissContext === context)
    || rows.find((r) => r.dataset.dismissKey === key);
  if (row?.contains(document.activeElement)) {
    const sameList = rows.filter((r) => r.dataset.dismissContext === context);
    const index = sameList.indexOf(row);
    const candidates = [
      ...sameList.slice(index + 1),
      ...sameList.slice(0, index).reverse(),
      ...rows.filter((r) => r.dataset.dismissContext !== context),
    ].filter((r) => r.dataset.dismissKey !== key);
    const target = candidates[0];
    if (target) {
      focusTarget = { key: target.dataset.dismissKey, context: target.dataset.dismissContext };
    } else {
      focusHeading = context === 'Continue listening' ? '#continueHeading' : '#latestHeading';
    }
  }
  dismissedLatest = {
    ...dismissedLatest,
    [key]: new Date().toISOString(),
  };
  saveDismissedLatest();
  markPlayed(key, true);
  render();
  if (focusTarget) {
    document.querySelector(
      `[data-action="dismiss-episode"][data-key="${CSS.escape(focusTarget.key)}"]`
      + `[data-dismiss-context="${CSS.escape(focusTarget.context)}"]`,
    )?.focus();
  } else if (focusHeading) {
    // The Continue heading disappears with its last row; fall back
    // to the Latest heading, which is always present.
    (document.querySelector(focusHeading)
      || document.querySelector('#latestHeading'))?.focus();
  }
  const status = $('#dismissStatus');
  if (status) {
    status.textContent = title
      ? `${title} dismissed from ${context} and marked played.`
      : `Episode dismissed from ${context} and marked played.`;
  }
  toast('Dismissed and marked played.', 7000, {
    actionLabel: 'Undo',
    onAction: () => {
      // Undo within the grace period cancels download deletion too.
      cancelRetentionDelete(key);
      if (wasDismissedAt) dismissedLatest[key] = wasDismissedAt;
      else delete dismissedLatest[key];
      saveDismissedLatest();
      if (wasPlayed) played.add(key);
      else played.delete(key);
      if (previousProgress) progress[key] = previousProgress;
      else delete progress[key];
      savePlayed();
      saveProgress();
      render();
    },
  });
}

function setSleepTimer(value) {
  clearTimeout(sleepTimerId);
  sleepTimerId = null;
  sleepAtEpisodeEnd = value === 'episode';
  const status = $('#sleepStatus');
  if (value === 'episode') {
    status.textContent = 'Sleep timer: stops at the end of this episode.';
  } else if (Number(value) > 0) {
    const mins = Number(value);
    const until = new Date(Date.now() + mins * 60000);
    status.textContent = `Sleep timer: stops at ${until.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`;
    sleepTimerId = setTimeout(() => {
      audio.pause();
      status.textContent = '';
      $('#sleepSel').value = '0';
      toast('Sleep timer stopped playback.');
      updatePlayerUi();
    }, mins * 60000);
  } else {
    status.textContent = '';
  }
}

// ------------------------------------------------- media session / resume
// iOS hands the now-playing session (lock screen, Control Center, car
// Bluetooth/AVRCP) to whichever app last reported itself. Podcaster
// used to register metadata/handlers once at play time and never set
// playbackState, so pausing/backgrounding let iOS evict the session
// and a car play command resumed Overcast/Music instead. Now the
// session is re-asserted on play, pause, background/foreground and
// pageshow, playbackState is always explicit ('paused' while loaded,
// never cleared on pause), and the loaded episode is persisted so a
// relaunch after iOS evicts the PWA restores it paused — session
// present, src loaded, position kept — without autoplaying.
function syncMediaSessionState() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = mediaSessionPlaybackState({
      hasCurrent: Boolean(current),
      paused: audio.paused,
      ended: audio.ended,
      hasError: Boolean(audio.error),
    });
  } catch { /* older Safari: playbackState is read-only there */ }
}

function setMediaSession() {
  if (!('mediaSession' in navigator)) return;
  if (!current) { syncMediaSessionState(); return; }
  // Artwork must be an absolute URL for iOS lock screen / car
  // displays; fall back to the app icon so metadata is never
  // artwork-less (an empty artwork list can cost the session).
  const art = absoluteArtworkUrl(pickArtwork(current.ep.image, current.show?.image), location.href)
    || new URL('icon-512.png', location.href).href;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: current.ep.title,
      artist: current.show?.title || '',
      album: current.show?.author || '',
      // Multiple declared sizes (incl. 512) so iOS lock screen /
      // Control Center / car displays find a size they accept.
      artwork: [
        { src: art, sizes: '96x96' },
        { src: art, sizes: '192x192' },
        { src: art, sizes: '512x512' },
      ],
    });
  } catch { /* MediaMetadata unsupported: handlers still register */ }
  const handlers = {
    play: () => {
      // Record invocation itself: if Control Center resume fails
      // and this timestamp did not move, iOS dropped the session
      // and the handler never ran (see About diagnostics).
      lastMediaSessionPlayAt = new Date().toISOString();
      LS.set('lastMediaSessionPlayAt', lastMediaSessionPlayAt);
      resumePlayback('media-session');
    },
    pause: () => audio.pause(),
    // Stop = pause and keep the session loaded, so a following car /
    // headset play resumes this episode instead of another app.
    stop: () => audio.pause(),
    seekbackward: (d) => seekBy(-(d.seekOffset || settings.skipBack)),
    seekforward: (d) => seekBy(d.seekOffset || settings.skipForward),
    seekto: (d) => { if (!current.ep.live && Number.isFinite(d.seekTime)) audio.currentTime = d.seekTime; },
    // Car head units and many headsets send next/previous-track
    // (AVRCP) rather than seek. With carSkip on (default) both buttons
    // skip by the configured amounts within the episode. With it off
    // they mirror the on-screen ⏮/⏭ buttons: previous/next chapter
    // when the episode has chapters, otherwise restart / next in
    // queue. seekBy and the chapter actions no-op on live streams.
    previoustrack: () => (settings.carSkip ? seekBy(-settings.skipBack) : playPrevious()),
    nexttrack: () => (settings.carSkip ? seekBy(settings.skipForward) : playNext()),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported action */ }
  }
  syncMediaSessionState();
}

// Persist the loaded episode so restoreNowPlaying() can rebuild the
// session after iOS evicts the installed app from memory. Podcast
// live items are not persisted (stale on relaunch); subscribed
// radio streams are — the channel is still there tomorrow.
function persistNowPlaying() {
  if (!current || (current.ep.live && !current.ep.stream)) return;
  LS.set('nowPlaying', {
    ep: current.ep,
    show: current.show,
    pos: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
    savedAt: new Date().toISOString(),
  });
}

async function restoreNowPlaying() {
  if (current) return;
  const saved = LS.get('nowPlaying', null);
  const ep = saved?.ep;
  if (!ep || (ep.live && !ep.stream) || (!ep.audioUrl && !downloadedKeys.has(episodeKey(ep)))) return;
  const key = episodeKey(ep);
  current = { ep: snapshotEpisode(ep), show: snapshotShow(saved.show) };
  currentChaptersKey = key;
  currentChapters = chapterCache.get(key) || [];
  loadChaptersForEpisode(current.ep);
  const downloaded = await downloadGet(key);
  try {
    if (downloaded?.blob) {
      // Blob URLs die with the page that created them; mint a fresh
      // one from IndexedDB on every restore/reload.
      currentObjectUrl = URL.createObjectURL(downloaded.blob);
      audio.src = currentObjectUrl;
    } else {
      audio.src = ep.audioUrl;
    }
  } catch { /* src assignment is best-effort; resume reloads anyway */ }
  audio.playbackRate = ep.live ? 1 : (settings.speed || 1);
  applyVolume();
  const resumeAt = ep.live ? 0 : (progress[key]?.pos ?? saved.pos ?? 0);
  const onMeta = () => {
    audio.removeEventListener('loadedmetadata', onMeta);
    if (resumeAt > 5 && (!audio.duration || resumeAt < audio.duration - 10)) {
      audio.currentTime = resumeAt;
    }
    updatePlayerUi();
  };
  audio.addEventListener('loadedmetadata', onMeta);
  // Loaded and paused, session asserted — no autoplay. If the user
  // then gets in the car, the play command lands here. Count it as
  // long-paused for the diagnostic; resume still goes plain if the
  // restored source is buffered and healthy.
  pausedAt = Date.now() - 6000;
  setMediaSession();
  updatePlayerUi();
}

// play() that waits for playback to actually start, failing only
// on a real stall: timeoutMs with no progress (readyState,
// buffered end, currentTime all frozen), capped at maxMs. The
// old Promise.race watch rejected while a slow Icecast play()
// was still pending; the fallback loop's next load() then
// aborted that play(), every host "failed", and the diagnostic
// masked the stall as AbortError (Groove Salad, 2026-12-29).
// waitForPlayback (util.js) resolves on playing/canplay, treats
// AbortError as non-final while not paused, and cleans up its
// listeners/timers so attempts cannot abort each other.
function playWithStallWatch(timeoutMs = 3000, { maxMs = null, isCurrent = null } = {}) {
  return waitForPlayback(audio, timeoutMs, { maxMs, isCurrent });
}

// Icecast hosts can take seconds to deliver first audio. MSE
// attempts get 20s of no progress (60s cap while data is still
// arriving). Native attempts go first per host but with a
// shorter 8s no-progress window: Safari can stall silent on an
// Icecast mount, and 20s+ per host before the MSE fallback even
// starts is painful. Fast native failures (403 HTML error page
// -> NotSupportedError in <1s) fall through to MSE immediately.
const LIVE_STALL_MS = 20_000;
const LIVE_MAX_MS = 60_000;
const LIVE_NATIVE_STALL_MS = 8_000;

function recordStreamDiagnostic(diag) {
  lastStreamDiagnostic = diag;
  LS.set('lastStreamDiagnostic', diag);
}

/** Candidate URLs for a live episode: current first, then fallbacks. */
function liveCandidateUrls(ep) {
  return expandStreamCandidates(normalizeStreamUrls(ep?.streamUrls, ep?.audioUrl), navigator.userAgent);
}

/**
 * MSE attempt: fetch (explicit no-referrer, no ICY metadata
 * header — that would trigger a CORS preflight) into a
 * MediaSource, like SomaFM's own player. MediaSource assignment
 * is synchronous in
 * the tap; first-chunk/playing waits are async. On success the
 * session stays alive in msePlayer and interruptions reconnect.
 */
function attemptLiveUrlMse(ep, url, isCurrent = null) {
  ep.audioUrl = url;
  destroyHls();
  destroyMse();
  audio.preload = 'none';
  audio.playbackRate = 1;
  applyVolume();
  const key = episodeKey(ep);
  const player = createMseLivePlayer(audio, {
    onInterrupt: (reason) => handleMseInterrupt(key, url, reason),
  });
  if (!player.supported(url)) {
    const err = new Error('MediaSource live playback is not supported for this stream in this browser.');
    err.name = 'MseUnsupported';
    err.mseFallback = true;
    return Promise.reject(err);
  }
  msePlayer = player;
  const started = player.start(icecastDirectUrl(url, Date.now(), navigator.userAgent));
  // Surface fetch/HTTP/source failures promptly instead of waiting
  // out the stall window; audibility still needs waitForPlayback.
  const firstChunk = started.then(() => new Promise(() => {}));
  return Promise.race([
    playWithStallWatch(LIVE_STALL_MS, { maxMs: LIVE_MAX_MS, isCurrent }),
    firstChunk,
  ]).then(() => {
    if (msePlayer === player) player.markPlaying();
    return true;
  }).catch((e) => {
    if (msePlayer === player) destroyMse();
    throw e;
  });
}

/**
 * Mid-playback MSE interruption (stream ended, read error, 20s
 * stall): reconnect on the next candidate host, silently, unless
 * the user paused or rapid interruptions suggest a dead stream —
 * then stop with a toast instead of looping forever.
 */
function handleMseInterrupt(key, failedUrl, reason) {
  if (!current || episodeKey(current.ep) !== key || !current.ep.live) return;
  if (audio.paused || liveAttemptInFlight) return;
  const playedMs = msePlayer ? Date.now() - msePlayer.startedAt : 0;
  mseReconnects = playedMs > 60_000 ? 1 : mseReconnects + 1;
  destroyMse();
  if (mseReconnects > 3) {
    mseReconnects = 0;
    toast('Live stream interrupted. It may have ended, or the connection dropped.', 6000);
    updatePlayerUi();
    syncPlaybackIndicators();
    return;
  }
  const candidates = liveCandidateUrls(current.ep);
  const startIndex = Math.max(0, candidates.indexOf(failedUrl) + 1) % Math.max(1, candidates.length);
  playLiveWithFallbacks(current.ep, { startIndex }).then((ok) => {
    const stillLoaded = current && episodeKey(current.ep) === key;
    if (!ok && stillLoaded && !audio.paused) {
      toast('Live stream interrupted. It may have ended, or the connection dropped.', 6000);
    }
    setMediaSession();
    updatePlayerUi();
    syncPlaybackIndicators();
  });
}

/**
 * Point the element at one live URL and start playing. The src set
 * and play() call happen synchronously in the caller's tap handler
 * (no await before them) so iOS honors the user gesture; only the
 * returned promise is async. HLS via hls.js is the exception — it
 * needs its script/manifest — and falls back to attachAudioSource.
 */
function attemptLiveUrl(ep, url, isCurrent = null) {
  ep.audioUrl = url;
  if (isHlsStream(url, ep.audioType) && !nativeHls()) {
    return attachAudioSource(ep).then(() => playWithStallWatch(LIVE_STALL_MS, { maxMs: LIVE_MAX_MS, isCurrent }));
  }
  destroyHls();
  destroyMse();
  // Safari: pre-append Icecast-KH's _ic2 cache-buster so the server
  // answers 200 directly instead of 302-redirecting the media
  // element (which stalls silent in Safari). Setting src already
  // runs the load algorithm; an extra load() + preload="auto"
  // makes Safari open its range/cache connections against the
  // live stream, so live attempts use preload="none" and no
  // explicit load(). Episodes restore preload="auto" in playEpisode.
  audio.preload = 'none';
  // No Referer on this request: the document-level no-referrer
  // meta in index.html controls media loads. SomaFM hotlink-
  // blocks stream requests carrying a github.io Referer (403
  // text/html -> Chrome NotSupportedError, Safari stall;
  // verified 2026-12-29).
  audio.src = icecastDirectUrl(url, Date.now(), navigator.userAgent);
  audio.playbackRate = 1;
  applyVolume();
  // Native goes first per host with the shorter stall window;
  // on failure the MSE attempt on the same host follows.
  return playWithStallWatch(LIVE_NATIVE_STALL_MS, { maxMs: LIVE_MAX_MS, isCurrent });
}

// One live attempt loop at a time on the shared element. A second
// tap while connecting (mini-player, sheet, stream card) used to
// start a competing loop whose load() aborted the first loop's
// pending play() — AbortError on every host. Same-episode calls
// coalesce onto the in-flight attempt; a different episode
// supersedes it via the generation counter, and the stale wait
// rejects as SupersededError instead of claiming new events.
let liveAttemptInFlight = null; // { key, promise }
let lastLiveOutcome = null; // { key, result: 'playing'|'failed'|'paused'|'superseded', at }
let liveAttemptGeneration = 0;

/**
 * Try each candidate host until one plays. First attempt starts
 * synchronously (see attemptLiveUrl); later attempts follow an
 * error event or a no-progress stall only. Records a diagnostic
 * (per-host result + duration, error name, ready/network state)
 * for Settings → Advanced → Diagnostics.
 */
function playLiveWithFallbacks(ep, { startIndex = 0 } = {}) {
  const key = episodeKey(ep);
  if (liveAttemptInFlight?.key === key) return liveAttemptInFlight.promise;
  const generation = ++liveAttemptGeneration;
  const isCurrent = () => generation === liveAttemptGeneration
    && current && episodeKey(current.ep) === key;
  let promise;
  promise = (async () => {
    const allCandidates = liveCandidateUrls(ep);
    const candidates = startIndex > 0 && startIndex < allCandidates.length
      ? [...allCandidates.slice(startIndex), ...allCandidates.slice(0, startIndex)]
      : allCandidates;
    const hostsTried = [];
    const attempts = [];
    let lastError = null;
    setResumeBusy(true);
    try {
      for (const url of candidates) {
        if (!isCurrent()) { lastLiveOutcome = { key, result: 'superseded', at: Date.now() }; return false; }
        const host = streamHost(url);
        hostsTried.push(host);
        // Native first per host (document no-referrer meta keeps
        // the hotlink-blocked Referer off the request; native is
        // also the better iOS background/lock-screen path), MSE
        // fallback on the same host when native fails fast or
        // stalls, then the next host repeats native -> MSE.
        // Diagnostics record method per attempt, so the order is
        // visible. HLS stays native/hls.js.
        const methods = isHlsStream(url, ep.audioType) ? ['native'] : ['native', 'mse'];
        for (const method of methods) {
          if (!isCurrent()) { lastLiveOutcome = { key, result: 'superseded', at: Date.now() }; return false; }
          const attemptStartedAt = Date.now();
          try {
            if (method === 'mse') await attemptLiveUrlMse(ep, url, isCurrent);
            else await attemptLiveUrl(ep, url, isCurrent);
            attempts.push({
              host, method, result: 'playing', errorName: '',
              durationMs: Date.now() - attemptStartedAt,
              readyState: audio.readyState, networkState: audio.networkState,
            });
            if (isCurrent()) {
              lastLiveOutcome = { key, result: 'playing', at: Date.now() };
              recordStreamDiagnostic({
                at: new Date().toISOString(), title: ep.title, result: 'playing',
                hostsTried, attempts, errorName: '',
                readyState: audio.readyState, networkState: audio.networkState,
              });
            }
            return true;
          } catch (e) {
            attempts.push({
              host, method, result: 'failed', errorName: e?.name || 'Error',
              durationMs: Date.now() - attemptStartedAt,
              readyState: audio.readyState, networkState: audio.networkState,
            });
            lastError = e;
            // Superseded by a newer attempt/episode: stop quietly,
            // the newer loop owns the element and the diagnostic.
            if (e?.name === 'SupersededError' || !isCurrent()) {
              lastLiveOutcome = { key, result: 'superseded', at: Date.now() };
              return false;
            }
            // Gesture lost (Safari autoplay block): every other host
            // would be refused the same way. Stop now so the toast
            // fires promptly and the next tap (URLs now known, so
            // synchronous) can succeed.
            if (e?.name === 'NotAllowedError') {
              if (isCurrent()) {
                lastLiveOutcome = { key, result: 'failed', at: Date.now() };
                recordStreamDiagnostic({
                  at: new Date().toISOString(), title: ep.title, result: 'failed',
                  hostsTried, attempts, errorName: 'NotAllowedError',
                  readyState: audio.readyState, networkState: audio.networkState,
                });
              }
              return false;
            }
            // The user paused during connecting: stop, no toast.
            if (e?.name === 'AbortError' && audio.paused) {
              lastLiveOutcome = { key, result: 'paused', at: Date.now() };
              recordStreamDiagnostic({
                at: new Date().toISOString(), title: ep.title, result: 'paused',
                hostsTried, attempts, errorName: 'AbortError',
                readyState: audio.readyState, networkState: audio.networkState,
              });
              return false;
            }
            // AbortError while not paused is our own load()/src
            // change interrupting play(), not a host failure.
            if (e?.name === 'AbortError' && !audio.paused && audio.currentTime > 0.2) {
              return true;
            }
            // Native failed: fall through to the MSE attempt on
            // this same host. MSE failed: next host (native
            // first again there).
          }
        }
      }
      if (isCurrent()) {
        lastLiveOutcome = { key, result: 'failed', at: Date.now() };
        recordStreamDiagnostic({
          at: new Date().toISOString(), title: ep.title, result: 'failed',
          hostsTried, attempts, errorName: lastError?.name || 'Error',
          readyState: audio.readyState, networkState: audio.networkState,
        });
      }
      return false;
    } finally {
      if (liveAttemptInFlight?.promise === promise) liveAttemptInFlight = null;
      if (generation === liveAttemptGeneration) setResumeBusy(false);
    }
  })();
  liveAttemptInFlight = { key, promise };
  return promise;
}

async function reloadCurrentSource(pos) {
  const key = episodeKey(current.ep);
  destroyHls();
  destroyMse();
  const downloaded = current.ep.live ? null : await downloadGet(key);
  if (downloaded?.blob) {
    const stale = currentObjectUrl;
    currentObjectUrl = URL.createObjectURL(downloaded.blob);
    audio.src = currentObjectUrl;
    if (stale) URL.revokeObjectURL(stale);
  } else {
    await attachAudioSource(current.ep);
  }
  // Reassigning the same src URL is a no-op in some browsers; force
  // the load algorithm so a dead stream actually reconnects and
  // loadedmetadata fires. Skipped for hls.js (MSE owns the element).
  if (!hlsInstance) { try { audio.load(); } catch { /* not ready */ } }
  audio.playbackRate = current.ep.live ? 1 : (settings.speed || 1);
  applyVolume();
  if (!current.ep.live && pos > 0) {
    // Seek immediately, before metadata: the spec queues the seek and
    // iOS turns it into a range request on the fresh connection.
    // Waiting for loadedmetadata before play() pushed the play call
    // outside the tap's user-gesture window, and iOS refused it.
    try { audio.currentTime = pos; } catch { /* corrected below */ }
    // Safety net: if the queued seek was dropped (some streams reset
    // to 0 when metadata lands), re-seek once metadata arrives.
    audio.addEventListener('loadedmetadata', () => {
      if (Math.abs(audio.currentTime - pos) > 5
        && (!audio.duration || pos < audio.duration - 5)) {
        try { audio.currentTime = pos; } catch { /* leave as-is */ }
      }
    }, { once: true });
  }
}

let resumeInFlight = null;

// Busy state on every resume surface (mini-player, sheet, episode
// Resume / row badges for the loaded episode) so the tap visibly
// registers while recovery runs — a silent no-op read as "broken".
function setResumeBusy(busy) {
  resumeBusy = busy;
  for (const btn of [$('#miniPlay'), $('#playBtn')]) {
    if (!btn) continue;
    btn.classList.toggle('is-busy', busy);
    btn.setAttribute('aria-busy', String(busy));
    btn.setAttribute('aria-label', busy ? 'Resuming playback' : 'Play or pause');
  }
  playButtonsPainted = null; // force repaint with/without spinner
  paintPlayButtons(!audio.paused && !audio.ended);
  syncPlaybackIndicators();
}

function recordResumeDiagnostic(diag) {
  lastResumeDiagnostic = diag;
  LS.set('lastResumeDiagnostic', diag);
}

/**
 * Resume the loaded episode from mini-player, sheet, episode page,
 * lock screen, Control Center or car — one shared path.
 *
 * A healthy buffered source resumes plain however long the pause;
 * little buffered / no source / error reloads the source first,
 * seeks to the saved position and plays. A synchronous prime play()
 * inside the tap keeps iOS's user-gesture allowance for the reload
 * path's play() call. Plain attempts get 3s before reload-retry;
 * every attempt records a diagnostic in Advanced → Diagnostics.
 */
function resumePlayback(source = 'app') {
  if (!current) return Promise.resolve(false);
  if (resumeInFlight) return resumeInFlight;
  const startedAt = Date.now();
  const pausedMs = pausedAt ? startedAt - pausedAt : null;
  const decision = current.ep.live
    ? { strategy: 'reload', reason: 'live stream rejoins at the edge' }
    : resumeDecision({
      pausedMs,
      readyState: audio.readyState,
      networkState: audio.networkState,
      ended: audio.ended,
      hasError: Boolean(audio.error),
    });
  const diag = {
    at: new Date(startedAt).toISOString(),
    source,
    strategy: decision.strategy,
    reason: decision.reason,
    pausedMs,
    readyStateBefore: audio.readyState,
    networkStateBefore: audio.networkState,
    readyStateAfter: null,
    networkStateAfter: null,
    result: 'pending',
    errorName: '',
  };
  // Prime synchronously, inside the tap, before any await: this is
  // what keeps iOS willing to honor the reload path's play() call.
  // On the plain path this prime IS the play attempt.
  let prime = null;
  if (decision.strategy === 'reload' && !current.ep.live && !audio.ended) {
    prime = audio.play();
    prime?.catch(() => { /* reload path supersedes it */ });
  }
  setResumeBusy(true);
  resumeInFlight = (async () => {
    applyVolume(); // pick up any trim change made while paused
    const key = episodeKey(current.ep);
    const pos = current.ep.live
      ? 0
      : (audio.ended ? 0
        : (audio.currentTime > 0 ? audio.currentTime : (progress[key]?.pos || 0)));
    let lastError = null;
    try {
      if (current.ep.live) {
        // Radio/live: try the loaded host, then every playlist
        // fallback, 20s no-progress window each — a single slow/dead
        // icecast host must not read as "stream ended".
        const ok = await playLiveWithFallbacks(current.ep);
        if (!ok) {
          const err = new Error('Live stream hosts unreachable.');
          err.name = lastStreamDiagnostic?.errorName || 'StallTimeout';
          throw err;
        }
      } else if (decision.strategy === 'reload') {
        await reloadCurrentSource(pos);
        await playWithStallWatch();
      } else {
        try {
          if (audio.ended) audio.currentTime = 0;
          await playWithStallWatch();
        } catch (e) {
          lastError = e;
          diag.strategy = 'plain→reload';
          await reloadCurrentSource(pos);
          await playWithStallWatch();
        }
      }
      diag.result = 'resumed';
      return true;
    } catch (e) {
      lastError = e;
      diag.result = 'failed';
      diag.errorName = e?.name || 'Error';
      const reason = diag.errorName === 'NotAllowedError'
        ? 'the browser blocked playback without a tap — tap play in the app'
        : diag.errorName === 'NotSupportedError'
          ? 'the audio source could not be loaded'
          : diag.errorName === 'StallTimeout'
            ? 'the stream did not respond'
            : 'check your connection and try again';
      if (!(current.ep.live && lastStreamDiagnostic?.result === 'paused')) toast(current.ep.live
        ? 'Live stream could not restart. It may have ended, or the stream host is unreachable.'
        : `Playback could not resume (${diag.errorName}): ${reason}.`, 6000);
      return false;
    } finally {
      diag.readyStateAfter = audio.readyState;
      diag.networkStateAfter = audio.networkState;
      diag.durationMs = Date.now() - startedAt;
      if (diag.result === 'resumed' && lastError) {
        diag.errorName = lastError?.name || '';
      }
      recordResumeDiagnostic(diag);
      // A newer live attempt may still be connecting; it owns the
      // busy state and clears it in its own finally.
      if (!liveAttemptInFlight) setResumeBusy(false);
      setMediaSession();
      updatePlayerUi();
      syncPlaybackIndicators();
    }
  })();
  return resumeInFlight.finally(() => { resumeInFlight = null; });
}

async function playNextInQueue() {
  const next = queue.shift();
  saveQueue();
  if (next) {
    await playEpisode(next.ep, next.show);
  } else {
    updatePlayerUi();
    renderQueue();
  }
}

function queueIndexOf(ep) {
  return queue.findIndex((item) => episodesMatch(item.ep, ep));
}
function isQueued(ep) { return queueIndexOf(ep) >= 0; }
function addToQueue(ep, show) {
  if (ep.live) { toast('Live shows cannot be queued — they are only on now.'); return; }
  if (isQueued(ep)) {
    queue.splice(queueIndexOf(ep), 1);
    saveQueue();
    toast('Removed from queue.');
  } else {
    queue.push({ ep: snapshotEpisode(ep), show: snapshotShow(show) });
    saveQueue();
    toast(`Queued. ${queue.length} up next.`);
  }
  renderQueue();
  render();
}

// Every visible play/pause indicator (episode page primary button,
// episode-row artwork badges, Library/show rows, downloads, queue,
// live cards/banner, play-latest) derives from the loaded episode
// AND live audio state. Play/pause/ended events sync them in place
// — no full render, so scroll position, notes position, focus, and
// swipe rows are untouched.
function episodeIsPlaying(key, ep = null) {
  const keys = ep ? [key, ...episodeIdentityKeys(ep)] : key;
  return isPlayingEpisode(current ? episodeIdentityKeys(current.ep) : [], keys,
    { paused: audio.paused, ended: audio.ended });
}
function isCurrentEpisode(key, ep = null) {
  if (!current) return false;
  if (ep) return episodesMatch(current.ep, ep);
  return episodeIdentityKeys(current.ep).includes(key);
}
// Progress may be keyed under a different source's guid for the same
// episode; entries carry an episode snapshot, so match by identity.
function progressFor(ep) {
  const direct = progress[episodeKey(ep)];
  if (direct) return direct;
  for (const entry of Object.values(progress)) {
    if (entry?.ep && episodesMatch(entry.ep, ep)) return entry;
  }
  return null;
}
function syncPlaybackIndicators() {
  document.querySelectorAll('.ep-play[data-key]').forEach((btn) => {
    const playing = episodeIsPlaying(btn.dataset.key,
      btn.dataset.playAudio ? { audioUrl: btn.dataset.playAudio } : null);
    btn.classList.toggle('playing', playing);
    const badge = btn.querySelector('.ep-art-badge');
    const icon = playing ? PAUSE_ICON : PLAY_ICON;
    if (badge && badge.innerHTML !== icon) badge.innerHTML = icon;
    const label = btn.getAttribute('aria-label') || '';
    const next = label.replace(/^(Play|Pause) /, `${playing ? 'Pause' : 'Play'} `);
    if (next !== label) btn.setAttribute('aria-label', next);
  });
  document.querySelectorAll('[data-play-state-key]').forEach((btn) => {
    const altEp = btn.dataset.playAudio ? { audioUrl: btn.dataset.playAudio } : null;
    const playing = episodeIsPlaying(btn.dataset.playStateKey, altEp);
    const isCurrent = isCurrentEpisode(btn.dataset.playStateKey, altEp);
    const busy = resumeBusy && isCurrent && !playing;
    btn.classList.toggle('is-busy', busy);
    btn.setAttribute('aria-busy', String(busy));
    const text = busy ? 'Resuming…' : playing
      ? btn.dataset.pauseLabel
      : (isCurrent && btn.dataset.currentLabel ? btn.dataset.currentLabel : btn.dataset.playLabel);
    if (text && btn.textContent !== text) btn.textContent = text;
    const aria = playing
      ? btn.dataset.pauseAria
      : (isCurrent && btn.dataset.currentAria ? btn.dataset.currentAria : btn.dataset.playAria);
    if (aria && btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);
  });
}

// timeupdate fires ~4x/sec; full player UI writes (artwork lookup,
// labels, trim sync, slider styles) at that rate compete with feed
// parsing/rendering on Safari's main thread. Refresh the dynamic UI
// at most once a second — the seek/time readout granularity is 1s
// anyway. Play/pause/seek handlers still update immediately.
let lastPlayerUiAt = 0;
let lastMediaSessionAt = 0;
function updatePlayerUiThrottled() {
  const now = Date.now();
  if (now - lastPlayerUiAt < 1000) return;
  lastPlayerUiAt = now;
  updatePlayerUi();
}
audio.addEventListener('timeupdate', () => {
  updatePlayerUiThrottled();
  if (Date.now() - lastProgressSave > 5000) {
    lastProgressSave = Date.now();
    saveCurrentProgress();
  }
  if (Date.now() - lastMediaSessionAt < 1000) return;
  lastMediaSessionAt = Date.now();
  if ('mediaSession' in navigator && !current?.ep.live && Number.isFinite(audio.duration) && audio.duration > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: clamp(audio.currentTime, 0, audio.duration),
      });
    } catch { /* not supported everywhere */ }
  }
});
audio.addEventListener('playing', () => recordAudioSessionTransition('playing'));
audio.addEventListener('play', () => { pausedAt = null; setMediaSession(); updatePlayerUi(); syncPlaybackIndicators(); });
audio.addEventListener('pause', () => {
  recordAudioSessionTransition('pause');
  if (!audio.ended) pausedAt = Date.now();
  // Pausing radio stops the MSE fetch (resume rejoins at the live
  // edge anyway). Only once playing: a pause event during the
  // connecting attempt is handled by the attempt loop itself.
  if (msePlayer?.playing) destroyMse();
  saveCurrentProgress(); setMediaSession(); updatePlayerUi(); syncPlaybackIndicators();
});
audio.addEventListener('loadedmetadata', updatePlayerUi);
audio.addEventListener('progress', updatePlayerUiThrottled);
audio.addEventListener('error', () => {
  syncMediaSessionState();
  if (current?.ep.live && !audio.paused && !msePlayer && !liveAttemptInFlight) {
    toast('Live stream interrupted. It may have ended, or the connection dropped.', 5000);
  }
  updatePlayerUi();
  syncPlaybackIndicators();
});
audio.addEventListener('ended', async () => {
  syncPlaybackIndicators();
  syncMediaSessionState();
  if (current?.ep.live) {
    // A live stream ending is not an episode finishing: no played mark,
    // no queue advance, no progress. MSE sessions reconnect via
    // handleMseInterrupt instead of toasting here.
    if (!msePlayer && !liveAttemptInFlight) toast('Live stream ended.');
    updatePlayerUi();
    render();
    return;
  }
  if (current) markPlayed(episodeKey(current.ep), true);
  if (sleepAtEpisodeEnd) {
    sleepAtEpisodeEnd = false;
    $('#sleepSel').value = '0';
    $('#sleepStatus').textContent = '';
    toast('Sleep timer stopped playback.');
    updatePlayerUi();
    render();
    return;
  }
  await playNextInQueue();
  render();
});
window.addEventListener('beforeunload', saveCurrentProgress);
document.addEventListener('visibilitychange', () => {
  recordAudioSessionTransition('visibility-change');
  if (document.hidden) saveCurrentProgress();
  // Re-assert metadata/handlers/playbackState on both transitions:
  // backgrounding is exactly when iOS may drop the session, and
  // foregrounding after a failed resume is the recovery point.
  setMediaSession();
});
window.addEventListener('pageshow', () => { recordAudioSessionTransition('pageshow'); setMediaSession(); });
window.addEventListener('pagehide', () => { recordAudioSessionTransition('pagehide'); saveCurrentProgress(); setMediaSession(); });

function skipLabels() {
  $('#miniBack').innerHTML = `${SKIP_BACK_ICON}<span>${settings.skipBack}</span>`;
  $('#miniFwd').innerHTML = `<span>${settings.skipForward}</span>${SKIP_FWD_ICON}`;
  $('#backBtn2').innerHTML = `${SKIP_BACK_ICON}<span>${settings.skipBack}s</span>`;
  $('#fwdBtn2').innerHTML = `<span>${settings.skipForward}s</span>${SKIP_FWD_ICON}`;
  $('#miniBack').setAttribute('aria-label', `Skip back ${settings.skipBack} seconds`);
  $('#miniFwd').setAttribute('aria-label', `Skip forward ${settings.skipForward} seconds`);
}


// Inline SVG transport icons: ⏮/⏭/▶ glyphs render as emoji tiles on
// iOS, so play/pause/prev/next are drawn, not typed.
const PLAY_ICON = '<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
const PAUSE_ICON = '<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" fill="currentColor"/></svg>';
const BUSY_ICON = '<svg class="play-icon busy-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="3" stroke-dasharray="42" stroke-dashoffset="14" stroke-linecap="round"/></svg>';
let playButtonsPainted = null;
function paintPlayButtons(playing) {
  const state = resumeBusy ? 'busy' : playing;
  if (playButtonsPainted === state) return;
  playButtonsPainted = state;
  const icon = resumeBusy ? BUSY_ICON : (playing ? PAUSE_ICON : PLAY_ICON);
  $('#miniPlay').innerHTML = icon;
  $('#playBtn').innerHTML = icon;
}

let seekScrubbing = false;
let playerStaticSignature = '';
function updatePlayerUi() {
  const mini = $('#miniPlayer');
  if (!current) {
    mini.classList.add('hidden');
    document.body.classList.remove('has-mini');
    playerStaticSignature = '';
    return;
  }
  const live = Boolean(current.ep.live);
  const playing = !audio.paused && !audio.ended;
  const dur = live ? 0 : (Number.isFinite(audio.duration) ? audio.duration : (current.ep.durationSec || 0));
  const pos = audio.currentTime || 0;
  const key = episodeKey(current.ep);
  const hasChapters = chaptersForCurrent().length > 0;
  const trimFeed = trimFeedUrlFor(current.show, current.ep);
  // Static player chrome (artwork, titles, labels, buttons, trim)
  // only rewrites when something it displays actually changes.
  // timeupdate/progress then touch only progress/seek/time below.
  const signature = [
    key, live, playing, hasChapters, route.name,
    current.ep.title, current.show?.title || '', current.ep.image || '', current.show?.image || '',
    Math.round(dur), downloadedKeys.get(key) || '', downloading.has(key), played.has(key),
    settings.skipBack, settings.skipForward, trimFeed, trimDbForFeed(trimFeed),
    showRetentionForFeed(trimFeed), settings.downloadRetention,
  ].join('|');
  if (signature !== playerStaticSignature) {
    playerStaticSignature = signature;
    mini.classList.remove('hidden');
    document.body.classList.add('has-mini');
    const art = episodeArtwork(current.ep, current.show);
    document.body.classList.toggle('live-playing', live);
    $('#miniArt').src = art;
    $('#miniTitle').textContent = current.ep.title;
    $('#miniShow').textContent = live
      ? `● LIVE · ${current.show?.title || ''}`
      : (current.show?.title || '');
    paintPlayButtons(playing);
    $('#sheetArt').src = art;
    $('#sheetTitle').textContent = current.ep.title;
    $('#sheetShow').textContent = current.show?.title || '';
    $('#sheetLive').classList.toggle('hidden', !live);
    const started = current.ep.start || current.ep.published;
    $('#sheetMeta').textContent = live
      ? (current.ep.stream
        ? ['Live stream', current.show?.author, current.ep.description].filter(Boolean).join(' · ')
        : ['Live now', started ? `started ${new Date(started).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : '']
          .filter(Boolean).join(' · '))
      : [formatDate(current.ep.published), dur ? formatDuration(dur) : '']
        .filter(Boolean).join(' · ');
    // Live: no seek bar, no skip, no speed, no download/played/notes.
    $('#seekWrap').classList.toggle('hidden', live);
    for (const id of ['#miniBack', '#miniFwd', '#backBtn2', '#fwdBtn2', '#prevBtn']) {
      $(id).disabled = live;
      $(id).classList.toggle('dimmed', live);
    }
    // ⏮/⏭ navigate chapters when the episode has them; otherwise they
    // restart the episode / play the next queued episode. Labels say
    // which behavior is active.
    const prevLabel = hasChapters ? 'Previous chapter' : 'Restart episode';
    const nextLabel = hasChapters ? 'Next chapter' : 'Next in queue';
    $('#prevBtn').setAttribute('aria-label', prevLabel);
    $('#prevBtn').title = prevLabel;
    $('#nextBtn').setAttribute('aria-label', nextLabel);
    $('#nextBtn').title = nextLabel;
    $('#speedSel').disabled = live;
    $('#sheetDownloadBtn').classList.toggle('hidden', live);
    $('#sheetPlayedBtn').classList.toggle('hidden', live);
    $('#sheetNotesBtn').classList.toggle('hidden', live);
    $('#sheetDownloadBtn').textContent = downloadedKeys.has(key)
      ? `Downloaded (${formatBytes(downloadedKeys.get(key))})`
      : (downloading.has(key) ? 'Downloading…' : 'Download');
    $('#sheetPlayedBtn').textContent = played.has(key) ? 'Mark unplayed' : 'Mark played';
    syncTrimUi();
    skipLabels();
  }
  $('#miniProgressBar').style.width = live ? '100%' : (dur ? `${(pos / dur) * 100}%` : '0%');
  if (!seekScrubbing) {
    const seek = $('#seek');
    seek.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
    // Buffered indicator as a background gradient on the range track.
    let bufferedEnd = 0;
    try {
      if (audio.buffered.length) bufferedEnd = audio.buffered.end(audio.buffered.length - 1);
    } catch { /* ignore */ }
    const playedPct = dur ? (pos / dur) * 100 : 0;
    const bufferedPct = dur ? Math.min(100, (bufferedEnd / dur) * 100) : 0;
    syncSliderProgress(seek);
    seek.style.setProperty('--seek-played', `${playedPct}%`);
    seek.style.setProperty('--seek-buffered', `${bufferedPct}%`);
    seek.setAttribute('aria-valuetext', dur ? `${formatTime(pos)} of ${formatTime(dur)}` : formatTime(pos));
  }
  $('#timeNow').textContent = formatTime(pos);
  $('#timeLeft').textContent = dur ? `-${formatTime(Math.max(0, dur - pos))}` : '';
}

function renderQueue() {
  const box = $('#queueBox');
  const list = $('#queueList');
  if (!queue.length) {
    list.innerHTML = '<p class="muted">Queue is empty. Use “+ Queue” on any episode.</p>';
    return;
  }
  list.innerHTML = queue.map((item, i) => {
    const key = episodeKey(item.ep);
    const playing = episodeIsPlaying(key, item.ep);
    return `
    <div class="row" style="cursor:default">
      <img src="${esc(episodeArtwork(item.ep, item.show))}" alt="" loading="lazy" decoding="async">
      <span class="grow">
        <span class="title">${esc(item.ep.title)}</span>
        <span class="sub">${esc(item.show?.title || '')}</span>
      </span>
      <button class="ep-icon" data-action="queue-play" data-index="${i}"
        data-play-state-key="${esc(key)}" data-play-label="▶" data-pause-label="❚❚"
        data-play-audio="${esc(item.ep.audioUrl || '')}"
        data-current-label="▶" data-play-aria="Play now"
        data-current-aria="Resume ${esc(item.ep.title)}"
        data-pause-aria="Pause ${esc(item.ep.title)}"
        aria-label="${playing ? `Pause ${esc(item.ep.title)}` : 'Play now'}">${playing ? '❚❚' : '▶'}</button>
      <button class="ep-icon" data-action="queue-remove" data-index="${i}" aria-label="Remove from queue">✕</button>
    </div>`;
  }).join('');
  box.classList.remove('hidden');
}

// ------------------------------------------------------------------ views
let route = { name: 'library' };
const routeStack = [];
let discoverState = { query: '', results: null, note: '', topics: new Map(), trending: null, trendingError: '', live: null, liveAt: 0, liveError: '', liveUpdatedAt: 0 };
let showState = { show: null, data: null, error: '', loading: false };
const categoryState = new Map(); // kind:topic -> {shows,note,error,loading}
// Rendered episode rows on the show page, capped in pages of
// EPISODE_PAGE_SIZE. Reset when a different show is opened; kept
// across refresh/re-render of the same show.
let showEpisodePage = { feedUrl: '', visibleCount: EPISODE_PAGE_SIZE };
let episodeState = { ep: null, show: null, notes: null, notesError: '', chapters: null, transcript: null, loadingNotes: false, focusNotes: false };

function navigate(next, { replace = false } = {}) {
  if (!replace && JSON.stringify(route) !== JSON.stringify(next)) routeStack.push(route);
  route = next;
  render();
  window.scrollTo(0, 0);
}

function goBack() {
  route = routeStack.pop() || { name: 'library' };
  if (route.name !== 'category' && parseCategoryHash(location.hash)) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* file:// */ }
  }
  render();
}

function isNewEpisode(feedUrl) {
  const latest = latestByFeed[feedUrl];
  return Boolean(latest
    && !Object.hasOwn(dismissedLatest, episodeKey(latest))
    && ackedLatest[feedUrl] !== episodeKey(latest));
}

function showCard(show) {
  return `
  <button class="showcard" data-action="open-show" data-feed="${esc(show.feedUrl)}">
    <img src="${esc(pickArtwork(show.image) || 'icon.svg')}" alt="" loading="lazy" decoding="async">
    <span class="title">${esc(show.title)}${liveForFeedId(show.feedId) ? '<span class="badge live-badge">● LIVE</span>' : ''}${isNewEpisode(show.feedUrl) ? '<span class="badge">NEW</span>' : ''}</span>
    <span class="sub">${esc(show.author || '')}</span>
  </button>`;
}

// Episode rows lead with the show/episode artwork (rounded square)
// with a play/pause badge overlaid bottom-right; tapping the artwork
// plays/pauses, same action as the old pink circle button.
function episodeArtButton(ep, show, key, isPlaying) {
  const art = episodeArtwork(ep, show);
  return `
    <button class="ep-play ${isPlaying ? 'playing' : ''}" data-action="play-episode"
      data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}"
      data-play-audio="${esc(ep.audioUrl || '')}"
      aria-label="${isPlaying ? 'Pause' : 'Play'} ${esc(ep.title)}">
      <img class="ep-art" src="${esc(art)}" alt="" loading="lazy" decoding="async">
      <span class="ep-art-badge" aria-hidden="true">${isPlaying ? PAUSE_ICON : PLAY_ICON}</span>
    </button>`;
}

function episodeRow(ep, show, { showName = false, dismissible = false } = {}) {
  // dismissible: false, true (Latest episodes), or the list name
  // ('Continue listening') for the ✕ aria-label and announcement.
  const dismissContext = dismissible === true ? 'Latest episodes' : dismissible;
  const key = episodeKey(ep);
  const prog = progressFor(ep);
  const pct = prog?.dur ? Math.min(100, (prog.pos / prog.dur) * 100) : 0;
  const isPlaying = episodeIsPlaying(key, ep);
  const meta = [
    showName ? show?.title : '',
    formatDate(ep.published),
    ep.durationSec ? formatDuration(ep.durationSec) : '',
    prog && !played.has(key) ? `${formatTime(prog.pos)} in` : '',
    downloadedKeys.has(key) ? `↓ ${formatBytes(downloadedKeys.get(key))}` : '',
  ].filter(Boolean).join(' · ');
  const rowHtml = `
  <div class="row ${dismissible ? 'swipe-content' : ''} ${played.has(key) ? 'played' : ''}" data-ep-row="${esc(key)}">
    ${episodeArtButton(ep, show, key, isPlaying)}
    <button class="grow" style="border:0;background:transparent;text-align:left;cursor:pointer;font:inherit;color:inherit;padding:0"
      data-action="open-episode" data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}">
      <span class="title">${esc(ep.title)}${played.has(key) ? ' <span class="badge soft">played</span>' : ''}</span>
      <span class="sub">${esc(meta)}</span>
      ${pct ? `<span class="progressline"><span style="width:${pct}%"></span></span>` : ''}
    </button>
    <span class="ep-actions">
      <button class="ep-icon ${isQueued(ep) ? 'on queued' : ''}" data-action="queue-episode" data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}" aria-pressed="${isQueued(ep)}" aria-label="${isQueued(ep) ? 'Queued — tap to remove from queue' : 'Add to queue'}" title="${isQueued(ep) ? 'Queued' : 'Add to queue'}">${isQueued(ep) ? '✓' : '＋'}</button>
      <button class="ep-icon ${downloadedKeys.has(key) ? 'on downloaded' : ''} ${downloading.has(key) ? 'downloading' : ''}" data-action="download-episode"
        data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}"
        aria-label="${downloadedKeys.has(key) ? 'Downloaded' : downloading.has(key) ? 'Downloading' : 'Download for offline'}" title="${downloadedKeys.has(key) ? 'Downloaded' : 'Download for offline'}">${downloadedKeys.has(key) ? '✓' : downloading.has(key) ? '◌' : '↓'}</button>
      ${dismissible ? `<button class="ep-icon" data-action="dismiss-episode" data-key="${esc(key)}"
        data-dismiss-context="${esc(dismissContext)}"
        aria-label="Dismiss from ${esc(dismissContext)}" title="Dismiss from ${esc(dismissContext)}">✕</button>` : ''}
    </span>
  </div>`;
  // Dismissible rows (Continue listening, Latest) get the MWG
  // scroll-snap swipe track; show-page rows render as before.
  return dismissible
    ? `<div class="swipe-row" data-dismiss-key="${esc(key)}" data-dismiss-title="${esc(ep.title)}" data-dismiss-context="${esc(dismissContext)}"><div class="swipe-track">${rowHtml}</div></div>`
    : rowHtml;
}

// Registry so row buttons can find full episode/show objects by key.
const episodeRegistry = new Map(); // key -> {ep, show}
function registerEpisodes(episodes, show) {
  for (const ep of episodes) episodeRegistry.set(episodeKey(ep), { ep, show });
}
const showRegistry = new Map(); // feedUrl -> show
function registerShows(shows) {
  for (const s of shows) if (s?.feedUrl) showRegistry.set(s.feedUrl, s);
}


// ------------------------------------------------------------ radio streams
// SomaFM channels + manual stream URLs. A stream subscription is
// { id, somaId, title, description, genre, image, playlistUrl,
// streamUrl, streamUrls, source, link, addedAt }; playback reuses the live
// player mode via an episode-like { live: true, stream: true }.
// SomaFM's channels.json is CORS-enabled; .pls playlists resolve
// lazily (all hosts kept as fallbacks) on card intent, the SomaFM
// category page, and at subscribe/add time — not on Discover load.
const SOMA_CHANNELS_URL = 'https://somafm.com/channels.json';
let somaState = { channels: null, error: '', loading: false };
const streamRegistry = new Map(); // stream id -> stream record (cards/rows)

function registerStreams(list) {
  for (const stream of list || []) streamRegistry.set(stream.id, stream);
}
function isStreamSubscribed(id) {
  return streams.some((stream) => stream.id === id);
}
async function loadSomaChannels() {
  if (somaState.channels || somaState.loading) return somaState.channels;
  somaState.loading = true;
  try {
    const res = await fetch(SOMA_CHANNELS_URL, {
      credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) throw new Error(`SomaFM returned HTTP ${res.status}.`);
    somaState.channels = mapSomaChannels(await res.json());
    somaState.error = '';
    registerStreams(somaState.channels);
    // Do NOT pre-resolve every channel's .pls here: that fired ~51
    // playlist fetches on every Discover load for channels nobody
    // tapped. A channel's playlist resolves on intent instead —
    // pointerdown/focus on its card (see the intent listeners), the
    // SomaFM category page, subscribe, or the play tap itself.
  } catch (e) {
    somaState.error = e.message || 'SomaFM channels unavailable right now.';
    somaState.channels = [];
  } finally {
    somaState.loading = false;
  }
  if (route.name === 'discover') render();
  return somaState.channels;
}

/** Store resolved direct URLs (+ fallbacks) on every copy of a stream. */
function applyStreamUrls(stream, urls) {
  const clean = normalizeStreamUrls(urls);
  if (!clean.length) return clean;
  stream.streamUrls = clean;
  stream.streamUrl = clean[0];
  const registered = streamRegistry.get(stream.id);
  if (registered && registered !== stream) {
    registered.streamUrls = clean;
    registered.streamUrl = clean[0];
  }
  const subscribed = streams.find((item) => item.id === stream.id);
  if (subscribed && subscribed !== stream) {
    subscribed.streamUrls = clean;
    subscribed.streamUrl = clean[0];
    saveStreams();
  }
  return clean;
}

/**
 * Resolve a stream record to direct audio URLs, playlist order
 * preserved as host fallbacks. Playlist URLs (.pls/.m3u) are
 * fetched and parsed (direct first, own proxy on CORS failure — a
 * playlist is just a text file). Direct/HLS URLs pass through.
 * Throws user-readable. Callers pre-resolve on intent/category/
 * subscribe/add; play taps use the stored URLs synchronously when
 * available and resolve here otherwise.
 */
async function resolveStreamUrls(stream) {
  const known = normalizeStreamUrls(stream.streamUrls, stream.streamUrl);
  if (known.length) return applyStreamUrls(stream, known);
  if (!stream.playlistUrl) throw new Error('This stream has no playable URL.');
  const classified = classifyStreamUrl(stream.playlistUrl);
  if (classified.kind === 'invalid') throw new Error(classified.error);
  if (classified.kind !== 'playlist') return applyStreamUrls(stream, [stream.playlistUrl]);
  let text;
  try {
    ({ text } = await fetchFeedText(stream.playlistUrl, {
      proxyTemplate: settings.feedProxyUrl, maxBytes: 200_000,
    }));
  } catch (e) {
    throw new Error(`Could not read that stream playlist from the browser (${e.message}). The playlist host may not allow browsers to read it; a feed proxy in Settings → Advanced can fetch it, or use the direct stream URL instead.`);
  }
  const entries = classified.format === 'pls' ? parsePls(text) : parseM3u(text);
  const urls = playlistStreamUrls(entries);
  if (!urls.length) {
    throw new Error(entries.length
      ? 'That playlist only lists http:// streams, which browsers block as mixed content on an HTTPS page.'
      : 'That playlist did not contain a stream URL.');
  }
  return applyStreamUrls(stream, urls);
}

async function resolveStreamUrl(stream) {
  return (await resolveStreamUrls(stream))[0];
}

// Background playlist pre-resolution, small concurrency pool.
// Failures are silent here: the play tap retries resolution and
// surfaces the error then.
const streamPrefetching = new Set();
function prefetchStreamUrls(list) {
  const queue = (list || []).filter((stream) => stream?.playlistUrl
    && !normalizeStreamUrls(stream.streamUrls, stream.streamUrl).length
    && !streamPrefetching.has(stream.id));
  for (const stream of queue) streamPrefetching.add(stream.id);
  const worker = async () => {
    while (queue.length) {
      const stream = queue.shift();
      try { await resolveStreamUrls(stream); } catch { /* tap retries */ }
      streamPrefetching.delete(stream.id);
    }
  };
  for (let i = 0; i < Math.min(4, queue.length); i += 1) worker();
}

function streamEpisode(stream, urls) {
  const clean = normalizeStreamUrls(urls, stream.streamUrl);
  return {
    guid: `stream:${stream.id}`,
    title: stream.title,
    audioUrl: clean[0] || '',
    streamUrls: clean,
    audioType: '',
    image: stream.image || '',
    description: stream.description || '',
    live: true,
    stream: true,
    streamId: stream.id,
    source: stream.source,
  };
}
function streamShow(stream) {
  return {
    title: stream.source === 'somafm' ? 'SomaFM' : stream.title,
    author: stream.genre || (stream.source === 'somafm' ? 'SomaFM' : 'Live stream'),
    feedUrl: '',
    image: stream.image || '',
    link: stream.link || '',
    description: stream.description || '',
  };
}

/**
 * Start a stream whose URLs are already resolved. Everything up to
 * play() is synchronous in the tap handler (src set inside
 * playLiveWithFallbacks → attemptLiveUrl), preserving iOS's
 * user-gesture allowance. Host fallbacks + no-progress stall windows are
 * handled there; busy state shows while connecting.
 */
function startStream(stream, urls) {
  if (liveAttemptInFlight?.key === `stream:${stream.id}`
    && current && episodeKey(current.ep) === `stream:${stream.id}`) {
    return liveAttemptInFlight.promise;
  }
  saveCurrentProgress();
  const ep = streamEpisode(stream, urls);
  current = { ep: snapshotEpisode(ep), show: snapshotShow(streamShow(stream)) };
  processDeferredRetentionDeletes();
  currentChaptersKey = episodeKey(ep);
  currentChapters = [];
  if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
  if (progress[episodeKey(ep)]) { delete progress[episodeKey(ep)]; saveProgress(); }
  setMediaSession();
  updatePlayerUi();
  render();
  const attemptKey = episodeKey(current.ep);
  const attempt = playLiveWithFallbacks(current.ep);
  attempt.then(async (ok) => {
    // Toast on every failure except the user pausing this attempt
    // or a newer attempt superseding it. (Previously gated on the
    // last diagnostic, so a stale 'paused' record suppressed the
    // toast and failures were silent.)
    const outcome = lastLiveOutcome?.key === attemptKey ? lastLiveOutcome.result : '';
    if (!ok && outcome !== 'paused' && outcome !== 'superseded') {
      toast('Live stream could not start. It may have ended, or the stream host is unreachable.', 6000);
    }
    setMediaSession();
    persistNowPlaying();
    updatePlayerUi();
    render();
  });
  return attempt;
}

async function playStream(stream) {
  const key = `stream:${stream.id}`;
  if (current && episodeKey(current.ep) === key) {
    if (liveAttemptInFlight?.key === key) {
      await liveAttemptInFlight.promise;
    } else {
      togglePlay();
    }
    render();
    return;
  }
  const known = normalizeStreamUrls(stream.streamUrls, stream.streamUrl);
  if (known.length) {
    // Synchronous path: no await before src/play().
    await startStream(stream, known);
    return;
  }
  // Not pre-resolved yet (prefetch still running or failed): resolve
  // now and store for next time. This tap may lose the iOS gesture
  // allowance, but the stored URLs make the next tap synchronous.
  let urls;
  try {
    urls = await resolveStreamUrls(stream);
  } catch (e) {
    toast(e.message, 8000, { error: true });
    return;
  }
  await startStream(stream, urls);
}
function subscribeStream(stream) {
  if (isStreamSubscribed(stream.id)) return;
  const previousCount = subscriptions.length + streams.length;
  const record = { ...stream, addedAt: new Date().toISOString() };
  streams.push(record);
  registerStreams([record]);
  saveStreams();
  // Resolve the playlist in the background and persist the direct
  // URLs + fallbacks on the subscription, so Library play taps are
  // synchronous from the start.
  prefetchStreamUrls([record]);
  requestPersistentStorageAfterFirstSubscription(previousCount);
  toast(`Subscribed to ${stream.title}. Find it under Streams in your Library.`);
}
function unsubscribeStream(id) {
  const stream = streams.find((s) => s.id === id);
  streams = streams.filter((s) => s.id !== id);
  saveStreams();
  toast(`Removed ${stream?.title || 'stream'} from your Library.`);
}
function streamCard(stream) {
  registerStreams([stream]);
  const key = `stream:${stream.id}`;
  const isPlaying = episodeIsPlaying(key, { guid: key, audioUrl: stream.streamUrl });
  const subscribed = isStreamSubscribed(stream.id);
  return `
  <div class="showcard livecard streamcard">
    <button class="live-open" data-action="play-stream" data-stream-id="${esc(stream.id)}"
      aria-label="${isPlaying ? 'Pause' : 'Play'} ${esc(stream.title)}">
      <span class="liveart">
        <img src="${esc(pickArtwork(stream.image) || 'icon.svg')}" alt="" loading="lazy" decoding="async">
        <span class="badge live-badge">● LIVE</span>
      </span>
      <span class="title">${esc(stream.title)}</span>
      <span class="sub">${esc(stream.genre || 'SomaFM')}</span>
    </button>
    <button class="liveplay" data-action="play-stream" data-stream-id="${esc(stream.id)}"
      data-play-state-key="${esc(key)}" data-play-label="▶" data-pause-label="❚❚"
      data-play-aria="Play ${esc(stream.title)}" data-pause-aria="Pause ${esc(stream.title)}"
      aria-label="${isPlaying ? 'Pause' : 'Play'} ${esc(stream.title)}">${isPlaying ? '❚❚' : '▶'}</button>
    <button class="btn small stream-sub ${subscribed ? '' : 'primary'}" data-action="toggle-stream-subscribe"
      data-stream-id="${esc(stream.id)}">${subscribed ? 'Subscribed' : 'Subscribe'}</button>
  </div>`;
}
function somaSectionHtml() {
  const head = sectionHeadHtml('soma', '', ' <span class="badge live-badge">● LIVE</span>');
  if (somaState.channels === null) return `${head}<p class="spinner">Loading SomaFM channels…</p>`;
  if (!somaState.channels.length) {
    return `${head}<p class="muted">SomaFM channels unavailable right now.${somaState.error ? ` (${esc(somaState.error)})` : ''}</p>`;
  }
  return `${head}
    <div class="hscroll" data-scroll-key="somafm">${somaState.channels.map(streamCard).join('')}</div>
    <p class="muted small">Listener-supported internet radio from <a href="https://somafm.com" target="_blank" rel="noopener noreferrer">SomaFM</a>. Tap a channel to listen live, Subscribe to keep it in your Library.</p>`;
}
function streamRow(stream) {
  registerStreams([stream]);
  const key = `stream:${stream.id}`;
  const isPlaying = episodeIsPlaying(key, { guid: key, audioUrl: stream.streamUrl });
  const meta = [
    stream.source === 'somafm' ? 'SomaFM' : 'Live stream',
    stream.genre,
    stream.description,
  ].filter(Boolean).join(' · ');
  return `
  <div class="row" data-stream-row="${esc(stream.id)}">
    <button class="ep-play ${isPlaying ? 'playing' : ''}" data-action="play-stream"
      data-stream-id="${esc(stream.id)}" data-key="${esc(key)}"
      aria-label="${isPlaying ? 'Pause' : 'Play'} ${esc(stream.title)}">
      <img class="ep-art" src="${esc(pickArtwork(stream.image) || 'icon.svg')}" alt="" loading="lazy" decoding="async">
      <span class="ep-art-badge" aria-hidden="true">${isPlaying ? PAUSE_ICON : PLAY_ICON}</span>
    </button>
    <span class="grow">
      <span class="title">${esc(stream.title)}<span class="badge live-badge">● LIVE</span></span>
      <span class="sub">${esc(meta)}</span>
    </span>
    <span class="ep-actions">
      <button class="ep-icon" data-action="remove-stream" data-stream-id="${esc(stream.id)}"
        aria-label="Remove ${esc(stream.title)} from Streams" title="Remove stream">✕</button>
    </span>
  </div>`;
}

// ------------------------------------------------------------ live shows
// Podcast Robot live_now (keyless). Items are episode-like with
// live: true; the show snapshot is built from feedTitle/feedId/image
// because live_now does not carry a feed URL.
const liveRegistry = new Map(); // episodeKey -> {ep, show}
const liveFeedUrlCache = new Map(); // feedId (string) -> feedUrl, session only
const liveOpening = new Set(); // episodeKeys currently resolving a show page
function registerLive(items) {
  for (const ep of items) {
    liveRegistry.set(episodeKey(ep), {
      ep,
      show: {
        feedId: ep.feedId ?? null,
        title: ep.feedTitle || ep.title,
        author: '',
        feedUrl: ep.feedUrl || '',
        image: ep.image || '',
        itunesId: ep.itunesId ?? null,
      },
    });
  }
}
function liveForFeedId(feedId) {
  if (!feedId || !discoverState.live?.length) return null;
  return discoverState.live.find((item) => String(item.feedId) === String(feedId)) || null;
}
// Auto-refresh cadence: a 60s cycle rebuilt Discover mid-swipe and
// reset the carousel (user report 2026-12-24). Five minutes is plenty
// for "who is live"; the Refresh button forces an immediate check.
const LIVE_TTL = 5 * 60 * 1000;
// After the user touches a carousel, automatic refresh waits this
// long past the last interaction instead of landing mid-swipe.
const LIVE_QUIET_MS = 30 * 1000;
let liveLoading = false;
let liveLastInteractionAt = 0;
let liveRetryTimer = null;
function markCarouselInteraction(event) {
  if (event.target?.closest?.('.hscroll')) liveLastInteractionAt = Date.now();
}
// Delegated once on the view container; survives render() rebuilds
// because #view itself is never replaced. pointerup/touchend stamp
// the release, so the quiet window runs from the end of the swipe
// (momentum included), not just its start.
for (const type of ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'wheel']) {
  viewEl.addEventListener(type, markCarouselInteraction, { passive: true });
}
function scheduleLiveRetry() {
  if (liveRetryTimer) return;
  const wait = Math.max(250, liveLastInteractionAt + LIVE_QUIET_MS - Date.now() + 250);
  liveRetryTimer = setTimeout(() => {
    liveRetryTimer = null;
    if (!document.hidden && ['discover', 'library'].includes(route.name)) loadLive();
  }, wait);
}
async function loadLive({ force = false, manual = false } = {}) {
  if (liveLoading) {
    if (manual) toast('Already refreshing live shows…');
    return false;
  }
  if (force && liveRetryTimer) { clearTimeout(liveRetryTimer); liveRetryTimer = null; }
  if (!force && discoverState.live !== null && Date.now() - discoverState.liveAt < LIVE_TTL) return false;
  // Defer automatic refresh while the user is swiping a carousel.
  // First load (live === null) and manual Refresh are never deferred.
  if (!force && discoverState.live !== null
      && shouldDeferLiveRefresh(liveLastInteractionAt, Date.now(), LIVE_QUIET_MS)) {
    scheduleLiveRetry();
    return false;
  }
  liveLoading = true;
  setRefreshState('live', 'busy', {
    announce: manual ? 'Refreshing live shows…' : '',
    restoreFocus: manual,
  });
  const wasUnloaded = discoverState.live === null;
  let changed = true;
  let ok = false;
  try {
    const items = await robot.liveNow(50); // fetch extra; dedupe may drop repeats, UI shows 20
    // Same shows in the same order: stamp the check and skip the
    // re-render entirely, so nothing on screen moves. First load and
    // manual Refresh always render (spinner -> result, tap feedback).
    changed = force || wasUnloaded
      || liveItemsSignature(items) !== liveItemsSignature(discoverState.live)
      || Boolean(discoverState.liveError && !items.length);
    discoverState.live = items;
    discoverState.liveError = '';
    discoverState.liveAt = Date.now();
    discoverState.liveUpdatedAt = discoverState.liveAt;
    registerLive(items);
    ok = true;
    setRefreshState('live', 'success');
    if (manual) {
      toast(items.length
        ? `Live shows refreshed — ${items.length} live now.`
        : 'Live shows refreshed — none live right now.');
    }
  } catch (e) {
    // Keep any previously loaded items; otherwise show an honest
    // unavailable notice with Refresh instead of hiding the section.
    // liveAt is stamped so the auto-refresh retries after the TTL.
    changed = force || wasUnloaded || !discoverState.live?.length;
    if (discoverState.live === null) discoverState.live = [];
    discoverState.liveError = e?.message || 'Live shows unavailable right now.';
    discoverState.liveAt = Date.now();
    setRefreshState('live', 'error');
    if (manual) {
      toast(discoverState.live.length
        ? 'Could not refresh live shows. Showing the last loaded list.'
        : 'Could not refresh live shows right now. Tap Refresh to try again.', 5000, { error: true });
    }
  } finally {
    liveLoading = false;
  }
  if (changed && ['discover', 'library', 'show'].includes(route.name)) render();
  else syncRefreshUi();
  return ok;
}
// Open the show page for a live card. live_now carries no feed URL,
// so resolve it via Robot get_podcast(feedId), cached per session.
// The show page's listen-live banner matches by feedId, so playback
// stays one tap away there. Failure: toast and stay in Discover.
async function openLiveShow(key) {
  const entry = liveRegistry.get(key);
  if (!entry || liveOpening.has(key)) return;
  const ep = entry.ep;
  if (ep.feedUrl) { openShow(ep.feedUrl); return; }
  if (ep.feedId == null || ep.feedId === '') {
    toast('That live show cannot be opened. Tap ▶ to listen.');
    return;
  }
  const cacheKey = String(ep.feedId);
  const cached = liveFeedUrlCache.get(cacheKey);
  if (cached) { openShow(cached); return; }
  liveOpening.add(key);
  render();
  try {
    const show = await robot.podcast(ep.feedId);
    if (!show?.feedUrl) throw new Error('No feed URL for live show.');
    liveFeedUrlCache.set(cacheKey, show.feedUrl);
    registerShows([show]);
    entry.show = { ...entry.show, ...show };
    openShow(show.feedUrl);
  } catch {
    toast('Could not open that show right now. Tap ▶ to listen live.');
  } finally {
    liveOpening.delete(key);
    if (route.name === 'discover') render();
  }
}
function liveCard(ep) {
  const key = episodeKey(ep);
  const isPlaying = episodeIsPlaying(key, ep);
  const started = ep.start || ep.published;
  const startedText = started
    ? `started ${new Date(started).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
    : '';
  const opening = liveOpening.has(key);
  return `
  <div class="showcard livecard">
    <button class="live-open" data-action="open-live-show" data-key="${esc(key)}"
      ${opening ? 'disabled aria-busy="true"' : ''}
      aria-label="Open ${esc(ep.feedTitle || ep.title)}">
      <span class="liveart">
        <img src="${esc(episodeArtwork(ep, null))}" alt="" loading="lazy" decoding="async">
        <span class="badge live-badge">● LIVE</span>
      </span>
      <span class="title">${esc(ep.title)}</span>
      <span class="sub">${opening ? 'Opening…' : `${esc(ep.feedTitle || '')}${startedText ? ` · ${esc(startedText)}` : ''}`}</span>
    </button>
    <button class="liveplay" data-action="play-live" data-key="${esc(key)}"
      data-play-state-key="${esc(key)}" data-play-label="▶" data-pause-label="❚❚"
      data-play-audio="${esc(ep.audioUrl || '')}"
      data-play-aria="Play live ${esc(ep.title)}" data-pause-aria="Pause live ${esc(ep.title)}"
      aria-label="${isPlaying ? 'Pause' : 'Play'} live ${esc(ep.title)}">${isPlaying ? '❚❚' : '▶'}</button>
  </div>`;
}
function liveSectionHtml() {
  const live = discoverState.live;
  const head = `<h2 class="section-head"><button class="section-title" data-action="open-category" data-kind="live"
      aria-label="See all live shows">Live now${live?.length ? ' <span class="badge live-badge">● LIVE</span>' : ''}</button>
      <button class="see-all" data-action="open-category" data-kind="live">See all ›</button>
      <span style="float:right">${refreshButtonHtml('live', 'refresh-live')}</span></h2>`;
  const updated = discoverState.liveUpdatedAt
    ? `<p class="muted small live-updated">Live list updated ${esc(new Date(discoverState.liveUpdatedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }))}.</p>`
    : '';
  if (live === null) return `${head}<p class="spinner">Checking who is live…</p>`;
  if (!live.length) {
    return head + (discoverState.liveError
      ? '<p class="muted">Live shows unavailable right now. Tap Refresh to try again.</p>'
      : '<p class="muted">No live shows right now.</p>') + updated;
  }
  return `${head}
    ${discoverState.liveError ? '<p class="muted small">Could not refresh live shows just now; showing the last loaded list.</p>' : ''}
    <div class="hscroll" data-scroll-key="live">${live.slice(0, 20).map(liveCard).join('')}</div>
    <p class="muted small">Live podcast streams, via Podcast Robot. Tap a show to open it, or ▶ to listen now.</p>
    ${updated}`;
}

function libraryView() {
  registerShows(subscriptions);
  const continueList = Object.values(progress)
    .filter((p) => p.ep && p.pos > 10 && !played.has(episodeKey(p.ep)))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 10);
  for (const p of continueList) episodeRegistry.set(episodeKey(p.ep), { ep: p.ep, show: p.show });

  const allLatest = subscriptions
    .map((sub) => ({ sub, ep: latestByFeed[sub.feedUrl] }))
    .filter((x) => x.ep);
  const latestList = filterDismissedLatest(allLatest, dismissedLatest)
    .sort((a, b) => String(b.ep.published).localeCompare(String(a.ep.published)))
    .slice(0, 30);
  for (const { sub, ep } of latestList) episodeRegistry.set(episodeKey(ep), { ep, show: sub });

  const streamsHtml = streams.length
    ? `<h2>Streams (${streams.length})</h2>${streams.map(streamRow).join('')}`
    : '';
  if (!subscriptions.length) {
    return `${streamsHtml}
    <div class="empty">
      <h3>No subscriptions yet</h3>
      <p>Import an OPML file from another podcast app, search in Discover, or add a show by its RSS feed URL. Everything is stored only on this device.</p>
      <div class="actions">
        <button class="btn primary" data-action="import-opml">Import OPML</button>
        <button class="btn" data-action="goto" data-tab="discover">Discover shows</button>
        <button class="btn" data-action="goto" data-tab="settings">Add by RSS URL</button>
      </div>
      <p class="muted small">Tip: you can also drag and drop an .opml file anywhere on this page.</p>
    </div>`;
  }

  const newCount = subscriptions.filter((s) => isNewEpisode(s.feedUrl)).length;
  return `
    ${continueList.length ? `<h2 id="continueHeading" tabindex="-1">Continue listening</h2>${continueList.map((p) => episodeRow(p.ep, p.show, { showName: true, dismissible: 'Continue listening' })).join('')}` : ''}
    <h2 id="latestHeading" tabindex="-1">Latest episodes ${newCount ? `<span class="badge">${newCount} new</span>` : ''}
      <span style="float:right">${refreshButtonHtml('latest', 'refresh-latest')}</span></h2>
    ${lastCheckAt ? `<p class="muted small last-checked">Last checked ${esc(new Date(lastCheckAt).toLocaleString())}. A static web app can only check while it is open.</p>` : ''}
    ${latestList.length
      ? latestList.map(({ sub, ep }) => episodeRow(ep, sub, { showName: true, dismissible: true })).join('')
      : allLatest.length
        ? '<p class="muted">No latest episodes to show. Dismissed episodes remain on each show page.</p>'
        : '<p class="muted">No episode data yet. Tap “Check now” to fetch the latest episode from each subscribed feed.</p>'}
    <h2>Subscriptions (${subscriptions.length})</h2>
    <div class="hscroll" data-scroll-key="subscriptions">${subscriptions
      .toSorted((a, b) => a.title.localeCompare(b.title))
      .map(showCard).join('')}</div>
    ${subscriptions.map((sub) => `
      <button class="row" data-action="open-show" data-feed="${esc(sub.feedUrl)}">
        <img src="${esc(pickArtwork(sub.image) || 'icon.svg')}" alt="" loading="lazy" decoding="async">
        <span class="grow">
          <span class="title">${esc(sub.title)}${liveForFeedId(sub.feedId) ? '<span class="badge live-badge">● LIVE</span>' : ''}${isNewEpisode(sub.feedUrl) ? '<span class="badge">NEW</span>' : ''}</span>
          <span class="sub">${esc(sub.author || sub.feedUrl)}</span>
        </span>
        <span aria-hidden="true">›</span>
      </button>`).join('')}
    ${streamsHtml}`;
}


// ------------------------------------------------------- category pages
// Full-page view for a Discover row (topic / Trending / Live now /
// SomaFM): heading or "See all" in Discover opens #/topic/<name>
// (etc.) with up to CATEGORY_PAGE_SIZE shows as a list — subscribe
// and play-latest actions match search results.
function categoryTitle(kind, topic) {
  return kind === 'topic' ? topic
    : kind === 'trending' ? 'Trending'
    : kind === 'live' ? 'Live now' : 'SomaFM';
}
function sectionHeadHtml(kind, topic, extra = '') {
  const title = categoryTitle(kind, topic);
  return `<h2 class="section-head"><button class="section-title" data-action="open-category"
    data-kind="${esc(kind)}" data-topic="${esc(topic || '')}"
    aria-label="See all ${esc(title)}">${esc(title)}${extra}</button>
    <button class="see-all" data-action="open-category" data-kind="${esc(kind)}"
    data-topic="${esc(topic || '')}">See all ›</button></h2>`;
}
async function loadCategory(kind, topic) {
  const key = `${kind}:${topic || ''}`;
  const existing = categoryState.get(key);
  if (existing?.loading || existing?.shows) return;
  categoryState.set(key, { shows: null, note: '', error: '', loading: true });
  try {
    if (kind === 'topic') {
      const { shows, note } = await searchShows(topicSearchQuery(topic), CATEGORY_PAGE_SIZE);
      registerShows(shows);
      categoryState.set(key, { shows, note, error: '', loading: false });
    } else if (kind === 'trending') {
      const shows = await trendingShows(CATEGORY_PAGE_SIZE);
      registerShows(shows);
      categoryState.set(key, { shows, note: '', error: '', loading: false });
    } else if (kind === 'live') {
      await loadLive({ force: true });
      categoryState.set(key, { shows: discoverState.live || [], note: '', error: discoverState.liveError || '', loading: false });
    } else {
      const channels = await loadSomaChannels();
      prefetchStreamUrls(channels || []);
      categoryState.set(key, { shows: channels || [], note: '', error: somaState.error || '', loading: false });
    }
  } catch (e) {
    categoryState.set(key, { shows: [], note: '', error: e.message || 'Could not load this category.', loading: false });
  }
  if (route.name === 'category' && route.kind === kind && (route.topic || '') === (topic || '')) render();
}
function openCategory(kind, topic = '') {
  try { history.pushState(null, '', categoryHash(kind, topic)); } catch { /* file:// */ }
  navigate({ name: 'category', kind, topic });
  loadCategory(kind, topic);
}
function categoryShowRow(show) {
  return `
    <div class="row" style="cursor:default">
      <img src="${esc(pickArtwork(show.image) || 'icon.svg')}" alt="" loading="lazy" decoding="async">
      <button class="grow" style="border:0;background:transparent;text-align:left;cursor:pointer;font:inherit;color:inherit;padding:0"
        data-action="open-show" data-feed="${esc(show.feedUrl)}">
        <span class="title">${esc(show.title)}${liveForFeedId(show.feedId) ? '<span class="badge live-badge">● LIVE</span>' : ''}</span>
        <span class="sub">${esc(show.author || '')}${show.episodeCount ? ` · ${show.episodeCount} episodes` : ''}</span>
        ${show.description ? `<span class="desc">${esc(show.description)}</span>` : ''}
      </button>
      <span class="ep-actions">
        <button class="ep-icon" data-action="play-latest-show" data-feed="${esc(show.feedUrl)}"
          aria-label="Play latest episode of ${esc(show.title)}" title="Play latest episode">▶</button>
        <button class="btn small ${isSubscribed(show.feedUrl) ? '' : 'primary'}" data-action="toggle-subscribe" data-feed="${esc(show.feedUrl)}">
          ${isSubscribed(show.feedUrl) ? 'Subscribed' : 'Subscribe'}</button>
      </span>
    </div>`;
}
function categoryView() {
  const { kind, topic } = route;
  const title = categoryTitle(kind, topic);
  const st = categoryState.get(`${kind}:${topic || ''}`);
  let html = `<h2 class="category-title">${esc(title)}${kind === 'live' || kind === 'soma' ? ' <span class="badge live-badge">● LIVE</span>' : ''}</h2>`;
  if (!st || st.loading) return html + '<p class="spinner" role="status">Loading…</p>';
  if (st.note) html += `<div class="notice"><p style="margin:0">${esc(st.note)}</p></div>`;
  if (!st.shows?.length) {
    return html + `<p class="muted">${esc(st.error || 'Nothing found in this category right now.')}</p>
      <div class="actions"><button class="btn" data-action="retry-category">Try again</button></div>`;
  }
  html += `<p class="muted small">${st.shows.length} ${kind === 'soma' ? 'channels' : kind === 'live' ? 'live shows' : 'shows'}</p>`;
  if (kind === 'live') html += `<div class="cardgrid">${st.shows.map(liveCard).join('')}</div>`;
  else if (kind === 'soma') html += `<div class="cardgrid">${st.shows.map(streamCard).join('')}</div>
    <p class="muted small">Listener-supported internet radio from <a href="https://somafm.com" target="_blank" rel="noopener noreferrer">SomaFM</a>.</p>`;
  else html += st.shows.map(categoryShowRow).join('');
  return html;
}

function discoverView() {
  const { query, results, note, topics, trending, trendingError } = discoverState;
  let html = `
    <form id="searchForm" class="searchbar">
      <label class="sr-only" for="searchInput">Search podcasts</label>
      <input type="search" id="searchInput" placeholder="Search podcasts…" value="${esc(query)}" autocomplete="off" enterkeyhint="search">
      <button class="btn primary" type="submit">Search</button>
    </form>`;
  if (results !== null) {
    const somaMatches = somaSearchMatches(somaState.channels || [], query);
    if (somaMatches.length) {
      html += `<h2>SomaFM <span class="badge live-badge">● LIVE</span></h2>
        <div class="hscroll" data-scroll-key="somafm-search">${somaMatches.map(streamCard).join('')}</div>`;
    }
    if (note) html += `<div class="notice"><p style="margin:0">${esc(note)}</p></div>`;
    html += results.length
      ? results.map(categoryShowRow).join('')
      : (somaMatches.length ? '' : '<p class="muted">No shows found for that search.</p>');
    return html;
  }
  html += liveSectionHtml();
  html += sectionHeadHtml('trending');
  if (trending?.length) {
    html += `<div class="hscroll" data-scroll-key="trending">${trending.map(showCard).join('')}</div>`;
  } else if (trendingError) {
    html += `<p class="muted">${esc(trendingError)}</p>`;
  } else {
    html += '<p class="spinner">Loading trending…</p>';
  }
  for (const topic of settings.topics) {
    const shows = topics.get(topic);
    html += sectionHeadHtml('topic', topic);
    if (shows?.length) html += `<div class="hscroll" data-scroll-key="topic:${esc(topic)}">${shows.map(showCard).join('')}</div>`;
    else if (shows) html += '<p class="muted">Nothing found.</p>';
    else html += '<p class="spinner">Loading…</p>';
  }
  html += '<p class="muted small">Topics are editable in Settings.</p>';
  // SomaFM last (user request 2026-12-29): podcasts first, radio
  // at the very bottom of Discover.
  html += somaSectionHtml();
  return html;
}

async function loadDiscover() {
  loadLive();
  loadSomaChannels();
  if (discoverState.results !== null) return;
  if (!discoverState.trending && !discoverState.trendingError) {
    trendingShows(20)
      .then((shows) => { discoverState.trending = shows; registerShows(shows); if (route.name === 'discover') render(); })
      .catch((e) => {
        discoverState.trendingError = e.kind === 'origin'
          ? 'Trending is unavailable: Podcast Robot does not accept browser requests from this site. Topic rows below still work. (Optional: your own Podcast Index API key in Settings also enables trending.)'
          : `Trending unavailable right now (${e.message}). Topic rows below still work.`;
        if (route.name === 'discover') render();
      });
  }
  for (const topic of settings.topics) {
    if (discoverState.topics.has(topic)) continue;
    try {
      const { shows } = await searchShows(topicSearchQuery(topic), 12);
      discoverState.topics.set(topic, shows);
      registerShows(shows);
    } catch {
      discoverState.topics.set(topic, []);
    }
    if (route.name === 'discover') render();
  }
}

function liveBannerHtml(show) {
  const fromRss = show.liveItem?.audioUrl ? show.liveItem : null;
  const fromRobot = liveForFeedId(show.feedId);
  const ep = fromRss || fromRobot;
  if (!ep) return '';
  if (fromRss) {
    liveRegistry.set(episodeKey(ep), { ep, show });
  }
  const key = episodeKey(ep);
  const isPlaying = episodeIsPlaying(key);
  return `<div class="notice livebanner">
    <p style="margin:0"><span class="badge live-badge">● LIVE</span>
      <strong>${esc(ep.title)}</strong> is streaming now.</p>
    <div class="actions">
      <button class="btn primary" data-action="play-live" data-key="${esc(key)}"
        data-play-state-key="${esc(key)}" data-play-label="▶ Listen live" data-pause-label="❚❚ Pause live">${isPlaying ? '❚❚ Pause live' : '▶ Listen live'}</button>
        data-play-audio="${esc(ep.audioUrl || '')}"
    </div>
  </div>`;
}

// Best-effort: read the feed directly for a podcast:liveItem the Robot
// episode list does not carry. Silent on CORS/network failure; the
// live_now feedId match above still badges known-live shows.
async function checkShowLiveItem(show) {
  if (!show?.feedUrl || show.liveItem) return;
  try {
    const { show: rssShow } = await fetchRss(show.feedUrl);
    if (rssShow.liveItem && showState.show?.feedUrl === show.feedUrl) {
      showState.show = { ...showState.show, liveItem: rssShow.liveItem };
      if (route.name === 'show' && route.feedUrl === show.feedUrl) render();
    }
  } catch { /* feed blocked or offline: no badge from RSS */ }
}

function showView() {
  const { show, data, error, loading } = showState;
  if (!show) return '<p class="spinner">Loading show…</p>';
  const subscribed = isSubscribed(show.feedUrl);
  const episodes = data?.episodes || [];
  const page = episodePage(episodes.length,
    showEpisodePage.feedUrl === show.feedUrl ? showEpisodePage.visibleCount : EPISODE_PAGE_SIZE);
  const visibleEpisodes = episodes.slice(0, page.visible);
  const latestKey = episodes.length ? episodeKey(episodes[0]) : '';
  const latestPlaying = episodeIsPlaying(latestKey, episodes[0]);
  const latestCurrent = episodes.length ? isCurrentEpisode(latestKey, episodes[0]) : false;
  if (visibleEpisodes.length) registerEpisodes(visibleEpisodes, data.show);
  return `
    <div class="showhead">
      <div class="artwrap">
        <img src="${esc(pickArtwork(show.image) || 'icon.svg')}" alt="Artwork for ${esc(show.title)}" decoding="async" fetchpriority="high">
        ${safeHttpUrl(show.funding?.url) ? `<a class="fundingbtn" href="${esc(safeHttpUrl(show.funding.url))}" target="_blank" rel="noopener noreferrer">♥︎ ${esc(show.funding.message || 'Donate')}</a>` : ''}
      </div>
      <div class="meta">
        <h2>${esc(show.title)}</h2>
        <p class="muted" style="margin:0">${esc(show.author || '')}</p>
        ${show.categories?.length ? `<p class="muted small">${esc(show.categories.join(' · '))}</p>` : ''}
        <div class="actions">
          <button class="btn ${subscribed ? '' : 'primary'}" data-action="toggle-subscribe" data-feed="${esc(show.feedUrl)}">
            ${subscribed ? 'Unsubscribe' : 'Subscribe'}</button>
          ${episodes.length ? `<button class="btn" data-action="play-latest" data-feed="${esc(show.feedUrl)}"
            data-play-state-key="${esc(latestKey)}" data-play-label="▶ Latest episode"
            data-play-audio="${esc(episodes[0]?.audioUrl || '')}"
            data-current-label="▶ Resume latest episode" data-pause-label="❚❚ Pause latest episode">${latestPlaying ? '❚❚ Pause latest episode' : (latestCurrent ? '▶ Resume latest episode' : '▶ Latest episode')}</button>` : ''}
          ${safeHttpUrl(show.link) ? `<a class="btn" style="text-decoration:none" href="${esc(safeHttpUrl(show.link))}" target="_blank" rel="noopener noreferrer">Website</a>` : ''}
        </div>
      </div>
    </div>
    ${liveBannerHtml(show)}
    ${show.description ? `<p>${esc(show.description)}</p>` : ''}
    <h2>Episodes${data ? ` <span class="muted small">via ${esc(data.source)}</span>` : ''}
      <span style="float:right">${refreshButtonHtml('show', 'refresh-show', { feedUrl: show.feedUrl })}</span></h2>
    ${loading ? '<p class="spinner">Loading episodes…</p>' : ''}
    ${error ? `<div class="notice warn"><h3>Episodes unavailable</h3><p style="margin:0">${esc(error)}</p>
      <p class="small" style="margin-bottom:0">${isPrivateFeedUrl(show.feedUrl)
        ? (proxyConfigured()
          ? 'Private feed addresses are fetched directly first and, only if that fails, through your own feed proxy. They are never sent to Podcast Robot, Podcast Index, or Apple Podcasts.'
          : 'Private feed addresses stay on this device: they are only ever fetched directly from the feed host, never sent to Podcast Robot, Podcast Index, or Apple Podcasts. Settings → Advanced can add your own feed proxy for hosts that do not allow browsers to read feeds directly.')
        : 'Some feed hosts do not allow browsers to read their feeds directly, and not every show is in the Apple Podcasts directory under this exact feed URL.'}</p></div>` : ''}
    ${data?.rssError && episodes.length ? `<div class="notice"><p style="margin:0">This show's RSS feed could not be read directly from the browser, so episodes come from ${esc(data.source)}.${esc(proxyTriedNote(data.rssError))} Full show notes, chapters, transcripts, people and soundbites need the feed itself and are unavailable for this show here.</p></div>` : ''}
    ${visibleEpisodes.map((ep) => episodeRow(ep, data.show)).join('')}
    ${page.remaining ? `
      <p class="muted small show-episode-count" role="status">Showing ${page.visible} of ${episodes.length} episodes</p>
      <div class="actions show-more-episodes">
        <button class="btn" data-action="show-more-episodes">Show more episodes (${page.remaining} remaining)</button>
      </div>` : ''}
    ${show.feedUrl ? trimDisclosureHtml(show.feedUrl) : ''}`;
}

async function openShow(feedUrl) {
  if (showEpisodePage.feedUrl !== feedUrl) {
    showEpisodePage = { feedUrl, visibleCount: EPISODE_PAGE_SIZE };
  }
  const hint = showRegistry.get(feedUrl)
    || subscriptions.find((s) => s.feedUrl === feedUrl)
    || { feedUrl, title: feedUrl };
  showState = { show: hint, data: episodeCache.get(feedUrl) || null, error: '', loading: !episodeCache.has(feedUrl) };
  navigate({ name: 'show', feedUrl });
  try {
    const data = await loadShow(hint);
    showState = { show: data.show, data, error: '', loading: false };
    registerShows([data.show]);
    // Keep the stored subscription metadata fresh.
    const idx = subscriptions.findIndex((s) => normalizeFeedUrl(s.feedUrl) === normalizeFeedUrl(feedUrl));
    if (idx >= 0) {
      subscriptions[idx] = { ...subscriptions[idx], ...snapshotShow(data.show), category: subscriptions[idx].category || '' };
      saveSubs();
    }
    if (data.episodes.length) {
      latestByFeed[feedUrl] = snapshotEpisode(data.episodes[0]);
      saveLatest();
    }
    loadLive();
    if (!data.source.startsWith('RSS feed')) checkShowLiveItem(data.show);
  } catch (e) {
    showState = { show: hint, data: null, error: e.message, loading: false };
  }
  if (route.name === 'show' && route.feedUrl === feedUrl) render();
}

// Manual show-page refresh: force a fresh episode list for this feed,
// keeping the old list on screen if the refresh fails.
async function refreshShow() {
  const show = showState.show;
  if (!show?.feedUrl) return;
  if (refreshStatusFor('show') === 'busy') {
    toast('Already refreshing this show…');
    return;
  }
  if (showState.loading) {
    toast('This show is still loading…');
    return;
  }
  const feedUrl = show.feedUrl;
  setRefreshState('show', 'busy', { feedUrl, announce: `Refreshing ${show.title}…`, restoreFocus: true });
  try {
    const data = await loadShow(show, { force: true });
    registerShows([data.show]);
    const idx = subscriptions.findIndex((sub) => normalizeFeedUrl(sub.feedUrl) === normalizeFeedUrl(feedUrl));
    if (idx >= 0) {
      subscriptions[idx] = { ...subscriptions[idx], ...snapshotShow(data.show), category: subscriptions[idx].category || '' };
      saveSubs();
    }
    if (data.episodes.length) {
      latestByFeed[feedUrl] = snapshotEpisode(data.episodes[0]);
      saveLatest();
    }
    if (showState.show?.feedUrl === feedUrl) {
      const liveItem = showState.show.liveItem;
      showState = { show: liveItem ? { ...data.show, liveItem } : data.show, data, error: '', loading: false };
    }
    setRefreshState('show', 'success', { feedUrl });
    toast(`Refreshed ${data.show.title} — ${data.episodes.length} episode${data.episodes.length === 1 ? '' : 's'} via ${data.source}.`, 5000);
    if (!data.source.startsWith('RSS feed')) checkShowLiveItem(data.show);
  } catch (e) {
    if (showState.show?.feedUrl === feedUrl && !showState.data) {
      showState = { show, data: null, error: e.message, loading: false };
    }
    setRefreshState('show', 'error', { feedUrl });
    toast(`Could not refresh ${show.title}. ${showState.data ? 'Showing the last loaded episodes.' : 'Episodes are unavailable right now.'}`, 6000, { error: true });
  }
  if (route.name === 'show' && route.feedUrl === feedUrl) render();
  else syncRefreshUi();
}

// --------------------------------------------------------- episode / notes
const ALLOWED_TAGS = new Set(['P', 'BR', 'A', 'UL', 'OL', 'LI', 'STRONG', 'B', 'EM', 'I', 'U',
  'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'IMG', 'FIGURE', 'FIGCAPTION', 'HR', 'CODE', 'PRE', 'SPAN', 'DIV']);
// Removed with their contents (never unwrapped): active/foreign content
// from an untrusted feed must not survive sanitization in any form.
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM',
  'INPUT', 'BUTTON', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META', 'TITLE', 'TEXTAREA', 'SELECT']);

/** Sanitize feed HTML, then turn timestamps into tappable seek buttons. */
function renderNotesHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if (DROP_TAGS.has(child.tagName)) { child.remove(); continue; }
        // Feed H1/H2 would break the page heading outline; demote to H3.
        if (child.tagName === 'H1' || child.tagName === 'H2') {
          const h3 = doc.createElement('h3');
          h3.append(...child.childNodes);
          child.replaceWith(h3);
          walk(h3);
          continue;
        }
        if (!ALLOWED_TAGS.has(child.tagName)) {
          child.replaceWith(...child.childNodes);
          continue;
        }
        for (const attr of [...child.attributes]) {
          const keep = (child.tagName === 'A' && attr.name === 'href' && /^https?:/i.test(attr.value))
            || (child.tagName === 'IMG' && (attr.name === 'src' || attr.name === 'alt') && (attr.name !== 'src' || /^https?:/i.test(attr.value)));
          if (!keep) child.removeAttribute(attr.name);
        }
        if (child.tagName === 'A') { child.target = '_blank'; child.rel = 'noopener noreferrer'; }
        if (child.tagName === 'IMG') { child.loading = 'lazy'; child.decoding = 'async'; child.referrerPolicy = 'no-referrer'; }
        walk(child);
      }
    }
  };
  walk(doc.body);
  // Linkify timestamps in text nodes (not inside links).
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement?.closest('a')) textNodes.push(walker.currentNode);
  }
  for (const node of textNodes) {
    const segments = splitTimecodes(node.textContent);
    if (!segments.some((s) => s.seconds !== undefined)) continue;
    const frag = doc.createDocumentFragment();
    for (const seg of segments) {
      if (seg.seconds === undefined) {
        frag.appendChild(doc.createTextNode(seg.text));
      } else {
        const btn = doc.createElement('button');
        btn.className = 'seeklink';
        btn.dataset.action = 'seek-to';
        btn.dataset.seconds = String(seg.seconds);
        btn.textContent = seg.text;
        frag.appendChild(btn);
      }
    }
    node.replaceWith(frag);
  }
  return doc.body.innerHTML;
}

async function loadEpisodeNotes(ep, show) {
  episodeState.loadingNotes = true;
  episodeState.notesError = '';
  try {
    const data = await loadShow(show);
    const key = episodeKey(ep);
    const findEp = (episodes) => episodes.find((e) => episodeKey(e) === key)
      || episodes.find((e) => e.audioUrl && e.audioUrl === ep.audioUrl)
      || episodes.find((e) => e.title && ep.title && e.title.trim() === ep.title.trim());
    let fromFeed = findEp(data.episodes);
    let rssError = data.rssError;
    // Lists from Podcast Robot / Apple lack RSS-only extras. Try the feed
    // directly for notes/chapters/transcript/persons before settling.
    if (!data.source.startsWith('RSS feed') && show?.feedUrl) {
      try {
        const rss = await fetchRss(show.feedUrl);
        const rssEp = findEp(rss.episodes);
        if (rssEp) { fromFeed = rssEp; rssError = null; }
      } catch (e) {
        rssError = rssError || e;
      }
    }
    if (fromFeed) {
      episodeState.ep = { ...ep, ...fromFeed, audioUrl: ep.audioUrl || fromFeed.audioUrl };
      episodeState.notes = fromFeed.notesHtml || fromFeed.description || '';
      if (rssError) {
        episodeState.notesError = `Full show notes, chapters, transcript and people come from the RSS feed, which this browser could not read directly.${proxyTriedNote(rssError)} This episode list came from ${data.source}, so showing its description instead.`;
      }
    } else {
      episodeState.notes = ep.description || '';
      episodeState.notesError = rssError
        ? `The RSS feed could not be read directly from this browser, so full show notes, chapters and transcript are unavailable here.${proxyTriedNote(rssError)} Showing the description from the directory instead.`
        : 'This episode was not found in the current feed listing. Showing the stored description.';
    }
  } catch (e) {
    episodeState.notes = ep.description || '';
    episodeState.notesError = `Show notes could not be loaded (${e.message}). Showing the stored description.`;
  }
  episodeState.loadingNotes = false;
  if (route.name === 'episode') render();
  // Notes are in: one last scroll to them, then stop steering scroll
  // (chapters/transcript arriving later must not yank the page).
  episodeState.focusNotes = false;
  // Chapters + transcript, best effort, straight from the feed's links.
  const full = episodeState.ep;
  // If this episode is playing from a copy without a chaptersUrl
  // (directory fallback), hand the player the feed's link so its
  // ⏮/⏭ buttons can navigate chapters too.
  if (full?.chaptersUrl && current && episodeKey(current.ep) === episodeKey(full)
    && !current.ep.chaptersUrl) {
    current.ep.chaptersUrl = full.chaptersUrl;
    loadChaptersForEpisode(current.ep);
  }
  if (full?.chaptersUrl) {
    fetch(full.chaptersUrl, { credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then((r) => (r.ok ? r.json() : null)).then((json) => {
        const chapters = normalizeChapters(json?.chapters);
        if (chapters.length) {
          // Share with the player cache (updates ⏮/⏭ if playing).
          cacheChapters(full, chapters);
          if (episodeState.ep && episodeKey(episodeState.ep) === episodeKey(full)) {
            episodeState.chapters = chapters;
            if (route.name === 'episode') render();
          }
        }
      }).catch(() => {});
  }
  if (full?.transcripts?.length) {
    const pick = full.transcripts.find((t) => /plain/.test(t.type))
      || full.transcripts.find((t) => /vtt|srt/.test(t.type))
      || full.transcripts.find((t) => /json/.test(t.type))
      || full.transcripts[0];
    fetch(pick.url).then((r) => (r.ok ? r.text() : null)).then((text) => {
      if (!text) return;
      let cleaned = text;
      if (/json/.test(pick.type)) {
        try {
          const parsed = JSON.parse(text);
          const segments = parsed.segments || parsed.transcript || [];
          cleaned = segments.map((s) => s.body || s.text || '').filter(Boolean).join('\n');
        } catch { /* keep raw */ }
      } else if (/vtt|srt/.test(pick.type)) {
        cleaned = text.split('\n')
          .filter((line) => line.trim() && !/^\d+$/.test(line.trim()) && !line.includes('-->') && !/^WEBVTT/.test(line))
          .join('\n');
      }
      episodeState.transcript = cleaned.slice(0, 200000);
      if (route.name === 'episode') render();
    }).catch(() => {});
  }
}

function openEpisode(ep, show, { focusNotes = false } = {}) {
  episodeState = { ep, show, notes: null, notesError: '', chapters: null, transcript: null, loadingNotes: false, focusNotes };
  episodeRegistry.set(episodeKey(ep), { ep, show });
  navigate({ name: 'episode', key: episodeKey(ep) });
  loadEpisodeNotes(ep, show);
}

function episodeView() {
  const { ep, show, notes, notesError, chapters, transcript, loadingNotes } = episodeState;
  if (!ep) return '<p class="spinner">Loading episode…</p>';
  const key = episodeKey(ep);
  const prog = progressFor(ep);
  const persons = ep.persons || [];
  return `
    <div class="showhead">
      <div class="artwrap">
        <img src="${esc(episodeArtwork(ep, show))}" alt="" decoding="async" fetchpriority="high">
        ${safeHttpUrl(show?.funding?.url) ? `<a class="fundingbtn" href="${esc(safeHttpUrl(show.funding.url))}" target="_blank" rel="noopener noreferrer">♥︎ ${esc(show.funding.message || 'Donate')}</a>` : ''}
      </div>
      <div class="meta">
        <h2>${esc(ep.title)}</h2>
        <p class="muted" style="margin:0">
          <button data-action="open-show" data-feed="${esc(show?.feedUrl || ep.feedUrl)}"
            style="border:0;background:transparent;color:var(--accent);font:inherit;font-weight:600;cursor:pointer;padding:0">${esc(show?.title || '')}</button>
        </p>
        <p class="muted small">${esc([formatDate(ep.published), ep.durationSec ? formatDuration(ep.durationSec) : '',
          prog && !played.has(key) ? `${formatTime(prog.pos)} in` : ''].filter(Boolean).join(' · '))}</p>
        <div class="actions">
          <button class="btn primary" data-action="play-episode" data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}"
            data-play-state-key="${esc(key)}"
            data-play-audio="${esc(ep.audioUrl || '')}"
            data-play-label="${prog && !played.has(key) ? '▶ Resume' : '▶ Play'}"
            data-current-label="▶ Resume" data-pause-label="❚❚ Pause">${episodeIsPlaying(key, ep) ? '❚❚ Pause' : (prog && !played.has(key) ? '▶ Resume' : '▶ Play')}</button>
          <button class="btn ${isQueued(ep) ? 'queued' : ''}" data-action="queue-episode" data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}" aria-pressed="${isQueued(ep)}">${isQueued(ep) ? '✓ Queued' : '+ Queue'}</button>
          <button class="btn" data-action="download-episode" data-feed="${esc(show?.feedUrl || ep.feedUrl)}" data-key="${esc(key)}">
            ${downloadedKeys.has(key) ? `Downloaded (${formatBytes(downloadedKeys.get(key))})` : (downloading.has(key) ? 'Downloading…' : '↓ Download')}</button>
          <button class="btn" data-action="toggle-played" data-key="${esc(key)}">${played.has(key) ? 'Mark unplayed' : 'Mark played'}</button>
          ${safeHttpUrl(ep.link) ? `<a class="btn" style="text-decoration:none" href="${esc(safeHttpUrl(ep.link))}" target="_blank" rel="noopener noreferrer">Episode page</a>` : ''}
        </div>
      </div>
    </div>
    ${persons.length ? `<h2>People</h2><div class="persons">${persons.map((p) => `
      <span class="person">${p.img ? `<img src="${esc(pickArtwork(p.img))}" alt="" loading="lazy" decoding="async">` : ''}
      ${safeHttpUrl(p.href) ? `<a href="${esc(safeHttpUrl(p.href))}" target="_blank" rel="noopener noreferrer">${esc(p.name)}</a>` : esc(p.name)}
      ${p.role ? `<span class="muted small">${esc(p.role)}</span>` : ''}</span>`).join('')}</div>` : ''}
    ${ep.soundbites?.length ? `<h2>Soundbites</h2><div class="actions">${ep.soundbites.map((s) => `
      <button class="btn small" data-action="seek-to" data-seconds="${s.start}">▶ ${esc(s.title || formatTime(s.start))} (${formatTime(s.start)})</button>`).join('')}</div>` : ''}
    ${chapters?.length ? `<h2>Chapters</h2><ul class="chapters">${chapters.map((c) => `
      <li><button data-action="seek-to" data-seconds="${c.start}">
        <span class="tc">${formatTime(c.start)}</span><span>${esc(c.title)}</span></button></li>`).join('')}</ul>` : ''}
    <h2 id="showNotesHeading" tabindex="-1">Show notes</h2>
    ${loadingNotes ? '<p class="spinner">Loading notes from the feed…</p>' : ''}
    ${notesError ? `<div class="notice"><p style="margin:0">${esc(notesError)}</p></div>` : ''}
    ${notes ? `<div class="notes">${renderNotesHtml(notes)}</div>` : (loadingNotes ? '' : '<p class="muted">No show notes in the feed for this episode.</p>')}
    ${transcript ? `<h2>Transcript</h2><div class="transcript">${esc(transcript)}</div>` : ''}`;
}

// --------------------------------------------------------------- downloads
let downloadsList = [];
function downloadsView() {
  const total = downloadsList.reduce((sum, d) => sum + (d.size || 0), 0);
  if (!downloadsList.length) {
    return `<div class="empty"><h3>No downloads</h3>
      <p>Download episodes for offline listening inside the app — on a plane, in the mountains, anywhere without signal. Use the ↓ button on any episode.</p></div>`;
  }
  for (const d of downloadsList) episodeRegistry.set(d.key, { ep: d.ep, show: d.show });
  return `
    <p class="muted">${downloadsList.length} episode${downloadsList.length === 1 ? '' : 's'} · ${formatBytes(total)} stored on this device.</p>
    ${downloadsList.map((d) => `
      <div class="row" style="cursor:default">
        ${episodeArtButton(d.ep, d.show, d.key, episodeIsPlaying(d.key, d.ep))}
        <span class="grow">
          <span class="title">${esc(d.ep.title)}</span>
          <span class="sub">${esc(d.show?.title || '')} · ${formatBytes(d.size)} · ${formatDate(d.downloadedAt)}</span>
        </span>
        <button class="btn small danger" data-action="delete-download" data-key="${esc(d.key)}">Delete</button>
      </div>`).join('')}`;
}

// ------------------------------------------- background checks / IDB mirror
let mirrorTimer = null;
function mirrorToIdb() {
  // Service workers cannot read localStorage, so mirror what a background
  // check needs into IndexedDB: subscriptions and latest-episode state.
  clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => {
    const subs = subscriptions.map((s) => ({
      feedUrl: s.feedUrl, title: s.title, image: s.image || '', itunesId: s.itunesId || null,
    }));
    idbOp('readwrite', (store) => store.put(subs, 'subscriptions'), 'kv').catch(() => {});
    idbOp('readwrite', (store) => store.put(latestByFeed, 'latest'), 'kv').catch(() => {});
    // The proxy template may contain a secret; it mirrors only into
    // this device's IndexedDB so background checks can use it, and is
    // excluded from JSON backups like the Podcast Index key.
    idbOp('readwrite', (store) => store.put(settings.feedProxyUrl || '', 'feedProxyUrl'), 'kv').catch(() => {});
  }, 250);
}

async function readSwInbox() {
  try {
    const inbox = await idbOp('readonly', (store) => store.get('inbox'), 'kv');
    if (!inbox?.newEpisodes?.length) return;
    let added = 0;
    for (const { feedUrl, ep } of inbox.newEpisodes) {
      if (ep && episodeKey(latestByFeed[feedUrl] || {}) !== episodeKey(ep)) {
        latestByFeed[feedUrl] = ep;
        added += 1;
      }
    }
    await idbOp('readwrite', (store) => store.delete('inbox'), 'kv').catch(() => {});
    if (added) {
      saveLatest();
      toast(`${added} new episode${added === 1 ? '' : 's'} found by a background check.`);
      render();
    }
  } catch { /* no inbox */ }
}

let periodicSyncStatus = 'unknown';
async function setupPeriodicSync() {
  // Periodic Background Sync: Chromium installed PWAs only. Safari/iOS and
  // Firefox do not implement it; there, checks run on open / foreground /
  // reconnect instead. The browser decides actual timing (12h minimum).
  try {
    if (!('serviceWorker' in navigator)) { periodicSyncStatus = 'unsupported'; return; }
    const registration = await navigator.serviceWorker.ready;
    if (!('periodicSync' in registration)) { periodicSyncStatus = 'unsupported'; return; }
    if (!settings.backgroundCheck) {
      await registration.periodicSync.unregister('check-new-episodes').catch(() => {});
      periodicSyncStatus = 'off';
      return;
    }
    const permission = await navigator.permissions.query({ name: 'periodic-background-sync' }).catch(() => null);
    if (permission && permission.state !== 'granted') {
      periodicSyncStatus = `permission ${permission.state} (install the app and use it regularly; Chromium grants this based on engagement)`;
      return;
    }
    await registration.periodicSync.register('check-new-episodes', { minInterval: 12 * 60 * 60 * 1000 });
    periodicSyncStatus = 'registered (browser runs it roughly every 12 hours or less often)';
  } catch (e) {
    periodicSyncStatus = `unavailable (${e.message})`;
  }
  if (route.name === 'settings') render();
}

// ------------------------------------------------------------ subscriptions
function subscribe(show) {
  if (isSubscribed(show.feedUrl)) return;
  const previousCount = subscriptions.length;
  subscriptions.push({ ...snapshotShow(show), category: show.category || '', addedAt: new Date().toISOString() });
  saveSubs();
  requestPersistentStorageAfterFirstSubscription(previousCount);
  toast(`Subscribed to ${show.title}.`);
  refreshLatest({ onlyFeed: show.feedUrl }).catch(() => {});
}

function unsubscribe(feedUrl) {
  const sub = subscriptions.find((s) => normalizeFeedUrl(s.feedUrl) === normalizeFeedUrl(feedUrl));
  subscriptions = subscriptions.filter((s) => normalizeFeedUrl(s.feedUrl) !== normalizeFeedUrl(feedUrl));
  saveSubs();
  toast(`Unsubscribed from ${sub?.title || 'show'}. Downloads and progress are kept.`);
}

let enrichQueue = [];
let enrichRunning = false;
function queueEnrichment(subs) {
  enrichQueue.push(...subs.map((s) => s.feedUrl));
  if (!enrichRunning) runEnrichment();
}
async function runEnrichment() {
  enrichRunning = true;
  let enrichedAny = false;
  while (enrichQueue.length) {
    const feedUrl = enrichQueue.shift();
    const idx = subscriptions.findIndex((s) => s.feedUrl === feedUrl);
    if (idx < 0) continue;
    const sub = subscriptions[idx];
    // Complete metadata is not enough: an Apple collectionId is what lets
    // the episode fallback work when RSS is CORS-blocked, so resolve and
    // persist it for OPML-imported / add-by-URL shows too.
    if (sub.image && sub.author && sub.description
      && (sub.itunesId || isPrivateFeedUrl(feedUrl))) continue;
    // Private feeds: enrich only from the feed itself, never send the
    // credential-bearing URL to Robot/PI/Apple.
    const privateFeed = isPrivateFeedUrl(feedUrl);
    try {
      let enriched = null;
      if (!(sub.image && sub.author && sub.description)) {
        // Podcast Robot first (keyless), then the user's own Podcast
        // Index key, then the RSS feed itself.
        if (!privateFeed) {
          try {
            enriched = await robot.podcast(feedUrl);
          } catch { /* fall through to Podcast Index / RSS / Apple */ }
        }
        if (!privateFeed && !enriched?.image && piConfigured()) {
          try {
            const piShow = await piClient().podcastByFeedUrl(feedUrl);
            if (piShow) enriched = { ...(enriched || {}), ...Object.fromEntries(Object.entries(piShow).filter(([, v]) => v)) };
          } catch { /* fall through to RSS / Apple */ }
        }
        if (!enriched?.image) {
          try {
            // Channel metadata only: latest-only scan, not a full
            // DOMParser pass over every episode in the feed.
            const { text } = await fetchFeedText(feedUrl, {
              proxyTemplate: settings.feedProxyUrl,
            });
            const { show } = parseLatestRss(text, feedUrl);
            enriched = { ...(enriched || {}), ...show, itunesId: enriched?.itunesId || null };
          } catch { /* RSS blocked */ }
        }
      }
      if (!privateFeed && !sub.itunesId && !enriched?.itunesId) {
        // Exact feedUrl match only (see resolveItunesId); also fills
        // author/image/description/link gaps from the Apple record.
        const itunesId = await resolveItunesId({
          feedUrl,
          title: enriched?.title && enriched.title !== feedUrl ? enriched.title : sub.title,
        }).catch(() => null);
        if (itunesId) enriched = { ...(enriched || {}), itunesId };
      }
      if (enriched) {
        const currentIdx = subscriptions.findIndex((s) => s.feedUrl === feedUrl);
        if (currentIdx >= 0) {
          const patch = Object.fromEntries(Object.entries(snapshotShow(enriched)).filter(([, v]) => v));
          if (patch.title === feedUrl && subscriptions[currentIdx].title !== feedUrl) delete patch.title;
          subscriptions[currentIdx] = {
            ...subscriptions[currentIdx],
            ...patch,
            feedUrl, // keep the URL the user imported
            category: subscriptions[currentIdx].category || '',
          };
          saveSubs();
          enrichedAny = true;
        }
      }
    } catch { /* enrichment is best-effort */ }
    await new Promise((r) => setTimeout(r, 400)); // stay well under rate limits
    await yieldToMainThread();
  }
  enrichRunning = false;
  // One render for the whole enrichment batch, not one per show.
  if (enrichedAny && route.name === 'library') render();
}


// Yield so feed parsing/rendering never monopolizes Safari's main
// thread during a bulk check. scheduler.yield is Chromium-only today;
// setTimeout is the Safari-safe fallback.
async function yieldToMainThread() {
  try {
    if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
      await scheduler.yield();
      return;
    }
  } catch { /* fall through */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Latest episode only, for bulk Library refresh. This deliberately
 * does NOT call loadShow: that force-parses every episode (full notes,
 * persons, transcripts) and kicks off directory enrichment per show,
 * which can lock up Safari's installed-app process with a 15-show
 * library. Here RSS is fetched direct-first / own-proxy-on-failure
 * (same privacy ordering as fetchRss) and scanned for channel
 * metadata + newest item only. Directory fallbacks run only when RSS
 * fails, request one episode, and never enrich metadata. Private
 * feeds skip directories entirely, exactly as in loadShow.
 * Returns { show, episode, source, metadataChanged }.
 */
async function loadLatestEpisode(sub) {
  const feedUrl = sub.feedUrl;
  const privateFeed = isPrivateFeedUrl(feedUrl);
  const errors = [];
  let rssError = null;
  try {
    const { text, viaProxy } = await fetchFeedText(feedUrl, {
      proxyTemplate: settings.feedProxyUrl,
    });
    const { show, episode } = parseLatestRss(text, feedUrl);
    if (episode) {
      const merged = { ...sub, ...Object.fromEntries(Object.entries(show).filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length))) };
      if (sub.funding && !merged.funding) merged.funding = sub.funding;
      if (sub.feedId) merged.feedId = sub.feedId;
      if (sub.itunesId) merged.itunesId = sub.itunesId;
      const metadataChanged = persistShowMetadata(merged, feedUrl, { deferSave: true });
      // The full episode list may now be stale; show pages refetch it
      // on demand instead of serving the pre-refresh cache.
      episodeCache.delete(feedUrl);
      return {
        show: merged,
        episode,
        source: viaProxy ? 'RSS feed (via your proxy)' : 'RSS feed',
        metadataChanged,
      };
    }
    rssError = new Error('Feed contained no episodes.');
    errors.push(`RSS: ${rssError.message}`);
  } catch (e) {
    rssError = e;
    errors.push(`RSS: ${e.message}`);
  }

  if (privateFeed) {
    throw Object.assign(
      new Error(`Private feed could not be read. (${rssError ? rssError.message : 'Feed contained no episodes.'})`,
        { cause: rssError || undefined }),
      { kind: 'private-feed', rssError },
    );
  }
  if (!robot.blocked) {
    try {
      const episodes = await robot.episodes(sub.feedId || sub.podcastGuid || feedUrl, sub, 1);
      if (episodes.length) {
        return { show: sub, episode: episodes[0], source: 'Podcast Robot', metadataChanged: false };
      }
      errors.push('Podcast Robot: no episodes returned');
    } catch (e) {
      errors.push(`Podcast Robot: ${e.message}`);
    }
  }
  if (piConfigured()) {
    try {
      const episodes = await piClient().episodesByFeedUrl(feedUrl, sub, 1);
      if (episodes.length) {
        return { show: sub, episode: episodes[0], source: 'Podcast Index', metadataChanged: false };
      }
      errors.push('Podcast Index: no episodes returned');
    } catch (e) {
      errors.push(`Podcast Index: ${e.message}`);
    }
  }
  try {
    const { track, episodes, itunesId } = await appleEpisodes(sub);
    const appleShow = track ? normalizeShow(track) : null;
    const merged = { ...sub, itunesId };
    if (appleShow) {
      for (const field of ['author', 'image', 'description', 'link', 'categories']) {
        if (!merged[field] && appleShow[field]) merged[field] = appleShow[field];
      }
      if (!merged.title || merged.title === feedUrl) merged.title = appleShow.title;
    }
    const metadataChanged = persistShowMetadata(merged, feedUrl, { deferSave: true });
    return { show: merged, episode: episodes[0], source: 'Apple Podcasts', metadataChanged };
  } catch (appleErr) {
    errors.push(`Apple Podcasts: ${appleErr.message}`);
    throw Object.assign(
      new Error(`Episodes unavailable. ${errors.join(' ')}`, { cause: appleErr }),
      { kind: 'unavailable', rssError },
    );
  }
}

let refreshing = false;
async function refreshLatest({ manual = false, onlyFeed = null } = {}) {
  if (refreshing) {
    if (manual) toast('Already checking for new episodes…');
    return false;
  }
  if (!subscriptions.length) {
    if (manual) {
      setRefreshState('latest', 'error', { restoreFocus: true });
      toast('No subscriptions to check yet. Add a show first.', 5000, { error: true });
    }
    return false;
  }
  const allTargets = onlyFeed
    ? subscriptions.filter((s) => s.feedUrl === onlyFeed)
    : [...subscriptions];
  if (!allTargets.length) return false;
  // Automatic checks skip feeds checked in the last 2 minutes
  // (AUTO_CHECK_MIN_INTERVAL_MS); manual checks and single-feed
  // checks (subscribe, show refresh) always run.
  const targets = (manual || onlyFeed)
    ? allTargets
    : allTargets.filter((sub) => {
      const checkedAt = Number(feedCheckAt[normalizeFeedUrl(sub.feedUrl)] || 0);
      return !checkedAt || Date.now() - checkedAt >= AUTO_CHECK_MIN_INTERVAL_MS;
    });
  if (!targets.length) return false;
  refreshing = true;
  setRefreshState('latest', 'busy', {
    announce: manual ? 'Checking for new episodes…' : '',
    restoreFocus: manual,
  });
  let newCount = 0;
  let failures = 0;
  let privateFailures = 0;
  let unexpected = null;
  try {
    // Latest-only checks, two at a time, yielding between feeds so
    // Safari can paint/respond during a bulk refresh. No per-feed
    // render or localStorage write: metadata/latest/check-times are
    // persisted once at the end, then one render below.
    let metadataChanged = false;
    const pool = [...targets];
    const worker = async () => {
      while (pool.length) {
        const sub = pool.shift();
        try {
          const data = await loadLatestEpisode(sub);
          if (data.metadataChanged) metadataChanged = true;
          const latest = data.episode;
          if (latest) {
            if (!latest.image && data.show?.image) latest.image = data.show.image;
            latest.image = upgradeArtworkUrl(latest.image);
            const previous = latestByFeed[sub.feedUrl];
            if (!previous || episodeKey(previous) !== episodeKey(latest)) {
              if (previous) newCount += 1;
              latestByFeed[sub.feedUrl] = snapshotEpisode(latest);
            } else if (!previous.image && latest.image) {
              latestByFeed[sub.feedUrl] = snapshotEpisode(latest);
            }
          }
        } catch (e) {
          failures += 1;
          if (e?.kind === 'private-feed') privateFailures += 1;
        } finally {
          feedCheckAt[normalizeFeedUrl(sub.feedUrl)] = Date.now();
        }
        await yieldToMainThread();
      }
    };
    await Promise.all([worker(), worker()]);
    lastCheckAt = new Date().toISOString();
    LS.set('lastCheckAt', lastCheckAt);
    LS.set('feedCheckAt', feedCheckAt);
    if (metadataChanged) saveSubs();
    saveLatest();
  } catch (e) {
    unexpected = e;
  } finally {
    refreshing = false;
  }
  const outcome = unexpected ? 'error' : refreshOutcome(targets.length, failures);
  setRefreshState('latest', outcome);
  const newText = `${newCount} new episode${newCount === 1 ? '' : 's'}`;
  if (manual) {
    if (outcome === 'error') {
      toast(privateFailures && privateFailures === targets.length
        ? (proxyConfigured()
          ? 'Could not check: private feed(s) could not be read directly or through your feed proxy, and their addresses were not sent to any directory.'
          : 'Could not check: private feed(s) could not be read directly by the browser, and their addresses were not sent to any directory. Settings → Advanced can add your own feed proxy.')
        : targets.length === 1
          ? 'Could not check that show. Its feed could not be read from the browser.'
          : `Could not check ${targets.length} shows. No feeds could be read from the browser.`,
      7000, { error: true });
    } else if (outcome === 'partial') {
      toast(`Checked ${targets.length} shows. ${newText}; ${failures} feed${failures === 1 ? '' : 's'} could not be read from the browser.${privateFailures ? ` ${privateFailures} private feed${privateFailures === 1 ? '' : 's'} could not be read ${proxyConfigured() ? 'directly or through your feed proxy' : 'directly by the browser; Settings → Advanced can add your own feed proxy'} and ${privateFailures === 1 ? 'was' : 'were'} not sent to any directory.` : ''}`, 7000, { error: true });
    } else {
      toast(`Checked ${targets.length} show${targets.length === 1 ? '' : 's'}. ${newText}.`, 5000);
    }
  } else if (newCount) {
    toast(failures
      ? `${newText} since last check; ${failures} feed${failures === 1 ? '' : 's'} could not be read.`
      : `${newText} since last check.`);
  }
  // Background checks still move the app-bar / Check now button through
  // busy -> result, but never rebuild onboarding out from under the user.
  if (route.name !== 'onboarding') render();
  else syncRefreshUi();
  return outcome !== 'error';
}

// -------------------------------------------------------------- OPML / data
async function importOpmlText(text, sourceName = 'OPML file') {
  let entries;
  try {
    entries = parseOPML(text);
  } catch (e) {
    toast(`Import failed: ${e.message}`, 6000);
    return;
  }
  if (!entries.length) {
    toast(`No feeds found in ${sourceName}.`, 5000);
    return;
  }
  const previousCount = subscriptions.length;
  const { merged, added, skipped, addedEntries } = mergeSubscriptions(subscriptions, entries);
  subscriptions = merged;
  saveSubs();
  requestPersistentStorageAfterFirstSubscription(previousCount, added);
  const privateCount = addedEntries.filter((e) => isPrivateFeedUrl(e.feedUrl || e.xmlUrl)).length;
  toast(`Imported ${added} subscription${added === 1 ? '' : 's'} (${skipped} skipped as duplicates). Fetching show details in the background…`
    + (privateCount
      ? ` ${privateCount} private feed${privateCount === 1 ? '' : 's'} detected: private addresses are never sent to directories. ${proxyConfigured() ? 'If a host does not allow browsers to read its feed directly, your feed proxy will be tried after the direct fetch.' : 'Hosts that do not allow browsers to read feeds directly will not load episodes here unless you add your own feed proxy in Settings → Advanced.'}`
      : ''), privateCount ? 9000 : 6000);
  queueEnrichment(addedEntries);
  refreshLatest().catch(() => {});
  navigate({ name: 'library' }, { replace: true });
  routeStack.length = 0;
  render();
}


// ------------------------------------------------- OPML import from a URL
// Published OPML lists (someone's subscriptions, updated regularly)
// import through a preview: fetch direct first, the user's own feed
// proxy only on network/CORS failure (same ordering as feeds), then
// pick shows with checkboxes. Importing a list also follows it:
// "Check" re-fetches and previews only shows not seen before and not
// already subscribed. Nothing auto-subscribes.
const OPML_URL_MAX_BYTES = 2_000_000;
let opmlUrlState = { url: '', busy: false, error: '', status: '', preview: null };

function validateOpmlUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return { ok: false, error: 'Enter the address of a published OPML file.' };
  let parsed;
  try { parsed = new URL(value); } catch {
    return { ok: false, error: 'That is not a valid URL.' };
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    return { ok: false, error: 'The OPML address must use HTTPS (plain HTTP is only allowed for localhost during development).' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Do not put a username or password in the OPML address.' };
  }
  return { ok: true, url: parsed.href };
}

function opmlPreviewHtml() {
  const preview = opmlUrlState.preview;
  if (!preview) return '';
  const { doc, rows, total, subscribedCount, newCount, duplicates, viaProxy, mode } = preview;
  const visible = rows.slice(0, preview.visibleCount);
  const selectedCount = rows.filter((r) => r.selected).length;
  const privateCount = rows.filter((r) => isPrivateFeedUrl(r.entry.xmlUrl)).length;
  const meta = [
    doc.ownerName ? `by ${doc.ownerName}` : '',
    doc.dateModified && formatDate(doc.dateModified)
      ? `updated ${formatDate(doc.dateModified)}` : '',
    viaProxy ? 'fetched through your feed proxy' : 'fetched directly',
  ].filter(Boolean).join(' · ');
  const counts = mode === 'check'
    ? `${newCount} new show${newCount === 1 ? '' : 's'} since you last imported this list (${total} in the list, ${subscribedCount} already subscribed).`
    : `${total} show${total === 1 ? '' : 's'} in this list · ${subscribedCount} already subscribed · ${newCount} new.`;
  return `
    <fieldset class="opml-preview">
      <legend>${esc(doc.title || 'OPML list')}</legend>
      ${meta ? `<p class="muted small">${esc(meta)}</p>` : ''}
      <p class="muted small" role="status">${esc(counts)}${duplicates ? ` ${duplicates} duplicate${duplicates === 1 ? '' : 's'} in the file ignored.` : ''}</p>
      ${privateCount ? `<p class="notice warn" role="alert">${privateCount} private/member feed${privateCount === 1 ? '' : 's'} in this list: private addresses are never sent to directories. ${proxyConfigured() ? 'If a host does not allow browsers to read its feed directly, your feed proxy will be tried after the direct fetch.' : 'Hosts that do not allow browsers to read feeds directly will not load episodes here unless you add your own feed proxy in Settings → Advanced.'} Only import private feeds that are yours.</p>` : ''}
      <div class="actions">
        <button class="btn small" type="button" data-action="opml-select-all">Select all</button>
        <button class="btn small" type="button" data-action="opml-select-none">Select none</button>
      </div>
      <div class="opml-preview-list">
        ${visible.map((row, i) => {
          const host = (() => { try { return new URL(row.entry.xmlUrl).hostname; } catch { return ''; } })();
          const detail = [row.entry.category, host,
            row.status === 'subscribed' ? 'already subscribed' : '',
            row.status === 'seen' ? 'seen before, not subscribed' : '',
            isPrivateFeedUrl(row.entry.xmlUrl) ? 'private feed' : '',
          ].filter(Boolean).join(' · ');
          return `
          <label class="opml-preview-row" for="opmlPreview${i}">
            <input type="checkbox" id="opmlPreview${i}" name="opmlPreviewShow"
              data-opml-preview-key="${esc(row.key)}"
              ${row.selected ? 'checked' : ''} ${row.status === 'subscribed' ? 'disabled' : ''}>
            <span><span class="opml-preview-title">${esc(row.entry.title)}</span>
            ${detail ? `<span class="muted small">${esc(detail)}</span>` : ''}</span>
          </label>`;
        }).join('')}
      </div>
      ${rows.length > visible.length ? `
        <p class="muted small">Showing ${visible.length} of ${rows.length} shows.</p>
        <div class="actions"><button class="btn" type="button" data-action="opml-preview-more">Show more shows</button></div>` : ''}
      <div class="actions">
        <button class="btn primary" type="button" data-action="opml-import-selected" ${selectedCount ? '' : 'disabled'}>
          Import selected (<span data-opml-selected-count>${selectedCount}</span>)</button>
        <button class="btn" type="button" data-action="opml-preview-cancel">Cancel</button>
      </div>
      <p class="hint">Importing also follows this list, so you can check it later for new shows. Nothing is subscribed until you import.</p>
    </fieldset>`;
}

function followedOpmlHtml() {
  if (!followedOpmlLists.length) return '';
  return `
    <h3>Followed OPML lists</h3>
    ${followedOpmlLists.map((list) => `
      <div class="followed-opml">
        <p style="margin:0"><strong>${esc(list.title || list.url)}</strong><br>
        <span class="muted small">${esc(list.url)}${list.lastImportAt ? ` · last imported ${esc(formatDate(list.lastImportAt))}` : ''}${list.lastCheckedAt ? ` · last checked ${esc(formatDate(list.lastCheckedAt))}` : ''}</span></p>
        <div class="actions">
          <button class="btn small" type="button" data-action="opml-check-followed" data-url="${esc(list.url)}" ${opmlUrlState.busy ? 'disabled' : ''}>Check for new shows</button>
          <button class="btn small" type="button" data-action="opml-remove-followed" data-url="${esc(list.url)}">Remove</button>
        </div>
      </div>`).join('')}`;
}

function opmlUrlImportHtml() {
  return `
    <form id="opmlUrlForm" class="field" aria-labelledby="opmlUrlLabel">
      <label id="opmlUrlLabel" for="opmlUrlInput">Import OPML from URL</label>
      <div class="searchbar">
        <input type="url" id="opmlUrlInput" name="opmlUrl"
          placeholder="https://example.com/podcasts.opml" required
          inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false"
          aria-describedby="opmlUrlHint" value="${esc(opmlUrlState.url)}">
        <button class="btn" type="submit" ${opmlUrlState.busy ? 'disabled' : ''}>${opmlUrlState.busy ? 'Fetching…' : 'Fetch'}</button>
      </div>
      <p class="hint" id="opmlUrlHint">A published subscription list, previewed before anything is added. If the host does not allow browsers to read it directly, your feed proxy (Settings → Advanced) is tried next.</p>
      ${opmlUrlState.error ? `<p class="onboard-error" role="alert">${esc(opmlUrlState.error)}</p>` : ''}
      ${opmlUrlState.status ? `<p class="muted small" role="status">${esc(opmlUrlState.status)}</p>` : ''}
    </form>
    ${opmlPreviewHtml()}
    ${followedOpmlHtml()}`;
}

async function fetchOpmlPreview(rawUrl, { mode = 'import' } = {}) {
  const validation = validateOpmlUrl(rawUrl);
  if (!validation.ok) {
    opmlUrlState = { ...opmlUrlState, url: String(rawUrl || ''), error: validation.error, status: '', preview: null };
    render();
    $('#opmlUrlInput')?.focus();
    return;
  }
  const url = validation.url;
  const followed = followedOpmlLists.find((l) => l.url === url);
  opmlUrlState = { url, busy: true, error: '', status: '', preview: null };
  render();
  try {
    const { text, viaProxy } = await fetchFeedText(url, {
      proxyTemplate: settings.feedProxyUrl,
      timeoutMs: 15000,
      maxBytes: OPML_URL_MAX_BYTES,
    });
    let doc;
    try {
      doc = parseOPMLDocument(text);
    } catch {
      throw Object.assign(
        new Error('That address did not return an OPML file. Check the URL points at a published .opml list.'),
        { kind: 'parse' },
      );
    }
    if (!doc.feeds.length) {
      throw Object.assign(new Error('No podcast feeds found in that OPML list.'), { kind: 'parse' });
    }
    const built = buildOpmlPreviewRows(doc.feeds, {
      subscribedFeedUrls: subscriptions.map((s) => s.feedUrl),
      seenFeedUrls: followed?.seenFeedUrls || [],
      onlyNew: mode === 'check',
    });
    if (mode === 'check' && !built.rows.length) {
      // Nothing to decide: record the check and the full seen set.
      upsertFollowedOpmlList(url, doc, { checkedOnly: true });
      opmlUrlState = {
        url, busy: false, error: '', preview: null,
        status: `No new shows in ${doc.title || 'that list'} — ${built.total} shows, ${built.subscribedCount} already subscribed.`,
      };
      render();
      return;
    }
    opmlUrlState = {
      url, busy: false, error: '', status: '',
      preview: {
        url, doc, mode, viaProxy,
        rows: built.rows, total: built.total, duplicates: built.duplicates,
        subscribedCount: built.subscribedCount, newCount: built.newCount,
        visibleCount: OPML_PREVIEW_LIMIT,
        allFeedUrls: [...new Set(doc.feeds.map((f) => f.xmlUrl))],
      },
    };
  } catch (e) {
    let message;
    if (e?.kind === 'http') {
      message = `That OPML address returned HTTP ${e.status}. Check the URL and try again.`;
    } else if (e?.kind === 'cors' && !proxyConfigured()) {
      message = 'That OPML host does not allow browsers to read it directly. Add your own feed proxy in Settings → Advanced, then fetch again — the proxy will be tried after the direct fetch.';
    } else if (e?.kind === 'proxy') {
      message = `Could not fetch that OPML list directly or through your feed proxy. ${e.proxyError?.message || e.message}`;
    } else {
      message = e.message;
    }
    opmlUrlState = { url, busy: false, error: message, status: '', preview: null };
  }
  render();
  if (opmlUrlState.preview) {
    document.querySelector('.opml-preview legend')?.scrollIntoView({ block: 'nearest' });
  } else if (opmlUrlState.error) {
    $('#opmlUrlInput')?.focus();
  }
}

function upsertFollowedOpmlList(url, doc, { checkedOnly = false } = {}) {
  const now = new Date().toISOString();
  const seenFeedUrls = [...new Set((doc?.feeds || []).map((f) => f.xmlUrl).filter(Boolean))];
  const existing = followedOpmlLists.find((l) => l.url === url);
  const entry = {
    url,
    title: doc?.title || existing?.title || '',
    lastImportAt: checkedOnly ? (existing?.lastImportAt || '') : now,
    lastCheckedAt: now,
    seenFeedUrls: seenFeedUrls.length ? seenFeedUrls : (existing?.seenFeedUrls || []),
  };
  followedOpmlLists = normalizeFollowedOpmlLists(
    existing
      ? followedOpmlLists.map((l) => (l.url === url ? entry : l))
      : [...followedOpmlLists, entry]);
  saveFollowedOpmlLists();
}

function importSelectedOpmlPreview() {
  const preview = opmlUrlState.preview;
  if (!preview) return;
  const selected = preview.rows.filter((r) => r.selected).map((r) => r.entry);
  if (!selected.length) return;
  const previousCount = subscriptions.length;
  const { merged, added, skipped, addedEntries } = mergeSubscriptions(subscriptions, selected);
  subscriptions = merged;
  saveSubs();
  requestPersistentStorageAfterFirstSubscription(previousCount, added);
  upsertFollowedOpmlList(preview.url, preview.doc);
  const privateCount = addedEntries.filter((e) => isPrivateFeedUrl(e.feedUrl || e.xmlUrl)).length;
  opmlUrlState = {
    url: preview.url, busy: false, error: '', preview: null,
    status: `Imported ${added} subscription${added === 1 ? '' : 's'} from ${preview.doc.title || 'the OPML list'}${skipped ? ` (${skipped} skipped as duplicates)` : ''}. The list is followed below — check it any time for new shows.`,
  };
  toast(`Imported ${added} subscription${added === 1 ? '' : 's'}. Fetching show details in the background…`
    + (privateCount
      ? ` ${privateCount} private feed${privateCount === 1 ? '' : 's'} detected: private addresses are never sent to directories. ${proxyConfigured() ? 'If a host does not allow browsers to read its feed directly, your feed proxy will be tried after the direct fetch.' : 'Hosts that do not allow browsers to read feeds directly will not load episodes here unless you add your own feed proxy in Settings → Advanced.'}`
      : ''), privateCount ? 9000 : 6000);
  queueEnrichment(addedEntries);
  refreshLatest().catch(() => {});
  render();
}


// --------------------------------------------------- auto-save OPML publish
// Keep an OPML file of your subscriptions current: on subscription
// change (debounced), the OPML of PUBLIC feeds only is written to
// each enabled destination — a local file (the standard export;
// File System Access, desktop Chrome/Edge) and/or, as an advanced
// option, a public GitHub Gist. Private/member token
// feeds are excluded automatically. Nothing publishes until a
// destination is configured and enabled. Auto-save never toasts;
// the status line in Settings -> Your Data reports the result.
function publicOpml() {
  const { publicSubs, privateSubs } = splitPublicSubscriptions(subscriptions, isPrivateFeedUrl);
  return {
    publicSubs,
    privateCount: privateSubs.length,
    signature: opmlPublishSignature(publicSubs),
    text: generateOPML(publicSubs, { title: 'Podcast subscriptions' }),
  };
}

function anyAutoSaveEnabled() {
  return Boolean(autoSaveOpml.gist.enabled || autoSaveOpml.local.enabled);
}

const opmlAutoSaveDebounced = createDebounced(() => {
  publishOpml({ manual: false }).catch(() => {});
}, 5000);

function scheduleOpmlAutoSave() {
  if (!anyAutoSaveEnabled()) return;
  if (publicOpml().signature === autoSaveOpml.lastSignature) return;
  opmlAutoSaveDebounced.schedule();
}

function setAutoSaveStatus(status) {
  autoSaveOpml.lastStatus = status;
  saveAutoSaveOpml();
  const el = document.querySelector('[data-opml-autosave-status]');
  if (el) el.textContent = status;
}

async function publishToGist(opmlText) {
  const { token, gistId } = autoSaveOpml.gist;
  if (!token) throw new Error('Gist token is not set (classic token, gist scope only).');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  const scopeHint = 'GitHub refused the Gist request — the token may lack the gist scope. '
    + 'Fine-grained tokens cannot access Gists; use a classic token with only the gist scope.';
  if (gistId.trim()) {
    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId.trim())}`, {
      method: 'PATCH', headers,
      body: JSON.stringify(githubGistPayload(opmlText)),
      credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    if (res.status === 401 || res.status === 403 || res.status === 404) throw new Error(scopeHint);
    if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status} updating the Gist.`);
    const data = await res.json().catch(() => null);
    if (data?.owner?.login) autoSaveOpml.gist.owner = data.owner.login;
    return 'GitHub Gist';
  }
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST', headers,
    body: JSON.stringify(githubGistPayload(opmlText, { create: true })),
    credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (res.status === 401 || res.status === 403 || res.status === 422) throw new Error(scopeHint);
  if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status} creating the Gist.`);
  const data = await res.json().catch(() => null);
  if (!data?.id) throw new Error('GitHub created a Gist but returned no ID.');
  autoSaveOpml.gist.gistId = data.id;
  autoSaveOpml.gist.owner = data.owner?.login || '';
  saveAutoSaveOpml();
  return 'GitHub Gist (created)';
}

function localFileSupported() {
  return typeof window.showSaveFilePicker === 'function';
}

async function publishToLocalFile(opmlText, { manual = false } = {}) {
  if (!localFileSupported()) {
    throw new Error('Local file auto-save needs desktop Chrome or Edge (File System Access).');
  }
  const handle = await idbOp('readonly', (store) => store.get('opmlFileHandle'), 'kv')
    .catch(() => null);
  if (!handle) throw new Error('No local OPML file chosen yet. Choose one in Settings → Your Data.');
  let permission = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
  if (permission !== 'granted' && manual) {
    // requestPermission needs a user gesture: manual Save now has one.
    permission = await handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
  }
  if (permission !== 'granted') {
    throw new Error('Local file permission was not granted. Use Save now in Settings → Your Data to re-grant it.');
  }
  const writable = await handle.createWritable();
  await writable.write(opmlText);
  await writable.close();
  return `local file ${handle.name || autoSaveOpml.local.fileName || ''}`.trim();
}

let opmlPublishRunning = false;
async function publishOpml({ manual = false } = {}) {
  if (opmlPublishRunning) return;
  const destinations = [];
  if (autoSaveOpml.local.enabled) destinations.push(['local', () => publishToLocalFile(opmlText, { manual })]);
  if (autoSaveOpml.gist.enabled) destinations.push(['gist', () => publishToGist(opmlText)]);
  if (!destinations.length) {
    if (manual) toast('No auto-save destination is enabled yet. Configure one below, then enable it.', 6000);
    return;
  }
  const { text: opmlText, signature, publicSubs, privateCount } = publicOpml();
  if (!manual && signature === autoSaveOpml.lastSignature) return;
  opmlPublishRunning = true;
  const results = [];
  try {
    for (const [, publish] of destinations) {
      try {
        results.push(`${await publish()} ✓`);
      } catch (e) {
        results.push(e.message);
      }
    }
  } finally {
    opmlPublishRunning = false;
  }
  const allOk = results.every((r) => r.endsWith('✓'));
  if (allOk) {
    autoSaveOpml.lastSignature = signature;
    autoSaveOpml.lastSavedAt = new Date().toISOString();
  }
  const status = `${allOk ? 'Saved' : 'Auto-save problem'} ${new Date().toLocaleString()} — `
    + `${publicSubs.length} public show${publicSubs.length === 1 ? '' : 's'}`
    + `${privateCount ? `, ${privateCount} private excluded` : ''}: ${results.join(' · ')}`;
  setAutoSaveStatus(status);
  if (manual) toast(status, 8000, { error: !allOk });
}

function autoSaveOpmlHtml() {
  const { publicSubs, privateCount } = publicOpml();
  const localSupported = localFileSupported();
  const previewTitles = publicSubs.slice(0, 10).map((s) => s.title).join(', ');
  const gistUrls = autoSaveOpml.gist.gistId
    ? githubGistUrls(autoSaveOpml.gist.gistId, autoSaveOpml.gist.owner) : null;
  const autoSaveOn = autoSaveOpml.local.enabled || autoSaveOpml.gist.enabled;
  return `
    <section class="advanced-card" aria-labelledby="advancedAutosaveHeading">
    <div class="advanced-card-head">
      <h3 id="advancedAutosaveHeading">Auto-save OPML</h3>
      <span class="status-chip ${autoSaveOn ? 'is-on' : ''}">${autoSaveOn ? 'On' : 'Off'}</span>
    </div>
    <p class="advanced-purpose">Keeps a public OPML file of your subscriptions updated automatically.</p>
    <p class="muted small">Only public feeds are written —
      <strong>${publicSubs.length} public show${publicSubs.length === 1 ? '' : 's'}</strong>
      included, <strong>${privateCount} private/member feed${privateCount === 1 ? '' : 's'} excluded</strong>
      automatically, so token addresses never leave this device. Nothing is
      written until you enable a destination below.</p>
    ${publicSubs.length ? `<details class="trim-disclosure settings-disclosure" data-disclosure-key="opml-publish-preview">
      <summary>Preview what will be saved</summary>
      <p class="muted small">${esc(previewTitles)}${publicSubs.length > 10 ? `, and ${publicSubs.length - 10} more` : ''}.</p>
    </details>` : ''}
    <p class="muted small" role="status" data-opml-autosave-status>${esc(autoSaveOpml.lastStatus
      || (autoSaveOpml.lastSavedAt ? `Last saved ${new Date(autoSaveOpml.lastSavedAt).toLocaleString()}.` : 'Not saved yet.'))}</p>

    <fieldset class="opml-preview">
      <legend>Local file (standard)</legend>
      ${localSupported ? `
      <p class="muted small">Choose an OPML file on this computer and Podcaster
        rewrites it whenever subscriptions change
        ${autoSaveOpml.local.fileName ? `(currently <strong>${esc(autoSaveOpml.local.fileName)}</strong>)` : ''}.
        Put it in a synced folder (iCloud Drive, Dropbox, …) or anywhere another
        tool or agent can pick it up. The browser may ask again for permission
        after a restart; Save now re-grants it.</p>
      <div class="actions">
        <button class="btn" type="button" data-action="choose-opml-file">Choose OPML file…</button>
      </div>
      <div class="field">
        <label><input type="checkbox" id="localEnabledInput" ${autoSaveOpml.local.enabled ? 'checked' : ''}>
          Auto-save to local file</label>
      </div>` : `
      <p class="muted small">Automatic local-file saving needs the File System
        Access API (desktop Chrome or Edge). This browser does not support it —
        Safari and iOS included — so use <strong>Export OPML</strong> in Your Data above
        whenever you want a copy (the share sheet can save it to Files or
        another app), or publish to a Gist below.</p>
      <div class="actions">
        <button class="btn" type="button" data-action="export-opml">Export OPML now</button>
      </div>`}
    </fieldset>

    <details class="trim-disclosure settings-disclosure" data-disclosure-key="opml-gist-publish">
      <summary>Publish OPML to a GitHub Gist · <span class="muted">${autoSaveOpml.gist.enabled ? 'on' : 'off'}</span></summary>
      <p class="muted small">Publish your public subscriptions as a public Gist
        that stays updated, so anyone (or any agent) can poll the raw OPML URL.
        Setup takes a minute:</p>
      <ol class="muted small">
        <li>On GitHub, go to <strong>Settings → Developer settings → Personal
          access tokens → Tokens (classic) → Generate new token (classic)</strong>.</li>
        <li>Give it a name (e.g. “Podcaster OPML”), pick an expiration, and tick
          <strong>only</strong> the <code>gist</code> scope. Generate and copy the token.
          (Fine-grained tokens cannot access Gists.)</li>
        <li>Paste the token below, tick <strong>Publish to Gist automatically</strong>,
          and save. Podcaster creates the public Gist on first save and keeps
          updating it; the Gist and raw URLs then appear here with Copy buttons.</li>
      </ol>
      <p class="muted small">Already have a Gist you want updated? Paste its ID
        too. The token stays on this device and is excluded from backups.</p>
      <div class="field">
        <label for="gistTokenInput">Classic token (gist scope only)</label>
        <input type="password" id="gistTokenInput" name="gistToken" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(autoSaveOpml.gist.token)}">
      </div>
      <div class="field">
        <label for="gistIdInput">Gist ID (optional)</label>
        <input type="text" id="gistIdInput" name="gistId" autocomplete="off" autocapitalize="none" spellcheck="false"
          placeholder="Blank = create a public Gist on first save" value="${esc(autoSaveOpml.gist.gistId)}">
      </div>
      <div class="field">
        <label><input type="checkbox" id="gistEnabledInput" ${autoSaveOpml.gist.enabled ? 'checked' : ''}>
          Publish to Gist automatically</label>
      </div>
      ${gistUrls ? `
      <p class="muted small">Your public OPML Gist:<br>
        <a href="${esc(gistUrls.gistUrl)}" target="_blank" rel="noopener noreferrer">${esc(gistUrls.gistUrl)}</a>
        <button class="btn small" type="button" data-action="copy-opml-url" data-url="${esc(gistUrls.gistUrl)}">Copy</button><br>
        Raw OPML: <a href="${esc(gistUrls.rawUrl)}" target="_blank" rel="noopener noreferrer">${esc(gistUrls.rawUrl)}</a>
        <button class="btn small" type="button" data-action="copy-opml-url" data-url="${esc(gistUrls.rawUrl)}">Copy</button>
      </p>` : ''}
    </details>

    <div class="actions">
      <button class="btn primary" type="button" data-action="save-autosave-opml">Save auto-save settings</button>
      <button class="btn" type="button" data-action="publish-opml-now">Save now</button>
    </div>
    </section>`;
}

function downloadTextFile(filename, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function exportOpml() {
  if (!subscriptions.length) { toast('No subscriptions to export yet.'); return; }
  downloadTextFile('subscriptions.opml', generateOPML(subscriptions), 'text/x-opml');
  toast(`Exported ${subscriptions.length} subscriptions to subscriptions.opml.`);
}

function exportBackup() {
  // Podcast Index credentials and the feed proxy template (which may
  // contain a secret path) never leave the device in a backup file.
  const { piApiKey, piApiSecret, feedProxyUrl, ...safeSettings } = settings;
  const backup = {
    app: 'podcaster',
    version: 1,
    exportedAt: new Date().toISOString(),
    subscriptions,
    settings: safeSettings,
    progress,
    played: [...played],
    queue,
    latest: latestByFeed,
    dismissedLatest,
    volumeTrims,
    showDownloadRetention,
    followedOpmlLists,
    streams,
  };
  downloadTextFile('podcast-backup.json', JSON.stringify(backup, null, 2), 'application/json');
  toast('Backup exported. Downloaded audio files are not included.');
}

async function importBackupText(text) {
  let backup;
  try { backup = JSON.parse(text); } catch { toast('Backup import failed: not valid JSON.', 5000); return; }
  // Accept backups from before the Podcaster rename too.
  if (!['podcaster', 'podcast-player-by-Muse'].includes(backup.app) || !Array.isArray(backup.subscriptions)) {
    toast('Backup import failed: this does not look like a backup from this app.', 5000);
    return;
  }
  const previousCount = subscriptions.length;
  const { merged, added, skipped } = mergeSubscriptions(subscriptions, backup.subscriptions.map((s) => ({
    title: s.title, xmlUrl: s.feedUrl, htmlUrl: s.link, category: s.category,
  })));
  // Restore full metadata for the merged-in shows.
  const byUrl = new Map(backup.subscriptions.map((s) => [normalizeFeedUrl(s.feedUrl), s]));
  subscriptions = merged.map((s) => ({ ...s, ...(byUrl.get(normalizeFeedUrl(s.feedUrl)) || {}) }));
  if (backup.settings) {
    // Never restore Podcast Index credentials or a feed proxy
    // template from a file.
    const { piApiKey, piApiSecret, feedProxyUrl, ...restoredSettings } = backup.settings;
    settings = { ...settings, ...restoredSettings };
    settings.downloadRetention = normalizeDownloadRetention(settings.downloadRetention);
    settings.launchPreference = normalizeLaunchPreference(settings.launchPreference);
  }
  if (backup.progress) progress = { ...backup.progress, ...progress };
  if (Array.isArray(backup.played)) played = new Set([...played, ...backup.played]);
  if (Array.isArray(backup.queue) && !queue.length) queue = backup.queue;
  if (backup.latest) latestByFeed = { ...backup.latest, ...latestByFeed };
  if (backup.dismissedLatest) {
    // Merge by episode key, keeping the newest dismissal timestamp.
    const restored = normalizeDismissedLatest(backup.dismissedLatest);
    for (const [key, at] of Object.entries(restored)) {
      if (!dismissedLatest[key] || Date.parse(at) > Date.parse(dismissedLatest[key])) {
        dismissedLatest[key] = at;
      }
    }
    dismissedLatest = pruneDismissedLatest(dismissedLatest);
  }
  if (backup.volumeTrims && typeof backup.volumeTrims === 'object') {
    // Validate/clamp imported trims; local values win on conflict,
    // matching progress/latest merge behavior above.
    const restored = {};
    for (const [feedUrl, db] of Object.entries(backup.volumeTrims)) {
      const clamped = Math.round(clampTrimDb(db));
      if (clamped !== 0) restored[normalizeFeedUrl(feedUrl)] = clamped;
    }
    volumeTrims = { ...restored, ...volumeTrims };
    applyVolume();
  }
  if (backup.showDownloadRetention && typeof backup.showDownloadRetention === 'object') {
    // Validate imported overrides; local values win on conflict.
    const restored = normalizeShowDownloadRetentionMap(
      Object.fromEntries(Object.entries(backup.showDownloadRetention)
        .map(([feedUrl, value]) => [normalizeFeedUrl(feedUrl), value])));
    showDownloadRetention = { ...restored, ...showDownloadRetention };
  }
  if (Array.isArray(backup.followedOpmlLists)) {
    followedOpmlLists = mergeFollowedOpmlLists(followedOpmlLists, backup.followedOpmlLists);
  }
  if (Array.isArray(backup.streams)) {
    streams = mergeStreams(streams, backup.streams);
  }
  saveSubs(); saveSettings(); saveProgress(); savePlayed(); saveQueue(); saveLatest(); saveDismissedLatest(); saveVolumeTrims(); saveShowDownloadRetention(); saveFollowedOpmlLists(); saveStreams();
  requestPersistentStorageAfterFirstSubscription(previousCount, added);
  toast(`Backup imported: ${added} subscriptions added, ${skipped} already present.`, 6000);
  navigate({ name: 'library' }, { replace: true });
  routeStack.length = 0;
  render();
}

// ---------------------------------------------------------------- settings
let installPromptEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPromptEvent = e;
  if (route.name === 'settings') render();
});
window.addEventListener('appinstalled', () => {
  requestPersistentStorage('install-accepted').catch(() => {});
});

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function isIos() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}


// -------------------------------------------------------------- onboarding
// First-run setup for fresh installs: Welcome (+ platform install steps),
// Topics, You're ready. Search/trending work keyless via Podcast Robot,
// so no API-key step; an optional own Podcast Index key lives in
// Settings. Existing users are never forced through it
// (see shouldShowOnboarding); Settings -> About can re-run it.
let onboardingState = null; // {step, topics:Set, customTopic, topicError}

function currentPlatform() {
  return detectPlatform(navigator.userAgent, navigator.platform, navigator.maxTouchPoints || 0);
}

function installStepsHtml() {
  const info = installInstructions(currentPlatform());
  return `
    <div class="notice installsteps">
      <h3>${esc(info.title)}</h3>
      <p class="small" style="margin:0 0 6px">${esc(info.intro)}</p>
      <ol>${info.steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>
    </div>`;
}

function startOnboarding() {
  onboardingState = {
    step: 1,
    topics: new Set(normalizeTopics(settings.topics?.length ? settings.topics : DEFAULT_TOPICS)),
    customTopic: '',
    topicError: '',
  };
  routeStack.length = 0;
  navigate({ name: 'onboarding' }, { replace: true });
}

function finishOnboarding(destination) {
  settings.onboarded = true;
  saveSettings();
  onboardingState = null;
  routeStack.length = 0;
  navigate({ name: destination }, { replace: true });
  if (destination === 'discover') loadDiscover();
}

function onboardingView() {
  const st = onboardingState;
  if (!st) return '<p class="spinner">Loading…</p>';
  const progress = `
    <p class="onboard-progress" aria-label="Step ${st.step} of 3">Step ${st.step} of 3</p>
    <div class="onboard-bar" aria-hidden="true"><span style="width:${(st.step / 3) * 100}%"></span></div>`;

  if (st.step === 1) {
    return `
    <div class="onboard">
      ${progress}
      <img class="onboard-icon" src="apple-touch-icon.png" alt="" width="112" height="112">
      <h2>Welcome to Podcaster</h2>
      <p>A podcast player that runs entirely in your browser. No account,
      no tracking: your subscriptions, progress and downloads stay on this
      device. Bring your shows with OPML import, take them anywhere with
      OPML export.</p>
      <p class="muted">Setup takes about a minute: pick your topics and
      start listening. Search and trending work out of the box — no
      account and no API key needed.</p>
      ${isStandalone() ? '<p class="muted">You are already running the installed app. Nice.</p>' : installStepsHtml()}
      <div class="actions onboard-actions">
        <button class="btn primary big" data-action="onboard-next">Get started</button>
        <button class="btn big" data-action="onboard-import">Import OPML instead</button>
      </div>
      <p class="hint">Already use another podcast app? Import OPML instead
      brings your subscriptions over and skips this setup.</p>
      <p class="hint">Moving from Podcaster's old address? Browser data is
      per origin, so it does not carry over automatically. Import a JSON
      backup from Settings → Your Data, or an OPML export here. If the old
      installed app still opens, export there first and do not delete it
      until the import succeeds.</p>
    </div>`;
  }

  if (st.step === 2) {
    const allTopics = normalizeTopics([...PRESET_TOPICS, ...st.topics]);
    return `
    <div class="onboard">
      ${progress}
      <h2>What do you want to discover?</h2>
      <p class="muted">Tap topics to turn them on or off. Each one becomes a
      row of shows on the Discover tab. You can change these any time in
      Settings.</p>
      <div class="chips" role="group" aria-label="Topics">
        ${allTopics.map((topic) => `
          <button type="button" class="chip ${st.topics.has(topic) ? 'on' : ''}"
            data-action="onboard-topic" data-topic="${esc(topic)}"
            aria-pressed="${st.topics.has(topic)}">${esc(topic)}</button>`).join('')}
      </div>
      <form id="onboardTopicForm" class="field">
        <label for="onboardCustomTopic">Add your own topic</label>
        <div class="searchbar">
          <input type="text" id="onboardCustomTopic" placeholder="e.g. jazz, gardening, space"
            value="${esc(st.customTopic)}" autocomplete="off" enterkeyhint="done">
          <button class="btn" type="submit">Add</button>
        </div>
        <p class="hint">Separate several with commas, then tap Add (or press Enter).</p>
      </form>
      ${st.topicError ? `<p class="onboard-error" role="alert">${esc(st.topicError)}</p>` : ''}
      <div class="actions onboard-actions">
        <button class="btn big" data-action="onboard-back">Back</button>
        <button class="btn primary big" data-action="onboard-topics-continue">Continue</button>
        <button class="btn big" data-action="onboard-topics-skip">Skip</button>
      </div>
      <p class="hint">Skip keeps the starter topics: ${esc(DEFAULT_TOPICS.join(', '))}.</p>
    </div>`;
  }

  return `
    <div class="onboard">
      ${progress}
      <h2>You're ready</h2>
      <p>Search, trending and episode lists work right away, powered by
      <strong>Podcast Robot</strong> over the open Podcast Index directory.
      No account, no API key, nothing to paste.</p>
      <p class="muted">Your topics are saved. Head to Discover to browse
      trending shows and your topic rows, or import your subscriptions
      from another app with OPML in Settings.</p>
      <div class="actions onboard-actions">
        <button class="btn big" data-action="onboard-back">Back</button>
        <button class="btn primary big" data-action="onboard-finish">Start discovering</button>
      </div>
      <p class="hint">Optional, for later: Settings → Advanced (below
      Your Data) holds your own free Podcast Index API key, your own
      feed proxy, and OPML auto-save. Most people never need any of it.</p>
      <div class="actions onboard-actions">
        <button class="btn big" data-action="onboard-finish-settings">Open Settings</button>
      </div>
    </div>`;
}

/** Read in-progress inputs back into onboardingState (survives Back/re-render). */
function captureOnboardingInputs() {
  if (!onboardingState) return;
  const custom = $('#onboardCustomTopic');
  if (custom) onboardingState.customTopic = custom.value;
}

function settingsView() {
  const featuredSub = subscriptions.find(
    (s) => normalizeFeedUrl(s.feedUrl) === normalizeFeedUrl(FEATURED_SHOW.feedUrl));
  return `
    <h2>Subscriptions</h2>
    <div class="actions">
      <button class="btn primary" data-action="import-opml">Import OPML</button>
      <button class="btn" data-action="export-opml">Export OPML</button>
    </div>
    <p class="muted small">Import merges into your existing subscriptions and skips duplicates. You can also drag and drop an .opml file onto the page.</p>
    <form id="addFeedForm" class="field">
      <label for="addFeedUrl">Add by RSS feed URL</label>
      <div class="searchbar">
        <input type="url" id="addFeedUrl" placeholder="https://example.com/feed.xml" required inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false">
        <button class="btn" type="submit">Add</button>
      </div>
    </form>
    ${opmlUrlImportHtml()}
    <form id="addStreamForm" class="field">
      <label for="addStreamUrl">Add a live stream by URL</label>
      <input type="text" id="addStreamName" placeholder="Stream name (optional for SomaFM)" autocomplete="off">
      <div class="searchbar">
        <input type="url" id="addStreamUrl" placeholder="https://ice1.somafm.com/groovesalad-128-mp3" required inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false">
        <button class="btn" type="submit">Add stream</button>
      </div>
      <p class="hint">Internet radio and other live audio: a direct MP3/AAC/HLS
        stream URL, a .pls or .m3u playlist URL, or a SomaFM station page
        (e.g. somafm.com/player24/station/groovesalad). Streams appear under
        Streams in your Library and play live. https:// only — browsers block
        http:// streams as mixed content.</p>
    </form>

    <h2>Discover</h2>
    <div class="field">
      <label for="topicsInput">Topic rows (one per line)</label>
      <textarea id="topicsInput" spellcheck="false">${esc(settings.topics.join('\n'))}</textarea>
      <div class="actions"><button class="btn" data-action="save-topics">Save topics</button></div>
    </div>
    <div class="field">
      <label><input type="checkbox" id="shareFollowsInput" ${settings.shareFollows ? 'checked' : ''}>
        Share topics and followed shows for ranking</label>
      <p class="hint">Off by default. When on, your topics and public
        subscriptions are sent to Podcast Robot as ranking hints for
        search and trending, so that service can see them alongside your
        IP address. Private/member feeds are never included. Topic rows
        still search by their own topic either way — that is how the row
        itself works.</p>
    </div>

    <h2>Playback</h2>
    <div class="field">
      <label for="skipBackInput">Skip back (seconds)</label>
      <input type="number" id="skipBackInput" min="5" max="120" step="5" inputmode="numeric" value="${settings.skipBack}">
      <label for="skipForwardInput">Skip forward (seconds)</label>
      <input type="number" id="skipForwardInput" min="5" max="120" step="5" inputmode="numeric" value="${settings.skipForward}">
      <div class="actions"><button class="btn" data-action="save-skips">Save skip amounts</button></div>
    </div>
    <div class="field">
      <label for="launchPreferenceInput">When reopening Podcaster</label>
      <select id="launchPreferenceInput">
        <option value="previous" ${settings.launchPreference === 'previous' ? 'selected' : ''}>Return to the previous screen</option>
        <option value="show-current" ${settings.launchPreference === 'show-current' ? 'selected' : ''}>Show the current episode</option>
        <option value="show-and-resume" ${settings.launchPreference === 'show-and-resume' ? 'selected' : ''}>Show the current episode and attempt to resume playback</option>
      </select>
      <p class="hint">Attempting to resume is opt-in: iOS may refuse playback
        without a tap, in which case the player opens paused with Play ready.
        You can also open the app with <code>#resume</code> at the end of its
        address to jump straight to the player (see the README for an
        iOS Shortcut).</p>
    </div>
    <div class="field">
      <label><input type="checkbox" id="carSkipInput" ${settings.carSkip ? 'checked' : ''}>
        Car / headset buttons skip</label>
      <p class="hint">Next/previous buttons on a car or headset skip forward/back
        by your skip amounts instead of changing episode. Turn off to make
        them match the player's ⏮/⏭ buttons: previous/next chapter when
        the episode has chapters, otherwise restart / next queued episode.</p>
    </div>
    <div class="field">
      <label><input type="checkbox" id="autoCheckInput" ${settings.autoCheck ? 'checked' : ''}>
        Check subscribed shows for new episodes when the app opens, returns to the foreground, or reconnects</label>
    </div>
    <div class="field">
      <label><input type="checkbox" id="backgroundCheckInput" ${settings.backgroundCheck ? 'checked' : ''}>
        Background checks where the browser supports them (Periodic Background Sync)</label>
      <p class="hint">Status: ${esc(periodicSyncStatus)}. Chromium installed PWAs only, roughly every 12 hours at most, timing controlled by the browser. iOS Safari and Firefox do not implement Periodic Background Sync, so on those browsers checks happen when the app is opened or foregrounded. There is no server and no push in this app.</p>
    </div>

    <h2>Install</h2>
    ${isStandalone()
      ? '<p class="muted">Running as an installed app.</p>'
      : `${installPromptEvent ? '<div class="actions"><button class="btn primary" data-action="install-app">Install app</button></div>' : ''}
         ${installStepsHtml()}
         <p class="hint">Installed, the app launches offline and keeps downloads on the device.</p>`}

    <h2>Your Data</h2>
    <div class="notice warn">
      <h3>Podcaster moved to podcaster.scivx.net</h3>
      <p class="small">Browser data is per origin: subscriptions, progress,
        settings, and downloads saved under the old address do not appear
        here automatically. If the old installed app still opens, export a
        JSON backup there first (OPML for subscriptions only), then import
        it below. Do not delete the old installation until the import
        succeeds. If the old address no longer opens, an earlier backup
        file is required. Downloaded audio, Podcast Index credentials, and
        feed-proxy templates are not in JSON backups.</p>
    </div>
    <p class="muted">Subscriptions, progress, queue and settings live in this browser's local storage. Downloaded episodes live in IndexedDB on this device. Nothing is sent anywhere except the requests needed to search directories and fetch feeds/audio. No accounts, no analytics, no tracking.</p>
    ${formatStorageStatus(storageStatus).map((line) => `<p class="muted small">${esc(line)}</p>`).join('')}
    <div class="field">
      <label for="downloadRetentionInput">Delete downloads</label>
      <select id="downloadRetentionInput">
        <option value="off" ${settings.downloadRetention === 'off' ? 'selected' : ''}>Off</option>
        <option value="after-finishing" ${settings.downloadRetention === 'after-finishing' ? 'selected' : ''}>After finishing</option>
        <option value="keep-latest" ${settings.downloadRetention === 'keep-latest' ? 'selected' : ''}>Keep only latest per show</option>
      </select>
      <p class="hint">After finishing deletes an episode's download shortly
        after it is marked played (Undo or marking unplayed cancels; the
        episode loaded in the player is never deleted). Keep only latest
        keeps the newest download of each show and deletes older ones —
        choosing it prunes existing downloads right away. Any show can
        override this in its Show Settings, including Keep all.</p>
    </div>
    <div class="actions">
      <button class="btn" data-action="export-opml">Export OPML</button>
      <button class="btn" data-action="export-backup">Export JSON backup</button>
      <button class="btn" data-action="import-backup">Import JSON backup</button>
      <button class="btn danger" data-action="clear-data">Erase all local data</button>
    </div>
    <h2>Advanced</h2>
    <details class="trim-disclosure settings-disclosure" data-disclosure-key="advanced">
      <summary>Advanced settings · <span class="muted">API key ${piConfigured() ? 'configured' : 'not set'} · proxy ${proxyConfigured() ? 'configured' : 'not set'} · auto-save OPML ${(autoSaveOpml.local.enabled || autoSaveOpml.gist.enabled) ? 'on' : 'off'}</span></summary>
      <p class="muted small">Optional power-user settings and diagnostics. Most people never need anything in here.</p>
      <section class="advanced-card" aria-labelledby="advancedPiHeading">
      <div class="advanced-card-head">
        <h3 id="advancedPiHeading">Podcast Index API key</h3>
        <span class="status-chip ${piConfigured() ? 'is-on' : ''}">${piConfigured() ? 'Set' : 'Not set'}</span>
      </div>
      <p class="advanced-purpose">Backup search and episode source if Podcast Robot is unavailable.</p>
      <p class="muted small">Search, trending, and episode lists already work with no key, via
        Podcast Robot. A personal key is only a backup: if Podcast Robot is
        unavailable, the app falls back to your key, then to the Apple
        Podcasts directory. Free key and secret from
        <a href="https://api.podcastindex.org/" target="_blank" rel="noopener noreferrer">api.podcastindex.org</a>
        (create an account; the key and secret are two different values).
        They are stored only on this device (local storage), are sent only
        to Podcast Index, and are excluded from JSON backups.</p>
      <div class="field">
        <label for="piApiKeyInput">Podcast Index API key</label>
        <input type="password" id="piApiKeyInput" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(settings.piApiKey || '')}">
      </div>
      <div class="field">
        <label for="piApiSecretInput">Podcast Index API secret</label>
        <input type="password" id="piApiSecretInput" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(settings.piApiSecret || '')}">
      </div>
      <div class="actions">
        <button class="btn primary" data-action="save-pi">Save Podcast Index key</button>
        <button class="btn" data-action="clear-pi">Clear</button>
      </div>
      </section>
      <section class="advanced-card" aria-labelledby="advancedProxyHeading">
      <div class="advanced-card-head">
        <h3 id="advancedProxyHeading">Feed proxy</h3>
        <span class="status-chip ${proxyConfigured() ? 'is-on' : ''}">${proxyConfigured() ? 'Set' : 'Not set'}</span>
      </div>
      <p class="advanced-purpose">Reads private/member and other browser-blocked feeds through your own proxy.</p>
      <p class="muted small">Some feed hosts — especially private/member feeds — don't
        allow browsers to read their feeds directly (a browser
        restriction called CORS). Your own proxy fetches those feeds
        for you. If you run one (for example a free Cloudflare
        Worker; a secure sample is
        in <a href="https://github.com/sc137/Podcaster/blob/main/examples/cloudflare-worker.js" target="_blank" rel="noopener noreferrer">examples/cloudflare-worker.js</a>),
        paste its URL template here with <code>{url}</code> where the
        feed address belongs, for example
        <code>https://my-proxy.example.workers.dev/SECRET/?url={url}</code>.
        Feeds are always fetched directly first; your proxy is tried
        only when the direct fetch fails, so a private feed address
        goes to your proxy only when needed — and still never to
        Podcast Robot, Podcast Index, or Apple Podcasts. Treat this
        template as a credential if it contains a secret: it is stored
        only on this device, masked below, and excluded from JSON
        backups.</p>
      <div class="field">
        <label for="feedProxyUrlInput">Feed proxy URL (optional)</label>
        <div class="searchbar">
          <input type="password" id="feedProxyUrlInput" autocomplete="off" autocapitalize="off" spellcheck="false"
            placeholder="https://my-proxy.example.workers.dev/SECRET/?url={url}"
            value="${esc(settings.feedProxyUrl || '')}">
          <button class="btn" type="button" data-action="toggle-proxy-visibility" aria-pressed="false">Show</button>
        </div>
        <p class="hint">Must contain {url} and use HTTPS (localhost HTTP is allowed for development). Test fetches one public feed through the proxy only; it does not save the template.</p>
      </div>
      <div class="actions">
        <button class="btn primary" data-action="save-proxy">Save feed proxy</button>
        <button class="btn" data-action="test-proxy">Test feed proxy</button>
        <button class="btn" data-action="clear-proxy">Clear</button>
      </div>
      </section>
      ${autoSaveOpmlHtml()}
      <section class="advanced-card" aria-labelledby="advancedDiagnosticsHeading">
      <div class="advanced-card-head">
        <h3 id="advancedDiagnosticsHeading">Diagnostics</h3>
        <span class="status-chip ${(lastResumeDiagnostic || lastStreamDiagnostic || audioSessionLog.length || executionGapLog.length) ? 'is-on' : ''}">${(lastResumeDiagnostic || lastStreamDiagnostic || audioSessionLog.length || executionGapLog.length) ? 'Recorded' : 'No data'}</span>
      </div>
      <p class="advanced-purpose">Last resume and media-session details for troubleshooting playback.</p>
      <p class="muted small">${esc(formatResumeDiagnostic(lastResumeDiagnostic))}<br>${esc(formatMediaSessionPlay(lastMediaSessionPlayAt))}<br>${esc(formatStreamDiagnostic(lastStreamDiagnostic))}<br>${esc(formatAudioSessionDiagnostic(audioSessionLog, 'audioSession' in navigator ? navigator.audioSession : null))}<br>${esc(formatExecutionDiagnostic(executionGapLog, documentInstance))}</p>
      <p class="hint"><strong>Lock-screen and car controls:</strong> your iPhone may switch playback controls to another app after Podcaster has been paused for a while. Open Podcaster and tap Play to continue from your saved position.</p>
      </section>
    </details>

    <h2>About</h2>
    <p class="muted"><strong>Podcaster — version ${APP_VERSION}</strong></p>
    <p class="muted">Made by <a href="https://cantus.us/projects" target="_blank" rel="noopener noreferrer">Sable Cantus</a></p>
    ${featuredSub
      ? `<div class="actions">
           <button class="btn" disabled>✓ Subscribed to ${esc(FEATURED_SHOW.title)}</button>
           <button class="btn" data-action="open-show" data-feed="${esc(featuredSub.feedUrl)}">Open</button>
         </div>`
      : `<div class="actions">
           <button class="btn primary" data-action="subscribe-featured">Subscribe to ${esc(FEATURED_SHOW.title)}</button>
         </div>`}
    <p class="hint">${esc(FEATURED_SHOW.title)} is Sable's podcast. Subscribing adds it to your Library.</p>
    <div class="actions">
      ${refreshButtonHtml('update', 'check-update', { className: 'btn refresh-btn' })}
      <button class="btn" data-action="run-setup">Run setup again</button>
    </div>
    <p class="hint">Run setup again reopens the welcome setup (your current topics are prefilled).</p>
    <p class="hint">Checks for a newer version and reloads if one is found. Your subscriptions, progress, downloads, Podcast Index key and feed proxy are kept.</p>
    <p class="muted">No account and no server of its own — your subscriptions, progress and downloads stay on this device. Search and discovery use Podcast Robot (Podcast Index data) — your topics and subscriptions are not sent to it as ranking hints unless you opt in under Discover settings above; episodes and show notes come from each show's RSS feed, through your feed proxy when configured, with directory fallbacks for public feeds. <a href="https://github.com/sc137/Podcaster#readme" target="_blank" rel="noopener noreferrer">Full details in the project README</a>.</p>
    <h3>What is a podcast?</h3>
    <p class="muted">A podcast is simply an <a href="https://en.wikipedia.org/wiki/RSS" target="_blank" rel="noopener noreferrer">RSS</a> feed with an audio file, like an MP3, attached to each episode. There is no central podcast authority or required hosting service. You can record your own audio, publish your own feed, and share it directly with your audience.</p>
    <p class="muted">Many thanks to <a href="https://archive.org/details/the-history-of-podcasting-adam-curry" target="_blank" rel="noopener noreferrer">Adam Curry</a> and Dave Winer for making audio broadcasting free and accessible to everyone.</p>`;
}

// ------------------------------------------------------- swipe to dismiss
// Modern Web Guidance swipe-to-remove, adapted to Library rows: each
// row is a scroll-snap track (spacer | content | spacer); an
// IntersectionObserver rooted at the track commits the same dismiss
// action as the ✕ button when the content is mostly swiped away, in
// either direction. Rows are rebuilt on every render, so observers
// are torn down and re-created with the DOM. Without
// IntersectionObserver the rows simply render normally and the ✕
// button remains available.
let swipeObservers = [];
let swipeResizeObserver = null;
function teardownSwipeRows() {
  for (const observer of swipeObservers) observer.disconnect();
  swipeObservers = [];
  swipeResizeObserver?.disconnect();
  swipeResizeObserver = null;
}
function initSwipeRows() {
  teardownSwipeRows();
  if (!('IntersectionObserver' in window)) return;
  const needsScrollWorkaround = !window.CSS?.supports?.('scroll-initial-target', 'nearest');
  if (needsScrollWorkaround && 'ResizeObserver' in window) {
    // Safari can reset snap-container scroll on resize; re-center
    // rows that are at rest (not mid-swipe or being removed).
    swipeResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const track = entry.target;
        const item = track.closest('.swipe-row');
        if (item && !item.classList.contains('is-activating')
          && !item.classList.contains('is-removing')) {
          track.scrollLeft = track.clientWidth;
        }
      }
    });
  }
  viewEl.querySelectorAll('.swipe-row[data-dismiss-key]').forEach((item) => {
    const track = item.querySelector('.swipe-track');
    const content = item.querySelector('.swipe-content');
    if (!track || !content) return;
    item.classList.add('is-initialized');
    // Center on the content column BEFORE observing, so the initial
    // scroll is not mistaken for a swipe commit.
    track.scrollLeft = track.clientWidth;
    swipeResizeObserver?.observe(track);
    let committed = false;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry || committed) return;
      const ratio = entry.intersectionRatio;
      const offset = entry.boundingClientRect.x - entry.rootBounds.x;
      if (offset !== 0) item.dataset.swipeDirection = offset > 0 ? 'left' : 'right';
      if (ratio < 0.2) {
        committed = true;
        observer.disconnect();
        swipeResizeObserver?.unobserve(track);
        item.classList.add('is-removing');
        item.inert = true;
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const height = item.getBoundingClientRect().height;
        const collapse = item.animate(
          [{ height: `${height}px` }, { height: '0px' }],
          { duration: reduce ? 150 : 220, easing: 'ease', fill: 'forwards' },
        );
        collapse.finished.catch(() => {}).then(() => {
          dismissEpisode(item.dataset.dismissKey, item.dataset.dismissTitle || '', item.dataset.dismissContext || 'Latest episodes');
        });
        return;
      }
      item.classList.toggle('is-activating', ratio < 0.8);
    }, { root: track, threshold: [0.2, 0.8] });
    observer.observe(content);
    swipeObservers.push(observer);
  });
}

// ------------------------------------------------------------------ render
const TITLES = { library: 'Podcasts', discover: 'Discover', downloads: 'Downloads', settings: 'Settings', show: 'Show', episode: 'Episode', onboarding: 'Welcome', category: 'Discover' };

function render() {
  const tabForRoute = route.name === 'category' ? 'discover' : ['library', 'discover', 'downloads', 'settings'].includes(route.name) ? route.name : null;
  document.querySelectorAll('.tab').forEach((tab) => {
    const active = tab.dataset.tab === tabForRoute;
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  $('#backBtn').classList.toggle('hidden', routeStack.length === 0);
  $('#appTitle').textContent = route.name === 'category'
    ? categoryTitle(route.kind, route.topic)
    : route.name === 'show' && showState.show
    ? showState.show.title
    : route.name === 'episode' && episodeState.show
      ? episodeState.show.title
      : TITLES[route.name] || 'Podcasts';
  document.title = route.name === 'library' || route.name === 'onboarding'
    ? 'Podcaster'
    : `${$('#appTitle').textContent} · Podcaster`;

  // Preserve horizontal carousel scroll across re-renders (live /
  // trending / topic / subscription rows), keyed by data-scroll-key,
  // so a background refresh does not snap a swiped row back to 0.
  const hscrollLeft = new Map();
  viewEl.querySelectorAll('.hscroll[data-scroll-key]').forEach((el) => {
    if (el.scrollLeft) hscrollLeft.set(el.dataset.scrollKey, el.scrollLeft);
  });

  // Preserve expanded disclosures (e.g. show-page volume) across
  // re-renders, keyed by data-disclosure-key, so a background refresh
  // does not collapse a control the user is adjusting.
  const openDisclosures = new Set();
  viewEl.querySelectorAll('details[data-disclosure-key][open]').forEach((el) => {
    openDisclosures.add(el.dataset.disclosureKey);
  });

  // Preserve in-progress typing in search/settings across re-renders.
  const activeId = document.activeElement?.id;
  const activeValue = activeId ? document.activeElement.value : null;
  const activeStart = activeId ? document.activeElement.selectionStart : null;

  document.body.classList.toggle('onboarding-active', route.name === 'onboarding');
  viewEl.innerHTML = route.name === 'onboarding' ? onboardingView()
    : route.name === 'library' ? libraryView()
    : route.name === 'discover' ? discoverView()
    : route.name === 'category' ? categoryView()
    : route.name === 'downloads' ? downloadsView()
    : route.name === 'settings' ? settingsView()
    : route.name === 'show' ? showView()
    : route.name === 'episode' ? episodeView()
    : '';

  if (hscrollLeft.size) {
    viewEl.querySelectorAll('.hscroll[data-scroll-key]').forEach((el) => {
      const left = hscrollLeft.get(el.dataset.scrollKey);
      if (left) el.scrollLeft = left;
    });
  }

  if (openDisclosures.size) {
    viewEl.querySelectorAll('details[data-disclosure-key]').forEach((el) => {
      if (openDisclosures.has(el.dataset.disclosureKey)) el.open = true;
    });
  }

  if (activeId && activeValue !== null) {
    const el = document.getElementById(activeId);
    if (el && el.value !== activeValue) {
      el.value = activeValue;
      el.focus();
      try { el.setSelectionRange(activeStart, activeStart); } catch { /* non-text input */ }
    }
  }
  initSwipeRows();
  if (route.name === 'episode' && episodeState.focusNotes) {
    // Opened from the player: land on the show notes directly, no
    // extra tap. Mini-player stays visible below for context.
    document.getElementById('showNotesHeading')
      ?.scrollIntoView({ block: 'start' });
  }
  if (route.name === 'settings') refreshStorageStatus().catch(() => {});
  updatePlayerUi();
  syncRefreshUi();
  // Boot signal for the index.html watchdog: first render completed.
  window.__appBooted = true;
  document.documentElement.dataset.appBooted = '1';
}

// ----------------------------------------------------------------- actions
async function handleAction(action, el) {
  const feed = el.dataset.feed;
  const key = el.dataset.key;
  switch (action) {
    case 'goto': {
      routeStack.length = 0;
      navigate({ name: el.dataset.tab }, { replace: true });
      if (el.dataset.tab === 'discover') loadDiscover();
      if (el.dataset.tab === 'library') loadLive();
      if (el.dataset.tab === 'downloads') { downloadsList = await refreshDownloadIndex(); render(); }
      break;
    }
    case 'open-show': openShow(feed); break;
    case 'open-category': openCategory(el.dataset.kind, el.dataset.topic || ''); break;
    case 'retry-category': {
      categoryState.delete(`${route.kind}:${route.topic || ''}`);
      render();
      loadCategory(route.kind, route.topic);
      break;
    }
    case 'play-latest-show': {
      const hint = showRegistry.get(feed) || { feedUrl: feed, title: feed };
      el.disabled = true;
      try {
        const data = await loadShow(hint);
        registerShows([data.show]);
        if (data.episodes.length) await playEpisode(data.episodes[0], data.show);
        else toast('No episodes found for this show.', 5000, { error: true });
      } catch (e) {
        toast(`Could not load the latest episode (${e.message}).`, 6000, { error: true });
      } finally { el.disabled = false; render(); }
      break;
    }
    case 'open-episode': {
      const entry = episodeRegistry.get(key);
      if (entry) openEpisode(entry.ep, entry.show);
      break;
    }
    case 'play-episode': {
      const entry = episodeRegistry.get(key);
      if (!entry) break;
      if (current && episodeKey(current.ep) === key) togglePlay();
      else await playEpisode(entry.ep, entry.show);
      render();
      break;
    }
    case 'play-live': {
      const entry = liveRegistry.get(key);
      if (!entry) break;
      if (current && episodeKey(current.ep) === key) togglePlay();
      else await playEpisode(entry.ep, entry.show);
      render();
      break;
    }
    case 'open-live-show': await openLiveShow(key); break;
    case 'play-stream': {
      const stream = streamRegistry.get(el.dataset.streamId)
        || streams.find((s) => s.id === el.dataset.streamId);
      if (stream) await playStream(stream);
      break;
    }
    case 'toggle-stream-subscribe': {
      const stream = streamRegistry.get(el.dataset.streamId)
        || streams.find((s) => s.id === el.dataset.streamId);
      if (!stream) break;
      if (isStreamSubscribed(stream.id)) unsubscribeStream(stream.id);
      else subscribeStream(stream);
      render();
      break;
    }
    case 'remove-stream': {
      unsubscribeStream(el.dataset.streamId);
      render();
      break;
    }
    case 'refresh-live': loadLive({ force: true, manual: true }); break;
    case 'play-latest': {
      const eps = showState.data?.episodes;
      if (!eps?.length) break;
      if (current && episodeKey(current.ep) === episodeKey(eps[0])) togglePlay();
      else await playEpisode(eps[0], showState.data.show);
      break;
    }
    case 'queue-episode': {
      const entry = episodeRegistry.get(key);
      if (entry) addToQueue(entry.ep, entry.show);
      break;
    }
    case 'download-episode': {
      const entry = episodeRegistry.get(key);
      if (!entry) break;
      if (downloadedKeys.has(key)) {
        toast(`Already downloaded (${formatBytes(downloadedKeys.get(key))}). Delete it from Downloads to free space.`);
      } else {
        downloadEpisode(entry.ep, entry.show);
      }
      break;
    }
    case 'delete-download': {
      cancelRetentionDelete(key);
      await downloadDelete(key);
      downloadedKeys.delete(key);
      downloadsList = await refreshDownloadIndex();
      refreshStorageStatus({ force: true }).catch(() => {});
      toast('Download deleted.');
      render();
      break;
    }
    case 'toggle-subscribe': {
      if (isSubscribed(feed)) unsubscribe(feed);
      else {
        const show = showRegistry.get(feed) || (showState.show?.feedUrl === feed ? showState.show : null);
        if (show) subscribe(show);
      }
      render();
      break;
    }
    case 'toggle-played': {
      markPlayed(key, !played.has(key));
      render();
      break;
    }
    case 'dismiss-episode': {
      dismissEpisode(
        key,
        el.closest('.swipe-row')?.dataset.dismissTitle || '',
        el.dataset.dismissContext || 'Latest episodes',
      );
      break;
    }
    case 'seek-to': {
      const seconds = Number(el.dataset.seconds);
      const ep = episodeState.ep;
      const show = episodeState.show;
      if (current && ep && episodeKey(current.ep) === episodeKey(ep)) {
        audio.currentTime = seconds;
        audio.play().catch(() => {});
        updatePlayerUi();
      } else if (ep && show) {
        await playEpisode(ep, show, { startAt: seconds });
      }
      break;
    }
    case 'show-more-episodes': {
      const feedUrl = showState.show?.feedUrl;
      const episodes = showState.data?.episodes || [];
      if (!feedUrl || !episodes.length) break;
      const page = episodePage(episodes.length,
        showEpisodePage.feedUrl === feedUrl ? showEpisodePage.visibleCount : EPISODE_PAGE_SIZE);
      if (page.nextVisible <= page.visible) break;
      const firstNew = episodes[page.visible];
      showEpisodePage = { feedUrl, visibleCount: page.nextVisible };
      render();
      // Focus the first newly revealed episode so keyboard and
      // screen-reader users land where the new rows begin instead
      // of losing focus when the button is replaced.
      const firstNewKey = firstNew ? episodeKey(firstNew) : '';
      const target = firstNewKey
        ? document.querySelector(`[data-action="open-episode"][data-key="${CSS.escape(firstNewKey)}"]`)
        : null;
      (target || document.querySelector('[data-action="show-more-episodes"]'))?.focus();
      break;
    }
    case 'refresh-latest': refreshLatest({ manual: true }); break;
    case 'refresh-show': refreshShow(); break;
    case 'import-opml': $('#opmlFile').click(); break;
    case 'export-opml': exportOpml(); break;
    case 'export-backup': exportBackup(); break;
    case 'import-backup': $('#backupFile').click(); break;
    case 'opml-select-all':
    case 'opml-select-none': {
      const preview = opmlUrlState.preview;
      if (!preview) break;
      const select = action === 'opml-select-all';
      for (const row of preview.rows) {
        if (row.status !== 'subscribed') row.selected = select;
      }
      render();
      break;
    }
    case 'opml-preview-more': {
      if (opmlUrlState.preview) {
        opmlUrlState.preview.visibleCount += OPML_PREVIEW_LIMIT;
        render();
      }
      break;
    }
    case 'opml-import-selected': importSelectedOpmlPreview(); break;
    case 'opml-preview-cancel': {
      opmlUrlState = { ...opmlUrlState, preview: null, error: '', status: '' };
      render();
      $('#opmlUrlInput')?.focus();
      break;
    }
    case 'opml-check-followed': {
      fetchOpmlPreview(el.dataset.url, { mode: 'check' });
      break;
    }
    case 'opml-remove-followed': {
      followedOpmlLists = followedOpmlLists.filter((l) => l.url !== el.dataset.url);
      saveFollowedOpmlLists();
      toast('Followed OPML list removed. Your subscriptions are unchanged.');
      render();
      break;
    }
    case 'save-autosave-opml': {
      const wasEnabled = anyAutoSaveEnabled();
      autoSaveOpml.gist = {
        ...autoSaveOpml.gist,
        enabled: Boolean($('#gistEnabledInput')?.checked),
        token: $('#gistTokenInput')?.value.trim() || '',
        gistId: $('#gistIdInput')?.value.trim() || '',
      };
      if ($('#localEnabledInput')) {
        autoSaveOpml.local.enabled = Boolean($('#localEnabledInput').checked);
      }
      saveAutoSaveOpml();
      toast('Auto-save OPML settings saved on this device. The Gist token is excluded from backups.');
      render();
      // First enable publishes right away so the public feed exists.
      if (anyAutoSaveEnabled() && (!wasEnabled
        || publicOpml().signature !== autoSaveOpml.lastSignature)) {
        publishOpml({ manual: true }).then(() => render()).catch(() => {});
      }
      break;
    }
    case 'publish-opml-now': {
      await publishOpml({ manual: true });
      render();
      break;
    }
    case 'copy-opml-url': {
      try {
        await navigator.clipboard.writeText(el.dataset.url);
        toast('Public OPML URL copied.');
      } catch {
        toast(`Copy this URL: ${el.dataset.url}`, 9000);
      }
      break;
    }
    case 'choose-opml-file': {
      if (!localFileSupported()) {
        toast('Local file auto-save needs desktop Chrome or Edge.', 6000, { error: true });
        break;
      }
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: 'subscriptions.opml',
          types: [{ description: 'OPML', accept: { 'text/x-opml': ['.opml'], 'text/xml': ['.xml'] } }],
        });
        await idbOp('readwrite', (store) => store.put(handle, 'opmlFileHandle'), 'kv');
        autoSaveOpml.local.fileName = handle.name || 'subscriptions.opml';
        autoSaveOpml.local.enabled = true;
        saveAutoSaveOpml();
        toast(`Local OPML file chosen: ${autoSaveOpml.local.fileName}. Auto-save is on for it.`);
        render();
        publishOpml({ manual: true }).then(() => render()).catch(() => {});
      } catch (e) {
        if (e?.name !== 'AbortError') toast(`Could not choose a file: ${e.message}`, 7000, { error: true });
      }
      break;
    }
    case 'save-topics': {
      const topics = $('#topicsInput').value.split('\n').map((t) => t.trim()).filter(Boolean);
      settings.topics = topics.length ? topics : DEFAULT_TOPICS;
      saveSettings();
      discoverState.topics.clear();
      toast('Topics saved.');
      render();
      break;
    }
    case 'save-skips': {
      settings.skipBack = clamp(Number($('#skipBackInput').value) || 15, 5, 120);
      settings.skipForward = clamp(Number($('#skipForwardInput').value) || 30, 5, 120);
      saveSettings();
      skipLabels();
      toast(`Skip back ${settings.skipBack}s, forward ${settings.skipForward}s.`);
      break;
    }
    case 'check-update': {
      if (refreshStatusFor('update') === 'busy') {
        toast('Already checking for updates…');
        break;
      }
      setRefreshState('update', 'busy', { announce: 'Checking for updates…', restoreFocus: true });
      toast('Checking for updates…');
      let failed = false;
      try {
        if ('serviceWorker' in navigator) {
          const registration = await navigator.serviceWorker.getRegistration();
          if (registration) await registration.update();
        }
        // Drop cached app-shell files so the reload fetches fresh copies.
        // localStorage / IndexedDB (subscriptions, progress, downloads,
        // Podcast Index key) are untouched.
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.filter((k) => k.startsWith('podcast-player-shell')).map((k) => caches.delete(k)));
        }
      } catch { failed = true; }
      if (failed) {
        setRefreshState('update', 'error');
        toast('Update check hit a problem; reloading anyway to fetch a fresh copy…', 5000, { error: true });
        // Let the error state be seen before the reload wipes it.
        setTimeout(() => location.reload(), REFRESH_FEEDBACK_MS);
      } else {
        setRefreshState('update', 'success');
        location.reload();
      }
      break;
    }
    case 'run-setup': startOnboarding(); break;
    case 'subscribe-featured': {
      if (isSubscribed(FEATURED_SHOW.feedUrl)) { render(); break; }
      // Same flow as Add by RSS feed URL, but stay in Settings so the
      // button flips to its subscribed state.
      registerShows([FEATURED_SHOW]);
      toast('Fetching feed…');
      try {
        const data = await loadShow(FEATURED_SHOW, { force: true });
        registerShows([data.show]);
        subscribe(data.show);
      } catch {
        // Feed unreadable right now: subscribe with the known title/URL and
        // let enrichment fill in metadata later.
        subscribe(FEATURED_SHOW);
        queueEnrichment([FEATURED_SHOW]);
      }
      render();
      break;
    }
    case 'onboard-next': {
      captureOnboardingInputs();
      onboardingState.step = Math.min(3, onboardingState.step + 1);
      render(); window.scrollTo(0, 0);
      break;
    }
    case 'onboard-back': {
      captureOnboardingInputs();
      onboardingState.step = Math.max(1, onboardingState.step - 1);
      onboardingState.topicError = '';
      render(); window.scrollTo(0, 0);
      break;
    }
    case 'onboard-import': {
      // Existing OPML flow; importing counts as set up.
      settings.onboarded = true;
      saveSettings();
      onboardingState = null;
      routeStack.length = 0;
      navigate({ name: 'library' }, { replace: true });
      $('#opmlFile').click();
      break;
    }
    case 'onboard-topic': {
      captureOnboardingInputs();
      const topic = el.dataset.topic;
      if (onboardingState.topics.has(topic)) onboardingState.topics.delete(topic);
      else onboardingState.topics.add(topic);
      onboardingState.topicError = '';
      render();
      break;
    }
    case 'onboard-topics-continue': {
      captureOnboardingInputs();
      const topics = normalizeTopics([...onboardingState.topics]);
      if (!topics.length) {
        onboardingState.topicError = 'Pick at least one topic, or tap Skip to keep the starter topics.';
        render();
        break;
      }
      settings.topics = topics;
      saveSettings();
      discoverState.topics.clear();
      onboardingState.step = 3;
      render(); window.scrollTo(0, 0);
      break;
    }
    case 'onboard-topics-skip': {
      captureOnboardingInputs();
      settings.topics = [...DEFAULT_TOPICS];
      saveSettings();
      discoverState.topics.clear();
      onboardingState.topics = new Set(DEFAULT_TOPICS);
      onboardingState.step = 3;
      render(); window.scrollTo(0, 0);
      break;
    }
    case 'onboard-finish': {
      captureOnboardingInputs();
      discoverState.trending = null;
      discoverState.trendingError = '';
      finishOnboarding('discover');
      break;
    }
    case 'onboard-finish-settings': {
      captureOnboardingInputs();
      finishOnboarding('settings');
      break;
    }
    case 'save-pi': {
      settings.piApiKey = $('#piApiKeyInput').value.trim();
      settings.piApiSecret = $('#piApiSecretInput').value.trim();
      saveSettings();
      discoverState.trending = null;
      discoverState.trendingError = '';
      episodeCache.clear();
      toast(piConfigured()
        ? 'Podcast Index key saved on this device as a backup source.'
        : 'Podcast Index key cleared (both key and secret are needed).');
      render();
      break;
    }
    case 'clear-pi': {
      settings.piApiKey = '';
      settings.piApiSecret = '';
      saveSettings();
      discoverState.trending = null;
      discoverState.trendingError = '';
      episodeCache.clear();
      toast('Podcast Index key and secret cleared from this device.');
      render();
      break;
    }
    case 'toggle-proxy-visibility': {
      const input = $('#feedProxyUrlInput');
      if (input) {
        const reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        el.textContent = reveal ? 'Hide' : 'Show';
        el.setAttribute('aria-pressed', String(reveal));
        input.focus();
      }
      break;
    }
    case 'save-proxy': {
      const input = $('#feedProxyUrlInput');
      const validation = validateProxyTemplate(input?.value);
      if (!validation.ok) {
        toast(validation.error, 7000, { error: true });
        input?.focus();
        break;
      }
      settings.feedProxyUrl = validation.template;
      saveSettings(); // also mirrors to IndexedDB for background checks
      episodeCache.clear();
      toast('Feed proxy saved on this device. Feeds still load directly first; the proxy is only a fallback.');
      render();
      break;
    }
    case 'test-proxy': {
      const input = $('#feedProxyUrlInput');
      const validation = validateProxyTemplate(input?.value);
      if (!validation.ok) {
        toast(validation.error, 7000, { error: true });
        input?.focus();
        break;
      }
      el.disabled = true;
      const originalLabel = el.textContent;
      el.textContent = 'Testing…';
      toast('Testing your feed proxy with one public feed…');
      try {
        const { text } = await fetchFeedText(FEATURED_SHOW.feedUrl, {
          proxyTemplate: validation.template,
          proxyOnly: true,
        });
        if (!/<(?:rss|feed)[\s>]/i.test(text)) {
          throw new Error('the proxy responded, but not with a podcast feed');
        }
        toast('Feed proxy test succeeded. Save it to use it as a fallback.', 6000);
      } catch (e) {
        toast(`Feed proxy test failed: ${e.message}`, 8000, { error: true });
      } finally {
        if (el.isConnected) {
          el.disabled = false;
          el.textContent = originalLabel;
        }
      }
      break;
    }
    case 'clear-proxy': {
      settings.feedProxyUrl = '';
      saveSettings(); // also clears the IndexedDB mirror
      episodeCache.clear();
      toast('Feed proxy cleared from this device.');
      render();
      break;
    }
    case 'install-app': {
      if (installPromptEvent) {
        installPromptEvent.prompt();
        const choice = await installPromptEvent.userChoice.catch(() => null);
        installPromptEvent = null;
        if (choice?.outcome === 'accepted') {
          requestPersistentStorage('install-accepted').catch(() => {});
        }
        render();
      }
      break;
    }
    case 'clear-data': {
      if (!confirm('Erase all subscriptions, progress, queue, settings and downloads stored on this device? Export an OPML or JSON backup first if you want to keep them.')) break;
      cancelAllRetentionDeletes();
      destroyMse();
      destroyHls();
      audio.pause();
      current = null;
      pausedAt = null;
      lastResumeDiagnostic = null;
      lastMediaSessionPlayAt = null;
      lastStreamDiagnostic = null;
      audioSessionLog = [];
      executionGapLog = [];
      if (currentObjectUrl) { URL.revokeObjectURL(currentObjectUrl); currentObjectUrl = null; }
      audio.removeAttribute('src');
      if ('mediaSession' in navigator) {
        try { navigator.mediaSession.metadata = null; } catch { /* unsupported */ }
      }
      syncMediaSessionState();
      localStorage.clear();
      const all = await downloadsAll();
      for (const d of all) await downloadDelete(d.key);
      subscriptions = []; progress = {}; played = new Set(); queue = [];
      latestByFeed = {}; ackedLatest = {}; dismissedLatest = {}; lastCheckAt = null; feedCheckAt = {}; volumeTrims = {};
      showDownloadRetention = {};
      followedOpmlLists = [];
      streams = [];
      somaState = { channels: somaState.channels, error: '', loading: false };
      opmlUrlState = { url: '', busy: false, error: '', status: '', preview: null };
      autoSaveOpml = defaultAutoSaveOpml();
      opmlAutoSaveDebounced.cancel();
      await idbOp('readwrite', (store) => store.delete('opmlFileHandle'), 'kv').catch(() => {});
      appleLookupCache = {}; appleResolveCache = {};
      storagePersistRecord = null;
      storagePersistReasonsTried.clear();
      storageStatus = {
        usage: null, quota: null, persisted: null,
        downloadsCount: 0, downloadsBytes: 0, checkedAt: 0, loading: false,
      };
      downloadedKeys.clear(); downloadsList = [];
      settings = {
        topics: [...DEFAULT_TOPICS], skipBack: 15, skipForward: 30, speed: 1,
        autoCheck: true, backgroundCheck: true, carSkip: true, shareFollows: false,
        downloadRetention: 'off', launchPreference: 'previous',
        piApiKey: '', piApiSecret: '', feedProxyUrl: '', onboarded: false,
      };
      applyVolume();
      discoverState = { query: '', results: null, note: '', topics: new Map(), trending: null, trendingError: '', live: null, liveAt: 0, liveError: '', liveUpdatedAt: 0 };
      episodeCache.clear();
      mirrorToIdb();
      toast('All local data erased.');
      startOnboarding();
      break;
    }
    case 'reset-trim': {
      setTrimDbForFeed(feed, 0);
      break;
    }
    case 'queue-play': {
      const item = queue[Number(el.dataset.index)];
      if (item && current && episodeKey(current.ep) === episodeKey(item.ep)) {
        togglePlay();
        break;
      }
      queue.splice(Number(el.dataset.index), 1);
      saveQueue();
      if (item) await playEpisode(item.ep, item.show);
      renderQueue();
      break;
    }
    case 'queue-remove': {
      queue.splice(Number(el.dataset.index), 1);
      saveQueue();
      renderQueue();
      render();
      break;
    }
    default: break;
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (el) handleAction(el.dataset.action, el);
});
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => handleAction('goto', tab));
});
$('#backBtn').addEventListener('click', goBack);
$('#refreshBtn').addEventListener('click', () => refreshLatest({ manual: true }));

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id === 'searchForm') {
    const query = $('#searchInput').value.trim();
    if (!query) {
      discoverState.results = null;
      discoverState.query = '';
      render();
      loadDiscover();
      return;
    }
    discoverState.query = query;
    loadSomaChannels();
    viewEl.innerHTML = '<p class="spinner">Searching…</p>';
    try {
      const { shows, note } = await searchShows(query, 30);
      discoverState.results = shows;
      discoverState.note = note;
      registerShows(shows);
    } catch (err) {
      discoverState.results = [];
      discoverState.note = `Search failed: ${err.message}`;
    }
    render();
  }
  if (e.target.id === 'onboardTopicForm') {
    for (const topic of parseTopicInput($('#onboardCustomTopic').value)) {
      onboardingState.topics.add(topic);
    }
    onboardingState.customTopic = '';
    onboardingState.topicError = '';
    // Clear the live input before render: render() preserves
    // in-progress typing by id and would restore the just-added
    // topic text over the cleared state.
    $('#onboardCustomTopic').value = '';
    render();
    const input = $('#onboardCustomTopic');
    if (input) { input.value = ''; input.focus(); }
    return;
  }
  if (e.target.id === 'opmlUrlForm') {
    fetchOpmlPreview($('#opmlUrlInput').value);
    return;
  }
  if (e.target.id === 'addStreamForm') {
    const rawUrl = $('#addStreamUrl').value.trim();
    const name = $('#addStreamName').value.trim();
    const classified = classifyStreamUrl(rawUrl);
    if (classified.kind === 'invalid') {
      toast(classified.error, 8000, { error: true });
      $('#addStreamUrl')?.focus();
      return;
    }
    try {
      let stream;
      if (classified.kind === 'soma') {
        toast('Fetching SomaFM channel…');
        const channels = await loadSomaChannels();
        stream = (channels || []).find((ch) => ch.somaId === classified.somaId);
        if (!stream) {
          toast(`No SomaFM channel named “${classified.somaId}”. Check the station URL, or browse channels in Discover.`, 7000, { error: true });
          return;
        }
        if (name) stream = { ...stream, title: name };
        await resolveStreamUrls(stream).catch(() => {});
      } else {
        stream = {
          id: manualStreamId(rawUrl),
          somaId: '',
          title: name || '',
          description: '',
          genre: '',
          image: '',
          playlistUrl: classified.kind === 'playlist' ? rawUrl : '',
          streamUrl: classified.kind === 'playlist' ? '' : rawUrl,
          streamUrls: classified.kind === 'playlist' ? [] : [rawUrl],
          source: 'manual',
          link: '',
        };
        // Resolve playlists now so a dead/CORS-blocked playlist fails
        // here with a clear message, not later at play time; the
        // resolved URL also gives a fallback title from the playlist.
        const resolvedUrls = await resolveStreamUrls(stream);
        if (!stream.title) {
          try { stream.title = new URL(resolvedUrls[0]).hostname; } catch { stream.title = 'Live stream'; }
        }
      }
      if (isStreamSubscribed(stream.id)) {
        toast(`${stream.title} is already in your Streams.`);
      } else {
        subscribeStream(stream);
      }
      routeStack.length = 0;
      navigate({ name: 'library' }, { replace: true });
    } catch (err) {
      toast(err.message, 9000, { error: true });
    }
    return;
  }
  if (e.target.id === 'addFeedForm') {
    const feedUrl = $('#addFeedUrl').value.trim();
    if (!feedUrl) return;
    const hint = { feedUrl, title: feedUrl };
    registerShows([hint]);
    toast(isPrivateFeedUrl(feedUrl)
      ? (proxyConfigured()
        ? 'Private feed detected: its address will not be sent to any directory. Fetching directly first, then through your feed proxy if needed…'
        : 'Private feed detected: its address stays on this device and will not be sent to any directory. Fetching it directly…')
      : 'Fetching feed…', isPrivateFeedUrl(feedUrl) ? 7000 : undefined);
    try {
      const data = await loadShow(hint, { force: true });
      registerShows([data.show]);
      subscribe(data.show);
      openShow(feedUrl);
    } catch (err) {
      // Still allow subscribing to a feed the browser cannot read right now;
      // enrichment / future checks may succeed, and OPML export keeps it.
      if (confirm(`This feed could not be read from the browser (${err.message}). Subscribe anyway with just the URL?`)) {
        subscribe(hint);
        queueEnrichment([hint]);
        render();
      }
    }
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'opmlUrlInput') opmlUrlState.url = e.target.value;
  const slider = e.target.closest?.('[data-trim-slider]');
  if (slider) setTrimDbForFeed(slider.dataset.feed, Number(slider.value));
});

// Stream intent: resolve one channel's playlist when the user
// presses or focuses its card, ahead of the click, so the play tap
// can still start synchronously on iOS without bulk-prefetching
// every SomaFM playlist on Discover load.
for (const intentEvent of ['pointerdown', 'focusin']) {
  document.addEventListener(intentEvent, (e) => {
    const el = e.target.closest?.('[data-action="play-stream"]');
    const stream = el && streamRegistry.get(el.dataset.streamId);
    if (stream) prefetchStreamUrls([stream]);
  });
}

document.addEventListener('change', (e) => {
  if (e.target.id === 'carSkipInput') {
    settings.carSkip = e.target.checked;
    saveSettings();
    setMediaSession(); // re-register handlers with the new behavior
  }
  if (e.target.id === 'shareFollowsInput') {
    settings.shareFollows = e.target.checked;
    saveSettings();
  }
  if (e.target.id === 'autoCheckInput') {
    settings.autoCheck = e.target.checked;
    saveSettings();
  }
  if (e.target.id === 'backgroundCheckInput') {
    settings.backgroundCheck = e.target.checked;
    saveSettings();
    setupPeriodicSync();
  }
  if (e.target.id === 'launchPreferenceInput') {
    settings.launchPreference = normalizeLaunchPreference(e.target.value);
    saveSettings();
  }
  if (e.target.id === 'downloadRetentionInput') {
    setGlobalDownloadRetention(e.target.value).catch(() => {});
  }
  const opmlCheckbox = e.target.closest?.('[data-opml-preview-key]');
  if (opmlCheckbox && opmlUrlState.preview) {
    const row = opmlUrlState.preview.rows.find((r) => r.key === opmlCheckbox.dataset.opmlPreviewKey);
    if (row && row.status !== 'subscribed') {
      row.selected = opmlCheckbox.checked;
      const count = opmlUrlState.preview.rows.filter((r) => r.selected).length;
      const countEl = document.querySelector('[data-opml-selected-count]');
      if (countEl) countEl.textContent = String(count);
      const importBtn = document.querySelector('[data-action="opml-import-selected"]');
      if (importBtn) importBtn.disabled = count === 0;
    }
  }
  const retentionSelect = e.target.closest?.('[data-retention-select]');
  if (retentionSelect) {
    setShowDownloadRetention(retentionSelect.dataset.feed, retentionSelect.value).catch(() => {});
  }
});

// OPML import: file picker + drag and drop.
$('#opmlFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) importOpmlText(await file.text(), file.name);
});
$('#backupFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) importBackupText(await file.text());
});
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drop-active');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('drop-active');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('drop-active');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const text = await file.text();
  if (/\.json$/i.test(file.name)) importBackupText(text);
  else importOpmlText(text, file.name);
});

// Artwork fallback without inline handlers (CSP script-src 'self'):
// broken episode-row artwork swaps to the app icon, once.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.classList.contains('ep-art')
      && !img.src.endsWith('/icon.svg')) img.src = 'icon.svg';
}, true);

// Player chrome wiring.
$('#miniPlay').addEventListener('click', togglePlay);
$('#playBtn').addEventListener('click', togglePlay);
$('#miniBack').addEventListener('click', () => seekBy(-settings.skipBack));
$('#miniFwd').addEventListener('click', () => seekBy(settings.skipForward));
$('#backBtn2').addEventListener('click', () => seekBy(-settings.skipBack));
$('#fwdBtn2').addEventListener('click', () => seekBy(settings.skipForward));
$('#nextBtn').addEventListener('click', playNext);
$('#prevBtn').addEventListener('click', playPrevious);
let sheetReturnFocus = null;
function setSheetOpen(open) {
  const sheet = $('#playerSheet');
  const wasOpen = !sheet.classList.contains('hidden');
  sheet.classList.toggle('hidden', !open);
  // Lock page scroll while the sheet is open so Safari shows only the
  // sheet's scrollbar, not the background page's as well.
  document.documentElement.classList.toggle('sheet-open', open);
  document.body.classList.toggle('sheet-open', open);
  if (open && !wasOpen) {
    // Dialog behavior: remember the opener, move focus into the sheet.
    sheetReturnFocus = document.activeElement;
    $('#sheetClose').focus();
  } else if (!open && wasOpen && sheetReturnFocus?.isConnected) {
    sheetReturnFocus.focus();
    sheetReturnFocus = null;
  }
}
// Resume-first entry (#resume deep link / launch preference): open
// the expanded player on the restored episode or stream with Play
// focused. No autoplay attempt unless explicitly requested
// (#resume-play or the show-and-resume launch preference) — iOS may
// refuse it, and the prominent Play button is the fallback.
function openResumePlayer({ attemptPlay = false } = {}) {
  if (!current) {
    toast('Nothing to resume yet — play an episode or stream first.');
    return false;
  }
  setSheetOpen(true);
  renderQueue();
  updatePlayerUi();
  $('#playBtn').focus();
  if (attemptPlay && audio.paused) resumePlayback('app');
  return true;
}
function handleResumeHash() {
  const { resume, attemptPlay } = parseResumeHash(location.hash);
  if (!resume) return false;
  // Consume the hash so an update reload does not re-trigger it.
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* file:// */ }
  return openResumePlayer({ attemptPlay });
}
window.addEventListener('hashchange', () => {
  if (handleResumeHash()) return;
  const cat = parseCategoryHash(location.hash);
  if (cat && !(route.name === 'category' && route.kind === cat.kind && (route.topic || '') === cat.topic)) {
    navigate({ name: 'category', kind: cat.kind, topic: cat.topic });
    loadCategory(cat.kind, cat.topic);
  }
});

// Esc closes the player sheet; Tab stays inside it while open.
document.addEventListener('keydown', (e) => {
  const sheet = $('#playerSheet');
  if (sheet.classList.contains('hidden')) return;
  if (e.key === 'Escape') { e.preventDefault(); setSheetOpen(false); return; }
  if (e.key !== 'Tab') return;
  const focusables = [...sheet.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, a[href]')]
    .filter((el) => el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
// Mini-player artwork opens the full player sheet; the title opens
// the episode page straight at its show notes.
$('#miniExpand').addEventListener('click', () => {
  setSheetOpen(true);
  renderQueue();
  updatePlayerUi();
});
function openCurrentEpisodeNotes() {
  if (!current || current.ep.live) {
    // Live streams have no episode notes; open the player instead.
    setSheetOpen(true);
    renderQueue();
    updatePlayerUi();
    return;
  }
  setSheetOpen(false);
  openEpisode(current.ep, current.show, { focusNotes: true });
}
$('#miniInfo').addEventListener('click', openCurrentEpisodeNotes);
$('#sheetEpisodeBtn').addEventListener('click', openCurrentEpisodeNotes);
$('#sheetClose').addEventListener('click', () => setSheetOpen(false));
$('#sheetQueueBtn').addEventListener('click', () => {
  $('#queueBox').classList.toggle('hidden');
  renderQueue();
});
$('#sheetNotesBtn').addEventListener('click', openCurrentEpisodeNotes);
$('#sheetDownloadBtn').addEventListener('click', () => {
  if (current && !current.ep.live && !downloadedKeys.has(episodeKey(current.ep))) downloadEpisode(current.ep, current.show);
});
$('#sheetPlayedBtn').addEventListener('click', () => {
  if (!current || current.ep.live) return;
  const key = episodeKey(current.ep);
  markPlayed(key, !played.has(key));
  updatePlayerUi();
  render();
});
const seekEl = $('#seek');
seekEl.addEventListener('pointerdown', () => { seekScrubbing = true; });
seekEl.addEventListener('input', () => {
  const dur = Number.isFinite(audio.duration) ? audio.duration : (current?.ep.durationSec || 0);
  const pos = dur ? (Number(seekEl.value) / 1000) * dur : 0;
  syncSliderProgress(seekEl);
  seekEl.style.setProperty('--seek-played', `${Number(seekEl.value) / 10}%`);
  seekEl.setAttribute('aria-valuetext', dur ? `${formatTime(pos)} of ${formatTime(dur)}` : formatTime(pos));
  if (dur) $('#timeNow').textContent = formatTime(pos);
});
seekEl.addEventListener('change', () => {
  if (current?.ep.live) { seekScrubbing = false; return; }
  const dur = Number.isFinite(audio.duration) ? audio.duration : (current?.ep.durationSec || 0);
  if (dur) audio.currentTime = (Number(seekEl.value) / 1000) * dur;
  seekScrubbing = false;
  updatePlayerUi();
});
$('#speedSel').addEventListener('change', (e) => {
  settings.speed = Number(e.target.value) || 1;
  if (!current?.ep.live) audio.playbackRate = settings.speed;
  saveSettings();
});
$('#sleepSel').addEventListener('change', (e) => setSleepTimer(e.target.value));
$('#volume').addEventListener('input', (e) => {
  userVolume = clamp(Number(e.target.value) || 0, 0, 1);
  syncVolumeUi();
  applyVolume();
});
syncVolumeUi();
syncSliderProgress(seekEl);
syncTrimUi();
if (isIos()) $('#volumeWrap').classList.add('hidden'); // iOS ignores web volume control
$('#sheetTrim').addEventListener('input', (e) => {
  if (!current) return;
  setTrimDbForFeed(trimFeedUrlFor(current.show, current.ep), Number(e.target.value));
});
$('#sheetTrimReset').addEventListener('click', () => {
  if (!current) return;
  setTrimDbForFeed(trimFeedUrlFor(current.show, current.ep), 0);
});
$('#sheetRetention').addEventListener('change', (e) => {
  if (!current) return;
  setShowDownloadRetention(trimFeedUrlFor(current.show, current.ep), e.target.value).catch(() => {});
});

// -------------------------------------------------------------------- init
async function init() {
  // First-run onboarding: only truly fresh installs see it. Anyone with
  // subscriptions, progress, played episodes, or a saved Podcast Index key is
  // an existing user and is marked onboarded silently.
  if (shouldShowOnboarding(settings, { subscriptions, progress, played })) {
    onboardingState = {
      step: 1,
      topics: new Set(normalizeTopics(settings.topics?.length ? settings.topics : DEFAULT_TOPICS)),
      customTopic: '',
      topicError: '',
    };
    route = { name: 'onboarding' };
  } else if (!settings.onboarded) {
    settings.onboarded = true;
    saveSettings();
  }
  // Bound local growth on launch: drop progress snapshots for played /
  // effectively finished episodes older than 180 days (recent and
  // unfinished resume points are kept), dismissed-Latest entries
  // older than 180 days, and expired disposable directory caches.
  // Subscriptions, settings, and queue are never pruned.
  const prunedProgress = pruneOldProgress(progress, played);
  if (Object.keys(prunedProgress).length !== Object.keys(progress).length) {
    progress = prunedProgress;
    saveProgress();
  }
  const prunedDismissed = pruneDismissedLatest(dismissedLatest);
  if (Object.keys(prunedDismissed).length !== Object.keys(dismissedLatest).length) {
    dismissedLatest = prunedDismissed;
    saveDismissedLatest();
  }
  pruneAppleCache({ onlyIfChanged: true });
  pruneAppleResolveCache({ onlyIfChanged: true });
  if (isStandalone()) requestPersistentStorage('installed-launch').catch(() => {});
  $('#speedSel').value = String(settings.speed || 1);
  audio.playbackRate = settings.speed || 1;
  applyVolume();
  skipLabels();
  registerShows(subscriptions);
  await refreshDownloadIndex();
  await restoreNowPlaying();
  render();
  // #resume deep link wins over the launch preference; neither
  // fires on ordinary visibility returns, only on launch.
  const initialCategory = parseCategoryHash(location.hash);
  if (initialCategory && route.name !== 'onboarding') {
    routeStack.push({ name: 'discover' });
    route = { name: 'category', kind: initialCategory.kind, topic: initialCategory.topic };
    render();
    loadCategory(initialCategory.kind, initialCategory.topic);
    loadDiscover();
  } else if (!handleResumeHash() && current && route.name !== 'onboarding') {
    if (settings.launchPreference === 'show-current') openResumePlayer();
    else if (settings.launchPreference === 'show-and-resume') openResumePlayer({ attemptPlay: true });
  }
  // Pre-resolve subscribed stream playlists so Library play taps
  // are synchronous (v1.14.0 records carry no direct URLs yet).
  prefetchStreamUrls(streams);
  loadLive();
  // Tick every 30s; loadLive itself enforces the 5-minute TTL and
  // the post-swipe quiet window, so ticks are cheap no-ops until a
  // refresh is actually due.
  setInterval(() => {
    if (!document.hidden && ['discover', 'library'].includes(route.name)) loadLive();
  }, 30 * 1000);
  mirrorToIdb();
  // Resolve Apple ids / missing metadata for existing subscriptions in the
  // background (throttled, cached) so the Apple episode fallback is ready
  // for CORS-blocked feeds.
  const needsEnrichment = subscriptions.filter((s) => !s.itunesId || !s.image || !s.author);
  if (needsEnrichment.length) queueEnrichment(needsEnrichment);
  await readSwInbox();
  // Acknowledge latest episodes once the library has been seen.
  for (const sub of subscriptions) {
    if (latestByFeed[sub.feedUrl]) ackedLatest[sub.feedUrl] = episodeKey(latestByFeed[sub.feedUrl]);
  }
  LS.set('ackedLatest', ackedLatest);
  if (settings.autoCheck && subscriptions.length) {
    refreshLatest().catch(() => {});
  }
  // Foreground / reconnect checks, throttled to the same 2-minute
  // cadence as the per-feed skip in refreshLatest. lastForegroundCheck
  // starts at launch because the open check above just ran (or was
  // itself skipped per-feed within the 2-minute window).
  let lastForegroundCheck = Date.now();
  const maybeCheck = () => {
    if (!settings.autoCheck || !subscriptions.length) return;
    if (Date.now() - lastForegroundCheck < AUTO_CHECK_MIN_INTERVAL_MS) return;
    lastForegroundCheck = Date.now();
    readSwInbox();
    refreshLatest().catch(() => {});
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeCheck();
  });
  window.addEventListener('online', maybeCheck);
  window.addEventListener('focus', maybeCheck);
  window.addEventListener('pageshow', maybeCheck);

  if ('serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
      // Installed PWAs (especially iOS) may resume for days without a
      // navigation, which is when browsers normally check for a new
      // service worker. Check explicitly on launch, on return to the
      // foreground, on reconnect, on focus, and hourly; reload once
      // when a new worker takes control so the new shell is what
      // actually runs. updateViaCache:'none' keeps sw.js itself out
      // of the HTTP cache, so update checks always see the latest
      // worker script.
      let reloadingForUpdate = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadingForUpdate) return;
        // Do not interrupt playback for an update; it applies next launch.
        if (current && !audio.paused) {
          toast('An update is ready and will apply next time the app opens.', 6000);
          return;
        }
        reloadingForUpdate = true;
        location.reload();
      });
      const checkForUpdate = () => registration.update().catch(() => {});
      checkForUpdate();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkForUpdate();
      });
      window.addEventListener('online', checkForUpdate);
      window.addEventListener('focus', checkForUpdate);
      // Long-lived desktop PWA windows may stay open for days; poll
      // hourly so a deploy lands without a relaunch.
      setInterval(checkForUpdate, 60 * 60 * 1000);
      setupPeriodicSync();
    } catch { /* offline shell unavailable; app still works online */ }
  }
}

init();
