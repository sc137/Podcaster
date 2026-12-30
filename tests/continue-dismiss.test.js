import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('Continue listening rows are dismissible like Latest rows', () => {
  const app = read('app.js');
  // Continue rows opt into the same swipe/✕ machinery, naming their list.
  assert.match(app, /continueList\.map\(\(p\) => episodeRow\(p\.ep, p\.show, \{ showName: true, dismissible: 'Continue listening' \}\)\)/);
  assert.match(app, /latestList\.map\(\(\{ sub, ep \}\) => episodeRow\(ep, sub, \{ showName: true, dismissible: true \}\)\)/);
  // ✕ button carries its list for aria-label, title, and announcement.
  assert.match(app, /data-action="dismiss-episode"/);
  assert.match(app, /aria-label="Dismiss from \$\{esc\(dismissContext\)\}"/);
  assert.match(app, /data-dismiss-context="\$\{esc\(dismissContext\)\}"/);
  // Swipe commit passes the row's list through too.
  assert.match(app, /dismissEpisode\(item\.dataset\.dismissKey, item\.dataset\.dismissTitle \|\| '', item\.dataset\.dismissContext/);
  assert.doesNotMatch(app, /dismissLatestEpisode|dismiss-latest/);
});

test('dismiss marks played, leaves both lists, Undo restores exactly', () => {
  const app = read('app.js');
  const fn = app.slice(app.indexOf('function dismissEpisode'), app.indexOf('function setSleepTimer'));
  assert.match(fn, /dismissedLatest = \{/); // leaves Latest
  assert.match(fn, /markPlayed\(key, true\)/); // deletes progress -> leaves Continue
  assert.match(fn, /actionLabel: 'Undo'/);
  // Undo restores prior dismissed/played/progress, not just un-dismisses.
  assert.match(fn, /if \(wasDismissedAt\) dismissedLatest\[key\] = wasDismissedAt;/);
  assert.match(fn, /if \(wasPlayed\) played\.add\(key\);/);
  assert.match(fn, /if \(previousProgress\) progress\[key\] = previousProgress;/);
  assert.match(fn, /cancelRetentionDelete\(key\)/);
  // Announcement names the list dismissed from.
  assert.match(fn, /dismissed from \$\{context\} and marked played/);
});

test('dismiss focus management handles duplicate rows and vanishing heading', () => {
  const app = read('app.js');
  const fn = app.slice(app.indexOf('function dismissEpisode'), app.indexOf('function setSleepTimer'));
  // Same episode in both lists: candidates exclude the dismissed key.
  assert.match(fn, /\.filter\(\(r\) => r\.dataset\.dismissKey !== key\)/);
  // Same list first, then the other list.
  assert.match(fn, /r\.dataset\.dismissContext === context/);
  assert.match(fn, /r\.dataset\.dismissContext !== context/);
  // Continue heading is focusable and falls back to Latest heading.
  assert.match(app, /<h2 id="continueHeading" tabindex="-1">Continue listening<\/h2>/);
  assert.match(fn, /'#continueHeading'/);
  assert.match(fn, /\|\| document\.querySelector\('#latestHeading'\)\)\?\.focus\(\)/);
});
