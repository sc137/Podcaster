import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

// Settings layout (v1.13.7): Subscriptions → Discover → Playback →
// Install → Your Data → Advanced (single collapsed disclosure) → About.
// Advanced holds the Podcast Index key, feed proxy, OPML auto-save
// (local file + nested Gist), and resume diagnostics. About carries
// no debug lines.
test('single Advanced disclosure holds key, proxy, auto-save, diagnostics', () => {
  const app = read('app.js');
  const settings = app.slice(app.indexOf('function settingsView()'));
  const yourData = settings.indexOf('<h2>Your Data</h2>');
  const advancedHeading = settings.indexOf('<h2>Advanced</h2>');
  const disclosure = settings.indexOf('data-disclosure-key="advanced"');
  const about = settings.indexOf('<h2>About</h2>');
  assert.ok(yourData !== -1, 'Your Data heading (capital D)');
  assert.doesNotMatch(settings, /<h2>Your data<\/h2>/);
  assert.ok(advancedHeading > yourData, 'Advanced below Your Data');
  assert.ok(disclosure > advancedHeading, 'disclosure under Advanced heading');
  assert.ok(about > disclosure, 'Advanced above About');

  // Exactly one top-level Advanced disclosure, collapsed by default.
  assert.equal(settings.match(/data-disclosure-key="advanced"/g).length, 1);
  assert.doesNotMatch(settings, /data-disclosure-key="advanced" open/);
  assert.doesNotMatch(app, /data-disclosure-key="podcast-index-key"/);
  assert.match(settings, /<summary>Advanced settings ·/);

  const advanced = settings.slice(disclosure, about);
  // Podcast Index key + feed proxy inside Advanced.
  for (const marker of [
    'id="piApiKeyInput"', 'id="piApiSecretInput"',
    'data-action="save-pi"', 'data-action="clear-pi"',
    'id="feedProxyUrlInput"', 'data-action="save-proxy"',
    'data-action="test-proxy"', 'data-action="clear-proxy"',
  ]) assert.ok(advanced.includes(marker), `${marker} inside Advanced`);

  // Auto-save OPML config inside Advanced (rendered via helper).
  assert.ok(advanced.includes('${autoSaveOpmlHtml()}'), 'auto-save inside Advanced');
  assert.ok(!settings.slice(yourData, advancedHeading).includes('autoSaveOpmlHtml'),
    'auto-save not in Your Data');

  // Diagnostics inside Advanced only.
  assert.ok(advanced.includes('<h3>Diagnostics</h3>'));
  assert.ok(advanced.includes('formatResumeDiagnostic(lastResumeDiagnostic)'));
  assert.ok(advanced.includes('formatMediaSessionPlay(lastMediaSessionPlayAt)'));
  const aboutSection = settings.slice(about);
  assert.doesNotMatch(aboutSection, /formatResumeDiagnostic|formatMediaSessionPlay|Diagnostics/);
  assert.match(aboutSection, /Podcaster — version/);
  assert.match(aboutSection, /What is a podcast\?/);
});

test('Your Data keeps storage, Export OPML, backup, erase', () => {
  const app = read('app.js');
  const settings = app.slice(app.indexOf('function settingsView()'));
  const yourData = settings.slice(
    settings.indexOf('<h2>Your Data</h2>'),
    settings.indexOf('<h2>Advanced</h2>'));
  assert.match(yourData, /formatStorageStatus\(storageStatus\)/);
  assert.match(yourData, /data-action="export-opml"/);
  assert.match(yourData, /data-action="export-backup"/);
  assert.match(yourData, /data-action="import-backup"/);
  assert.match(yourData, /data-action="clear-data"/);
  assert.match(yourData, /id="downloadRetentionInput"/);
});

test('section order and copy pointers match the consolidated layout', () => {
  const app = read('app.js');
  const settings = app.slice(app.indexOf('function settingsView()'));
  const order = ['<h2>Subscriptions</h2>', '<h2>Discover</h2>', '<h2>Playback</h2>',
    '<h2>Install</h2>', '<h2>Your Data</h2>', '<h2>Advanced</h2>', '<h2>About</h2>']
    .map((h) => settings.indexOf(h));
  assert.ok(order.every((i) => i !== -1), 'all section headings present');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections in order');

  assert.doesNotMatch(app, /disclosure below Topics/);
  assert.match(app, /Settings → Advanced \(below/);
  const readme = read('README.md');
  assert.doesNotMatch(readme, /disclosure below Topics/);
  assert.doesNotMatch(readme, /Your Data → \*\*Auto-save OPML\*\*/);
  assert.match(readme, /Settings → Advanced → \*\*Auto-save OPML\*\*/);
  assert.match(readme, /Settings → Advanced → Auto-save OPML →/);
});
