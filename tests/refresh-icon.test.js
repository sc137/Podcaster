import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
test('refresh/skip use SVG circular arrows, no ↻/↺ glyphs in UI code', () => {
  const code = app.replace(/\/\/.*$/gm, '');
  assert.ok(!code.includes('↻') && !code.includes('↺'));
  assert.ok(!html.includes('&#8635;'));
  assert.match(app, /REFRESH_ICON = '<svg class="circ-icon"/);
  assert.match(app, /SKIP_BACK_ICON = '<svg class="circ-icon"/);
  assert.match(app, /miniBack'\)\.innerHTML = `\$\{SKIP_BACK_ICON\}/);
  assert.match(app, /backBtn2'\)\.innerHTML = `\$\{SKIP_BACK_ICON\}/);
  assert.match(html, /refresh-icon[^>]*><svg class="circ-icon"/);
});
