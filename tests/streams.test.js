import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parsePls, parseM3u, classifyStreamUrl, parseSomaStationUrl,
  mapSomaChannel, mapSomaChannels, somaSearchMatches,
  normalizeStreams, mergeStreams, manualStreamId,
} from '../util.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('parsePls reads ordered File/Title entries (SomaFM shape)', () => {
  const pls = `[playlist]
numberofentries=2
File1=https://ice4.somafm.com/groovesalad-128-mp3
Title1=SomaFM: Groove Salad (#1)
Length1=-1
File2=https://ice6.somafm.com/groovesalad-128-mp3
Title2=SomaFM: Groove Salad (#2)
Version=2`;
  assert.deepEqual(parsePls(pls), [
    { url: 'https://ice4.somafm.com/groovesalad-128-mp3', title: 'SomaFM: Groove Salad (#1)' },
    { url: 'https://ice6.somafm.com/groovesalad-128-mp3', title: 'SomaFM: Groove Salad (#2)' },
  ]);
  assert.deepEqual(parsePls('not a playlist'), []);
});

test('parseM3u reads EXTINF titles and bare URLs', () => {
  const m3u = `#EXTM3U
#EXTINF:-1,Example Radio
https://example.com/stream.mp3
https://example.com/other.aac`;
  assert.deepEqual(parseM3u(m3u), [
    { url: 'https://example.com/stream.mp3', title: 'Example Radio' },
    { url: 'https://example.com/other.aac', title: '' },
  ]);
});

test('classifyStreamUrl covers direct, playlist, HLS, SomaFM, http', () => {
  assert.equal(classifyStreamUrl('https://ice1.somafm.com/groovesalad-128-mp3').kind, 'direct');
  assert.equal(classifyStreamUrl('https://api.somafm.com/groovesalad.pls').kind, 'playlist');
  assert.equal(classifyStreamUrl('https://example.com/radio.m3u').format, 'm3u');
  assert.equal(classifyStreamUrl('https://example.com/live.m3u8').kind, 'hls');
  assert.deepEqual(
    classifyStreamUrl('https://somafm.com/player24/station/groovesalad'),
    { kind: 'soma', somaId: 'groovesalad', url: 'https://somafm.com/player24/station/groovesalad' },
  );
  const http = classifyStreamUrl('http://ice1.somafm.com/groovesalad-128-mp3');
  assert.equal(http.kind, 'invalid');
  assert.match(http.error, /mixed content/);
  assert.equal(classifyStreamUrl('not a url').kind, 'invalid');
});

test('parseSomaStationUrl accepts station pages only', () => {
  assert.equal(parseSomaStationUrl('https://somafm.com/player24/station/groovesalad'), 'groovesalad');
  assert.equal(parseSomaStationUrl('https://somafm.com/groovesalad/'), 'groovesalad');
  assert.equal(parseSomaStationUrl('https://www.somafm.com/dronezone'), 'dronezone');
  assert.equal(parseSomaStationUrl('https://somafm.com/'), '');
  assert.equal(parseSomaStationUrl('https://example.com/groovesalad'), '');
});

const CHANNEL = {
  id: 'groovesalad',
  title: 'Groove Salad',
  description: 'A nicely chilled plate of ambient/downtempo beats and grooves.',
  genre: 'ambient',
  image: 'https://api.somafm.com/logos/120/groovesalad120.png',
  xlimage: 'https://api.somafm.com/logos/512/groovesalad512.png',
  playlists: [
    { url: 'https://api.somafm.com/groovesalad130.pls', format: 'aac', quality: 'highest' },
    { url: 'https://api.somafm.com/groovesalad.pls', format: 'mp3', quality: 'highest' },
  ],
  listeners: '1234',
  lastPlaying: 'Example Artist - Example Track',
};

test('mapSomaChannel picks highest MP3 playlist and xl artwork', () => {
  const stream = mapSomaChannel(CHANNEL);
  assert.equal(stream.id, 'soma:groovesalad');
  assert.equal(stream.playlistUrl, 'https://api.somafm.com/groovesalad.pls');
  assert.equal(stream.image, 'https://api.somafm.com/logos/512/groovesalad512.png');
  assert.equal(stream.source, 'somafm');
  assert.equal(mapSomaChannel({ id: 'x' }), null);
  assert.equal(mapSomaChannels({ channels: [CHANNEL, {}] }).length, 1);
  assert.deepEqual(mapSomaChannels(null), []);
});

test('somaSearchMatches by name, genre, and soma keywords', () => {
  const channels = mapSomaChannels({ channels: [
    CHANNEL,
    { ...CHANNEL, id: 'dronezone', title: 'Drone Zone', genre: 'ambient', description: 'Deep space' },
    { ...CHANNEL, id: 'metal', title: 'Metal Detector', genre: 'metal', description: 'Heavy' },
  ] });
  assert.deepEqual(somaSearchMatches(channels, 'groove salad').map((c) => c.somaId), ['groovesalad']);
  assert.deepEqual(somaSearchMatches(channels, 'ambient').map((c) => c.somaId), ['groovesalad', 'dronezone']);
  assert.equal(somaSearchMatches(channels, 'somafm').length, 3);
  assert.equal(somaSearchMatches(channels, 'soma').length, 3);
  assert.deepEqual(somaSearchMatches(channels, 'security now'), []);
});

test('normalizeStreams/mergeStreams validate and dedupe, local wins', () => {
  const local = normalizeStreams([
    { id: 'soma:groovesalad', title: 'Groove Salad', playlistUrl: 'https://api.somafm.com/groovesalad.pls', source: 'somafm' },
    { id: '', title: 'No id', streamUrl: 'https://x.example/s.mp3' },
    { id: 'stream:x', title: 'No URL' },
    { id: 'soma:groovesalad', title: 'Dupe', playlistUrl: 'https://api.somafm.com/groovesalad.pls' },
  ]);
  assert.equal(local.length, 1);
  const merged = mergeStreams(local, [
    { id: 'soma:groovesalad', title: 'Other title', playlistUrl: 'https://api.somafm.com/groovesalad.pls' },
    { id: manualStreamId('https://example.com/s.mp3'), title: 'Example', streamUrl: 'https://example.com/s.mp3' },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].title, 'Groove Salad');
  assert.equal(merged[1].source, 'manual');
});

test('app wiring: streams stored, backed up, erased, OPML-excluded', () => {
  assert.match(app, /prp\.streams|LS\.get\('streams', \[\]\)/);
  assert.match(app, /saveStreams/);
  assert.match(app, /somaSectionHtml/);
  assert.match(app, /addStreamForm/);
  assert.match(app, /case 'play-stream'/);
  assert.match(app, /streams,\n  \};/); // JSON backup export includes streams
  assert.match(app, /streams = mergeStreams\(streams, backup\.streams\)/);
  assert.match(app, /streams = \[\];/); // erase-all
  // OPML publish/export is subscriptions-only: streams never enter it.
  assert.doesNotMatch(app, /generateOPML\([^)]*streams/);
  assert.match(readme, /Streams \(SomaFM and manual\)/);
  assert.match(readme, /not included in OPML/);
});

test('playlistStreamUrls keeps every https host as fallback, in order', async () => {
  const { playlistStreamUrls, normalizeStreamUrls, formatStreamDiagnostic } = await import('../util.js');
  const entries = parsePls(`[playlist]
File1=https://ice4.somafm.com/groovesalad-128-mp3
File2=https://ice2.somafm.com/groovesalad-128-mp3
File3=http://ice9.somafm.com/groovesalad-128-mp3
File4=https://ice4.somafm.com/groovesalad-128-mp3
File5=https://ice5.somafm.com/groovesalad-128-mp3`);
  assert.deepEqual(playlistStreamUrls(entries), [
    'https://ice4.somafm.com/groovesalad-128-mp3',
    'https://ice2.somafm.com/groovesalad-128-mp3',
    'https://ice5.somafm.com/groovesalad-128-mp3',
  ]);
  assert.deepEqual(normalizeStreamUrls(['https://b.example/s'], 'https://a.example/s'),
    ['https://a.example/s', 'https://b.example/s']);
  assert.match(formatStreamDiagnostic({
    at: '2026-12-29T17:00:00Z', title: 'Groove Salad', result: 'failed',
    hostsTried: ['ice4.somafm.com', 'ice2.somafm.com'], errorName: 'StallTimeout',
    readyState: 0, networkState: 2,
  }), /hosts tried: ice4\.somafm\.com, ice2\.somafm\.com.*StallTimeout/);
  assert.match(formatStreamDiagnostic(null), /none recorded/);
});

test('normalizeStreams preserves streamUrls fallbacks', () => {
  const [stream] = normalizeStreams([{
    id: 'soma:groovesalad', title: 'Groove Salad', source: 'somafm',
    playlistUrl: 'https://api.somafm.com/groovesalad.pls',
    streamUrl: 'https://ice4.somafm.com/groovesalad-128-mp3',
    streamUrls: ['https://ice4.somafm.com/groovesalad-128-mp3', 'https://ice2.somafm.com/groovesalad-128-mp3'],
  }]);
  assert.equal(stream.streamUrls.length, 2);
  assert.equal(stream.streamUrl, stream.streamUrls[0]);
});

test('app wiring: pre-resolved streams, synchronous play, fallbacks, SomaFM last', () => {
  // Playlists resolve on intent/category/subscribe/add/init, not bulk
  // on Discover load and not only in the tap.
  assert.doesNotMatch(app, /prefetchStreamUrls\(somaState\.channels\)/);
  assert.match(app, /prefetchStreamUrls\(channels \|\| \[\]\)/);
  assert.match(app, /prefetchStreamUrls\(\[stream\]\)/);
  assert.match(app, /prefetchStreamUrls\(\[record\]\)/);
  assert.match(app, /prefetchStreamUrls\(streams\)/);
  // Known URLs start synchronously; fallbacks with a 20s no-progress window.
  assert.match(app, /const LIVE_STALL_MS = 20_000/);
  assert.match(app, /playLiveWithFallbacks/);
  assert.match(app, /attemptLiveUrl/);
  assert.doesNotMatch(app, /audioUrl = await resolveStreamUrl\(stream\)/);
  // Diagnostics recorded + shown in Advanced.
  assert.match(app, /lastStreamDiagnostic/);
  assert.match(app, /formatStreamDiagnostic\(lastStreamDiagnostic\)/);
  // Discover order: Live, Trending, topics, SomaFM last.
  const discover = app.slice(app.indexOf('function discoverView()'));
  const order = ['liveSectionHtml()', "sectionHeadHtml('trending')", 'Topics are editable', 'somaSectionHtml()']
    .map((needle) => discover.indexOf(needle));
  assert.ok(order.every((i) => i >= 0), `missing section: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});
