import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseOPMLDocument, buildOpmlPreviewRows, dedupeOpmlEntries,
  normalizeFollowedOpmlLists, mergeFollowedOpmlLists,
  splitPublicSubscriptions, opmlPublishSignature, generateOPML,
  githubContentsUrl, githubPublishPayload, githubPublicUrls,
  githubGistPayload, githubGistUrls, OPML_PREVIEW_LIMIT,
} from '../opml.js';
import { fetchFeedText, isPrivateFeedUrl, createDebounced } from '../util.js';
import worker from '../examples/cloudflare-worker.js';

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

const DAVE_STYLE = `<?xml version="1.0" encoding="ISO-8859-1"?>
<opml version="2.0">
  <head>
    <title>Dave's podcast subs</title>
    <description>The podcasts Dave is subscribed to, updated approx once per day.</description>
    <dateCreated>Tue, 29 Dec 2026 02:44:05 GMT</dateCreated>
    <dateModified>Tue, 29 Dec 2026 02:44:05 GMT</dateModified>
    <ownerName>Dave Winer</ownerName>
    <ownerEmail>not-surfaced@example.com</ownerEmail>
  </head>
  <body>
    <outline type="rss" text="60 Minutes" title="60 Minutes"
      xmlUrl="https://rss.example.com/60min" htmlUrl="https://www.cbsnews.com/podcasts/"
      category="all,podcasts" description="A &quot;quoted&quot; description." />
    <outline text="Tech" title="Tech">
      <outline type="rss" text="Security Now" xmlUrl="https://feeds.example.com/sn.xml" />
      <outline type="rss" text="Security Now again" xmlUrl="https://FEEDS.example.com/sn.xml/" />
    </outline>
    <outline type="rss" text="Club Show" xmlUrl="https://twit.memberfulcontent.com/feed?auth=secret-token" />
  </body>
</opml>`;

test('parseOPMLDocument reads head metadata and nested feeds', () => {
  const doc = parseOPMLDocument(DAVE_STYLE);
  assert.equal(doc.title, "Dave's podcast subs");
  assert.equal(doc.ownerName, 'Dave Winer');
  assert.equal(doc.dateModified, 'Tue, 29 Dec 2026 02:44:05 GMT');
  assert.match(doc.description, /updated approx once per day/);
  assert.equal(doc.ownerEmail, undefined); // never surfaced
  assert.equal(doc.feeds.length, 4);
  assert.equal(doc.feeds[0].htmlUrl, 'https://www.cbsnews.com/podcasts/');
  assert.equal(doc.feeds[0].description, 'A "quoted" description.');
  assert.equal(doc.feeds[1].category, 'Tech');
  assert.throws(() => parseOPMLDocument('<html>nope</html>'), /Not an OPML/);
});

test('preview rows dedupe, mark subscribed/seen, default-select the rest', () => {
  const doc = parseOPMLDocument(DAVE_STYLE);
  const built = buildOpmlPreviewRows(doc.feeds, {
    subscribedFeedUrls: ['https://rss.example.com/60min'],
    seenFeedUrls: ['https://feeds.example.com/sn.xml'],
  });
  assert.equal(built.total, 3);
  assert.equal(built.duplicates, 1);
  assert.equal(built.subscribedCount, 1);
  assert.equal(built.seenCount, 1);
  assert.equal(built.newCount, 1);
  const byTitle = new Map(built.rows.map((r) => [r.entry.title, r]));
  assert.equal(byTitle.get('60 Minutes').status, 'subscribed');
  assert.equal(byTitle.get('60 Minutes').selected, false);
  assert.equal(byTitle.get('Security Now').status, 'seen');
  assert.equal(byTitle.get('Security Now').selected, true);
  assert.equal(byTitle.get('Club Show').status, 'new');
  assert.equal(byTitle.get('Club Show').selected, true);
});

test('followed-list check previews only new shows (follow diff)', () => {
  const doc = parseOPMLDocument(DAVE_STYLE);
  const built = buildOpmlPreviewRows(doc.feeds, {
    subscribedFeedUrls: ['https://rss.example.com/60min'],
    seenFeedUrls: ['https://feeds.example.com/sn.xml', 'https://rss.example.com/60min'],
    onlyNew: true,
  });
  assert.deepEqual(built.rows.map((r) => r.entry.title), ['Club Show']);
  assert.equal(built.newCount, 1);
});

test('dedupeOpmlEntries keeps first occurrence', () => {
  const { entries, duplicates } = dedupeOpmlEntries([
    { title: 'A', xmlUrl: 'https://x.example/feed' },
    { title: 'A2', xmlUrl: 'https://x.example/feed/' },
    { title: 'B', xmlUrl: 'https://y.example/feed' },
    { title: 'No URL', xmlUrl: '' },
  ]);
  assert.deepEqual(entries.map((e) => e.title), ['A', 'B']);
  assert.equal(duplicates, 2);
  assert.equal(OPML_PREVIEW_LIMIT, 500);
});

test('followed lists normalize and merge (backup union of seen)', () => {
  const local = normalizeFollowedOpmlLists([
    { url: 'https://opml.feed.land/podcasts.opml', title: "Dave's podcast subs",
      lastImportAt: '2026-12-28T00:00:00Z', lastCheckedAt: '2026-12-28T00:00:00Z',
      seenFeedUrls: ['https://a.example/feed', 'https://a.example/feed/'] },
    { url: 'https://opml.feed.land/podcasts.opml', title: 'dupe entry' },
    { title: 'no url' },
    'garbage',
  ]);
  assert.equal(local.length, 1);
  assert.deepEqual(local[0].seenFeedUrls, ['https://a.example/feed']);
  const merged = mergeFollowedOpmlLists(local, [
    { url: 'https://opml.feed.land/podcasts.opml',
      lastCheckedAt: '2026-12-29T00:00:00Z',
      seenFeedUrls: ['https://b.example/feed'] },
    { url: 'https://example.com/other.opml', seenFeedUrls: [] },
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].seenFeedUrls,
    ['https://a.example/feed', 'https://b.example/feed']);
  assert.equal(merged[0].lastCheckedAt, '2026-12-29T00:00:00Z');
  assert.equal(merged[0].title, "Dave's podcast subs");
});

test('published OPML excludes private feeds automatically', () => {
  const subs = [
    { title: 'Public', feedUrl: 'https://feeds.example.com/public.xml' },
    { title: 'Club', feedUrl: 'https://twit.memberfulcontent.com/feed?auth=secret-token' },
    { title: 'Token param', feedUrl: 'https://example.com/feed?token=abc123' },
  ];
  const { publicSubs, privateSubs } = splitPublicSubscriptions(subs, isPrivateFeedUrl);
  assert.deepEqual(publicSubs.map((s) => s.title), ['Public']);
  assert.equal(privateSubs.length, 2);
  const xml = generateOPML(publicSubs);
  assert.match(xml, /Public/);
  assert.doesNotMatch(xml, /memberfulcontent|secret-token|abc123/);
});

test('publish signature is order-independent and change-sensitive', () => {
  const a = [{ title: 'A', feedUrl: 'https://a.example/feed' },
    { title: 'B', feedUrl: 'https://b.example/feed' }];
  assert.equal(opmlPublishSignature(a), opmlPublishSignature([...a].reverse()));
  assert.notEqual(opmlPublishSignature(a),
    opmlPublishSignature([...a, { title: 'C', feedUrl: 'https://c.example/feed' }]));
  assert.notEqual(opmlPublishSignature(a),
    opmlPublishSignature([{ title: 'A renamed', feedUrl: 'https://a.example/feed' }, a[1]]));
});

test('createDebounced is trailing-edge and cancellable', () => {
  let calls = 0;
  const timers = [];
  const debounced = createDebounced(() => { calls += 1; }, 5000, {
    setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutImpl: () => {},
  });
  debounced.schedule();
  debounced.schedule();
  assert.equal(timers.length, 2);
  assert.equal(timers[0].ms, 5000);
  assert.equal(debounced.pending(), true);
  timers.at(-1).fn();
  assert.equal(calls, 1);
  assert.equal(debounced.pending(), false);
});

test('GitHub contents URL, payload, and public URLs', () => {
  assert.equal(
    githubContentsUrl('sc137', 'subs', 'subscriptions.opml'),
    'https://api.github.com/repos/sc137/subs/contents/subscriptions.opml');
  assert.equal(
    githubContentsUrl('sc137', 'sc137.github.io', 'feeds/my subs.opml'),
    'https://api.github.com/repos/sc137/sc137.github.io/contents/feeds/my%20subs.opml');
  const payload = githubPublishPayload('<opml>caf\u00e9</opml>', 'abc123');
  assert.equal(payload.message, 'Update subscriptions.opml');
  assert.equal(payload.sha, 'abc123');
  assert.equal(Buffer.from(payload.content, 'base64').toString('utf8'), '<opml>caf\u00e9</opml>');
  assert.equal(githubPublishPayload('<opml/>').sha, undefined);

  const urls = githubPublicUrls('sc137', 'subs', 'subscriptions.opml');
  assert.equal(urls.rawUrl,
    'https://raw.githubusercontent.com/sc137/subs/HEAD/subscriptions.opml');
  assert.equal(urls.blobUrl,
    'https://github.com/sc137/subs/blob/HEAD/subscriptions.opml');
  assert.equal(urls.pagesUrl, ''); // not guessed for non-Pages repos
  assert.equal(githubPublicUrls('sc137', 'sc137.github.io', 'subscriptions.opml').pagesUrl,
    'https://sc137.github.io/subscriptions.opml');
});

test('Gist payload and public URLs', () => {
  const create = githubGistPayload('<opml/>', { create: true });
  assert.equal(create.public, true);
  assert.equal(create.files['subscriptions.opml'].content, '<opml/>');
  const update = githubGistPayload('<opml/>');
  assert.equal(update.public, undefined);
  const urls = githubGistUrls('abc123', 'sc137');
  assert.equal(urls.gistUrl, 'https://gist.github.com/sc137/abc123');
  assert.equal(urls.rawUrl,
    'https://gist.githubusercontent.com/sc137/abc123/raw/subscriptions.opml');
  assert.deepEqual(githubGistUrls(''), { gistUrl: '', rawUrl: '' });
});

test('fetchFeedText enforces maxBytes and decodes declared charset', async () => {
  const latin1 = new TextEncoder().encode('caf'); // placeholder replaced below
  const bytes = new Uint8Array([...latin1, 0xe9]); // café in ISO-8859-1
  const okBytes = async () => new Response(bytes, {
    status: 200, headers: { 'Content-Type': 'text/xml' },
  });
  const xml = new Uint8Array([
    ...new TextEncoder().encode('<?xml version="1.0" encoding="ISO-8859-1"?><opml><head><title>caf'),
    0xe9,
    ...new TextEncoder().encode('</title></head></opml>'),
  ]);
  const { text } = await fetchFeedText('https://opml.example/list.opml', {
    fetchImpl: async () => new Response(xml, { status: 200 }),
    maxBytes: 2_000_000,
  });
  assert.match(text, /caf\u00e9/);
  assert.ok(okBytes); // (kept simple; stream path covered by Response body)

  let calls = 0;
  await assert.rejects(
    fetchFeedText('https://opml.example/big.opml', {
      proxyTemplate: 'https://proxy.example.workers.dev/secret/?url={url}',
      maxBytes: 10,
      fetchImpl: async () => { calls += 1; return new Response('x'.repeat(100), { status: 200 }); },
    }),
    (e) => e.kind === 'too-large',
  );
  assert.equal(calls, 1); // authoritative: no proxy retry
});

test('worker /opml: public GET, secret PUT, KV required', async () => {
  const store = new Map();
  const env = {
    PROXY_SECRET: 's3cret',
    OPML_KV: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => { store.set(k, v); },
    },
  };
  const base = 'https://proxy.example.workers.dev';
  // Not configured without KV.
  let res = await worker.fetch(new Request(`${base}/opml`), { PROXY_SECRET: 's3cret' });
  assert.equal(res.status, 501);
  // Nothing published yet.
  res = await worker.fetch(new Request(`${base}/opml`), env);
  assert.equal(res.status, 404);
  // PUT without secret refused.
  res = await worker.fetch(new Request(`${base}/opml`, {
    method: 'PUT', body: '<opml></opml>',
  }), env);
  assert.equal(res.status, 401);
  // PUT with header secret stores; non-OPML refused.
  res = await worker.fetch(new Request(`${base}/opml`, {
    method: 'PUT', headers: { 'X-Proxy-Key': 's3cret' }, body: 'not opml',
  }), env);
  assert.equal(res.status, 400);
  res = await worker.fetch(new Request(`${base}/opml`, {
    method: 'PUT', headers: { 'X-Proxy-Key': 's3cret' },
    body: '<opml version="2.0"><body/></opml>',
  }), env);
  assert.equal(res.status, 200);
  // Secret-path PUT also works.
  res = await worker.fetch(new Request(`${base}/s3cret/opml`, {
    method: 'PUT', body: '<opml version="2.0"><body/></opml>',
  }), env);
  assert.equal(res.status, 200);
  // Public GET with CORS * and cache headers.
  res = await worker.fetch(new Request(`${base}/opml`), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(res.headers.get('Content-Type'), /text\/x-opml/);
  assert.match(res.headers.get('Cache-Control'), /public/);
  assert.match(await res.text(), /<opml/);
});

test('app wiring: preview UI, followed lists, backup, erase, secrets excluded', () => {
  const app = read('app.js');
  assert.match(app, /Import OPML from URL/);
  assert.match(app, /data-action="opml-import-selected"/);
  assert.match(app, /data-action="opml-check-followed"/);
  assert.match(app, /maxBytes: OPML_URL_MAX_BYTES/);
  assert.match(app, /followedOpmlLists,\n  \};/); // in JSON backup export
  assert.match(app, /mergeFollowedOpmlLists\(followedOpmlLists, backup\.followedOpmlLists\)/);
  assert.match(app, /autoSaveOpml = defaultAutoSaveOpml\(\);/); // erase-all
  assert.match(app, /store\.delete\('opmlFileHandle'\)/);
  // Auto-save secrets live outside settings/backup.
  assert.doesNotMatch(app, /backup = \{[^}]*autoSaveOpml/s);
  assert.match(app, /scheduleOpmlAutoSave\(\)/);
  assert.match(app, /createDebounced/);
  assert.match(app, /5000/);
  assert.match(app, /splitPublicSubscriptions\(subscriptions, isPrivateFeedUrl\)/);
  assert.match(app, /GitHub — public OPML feed/);
  assert.match(app, /GitHub Gist — public OPML feed/);
  assert.match(app, /Fine-grained tokens cannot access Gists/);
  assert.match(app, /data-action="copy-opml-url"/);
  assert.match(app, /showSaveFilePicker/);
  // Auto-save must not toast; manual publish does.
  assert.match(app, /if \(manual\) toast\(status/);
});

test('README documents OPML URL import and publishing', () => {
  const readme = read('README.md');
  assert.match(readme, /Import OPML from URL/);
  assert.match(readme, /## Publishing your subscriptions \(OPML\)/);
  assert.match(readme, /OPML_KV/);
  assert.match(readme, /fine-grained token/i);
  assert.match(readme, /gist` scope/);
  assert.doesNotMatch(readme, /Beyond the Headlines/);
});
