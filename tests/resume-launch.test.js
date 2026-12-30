import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  normalizeLaunchPreference, parseResumeHash,
  normalizeExecutionGapLog, formatExecutionDiagnostic,
  EXECUTION_GAP_LOG_MAX, EXECUTION_GAP_THRESHOLD_MS,
} from '../util.js';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('launch preference validates, defaulting to previous screen', () => {
  assert.equal(normalizeLaunchPreference('previous'), 'previous');
  assert.equal(normalizeLaunchPreference('show-current'), 'show-current');
  assert.equal(normalizeLaunchPreference('show-and-resume'), 'show-and-resume');
  assert.equal(normalizeLaunchPreference('autoplay'), 'previous');
  assert.equal(normalizeLaunchPreference(undefined), 'previous');
  assert.equal(normalizeLaunchPreference(null), 'previous');
});

test('#resume opens paused, #resume-play attempts playback', () => {
  assert.deepEqual(parseResumeHash('#resume'), { resume: true, attemptPlay: false });
  assert.deepEqual(parseResumeHash('#resume-play'), { resume: true, attemptPlay: true });
  assert.deepEqual(parseResumeHash('resume'), { resume: true, attemptPlay: false });
  assert.deepEqual(parseResumeHash('#RESUME'), { resume: true, attemptPlay: false });
  assert.deepEqual(parseResumeHash(''), { resume: false, attemptPlay: false });
  assert.deepEqual(parseResumeHash('#library'), { resume: false, attemptPlay: false });
  assert.deepEqual(parseResumeHash('#resume-later'), { resume: false, attemptPlay: false });
  assert.deepEqual(parseResumeHash(null), { resume: false, attemptPlay: false });
});

test('execution gap log validates and caps', () => {
  assert.deepEqual(normalizeExecutionGapLog('nope'), []);
  assert.deepEqual(normalizeExecutionGapLog([null, { elapsedMs: 'x' }, { elapsedMs: 5000 }]),
    [{ elapsedMs: 5000 }]);
  const many = Array.from({ length: 30 }, (_, i) => ({ elapsedMs: 4000 + i }));
  const capped = normalizeExecutionGapLog(many);
  assert.equal(capped.length, EXECUTION_GAP_LOG_MAX);
  assert.equal(capped.at(-1).elapsedMs, 4029);
  assert.equal(EXECUTION_GAP_THRESHOLD_MS, 3000);
});

test('execution diagnostic shows instance id and recent gaps', () => {
  assert.match(formatExecutionDiagnostic([], 'abcd1234'),
    /document abcd1234; no timer gaps over 3s/);
  const line = formatExecutionDiagnostic([
    { at: '2026-12-29T18:00:00Z', elapsedMs: 10200, visibility: 'hidden' },
  ], 'abcd1234');
  assert.match(line, /document abcd1234/);
  assert.match(line, /10\.2s gap/);
  assert.match(line, /\(hidden\)/);
});

test('app wiring: deep link, launch preference, gap monitor', () => {
  const app = read('app.js');
  // #resume handling: sheet open, Play focused, autoplay only opt-in.
  assert.match(app, /function openResumePlayer\(\{ attemptPlay = false \} = \{\}\)/);
  assert.match(app, /setSheetOpen\(true\);[\s\S]{0,200}\$\('#playBtn'\)\.focus\(\)/);
  assert.match(app, /if \(attemptPlay && audio\.paused\) resumePlayback\('app'\)/);
  assert.match(app, /addEventListener\('hashchange', handleResumeHash\)/);
  assert.match(app, /history\.replaceState\(null, '', location\.pathname \+ location\.search\)/);
  // Launch preference persisted in settings (so JSON backup carries
  // it), normalized on load and import, reset on erase.
  assert.match(app, /launchPreference: 'previous'/);
  assert.match(app, /id="launchPreferenceInput"/);
  assert.match(app, /settings\.launchPreference = normalizeLaunchPreference\(e\.target\.value\)/);
  assert.equal((app.match(/normalizeLaunchPreference\(settings\.launchPreference\)/g) || []).length, 2);
  assert.match(app, /launchPreference: 'previous',\n\s+piApiKey/);
  // Launch application happens once in init, hash first.
  assert.match(app, /if \(!handleResumeHash\(\) && current && route\.name !== 'onboarding'\)/);
  assert.match(app, /settings\.launchPreference === 'show-and-resume'\) openResumePlayer\(\{ attemptPlay: true \}\)/);
  // Execution-gap monitor: 1s interval, >3s threshold, capped log,
  // short document instance, shown in Advanced diagnostics.
  assert.match(app, /crypto\.randomUUID\(\)\.slice\(0, 8\)/);
  assert.match(app, /elapsedMs <= EXECUTION_GAP_THRESHOLD_MS/);
  assert.match(app, /\}, 1000\);/);
  assert.match(app, /formatExecutionDiagnostic\(executionGapLog, documentInstance\)/);
  assert.match(app, /executionGapLog = \[\];/); // erase-all reset
});

test('README documents platform limit, shortcut, and bug draft', () => {
  const readme = read('README.md');
  assert.match(readme, /audibleActivityClearDelay = 10_s/);
  assert.match(readme, /#resume/);
  assert.match(readme, /Open Podcaster/);
  assert.match(readme, /Control Center/);
  assert.match(readme, /Action Button/);
  assert.match(readme, /WebKit bug draft/);
  assert.match(readme, /243256/);
  assert.match(readme, /silent-audio keep-alives/);
});
