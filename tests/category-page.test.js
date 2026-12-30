import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCategoryHash, categoryHash, CATEGORY_PAGE_SIZE } from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

test('category hash parse/build round-trip', () => {
  assert.deepEqual(parseCategoryHash('#/topic/cyber%20security'), { kind: 'topic', topic: 'cyber security' });
  assert.deepEqual(parseCategoryHash('#/trending'), { kind: 'trending', topic: '' });
  assert.deepEqual(parseCategoryHash('#/live'), { kind: 'live', topic: '' });
  assert.deepEqual(parseCategoryHash('#/soma'), { kind: 'soma', topic: '' });
  assert.equal(parseCategoryHash('#resume'), null);
  assert.equal(parseCategoryHash('#/topic/'), null);
  assert.equal(categoryHash('topic', 'a/b c'), '#/topic/a%2Fb%20c');
  assert.equal(CATEGORY_PAGE_SIZE, 50);
});

test('discover headings open category pages', () => {
  assert.match(app, /sectionHeadHtml\('topic', topic\)/);
  assert.match(app, /sectionHeadHtml\('trending'\)/);
  assert.match(app, /data-action="open-category" data-kind="live"/);
  assert.match(app, /sectionHeadHtml\('soma'/);
  assert.match(app, /See all ›/);
});

test('category page loads 50, rows have subscribe + play latest, states', () => {
  assert.match(app, /searchShows\(topicSearchQuery\(topic\), CATEGORY_PAGE_SIZE\)/);
  assert.match(app, /trendingShows\(CATEGORY_PAGE_SIZE\)/);
  assert.match(app, /data-action="play-latest-show"/);
  assert.match(app, /data-action="toggle-subscribe"/);
  assert.match(app, /retry-category/);
  assert.match(app, /route\.name === 'category' \? categoryView\(\)/);
  assert.match(css, /\.cardgrid/);
  assert.match(css, /\.see-all/);
});

test('onboarding add-topic clears input and refocuses', () => {
  const app2 = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const seg = app2.slice(app2.indexOf("e.target.id === 'onboardTopicForm'"));
  assert.match(seg.slice(0, 700), /onboardingState\.customTopic = ''/);
  assert.match(seg.slice(0, 700), /\$\('#onboardCustomTopic'\)\.value = ''/);
  assert.match(seg.slice(0, 700), /input\.focus\(\)/);
});
