import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('canonical domain and repository links use the new home', () => {
  const readme = read('README.md');
  const app = read('app.js');
  assert.match(readme, /\[Open the player\]\(https:\/\/podcaster\.scivx\.net\/\)/);
  assert.match(readme, /\[Source on GitHub\]\(https:\/\/github\.com\/sc137\/Podcaster\)/);
  assert.match(readme, /https:\/\/podcaster\.scivx\.net\/#resume/);
  assert.doesNotMatch(readme, /github\.com\/sc137\/Podcaster-by-Muse/);
  // The old player address appears once, as history in the migration note.
  assert.equal(readme.match(/sc137\.github\.io\/Podcaster-by-Muse/g).length, 1);
  assert.match(app, /github\.com\/sc137\/Podcaster\/blob\/main\/examples\/cloudflare-worker\.js/);
  assert.match(app, /github\.com\/sc137\/Podcaster#readme/);
  assert.doesNotMatch(app, /github\.com\/sc137\/Podcaster-by-Muse/);
  // The featured show feed did not move with the app.
  assert.match(app, /https:\/\/sc137\.github\.io\/beyond-the-headlines\/feed\.xml/);
});

test('migration notes explain per-origin data and backup import', () => {
  const readme = read('README.md');
  const app = read('app.js');
  for (const text of [readme, app]) {
    assert.match(text, /podcaster\.scivx\.net/);
    assert.match(text, /per origin/);
    assert.match(text, /JSON backup/);
    assert.match(text, /OPML/);
  }
  assert.match(readme, /## Moved to podcaster\.scivx\.net/);
  assert.match(readme, /backup file is required/);
  assert.match(app, /Podcaster moved to podcaster\.scivx\.net/);
  assert.match(app, /do not delete it\s+until the import succeeds|Do not delete the old installation until the import/);
});

test('feed proxy sample defaults to the new origin', () => {
  const worker = read('examples/cloudflare-worker.js');
  assert.match(worker, /env\.ALLOWED_ORIGIN \|\| 'https:\/\/podcaster\.scivx\.net'/);
  assert.match(worker, /defaults to https:\/\/podcaster\.scivx\.net/);
  assert.doesNotMatch(worker, /ALLOWED_ORIGIN[^\n]*https:\/\/sc137\.github\.io/);
});

test('manifest identity stays relative across the domain move', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.id, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.start_url, './');
});

test('Robot comments record the pending new-origin allow-list', () => {
  assert.match(read('robot.js'), /podcaster\.scivx\.net, whose Origin is pending/);
  assert.match(read('app.js'), /podcaster\.scivx\.net\s*\n\/\/\s+is pending allow-listing/);
});
