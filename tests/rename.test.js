import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('app is named Podcaster on user-facing surfaces', () => {
  assert.match(read('app.js'), /Welcome to Podcaster/);
  assert.match(read('index.html'), /<title>Podcaster<\/title>/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, 'Podcaster');
  assert.equal(manifest.short_name, 'Podcaster');
  assert.match(read('README.md'), /^# Podcaster$/m);
});

test('no user-facing "by Muse" name remains', () => {
  for (const f of ['app.js', 'index.html', 'manifest.webmanifest', 'README.md', 'onboarding.js']) {
    // README names the former address once in its migration note.
    const text = read(f).replace('sc137.github.io/Podcaster-by-Muse/', '');
    assert.doesNotMatch(text, /Podcast Player by Muse|Podcaster-by-Muse/, f);
  }
});

test('backup export writes new id, import accepts old and new', () => {
  const app = read('app.js');
  assert.match(app, /app: 'podcaster',/);
  assert.match(app, /\['podcaster', 'podcast-player-by-Muse'\]\.includes\(backup\.app\)/);
});
