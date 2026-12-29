// opml.js — pure OPML parse/generate/merge helpers.
// No DOM, no browser APIs: shared by the PWA (browser) and Node tests.

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', copy: '©', reg: '®', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”',
};

export function decodeEntities(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, body) ? ENTITIES[body] : m;
  });
}

export function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Parse the attributes of one tag's attribute string into a lower-cased map.
function parseAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

/**
 * Parse OPML text into a flat list of feed entries.
 * Nested outlines (folders/categories) are flattened; the enclosing folder
 * names are kept on `category` (joined with " / ") when present.
 * Entries without an xmlUrl are skipped. Duplicate xmlUrls within the file
 * are returned as-is; use mergeSubscriptions() to dedupe against a library.
 * Throws on input that contains no <opml> or <outline> markup at all.
 */
export function parseOPML(text) {
  if (typeof text !== 'string' || !/<\s*(opml|outline)\b/i.test(text)) {
    throw new Error('Not an OPML file: no <opml> or <outline> elements found.');
  }
  const feeds = [];
  const folderStack = []; // names of enclosing non-feed outlines
  // Tokenize outline open/close/self-closing tags.
  const tagRe = /<\s*(\/?)\s*outline\b([^>]*?)(\/?)>/gi;
  let m;
  while ((m = tagRe.exec(text)) !== null) {
    const isClose = m[1] === '/';
    const attrText = m[2] || '';
    const selfClosing = m[3] === '/' || /\/\s*$/.test(attrText);
    if (isClose) {
      folderStack.pop();
      continue;
    }
    const attrs = parseAttrs(attrText);
    const xmlUrl = (attrs.xmlurl || '').trim();
    const title = (attrs.title || attrs.text || '').trim();
    if (xmlUrl) {
      feeds.push({
        title: title || xmlUrl,
        text: (attrs.text || attrs.title || xmlUrl).trim(),
        xmlUrl,
        htmlUrl: (attrs.htmlurl || '').trim(),
        description: (attrs.description || '').trim(),
        type: (attrs.type || 'rss').trim(),
        category: folderStack.filter(Boolean).join(' / '),
      });
      if (!selfClosing) folderStack.push(null); // keep stack balanced for </outline>
    } else if (!selfClosing) {
      folderStack.push(title || (attrs.text || '').trim());
    }
  }
  return feeds;
}

/**
 * Generate an OPML 2.0 document from subscriptions.
 * Each subscription: { title, feedUrl|xmlUrl, link|htmlUrl, category? }.
 * Subscriptions with a category are grouped under a folder outline.
 */
export function generateOPML(subscriptions, { title = 'Podcast subscriptions', date = new Date() } = {}) {
  const line = (s, indent) => {
    const name = s.title || s.text || s.feedUrl || s.xmlUrl || 'Untitled';
    const xmlUrl = s.feedUrl || s.xmlUrl || '';
    const htmlUrl = s.link || s.htmlUrl || '';
    const attrs = [
      `text="${escapeXml(name)}"`,
      `title="${escapeXml(name)}"`,
      'type="rss"',
      `xmlUrl="${escapeXml(xmlUrl)}"`,
    ];
    if (htmlUrl) attrs.push(`htmlUrl="${escapeXml(htmlUrl)}"`);
    return `${indent}<outline ${attrs.join(' ')}/>`;
  };

  const usable = (subscriptions || []).filter((s) => (s.feedUrl || s.xmlUrl || '').trim());
  const ungrouped = usable.filter((s) => !s.category);
  const groups = new Map();
  for (const s of usable) {
    if (!s.category) continue;
    if (!groups.has(s.category)) groups.set(s.category, []);
    groups.get(s.category).push(s);
  }

  const body = [];
  for (const s of ungrouped) body.push(line(s, '    '));
  for (const [category, subs] of groups) {
    body.push(`    <outline text="${escapeXml(category)}" title="${escapeXml(category)}">`);
    for (const s of subs) body.push(line(s, '      '));
    body.push('    </outline>');
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    `    <dateCreated>${escapeXml(date.toUTCString())}</dateCreated>`,
    '  </head>',
    '  <body>',
    ...body,
    '  </body>',
    '</opml>',
    '',
  ].join('\n');
}

export function normalizeFeedUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Merge incoming OPML entries into existing subscriptions.
 * Dedupes by normalized xmlUrl/feedUrl (also within the incoming list).
 * Returns { merged, added, skipped } where added/skipped are counts and
 * `addedEntries` are the newly added subscription objects.
 */
export function mergeSubscriptions(existing, incoming) {
  const seen = new Set((existing || []).map((s) => normalizeFeedUrl(s.feedUrl || s.xmlUrl)));
  const merged = [...(existing || [])];
  const addedEntries = [];
  let skipped = 0;
  for (const entry of incoming || []) {
    const feedUrl = (entry.xmlUrl || entry.feedUrl || '').trim();
    const key = normalizeFeedUrl(feedUrl);
    if (!key || seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    const sub = {
      feedUrl,
      title: entry.title || entry.text || feedUrl,
      link: entry.htmlUrl || entry.link || '',
      category: entry.category || '',
      author: entry.author || '',
      image: entry.image || '',
      description: entry.description || '',
      feedId: entry.feedId ?? null,
      podcastGuid: entry.podcastGuid || '',
      itunesId: entry.itunesId ?? null,
      funding: entry.funding || null,
      addedAt: entry.addedAt || new Date().toISOString(),
    };
    merged.push(sub);
    addedEntries.push(sub);
  }
  return { merged, added: addedEntries.length, skipped, addedEntries };
}

// ------------------------------------------------- OPML from a published URL
// A published OPML file (e.g. someone's subscription list updated
// daily) is imported through a preview: nothing subscribes until the
// user picks. These helpers stay pure for Node tests.

export const OPML_PREVIEW_LIMIT = 500;

function headTagText(head, name) {
  const re = new RegExp(`<\\s*${name}\\b[^>]*>([\\s\\S]*?)<\\s*/\\s*${name}\\s*>`, 'i');
  const match = re.exec(head);
  if (!match) return '';
  return decodeEntities(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse OPML text with its <head> metadata: title, description,
 * ownerName, dateCreated, dateModified (all '' when absent) plus the
 * flattened feed entries from parseOPML(). ownerEmail is deliberately
 * not surfaced. Throws like parseOPML on non-OPML input.
 */
export function parseOPMLDocument(text) {
  const feeds = parseOPML(text);
  const head = /<\s*head\b[^>]*>([\s\S]*?)<\s*\/\s*head\s*>/i.exec(text)?.[1] || '';
  return {
    title: headTagText(head, 'title'),
    description: headTagText(head, 'description'),
    ownerName: headTagText(head, 'ownerName'),
    dateCreated: headTagText(head, 'dateCreated'),
    dateModified: headTagText(head, 'dateModified'),
    feeds,
  };
}

/** Dedupe entries by normalized xmlUrl, keeping the first occurrence. */
export function dedupeOpmlEntries(entries) {
  const seen = new Set();
  const unique = [];
  let duplicates = 0;
  for (const entry of entries || []) {
    const key = normalizeFeedUrl(entry?.xmlUrl || entry?.feedUrl);
    if (!key || seen.has(key)) {
      duplicates += 1;
      continue;
    }
    seen.add(key);
    unique.push(entry);
  }
  return { entries: unique, duplicates };
}

/**
 * Build preview rows for an OPML import/check. Each row:
 * { entry, key, status, selected } where status is
 * 'subscribed' (already in the library), 'seen' (in a followed
 * list's previously seen set but not subscribed), or 'new'.
 * New and seen shows default selected; subscribed shows are never
 * selectable. With onlyNew (followed-list check), subscribed and
 * seen rows are dropped so the preview is just what is new.
 */
export function buildOpmlPreviewRows(entries, {
  subscribedFeedUrls = [],
  seenFeedUrls = [],
  onlyNew = false,
} = {}) {
  const subscribed = new Set([...subscribedFeedUrls].map(normalizeFeedUrl).filter(Boolean));
  const seen = new Set([...seenFeedUrls].map(normalizeFeedUrl).filter(Boolean));
  const { entries: unique, duplicates } = dedupeOpmlEntries(entries);
  const rows = [];
  let subscribedCount = 0;
  let seenCount = 0;
  for (const entry of unique) {
    const key = normalizeFeedUrl(entry.xmlUrl || entry.feedUrl);
    const status = subscribed.has(key) ? 'subscribed' : seen.has(key) ? 'seen' : 'new';
    if (status === 'subscribed') subscribedCount += 1;
    if (status === 'seen') seenCount += 1;
    if (onlyNew && status !== 'new') continue;
    rows.push({ entry, key, status, selected: status !== 'subscribed' });
  }
  return {
    rows,
    total: unique.length,
    duplicates,
    subscribedCount,
    seenCount,
    newCount: unique.length - subscribedCount - seenCount,
  };
}

const MAX_FOLLOWED_LISTS = 50;
const MAX_SEEN_FEED_URLS = 2000;

/**
 * Validate/normalize persisted or backup-imported followed OPML
 * lists: [{ url, title, lastImportAt, lastCheckedAt, seenFeedUrls }].
 * One entry per URL (first wins), seen URLs deduped and capped.
 */
export function normalizeFollowedOpmlLists(value) {
  if (!Array.isArray(value)) return [];
  const byUrl = new Map();
  for (const item of value) {
    const url = String(item?.url || '').trim();
    if (!url || byUrl.has(url)) continue;
    const seenFeedUrls = [];
    const seenKeys = new Set();
    for (const feedUrl of Array.isArray(item.seenFeedUrls) ? item.seenFeedUrls : []) {
      const clean = String(feedUrl || '').trim();
      const key = normalizeFeedUrl(clean);
      if (!clean || seenKeys.has(key)) continue;
      seenKeys.add(key);
      seenFeedUrls.push(clean);
      if (seenFeedUrls.length >= MAX_SEEN_FEED_URLS) break;
    }
    byUrl.set(url, {
      url,
      title: String(item.title || '').trim(),
      lastImportAt: String(item.lastImportAt || ''),
      lastCheckedAt: String(item.lastCheckedAt || ''),
      seenFeedUrls,
    });
    if (byUrl.size >= MAX_FOLLOWED_LISTS) break;
  }
  return [...byUrl.values()];
}

/**
 * Merge followed lists from a backup into the local ones: union of
 * seen feed URLs per list URL, newest import/check dates win.
 */
export function mergeFollowedOpmlLists(local, incoming) {
  const merged = new Map(normalizeFollowedOpmlLists(local).map((l) => [l.url, l]));
  for (const list of normalizeFollowedOpmlLists(incoming)) {
    const existing = merged.get(list.url);
    if (!existing) {
      merged.set(list.url, list);
      continue;
    }
    const seenKeys = new Set(existing.seenFeedUrls.map(normalizeFeedUrl));
    for (const feedUrl of list.seenFeedUrls) {
      if (!seenKeys.has(normalizeFeedUrl(feedUrl))) existing.seenFeedUrls.push(feedUrl);
    }
    existing.seenFeedUrls = existing.seenFeedUrls.slice(0, MAX_SEEN_FEED_URLS);
    if (!existing.title) existing.title = list.title;
    if (Date.parse(list.lastImportAt) > (Date.parse(existing.lastImportAt) || 0)) {
      existing.lastImportAt = list.lastImportAt;
    }
    if (Date.parse(list.lastCheckedAt) > (Date.parse(existing.lastCheckedAt) || 0)) {
      existing.lastCheckedAt = list.lastCheckedAt;
    }
  }
  return normalizeFollowedOpmlLists([...merged.values()]);
}

// ------------------------------------------------- publishing (auto-save)
// Published OPML must never contain private/member token feeds: the
// split is automatic and the excluded count is shown to the user.
export function splitPublicSubscriptions(subscriptions, isPrivate) {
  const publicSubs = [];
  const privateSubs = [];
  for (const sub of subscriptions || []) {
    const feedUrl = String(sub?.feedUrl || sub?.xmlUrl || '').trim();
    if (!feedUrl) continue;
    (isPrivate(feedUrl) ? privateSubs : publicSubs).push(sub);
  }
  return { publicSubs, privateSubs };
}

/**
 * Stable signature of what would be published (public shows only,
 * order-independent, no dates). Auto-save compares it with the last
 * published signature so metadata refreshes that change nothing
 * publishable do not rewrite the destination.
 */
export function opmlPublishSignature(publicSubs) {
  return (publicSubs || [])
    .map((s) => [
      normalizeFeedUrl(s.feedUrl || s.xmlUrl),
      String(s.title || s.text || '').trim(),
      String(s.link || s.htmlUrl || '').trim(),
      String(s.category || '').trim(),
    ].join('\u0001'))
    .sort()
    .join('\u0002');
}

/** UTF-8 safe base64 for the GitHub contents API. */
export function base64EncodeUtf8(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function githubContentsUrl(owner, repo, path) {
  const cleanPath = String(path || '').trim().replace(/^\/+/, '');
  return 'https://api.github.com/repos/'
    + `${encodeURIComponent(String(owner || '').trim())}/`
    + `${encodeURIComponent(String(repo || '').trim())}/contents/`
    + cleanPath.split('/').map(encodeURIComponent).join('/');
}

export function githubPublishPayload(opmlText, sha) {
  const payload = {
    message: 'Update subscriptions.opml',
    content: base64EncodeUtf8(opmlText),
  };
  if (sha) payload.sha = sha;
  return payload;
}

/**
 * Public URLs for a GitHub-published OPML file: the raw URL anyone
 * (or any agent) can poll, the github.com file page, and the GitHub
 * Pages URL when the repo is the owner's <owner>.github.io site.
 * Pages on other repos cannot be detected reliably from here, so no
 * Pages URL is guessed for them.
 */
export function githubPublicUrls(owner, repo, path) {
  const o = String(owner || '').trim();
  const r = String(repo || '').trim();
  const cleanPath = String(path || '').trim().replace(/^\/+/, '') || 'subscriptions.opml';
  if (!o || !r) return { rawUrl: '', blobUrl: '', pagesUrl: '' };
  const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
  return {
    rawUrl: `https://raw.githubusercontent.com/${encodeURIComponent(o)}/${encodeURIComponent(r)}/HEAD/${encodedPath}`,
    blobUrl: `https://github.com/${encodeURIComponent(o)}/${encodeURIComponent(r)}/blob/HEAD/${encodedPath}`,
    pagesUrl: r.toLowerCase() === `${o.toLowerCase()}.github.io`
      ? `https://${o.toLowerCase()}.github.io/${encodedPath}` : '',
  };
}

// GitHub Gist publishing. Fine-grained tokens cannot access Gists;
// this needs a classic token with only the `gist` scope.
export function githubGistPayload(opmlText, { create = false } = {}) {
  const payload = {
    files: { 'subscriptions.opml': { content: String(opmlText ?? '') } },
  };
  if (create) {
    payload.description = 'Podcast subscriptions (OPML), published by Podcaster';
    payload.public = true;
  }
  return payload;
}

export function githubGistUrls(gistId, owner = '') {
  const id = String(gistId || '').trim();
  if (!id) return { gistUrl: '', rawUrl: '' };
  const o = String(owner || '').trim();
  return {
    gistUrl: o
      ? `https://gist.github.com/${encodeURIComponent(o)}/${encodeURIComponent(id)}`
      : `https://gist.github.com/${encodeURIComponent(id)}`,
    rawUrl: o
      ? `https://gist.githubusercontent.com/${encodeURIComponent(o)}/${encodeURIComponent(id)}/raw/subscriptions.opml`
      : `https://gist.githubusercontent.com/${encodeURIComponent(id)}/raw/subscriptions.opml`,
  };
}
