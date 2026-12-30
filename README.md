<img src="icon-192.png" alt="Podcaster fox icon" width="96" align="left">

# Podcaster

A friendly podcast player that runs in your browser — no account, no
app store, and your subscriptions, progress, and downloads stay on
your device.

**▶ [Open the player](https://podcaster.scivx.net/)** —
it works right away in the browser, and you can install it like a
regular app (see [Quick start](#quick-start)).

Made by [Sable Cantus](https://cantus.us/projects) ·
[Source on GitHub](https://github.com/sc137/Podcaster)

<br clear="left">

## Moved to podcaster.scivx.net

Podcaster's address is now **<https://podcaster.scivx.net/>**, and the
source repository is now
[github.com/sc137/Podcaster](https://github.com/sc137/Podcaster).
The former `sc137.github.io/Podcaster-by-Muse/` address no longer
serves the app.

Browser data is **per origin**: subscriptions, progress, settings, and
downloads saved under the old address do not automatically appear at
the new one. To move:

1. If the old installed app or browser tab still opens (it may work
   offline from its cached shell), do **not** delete it yet. Open
   **Settings → Your Data → Export JSON backup** there. OPML export
   also works if you only need subscriptions.
2. At <https://podcaster.scivx.net/>, open **Settings → Your Data →
   Import JSON backup** (or **Settings → Subscriptions → Import
   OPML**) and choose that file.
3. Reinstall Podcaster from the new address if you use it as an
   installed app, then remove the old installation.

If the old address no longer opens and you have no earlier JSON/OPML
export, the browser data under that origin cannot be recovered from
the new address — a backup file is required. JSON backups do not
include downloaded audio, a Podcast Index key/secret, or a feed-proxy
template; downloads need to be fetched again and Advanced credentials
re-entered. If you run the sample feed-proxy Worker, also update its
`ALLOWED_ORIGIN` to `https://podcaster.scivx.net` (see
[Your own feed proxy](#your-own-feed-proxy-advanced-optional)).

## What is a podcast?

A podcast is simply an [RSS](https://en.wikipedia.org/wiki/RSS) feed
with an audio file, like an MP3, attached to each episode. There is no
central podcast authority or required hosting service. You can record
your own audio, publish your own feed, and share it directly with your
audience.

Many thanks to
[Adam Curry](https://archive.org/details/the-history-of-podcasting-adam-curry)
and Dave Winer for making audio broadcasting free and accessible to
everyone.

## Why use it?

- **Free, with no account.** Nothing to sign up for and nothing to pay.
- **Nothing server-side.** The player is a static web page. There is no
  backend collecting your listening history, and no analytics or tracking.
- **Your data stays on your device.** Subscriptions, playback progress,
  settings, and downloaded episodes are stored locally in your browser.
- **Works everywhere.** iPhone, iPad, Android, Windows, and Mac — install
  it from the browser and it opens like a native app, with a clean light
  theme.
- **Bring your shows with you.** Import subscriptions from another podcast
  app with OPML, and export them again any time. No lock-in.
- **Subscribe to published OPML lists.** Point Podcaster at a posted OPML
  file (like Dave Winer's list at opml.feed.land), preview it, pick the
  shows you want, and follow the list to see new additions later.
- **Publish your own OPML.** Auto-save a public OPML file of your
  subscriptions — to a local file, or to a GitHub Gist anyone can poll.
  Private/member feeds are always excluded.

## Screenshots

| Live now | Discover | Library |
| --- | --- | --- |
| ![Live now](docs/screenshots/live.png?v=2) | ![Discover](docs/screenshots/discover.png?v=2) | ![Library](docs/screenshots/library.png?v=2) |

| First-run setup | Player |
| --- | --- |
| ![First-run setup](docs/screenshots/onboarding.png?v=2) | ![Player](docs/screenshots/player.png?v=2) |

## Features

- **Discover** — search for shows, browse trending podcasts, and explore
  topic rows you choose during setup (technology, artificial intelligence,
  cyber security, macOS, and TWiT by default; editable in Settings). Tap a row heading or **See all** for a full page of up to 50 shows in that category (topics, Trending, Live now, and SomaFM).

- **Live shows** — a "Live now" row in Discover lists podcast streams
  that are on the air right now (Podcasting 2.0 live items, via Podcast
  Robot); tap a show to open its page, or the play button to listen in
  the regular player. Duplicate entries and automated test streams are
  filtered out, and the row refreshes itself every few minutes without
  losing your place while you swipe through it (there is also a manual
  Refresh button). Subscribed shows that are
  live get a LIVE badge in your Library and a listen-live button on
  their show page. Both MP3 streams and HLS streams play (HLS uses your
  browser's built-in support on Safari/iOS, and a bundled copy of
  [hls.js](https://github.com/video-dev/hls.js) on Chromium/Firefox).
- **Streams (SomaFM and manual)** — a SomaFM section at the bottom of
  Discover lists all [SomaFM](https://somafm.com) channels with artwork
  and genre; tap to listen live, Subscribe to keep a channel in your
  Library, and search finds channels by name or genre (try "groove
  salad" or "ambient"). Channel playlists are resolved in advance and
  every stream host is kept as a fallback, so playback starts on tap
  and a slow or dead host rolls over to the next. SomaFM's
  128 kbps mount is tried before the 256 kbps one. Each host is
  tried natively first — the app sends no Referer (see Privacy),
  which matters because SomaFM's hosts hotlink-block stream
  requests carrying one — with a short stall window; if native
  playback fails or stalls, the same host is retried the way
  SomaFM's own player does it, fetching the stream (no Referer,
  no metadata header) into a MediaSource buffer, before moving
  to the next host. Interrupted streams reconnect on the next
  host automatically.
  Settings → Add a live stream by URL accepts any other internet-radio
  stream: a direct MP3/AAC/HLS URL, a .pls/.m3u playlist URL, or a
  SomaFM station page. Subscribed streams live under Streams in your
  Library and play in the live player (no seek or progress — it is
  radio). Stream URLs must be https://; browsers block http:// streams
  as mixed content. Streams are included in JSON backups, but are
  **not included in OPML** export/publishing: OPML outlines are podcast
  feeds, and a stream URL in an xmlUrl would import into other apps
  (and back into Podcaster) as a broken feed.
- **Library** — your subscriptions with the latest episode per show, NEW
  badges for fresh episodes, and continue-listening with saved positions.
  Swipe a Continue listening or Latest episode either way (or tap its
  ✕) to dismiss it: it is marked played, leaves both lists, and stays
  on the show page, with an Undo toast if you change your mind. The
  next episode from that show appears in Latest normally.
- **Player** — a mini-player keeps playing while you browse; the full
  player has a seek bar, configurable skip back/forward (15s / 30s by
  default), playback speed, a sleep timer (including end-of-episode),
  an up-next queue, resume positions, and lock-screen / media controls.
  When an episode has chapters, the ⏮/⏭ buttons jump between chapters
  (previous restarts the current chapter if you are more than 3 seconds
  into it); without chapters they restart the episode / play the next
  queued episode. Car and headset next/previous buttons skip within the
  episode by your skip amounts (Settings → Playback → "Car / headset
  buttons skip", on by default; turn it off to make them match the
  ⏮/⏭ chapter/queue behavior instead).
- **Show pages** — artwork, subscribe/unsubscribe, play the latest episode
  without subscribing, and a funding/donate button when the show provides
  one. Long episode lists show the latest 25 first, with a "Show more
  episodes" button for the rest. A per-show volume trim (−6 to +6 dB, under "Show Settings" on
  the show page and in the player) evens
  out quiet and loud shows; it is remembered per show and included in
  JSON backups. Boost works by reserving a little headroom, so untrimmed
  shows play slightly below full volume — turn the device volume up to
  compensate. Note: iPhone Safari ignores web-page volume control, so
  the trim has no effect there; it works on Android, desktop, and
  car/headset playback from those. Podcaster keeps its lock-screen /
  car media session while paused and restores the last episode
  (paused, at your position) when the app relaunches, so a car or
  headset play button resumes Podcaster. Honest limit: iOS gives the
  session to whichever app played most recently and may still evict
  a backgrounded web app — if another app played after Podcaster, or
  Podcaster was force-quit, open Podcaster once before driving so it
  is the session that resumes. Nothing can stop another app from
  autoplaying when Bluetooth connects; that is iOS/car behavior.
  WebKit releases its audible-activity process assertion about
  10 seconds after audio stops (`audibleActivityClearDelay` in
  WebPageProxy), after which iOS may suspend the web app and hand
  Now Playing to another app — measured here as lock-screen/car
  controls switching away after a ~10s pause. No web API guarantees
  paused Now Playing retention; Podcaster sets
  `navigator.audioSession.type = 'playback'` where supported and
  restores the last episode paused at your position on relaunch, so
  reopening and tapping Play continues. A healthy buffered source
  resumes in place; a dead one reloads at your position
  automatically. Settings → Advanced → Diagnostics shows the last
  resume attempt and audio-session transitions for troubleshooting.
- **Episode pages** — show notes read directly from the show's RSS feed,
  with timestamps as tappable links that jump the player to that moment.
  Chapters, transcripts, soundbites, and people appear when the feed
  provides them.
- **Offline downloads** — download episodes inside the app for flights,
  commutes, and no-signal listening. Downloads live in the app (not as
  MP3 files), show their size, and can be deleted per episode. The
  installed app itself also launches offline.
- **Your subscriptions, your way** — OPML import/export (file or a
  published OPML URL, with preview and follow-for-new-shows), add a show
  by pasting its RSS feed URL, a JSON backup of your local data, and
  optional auto-save publishing of a public OPML feed (local file, or
  a GitHub Gist).
- **Readable on phones** — large type and generous touch targets
  (at least 44px on touch screens), and the layout follows your
  device's text-size setting where the browser supports it.
- **New-episode checks** — the app checks for new episodes when it opens,
  returns to the foreground, or reconnects, plus a manual refresh button.
  Refresh buttons spin while a check is running and briefly show a
  check mark (or a warning if some feeds could not be read) when it
  finishes, with a message saying what was found.
  On Chromium browsers (Chrome/Edge) with the app installed, it can also
  check in the background roughly every 12 hours. iOS and Firefox don't
  offer background checks for web apps, so there the check happens when
  you open the app.

## Quick start

1. **Open [the player](https://podcaster.scivx.net/)** in
   your browser.
2. **Install it (optional, recommended)** so it opens like a normal app:
   - **Windows (Edge):** click the install icon in the address bar, or
     ⋯ → Apps → Install this site as an app.
   - **Windows (Chrome):** ⋮ → Save and share → Install page as app.
   - **Android (Chrome):** ⋮ → Install app (or Add to Home screen).
   - **iPhone / iPad (Safari):** Share → Add to Home Screen.
   - **Mac (Safari):** File → Add to Dock. **Mac (Chrome):** ⋮ → Save and
     share → Install page as app.
3. **Run the short first-run setup.** Pick the topics you want in
   Discover and you're done — search and trending work right away, with
   no account and no API key. You can also skip setup by importing an
   OPML file instead, and re-run setup any time from
   Settings → About → Run setup again.

## How search works (no key needed)

Search, trending, and live shows are powered by
[Podcast Robot](https://podcastindexrobot.com/) over the open
[Podcast Index](https://podcastindex.org/) directory — keyless, with
nothing to sign up for and nothing to paste.

Episode lists come straight from each show's own RSS feed first, so a
new episode shows up as soon as the feed publishes it — directories
crawl feeds on their own schedule and can lag behind. When a feed host
blocks browsers from reading the RSS directly, Podcast Robot serves
the episode list instead.

If Podcast Robot is ever unavailable, the player falls back in order:

1. **Your own Podcast Index API key (optional).** Settings → Advanced
   (the disclosure below Your Data) has a place for a free key and secret from
   <https://api.podcastindex.org/> (create an account; the key and
   secret are two different values). It is only a backup — most people
   never need it. Your key and secret are stored only on your device,
   are sent only to Podcast Index, and are excluded from JSON backups.
2. **The Apple Podcasts directory**, for search and episode lists.

Subscribing, playing, and downloading work the same either way.

## Bring your subscriptions

Moving from another podcast app? Most apps can export an **OPML** file
of your subscriptions.

- **Import:** Settings → Import OPML, or drag-and-drop the file onto the
  player. Folders are flattened, duplicates are skipped, and the player
  reports how many shows were added.
- **Export:** Settings → Export OPML saves `subscriptions.opml`, ready
  for any other podcast app.
- **Try it out:** [`examples/sample.opml`](examples/sample.opml) contains
  four real tech shows you can import to see the player in action. The
  player itself starts with no subscriptions — your library is yours.
- **Import OPML from URL:** Settings → Import OPML from URL fetches a
  published subscription list (for example
  <https://opml.feed.land/podcasts.opml>) and previews it — list title,
  owner, show count, which shows you already have — with a checkbox per
  show. Nothing subscribes until you tap Import selected. Importing a
  list also follows it: Settings keeps the list with a **Check for new
  shows** button that re-fetches it and previews only shows you have not
  seen before and are not subscribed to. If the list's host does not
  allow browsers to read it directly (many don't), your own feed proxy
  (below) is tried after the direct fetch.
- **One show at a time:** Settings → Add by RSS feed URL accepts any
  podcast feed address.
- **Full backup:** Settings can also export/import a JSON backup of your
  local data (subscriptions, progress, settings; downloaded audio,
  your Podcast Index key, and your feed proxy template are not
  included) — handy for moving between devices, since there is no
  account sync.


## Publishing your subscriptions (OPML)

Podcaster can keep an OPML file of your subscriptions up to date
automatically — the same kind of published list Import OPML from URL
reads. Settings → Advanced → **Auto-save OPML** configures it (plain
**Export OPML** stays in Settings → Your Data):

- Only **public feeds are written**. Private/member token feeds are
  excluded automatically, and the settings show the counts ("N public
  shows included, M private/member feeds excluded") plus a preview
  before you enable anything.
- Saving happens a few seconds after subscriptions change (and on
  **Save now**), only to destinations you enabled. A status line
  reports the last result; auto-save never pops up messages.

### Local file (standard)

Choose an OPML file on your computer and Podcaster rewrites it when
subscriptions change (File System Access API, desktop Chrome/Edge).
Put it in a synced folder or anywhere another tool or agent can pick
it up and publish it further. The browser may ask again for
permission after a restart — **Save now** re-grants it. Safari and
iOS don't support automatic local-file saving; there, use **Export
OPML** whenever you want a copy (the share sheet can save it to
Files or another app), or publish to a Gist below.

### Publish to a GitHub Gist (Advanced)

For a public OPML feed anyone (or any agent) can poll, Podcaster can
keep a **public Gist** updated. Setup:

1. On GitHub, go to **Settings → Developer settings → Personal access
   tokens → Tokens (classic) → Generate new token (classic)**.
2. Name it (e.g. "Podcaster OPML"), pick an expiration, and tick
   **only** the `gist` scope. Generate and copy the token.
   (Fine-grained tokens cannot access Gists.)
3. In Podcaster, open Settings → Advanced → Auto-save OPML →
   **Publish OPML to a GitHub Gist**, paste the token, tick
   **Publish to Gist automatically**, and save. Podcaster creates the
   public Gist on first save and keeps updating its
   `subscriptions.opml` file; the Gist URL and raw OPML URL then
   appear in Settings with Copy buttons. To update a Gist you already
   have, paste its ID as well.

The token stays on this device, masked in Settings, excluded from
JSON backups, and erased with Erase all local data.

## Private (member) feeds

Paid/member feeds — Club TWiT via Memberful, Patreon, Supercast, and
similar — put a secret token in the feed address itself. Podcaster
detects these (known private-feed hosts, credential-like query
parameters, or a username/password in the URL) and treats the address
as a credential:

- **It is never sent to Podcast Robot, Podcast Index, or Apple
  Podcasts** — not for episode lists, metadata, search ranking hints,
  or background checks. Whoever holds that address can read your paid
  feed, so it only ever goes directly to the feed host itself, plus
  your own feed proxy if you configure one (below) — and otherwise
  stays in your subscriptions, OPML export, and JSON backup on your
  device.
- The trade-off: if the private feed's host does not allow browsers to
  read it directly (CORS — Memberful, for example, does not), episodes
  cannot load in Podcaster, and there is no directory fallback to
  rescue them, by design. The app says so plainly instead of leaking
  the address to find out.
- Importing an OPML file or adding a feed by URL warns you when
  private feeds are detected.

### Your own feed proxy (Advanced, optional)

If you want private (or other CORS-blocked) feeds to load on your
phone, you can run a tiny proxy that you control — for example a
free [Cloudflare Worker](https://workers.cloudflare.com/). A secure
sample is in [`examples/cloudflare-worker.js`](examples/cloudflare-worker.js).
Setup takes a few minutes:

1. **Cloudflare dashboard → Workers & Pages → Create → Worker.**
   Paste in `examples/cloudflare-worker.js` and deploy. (The free
   plan's daily request allowance is far more than a personal podcast
   player needs; check current limits in your dashboard.)
2. **Worker → Settings → Variables and Secrets:** add a secret named
   `PROXY_SECRET` with a long random value. Optionally add
   `ALLOWED_ORIGIN` if you self-host Podcaster somewhere other than
   `https://podcaster.scivx.net`. If your Worker was deployed from an
   older sample, update/redeploy it (or set `ALLOWED_ORIGIN` to
   `https://podcaster.scivx.net`) so the browser accepts its CORS
   responses from Podcaster's new address.
3. **Optional: narrow `ALLOWED_HOSTS`** in the Worker. By default it
   is empty and the Worker may fetch any public HTTPS feed host —
   the secret is the gate, and local/private addresses are always
   refused. Fill the list in only if you want to restrict it to
   specific hosts (the sample comments show Memberful private feeds
   plus the public test feed host as examples); if you do, include
   every host you need, or those feeds will be refused.
4. **In Podcaster:** Settings → Advanced → **Feed proxy URL**, paste
   a template with `{url}` where the feed address belongs, using
   your secret as a path segment:

   ```
   https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/PROXY_SECRET/?url={url}
   ```

   Tap **Test feed proxy** (it fetches one public feed through the
   proxy only), then **Save feed proxy**.

How it behaves, and the security notes that matter:

- **Direct first, always.** Feeds load straight from the host when
  the browser is allowed to read them. Your proxy is tried only
  after a direct CORS/network failure, so a private feed address
  transits your Worker only when needed — and it still never goes
  to Podcast Robot, Podcast Index, or Apple Podcasts.
- **The template is a credential.** Anyone who holds the full proxy
  URL, secret included, can fetch public HTTPS feeds through your
  Worker (or only your `ALLOWED_HOSTS`, if you narrowed it). The
  sample Worker requires the secret, only proxies GET requests to
  public HTTPS hosts, forwards no cookies or auth headers, and
  marks responses `no-store`. Podcaster stores the template only on
  your device, masks it in Settings, and excludes it from JSON
  backups. Rotate `PROXY_SECRET` if it ever leaks, and narrow
  `ALLOWED_HOSTS` if you want a tighter bound.
- **Your token transits your Worker.** That is the point — it is
  your infrastructure instead of a third-party proxy — but be aware
  Cloudflare processes the request, and the Worker code deliberately
  never logs the target URL.
- Background new-episode checks (Chromium) use the same
  direct-then-proxy rule.
- **Episode downloads too.** If an audio host blocks browser
  downloads (CORS), Podcaster retries the download through your
  proxy. Workers deployed from an older sample capped responses at
  20 MB — too small for most episodes — so re-paste the current
  sample and redeploy if proxied downloads fail (secret and
  template stay the same).

Troubleshooting proxy errors:

- **HTTP 500 "missing PROXY_SECRET"** — the secret variable is not
  set on the Worker (step 2 above).
- **HTTP 401** — the secret in your Podcaster template does not match
  the Worker's `PROXY_SECRET`.
- **HTTP 400 "Missing or disallowed url parameter"** — the template
  is missing `?url={url}`, the feed is not HTTPS, its host is a
  local/private address, or (if you narrowed it) the feed host is
  not in the Worker's `ALLOWED_HOSTS`. Workers deployed from an
  older sample allowed only Memberful + the test feed host, so
  public feeds were refused this way — re-paste the current
  `examples/cloudflare-worker.js` and redeploy to pick up the
  any-public-host default (your secret and template stay the same).
  When this happens Podcaster says your proxy was tried and shows
  the Worker's error, instead of silently falling back.
- **HTTP 502 "Upstream feed could not be fetched"** — the Worker
  accepted your request but its own fetch to the feed host failed.
  The JSON response includes a `detail` field with the error class
  (target URL scrubbed). First re-paste the current
  `examples/cloudflare-worker.js` and redeploy — an earlier sample
  passed fetch options the Workers runtime rejected, which caused
  exactly this 502. If it persists, open the Worker in the
  Cloudflare dashboard → **Observability / Logs** and look at the
  failed request for the upstream error.

## How data flows

- **Search, trending, and live shows** come from Podcast Robot
  (keyless Podcast Index data). If it is unavailable, the app falls
  back to your own Podcast Index API key (optional, in Settings →
  Advanced), then to the Apple Podcasts directory.
- **Episodes** come directly from each show's RSS feed when the feed
  host allows browser access — or through your own feed proxy, when
  configured, after a direct fetch fails — then from Podcast Robot,
  then Podcast Index (when configured), then Apple Podcasts lookup.
- **Show notes, chapters, transcripts, people, and soundbites** come
  only from the RSS feed, so they are unavailable for shows whose feed
  host blocks browser access (CORS) when no proxy is configured.
  Those public shows can still list and stream episodes via Apple
  when the show is in Apple's directory under the same feed URL.
- **Downloads** of CORS-blocked audio need your own feed proxy
  (above); without one they remain unavailable and streaming
  usually still works.

## Privacy

- No account, no server, no analytics, no tracking.
- Subscriptions, progress, played marks, queue, and settings live in
  your browser's local storage; downloaded episodes live in the
  browser's IndexedDB.
- The only network requests are the ones needed to work: Podcast Robot
  for search, trending, and live shows (your topics and followed
  shows are sent as ranking hints only if you opt in under
  Settings → Discover — off by default, and private feed addresses
  are never included; a topic row still searches by its own topic), each show's own RSS feed and audio
  host for episodes and playback, and Podcast Index or the Apple
  Podcasts directory as fallbacks for public feeds only. If you
  configure your own feed proxy, a feed address goes there only after
  a direct fetch fails.
- No Referer is sent with any request (`no-referrer` document
  policy): the hosts above see the request itself, never which
  page or app origin it came from.
- Your Podcast Index key and secret never leave the device except in
  requests to Podcast Index itself. Your feed proxy template never
  leaves the device except in requests to your own proxy.

## Security and accessibility notes

Audited against Google's Modern Web Guidance (accessibility,
performance, security, privacy, form-factor, OS text scaling) at
v1.12.2, then feature-frozen:

- A Content-Security-Policy ships as a `<meta>` tag (GitHub Pages
  cannot set response headers): scripts only from this origin plus a
  hash of the inline boot watchdog, no objects/frames, feeds/audio/
  artwork over HTTPS (localhost HTTP allowed for the dev feed-proxy
  option). Inline `style` attributes remain allowed — slider and
  progress values are set that way. Header-only protections
  (`frame-ancestors`, CSP reporting, COOP/COEP) are not available on
  GitHub Pages and are deferred unless hosting moves.
- Feed HTML is sanitized to an allow-list before display; active and
  foreign content (script, iframe, SVG, forms, …) is removed with its
  contents, links/images must be http(s), and feed-supplied link URLs
  (funding, website, episode page, people) are scheme-checked before
  they become hrefs. Outbound links use `noopener noreferrer`, and
  the document referrer policy is `no-referrer`: feed, artwork,
  and audio hosts never receive a Referer identifying this app's
  origin. (That is also what lets SomaFM streams play natively —
  their hosts hotlink-block requests carrying a Referer, and
  media elements have no per-element referrer setting, so the
  document-level policy is the control.)
- Keyboard/screen-reader: skip link, landmarks, per-route document
  titles, `aria-current` on tabs, labeled form controls, visible
  focus everywhere, and the player sheet is a dialog (Esc closes,
  focus is trapped inside and returned to the opener). Touch targets
  are at least 44px, text uses relative units and honors OS text
  scaling, and reduced-motion/forced-colors preferences are respected.
- Deferred deliberately: dark theme (light-only by design), manifest
  shortcuts and richer install prompts (the install guide covers
  volatile, single-engine APIs), and minification/bundling (no build
  step is a feature; the shell is small and service-worker cached).

## Storage

Everything is local to this browser on this device: subscriptions,
progress, played marks, dismissed Latest episodes, queue, and settings
in local storage; downloaded episodes in IndexedDB. Settings → Your
Data shows how much storage the app is using, how much is available to
it, your download count/size, and whether the browser has granted
persistent storage. Podcaster asks the browser for persistent storage
when you first subscribe, when you install the app, and when the
installed app launches — granted storage is protected from automatic
cleanup, but no web app can promise more than that.

Downloads are the one thing that grows without bound, so there is an
optional retention policy: Settings → Your Data → **Delete downloads**
is Off by default, or **After finishing** (an episode's download is
deleted shortly after it is marked played — Undo or marking unplayed
cancels, and the episode loaded in the player is never deleted), or
**Keep only latest per show** (the newest download of each show is
kept; older ones are deleted when a download completes, and existing
downloads are pruned right away when you choose it). Each show can
override the global choice in its **Show Settings** — including
**Keep all**, which exempts that show from automatic deletion.

One honest caveat: because data lives in the browser, clearing site
data, deleting the installed app / Home Screen icon (on iOS this can
discard the app's local data), or a browser evicting storage under
pressure can still remove it. Installing the app and keeping an OPML
export (subscriptions) or JSON backup (subscriptions, progress,
settings, queue, dismissals; downloaded audio is not included) are
the simple safeguards.

## Lock-screen controls, the iOS 10-second limit, and resuming

Podcaster keeps its lock-screen / car media session while paused and
restores the last episode or stream (paused, at your position) on
relaunch. Honest platform limit, measured on iPhone and traced to
WebKit source: WebKit releases its audible-activity process
assertion about 10 seconds after audio stops
(`audibleActivityClearDelay = 10_s` in `WebPageProxy`), after which
iOS may suspend the web app and hand Now Playing to another app —
lock-screen/car controls switch away after a ~10s pause, and remote
Play commands stop reaching Podcaster. No web API guarantees paused
Now Playing retention: the Media Session spec says `playbackState`
must not affect session routing, and setting
`navigator.audioSession.type = 'playback'` (which Podcaster does)
did not change the 10-second handoff in testing. Podcaster does not
use silent-audio keep-alives. Settings → Advanced → Diagnostics
shows the last resume attempt, audio-session transitions, and
execution timer gaps with a per-document instance id (supporting
evidence of suspension; background timer throttling can also cause
gaps).

Workarounds that do help:

- **Resume deep link:** open the app with `#resume` at the end of
  its address (e.g. `https://podcaster.scivx.net/#resume`)
  to restore the last episode/stream with the player open and Play
  focused — one tap resumes. `#resume-play` also attempts playback
  immediately; iOS may refuse without a tap, leaving the player
  paused with Play ready. Note: opening the URL from outside the
  installed app may launch Safari instead, and Safari and a Home
  Screen installation can have separate local storage.
- **Launch preference:** Settings → Playback → "When reopening
  Podcaster" — return to the previous screen (default), show the
  current episode, or show it and attempt to resume playback
  (explicit opt-in; same autoplay caveat).
- **iOS Shortcut ("Open Podcaster"):** in the Shortcuts app, create
  a shortcut named **Open Podcaster** that opens the installed
  Podcaster app if it appears as a selectable app on your iPhone,
  otherwise opens the `#resume` URL above. Then add it where it is
  reachable without unlocking into the app list: Control Center
  (Settings → Control Center → add the shortcut), the Action
  Button (Settings → Action Button → Shortcut), or a Lock Screen
  control where available; Siri can also run it by name. A shortcut
  that sends a system Play command is not a substitute — it targets
  whichever app iOS currently considers Now Playing.

### WebKit bug draft (summary)

Worth filing at bugs.webkit.org (Media component) and via Apple
Feedback Assistant, since final routing may live in iOS media
services:

> **[iOS] Paused HTMLAudioElement loses Now Playing and remote
> playback controls approximately 10 seconds after pausing in
> Safari and standalone web apps.** A web podcast player with a
> persistent `HTMLAudioElement` and the Media Session API loses
> remote Play about 10 seconds after pausing; Now Playing switches
> to Apple Music even though the episode stays loaded and resumes
> instantly in-app. Steps: play an episode, confirm Control Center
> shows it, pause, confirm remote Play works within a few seconds,
> pause again, wait 15+ seconds, observe Control Center and try
> lock-screen/Bluetooth/car Play; repeat with and without opening
> another media app. Expected: a paused session stays available
> for remote resume until the user plays something else, stops it,
> or the system must reclaim resources. Actual: Now Playing
> switches to Music after ~10s and remote Play never reaches the
> handler. The app preserves source/metadata on pause, sets
> `playbackState = 'paused'`, registers handlers, persists
> position, and sets `navigator.audioSession.type = 'playback'`
> with no improvement. WebKit's `audibleActivityClearDelay` (10s)
> correlates with the timing. A supported way to retain a
> resumable paused session would avoid continuous background-audio
> workarounds. Related: WebKit 243256, 323022, 202537.

## FAQ

**Where is my data? Is there an account?**
No account and no server of its own. Subscriptions, progress, queue,
and settings live in this browser on this device; downloaded episodes
live in the browser's local database. Nothing syncs between devices —
move with an OPML export (subscriptions) or JSON backup
(subscriptions, progress, settings) from Settings → Your Data. Because
the data is the browser's, clearing site data or deleting the
installed app / Home Screen icon can remove it, so keep a backup
export. See [Privacy](#privacy) and [Storage](#storage).

**Why won't my private/member feed load?**
Some feed hosts — especially private/member feeds — don't allow
browsers to read their feeds directly (a browser restriction called
CORS). Native apps aren't bound by it; web apps are. Podcaster never
sends a private feed address to a directory or fallback service, so
the fix is your own feed proxy: a small worker you run, configured in
Settings → Advanced. Public feeds still load directly; only feeds the
browser can't read go through your proxy, and only the feed text —
never the audio. See [Private (member)
feeds](#private-member-feeds) and [Your own feed
proxy](#your-own-feed-proxy-advanced-optional).

**Why do iOS lock-screen controls switch away ~10 seconds after I
pause?**
That is an iOS/WebKit platform limit, not the app giving up: WebKit
releases its audio assertion about 10 seconds after playback stops,
and iOS hands Now Playing to another app. No web API guarantees a
paused session stays resumable from the lock screen or car. Reopening
Podcaster restores the episode at your position; the `#resume` deep
link and the Settings → Playback launch preference make that one tap.
See [Lock-screen controls, the iOS 10-second limit, and
resuming](#lock-screen-controls-the-ios-10-second-limit-and-resuming).

**Does it work offline?**
Yes, for episodes you download: tap Download and the audio is stored
in the app on this device for no-signal playback. Everything else
streams — playing an episode doesn't save a copy. Optional retention
(Settings → Your Data → Delete downloads, with per-show overrides)
can delete downloads after finishing or keep only the latest per show.
See [Storage](#storage).

**Why did another app show a new episode before Podcaster?**
Podcaster checks your feeds when you open it and when it returns to
the foreground, at most once every 2 minutes, reading each show's RSS
feed directly (no directory crawl lag). If an episode published just
after a check, it appears at the next check — or immediately if you
tap **Check now** in the Library (manual checks are never throttled).
See [How data flows](#how-data-flows).

**How do I keep subscriptions in sync across devices?**
Publish your OPML from one device and subscribe to it on the others.
Settings → Advanced → Auto-save OPML can publish to a public GitHub
Gist (instructions in that section; a local file works too). On each
other device, Settings → Subscriptions → Import OPML from URL, paste
the Gist's raw URL, and follow the list — **Check for new shows**
then previews only shows you don't have yet. Private/member feeds are
never included in anything published, so add those on each device
directly. Note the Gist is public: anyone with the link can see which
shows you follow.

## Good to know

- Some feed hosts don't allow browsers to read their RSS directly. When
  that happens, episode lists come from Podcast Robot (or the fallbacks
  above) and the app says so; full show notes, chapters, and transcripts
  may be unavailable for those shows unless you configure your own
  feed proxy (Advanced), and downloads from some audio hosts may be
  blocked (streaming usually still works).
- Data is per browser and per device. Use OPML or JSON export/import to
  move between devices.

## For developers

Static files only — no build step, no dependencies. Host it anywhere
static files are served; all paths are relative, so it works from a
subpath like GitHub Pages project sites.

Run locally:

```sh
python3 -m http.server 8000
# open http://localhost:8000/
```

Service workers need a secure context; `localhost` counts, as does any
HTTPS host. Note: Podcast Robot browser access is per-origin
allow-listed (the former `https://sc137.github.io` origin was added
2026-12-23; `https://podcaster.scivx.net` is pending allow-listing),
so on `localhost` or a new domain Robot calls return 403 and the app falls
back to an optional Podcast Index key, then Apple. To get a new origin
allow-listed, email info@podcastindex.org with the origin and a line
about the app.

Run the tests (OPML round-trip, Apple fallback helpers, Podcast Robot
and Podcast Index clients with stubbed fetch, onboarding logic,
version sync):

```sh
node --test
```

### Deploying to GitHub Pages

Push to `main` with **Settings → Pages → Build and deployment → Source:
GitHub Actions**; the included `.github/workflows/pages.yml` publishes
the repo root as-is. Note: this repository uses SHA-256 git object IDs,
so the workflow pins `actions/checkout@v7` (earlier versions initialize
a SHA-1 workspace and fail). Local clones likewise need
`git init --object-format=sha256`.

### Releasing a new version

Bump all three together, then push:

1. `APP_VERSION` in `app.js`
2. `version` in `package.json` (a test enforces that these match)
3. The cache name in `sw.js` (e.g. `podcast-player-shell-v9`)

The app checks for updates on launch, foreground, focus, reconnect,
and hourly while open, so installed copies pick up new versions on
their own; Settings → About shows the current version and has a Check
for updates button. Shell code files are fetched bypassing the HTTP
cache (`cache: 'no-store'` in `sw.js`, `updateViaCache: 'none'` on
registration) so a deploy is not masked by GitHub Pages' 10-minute
HTTP caching, and an inline boot watchdog in `index.html` self-heals
once per session (unregister worker, drop shell caches, reload; user
data untouched) if a mixed old/new shell ever fails to boot.

### File map

| File | Purpose |
| --- | --- |
| `index.html` | App shell markup (tabs, mini-player, player sheet) |
| `styles.css` | Light-only, mobile-first styles |
| `app.js` | App logic: data sources, RSS parsing, player, views, OPML UI |
| `onboarding.js` | First-run setup logic: show/skip decision, platform detection, install instructions |
| `robot.js` | Podcast Robot MCP client — keyless search/trending/live; episode fallback for CORS-blocked feeds (browser + Node) |
| `vendor/hls.min.js` | hls.js v1.7.5 (Apache-2.0, license beside it), lazy-loaded only for HLS live streams on Chromium/Firefox |
| `podcastindex.js` | Podcast Index API client, optional own key fallback (browser + Node) |
| `apple.js` | Pure Apple lookup mapping/feed-URL matching (browser + Node) |
| `opml.js` | Pure OPML parse/generate/merge (browser + Node) |
| `util.js` | Pure formatting/timecode helpers (browser + Node) |
| `mse-live.js` | MSE live-radio playback: fetch + MediaSource, SomaFM-player style |
| `sw.js` | Service worker: shell cache + background new-episode checks |
| `manifest.webmanifest`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`, `icon.svg`, `icon-maskable.svg` | Installability and icons |
| `examples/sample.opml` | Sample import file (four tech shows) |
| `examples/cloudflare-worker.js` | Sample bring-your-own feed proxy (Cloudflare Worker) for CORS-blocked/private feeds |
| `tests/` | `node --test` suites |
| `.github/workflows/pages.yml` | GitHub Pages deployment |

## License

[MIT](LICENSE)
