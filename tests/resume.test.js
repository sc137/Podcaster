import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resumeDecision, formatResumeDiagnostic, formatMediaSessionPlay, normalizeAudioSessionLog, formatAudioSessionDiagnostic, AUDIO_SESSION_LOG_MAX } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('resume decision: healthy buffered source is plain however long the pause', () => {
  // Astra 2026-12-29: no unconditional >5s reload when readyState>=3,
  // network ok, no error. Stall watchdog reload fallback remains.
  assert.equal(resumeDecision({ pausedMs: 6000, readyState: 4, networkState: 1 }).strategy, 'plain');
  assert.equal(resumeDecision({ pausedMs: 3600000, readyState: 3, networkState: 2 }).strategy, 'plain');
  assert.equal(resumeDecision({ pausedMs: 2000, readyState: 4, networkState: 1 }).strategy, 'plain');
  assert.match(resumeDecision({ pausedMs: 9000, readyState: 4, networkState: 1 }).reason, /existing source is ready/);
  // Ended with a healthy source stays plain (caller rewinds).
  assert.equal(resumeDecision({ pausedMs: 9000, readyState: 4, networkState: 1, ended: true }).strategy, 'plain');
});

test('resume decision: error reloads even when buffered', () => {
  assert.equal(resumeDecision({ pausedMs: 100, readyState: 4, networkState: 1, hasError: true }).strategy, 'reload');
  assert.match(resumeDecision({ hasError: true, readyState: 4, networkState: 1 }).reason, /source error/);
});

test('resume decision: low readyState or no source reloads immediately', () => {
  assert.equal(resumeDecision({ pausedMs: 100, readyState: 2, networkState: 1 }).strategy, 'reload');
  assert.equal(resumeDecision({ pausedMs: 100, readyState: 0, networkState: 2 }).strategy, 'reload');
  assert.equal(resumeDecision({ pausedMs: null, readyState: 4, networkState: 0 }).strategy, 'reload');
  assert.equal(resumeDecision({ pausedMs: null, readyState: 4, networkState: 3 }).strategy, 'reload');
  // Restored-on-launch (unknown pause, metadata only) reloads.
  assert.equal(resumeDecision({ pausedMs: null, readyState: 1, networkState: 1 }).strategy, 'reload');
});

test('diagnostic line carries result, strategy, states, error name', () => {
  assert.equal(formatResumeDiagnostic(null), 'Last resume: none recorded yet.');
  const line = formatResumeDiagnostic({
    at: '2026-12-29T16:30:00.000Z', result: 'failed', strategy: 'reload',
    reason: 'paused 12s', pausedMs: 12000, readyStateBefore: 1,
    readyStateAfter: 2, networkStateBefore: 1, networkStateAfter: 2,
    errorName: 'NotAllowedError',
  });
  assert.match(line, /Last resume: failed/);
  assert.match(line, /reload: paused 12s/);
  assert.match(line, /readyState 1→2/);
  assert.match(line, /networkState 1→2/);
  assert.match(line, /error NotAllowedError/);
});

test('pausedAt tracked on pause, cleared on play, restored counts as long-paused', () => {
  assert.match(app, /let pausedAt = null/);
  assert.match(app, /addEventListener\('pause', \(\) => \{[\s\S]*?if \(!audio\.ended\) pausedAt = Date\.now\(\);/);
  assert.match(app, /addEventListener\('play', \(\) => \{ pausedAt = null;/);
  assert.match(app, /pausedAt = Date\.now\(\) - 6000;/);
});

test('resume: decision-driven, gesture prime, 3s stall watch, diagnostic recorded', () => {
  assert.match(app, /resumeDecision\(\{\n      pausedMs,/);
  // Synchronous prime play() before any await on the reload path.
  const resume = app.slice(app.indexOf('function resumePlayback('),
    app.indexOf('async function playNextInQueue()'));
  assert.ok(resume.indexOf('prime = audio.play()') < resume.indexOf('resumeInFlight = (async'));
  assert.match(app, /function playWithStallWatch\(timeoutMs = 3000, \{ maxMs = null, isCurrent = null \} = \{\}\)/);
  assert.match(resume, /diag\.strategy = 'plain→reload'/);
  assert.match(resume, /recordResumeDiagnostic\(diag\)/);
  assert.match(app, /LS\.set\('lastResumeDiagnostic', diag\)/);
  // Toast names the error.
  assert.match(resume, /Playback could not resume \(\$\{diag\.errorName\}\)/);
  // About shows the diagnostic.
  assert.match(app, /formatResumeDiagnostic\(lastResumeDiagnostic\)/);
});

test('reload seeks immediately, not after loadedmetadata', () => {
  const reload = app.slice(app.indexOf('async function reloadCurrentSource'),
    app.indexOf('let resumeInFlight'));
  assert.match(reload, /try \{ audio\.currentTime = pos; \}/);
  assert.doesNotMatch(reload, /await new Promise/);
  assert.match(reload, /loadedmetadata/); // safety-net re-seek only
});

test('busy state on mini/sheet/episode resume surfaces', () => {
  assert.match(app, /function setResumeBusy\(busy\)/);
  assert.match(app, /btn\.setAttribute\('aria-busy', String\(busy\)\)/);
  assert.match(app, /busy \? 'Resuming…' : playing/);
  assert.match(app, /BUSY_ICON/);
  assert.match(app, /setResumeBusy\(true\);/);
  assert.match(app, /setResumeBusy\(false\);/);
});

test('audio element in DOM, preload auto, playsinline, src attribute path', () => {
  // No referrerpolicy attribute: unsupported on <audio>; the
  // document no-referrer meta governs media requests.
  assert.match(html, /<audio id="audio" preload="auto" playsinline><\/audio>/);
  assert.doesNotMatch(html, /<audio[^>]*referrerpolicy/);
  assert.doesNotMatch(html, /<source/);
  assert.match(app, /audio\.src = ep\.audioUrl/);
});

test('all resume surfaces share resumePlayback', () => {
  // Media session, togglePlay (mini + sheet), same-episode tap.
  assert.match(app, /resumePlayback\('media-session'\)/);
  assert.match(app, /#miniPlay'\)\.addEventListener\('click', togglePlay\)/);
  assert.match(app, /#playBtn'\)\.addEventListener\('click', togglePlay\)/);
  const toggle = app.slice(app.indexOf('async function togglePlay()'),
    app.indexOf('function seekBy'));
  assert.match(toggle, /await resumePlayback\(\)/);
});

test('media-session play invocation recorded, distinct from in-app resume', () => {
  assert.match(formatMediaSessionPlay(null), /Last media-session play: never/);
  assert.match(formatMediaSessionPlay('2026-12-29T16:30:00.000Z'), /Last media-session play: /);
  assert.doesNotMatch(formatMediaSessionPlay('2026-12-29T16:30:00.000Z'), /never/);
  // Handler stamps + persists before resuming, with source tag.
  assert.match(app, /lastMediaSessionPlayAt = new Date\(\)\.toISOString\(\);\n      LS\.set\('lastMediaSessionPlayAt', lastMediaSessionPlayAt\);\n      resumePlayback\('media-session'\);/);
  assert.match(app, /function resumePlayback\(source = 'app'\)/);
  assert.match(app, /formatMediaSessionPlay\(lastMediaSessionPlayAt\)/);
  // Diagnostic line names the source.
  const line = formatResumeDiagnostic({
    at: '2026-12-29T16:30:00.000Z', result: 'resumed', source: 'media-session',
    strategy: 'reload', reason: 'paused 12s', pausedMs: 12000,
    readyStateBefore: 1, readyStateAfter: 4,
    networkStateBefore: 1, networkStateAfter: 1, errorName: '',
  });
  assert.match(line, /via media-session/);
});

test('handlers registered before first play; artwork sizes include 512', () => {
  const playEp = app.slice(app.indexOf('async function playEpisode'),
    app.indexOf('function saveCurrentProgress'));
  assert.ok(playEp.indexOf('setMediaSession();') < playEp.indexOf('await audio.play()'),
    'setMediaSession must run before first audio.play()');
  assert.match(app, /sizes: '512x512'/);
  assert.match(app, /sizes: '192x192'/);
  assert.match(app, /sizes: '96x96'/);
});

test('audio session: playback type, transition log capped, diagnostics shown', () => {
  assert.match(app, /navigator\.audioSession\.type = 'playback'/);
  assert.match(app, /configureAudioSession\(\);/);
  for (const ev of ['audio-session-change', 'visibility-change', 'pageshow', 'pagehide', 'pause', 'playing']) {
    assert.match(app, new RegExp(`recordAudioSessionTransition\\('${ev}'\\)`), ev);
  }
  assert.match(app, /LS\.set\('audioSessionLog', audioSessionLog\)/);
  assert.match(app, /formatAudioSessionDiagnostic\(audioSessionLog/);
  assert.match(app, /Lock-screen and car controls:/);
  assert.match(app, /audioSessionLog = \[\];/); // erase-all clears
  const many = Array.from({ length: 80 }, (_, i) => ({ event: `e${i}`, at: '2026-12-29T17:00:00Z', audioSessionState: 'inactive' }));
  assert.equal(normalizeAudioSessionLog(many).length, AUDIO_SESSION_LOG_MAX);
  assert.deepEqual(normalizeAudioSessionLog('nope'), []);
  assert.match(formatAudioSessionDiagnostic([], null), /type unsupported, state unsupported/);
  const line = formatAudioSessionDiagnostic(
    [{ event: 'pause', at: '2026-12-29T17:00:00Z', audioSessionType: 'playback', audioSessionState: 'active' },
     { event: 'audio-session-change', at: '2026-12-29T17:00:10Z', audioSessionType: 'playback', audioSessionState: 'inactive' }],
    { type: 'playback', state: 'inactive' });
  assert.match(line, /Audio session: type playback, state inactive/);
  assert.match(line, /audio-session-change→inactive/);
});
