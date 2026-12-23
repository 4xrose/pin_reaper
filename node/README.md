# pinreap

**Search Pinterest by keyword, browse a local image wall, inspect every pin (tags, creator, board, upload date, stats), follow related pins, and download any image — from Node.js, the CLI, or a local web UI. Zero dependencies.**

The Node.js sibling of [`pinscrape`](https://github.com/4xrose/pin_reaper): same Pinterest endpoints, same local PIN REAPER UI, no Python required. Needs only Node 18+ (uses the built-in `fetch`).

<p><img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/02-search-wall.png" width="230" alt="Search results wall"> <img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/03-pin-detail.png" width="230" alt="Pin detail"> <img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/07-creator-profile.png" width="230" alt="Creator profile"></p>
<p><img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/08-board-view.png" width="230" alt="Board view"> <img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/09-saved-library.png" width="230" alt="Saved library"> <img src="https://raw.githubusercontent.com/4xrose/pin_reaper/main/node/docs/screenshots/06-related-pins.png" width="230" alt="Related pins"></p>

---

## Install

```bash
npm install pinreap
```

Or run it without installing:

```bash
npx pinreap search "cyberpunk city" -n 20
npx pinreap web
```

The package has **zero dependencies** (only the Node standard library) and is a pure-ESM module — `import` it from ESM projects or Node ≥ 22 / `require(esm)`.

**From source (before the npm release):**

```bash
git clone https://github.com/4xrose/pin_reaper.git
cd pin_reaper/node
npm install -g .          # gives you the `pinreap` command anywhere
# or, in a project:
npm install /path/to/pin_reaper/node
```

---

## The web UI

```bash
pinreap web
# or: npx pinreap web
```

```
pinreap web UI
  open:    http://127.0.0.1:8765/?token=YOUR_SESSION_TOKEN
  library: C:\Users\you\pinreap_library
  stop:    Ctrl+C
```

Open the printed link (the browser opens automatically unless `--no-browser`). The `?token=` is a random per-launch access token that protects the local server; after the first load it lives in an `HttpOnly; SameSite=Strict` cookie, so reloading `http://127.0.0.1:8765/` keeps working while that terminal session lives.

| Flag | Default | Description |
| --- | --- | --- |
| `--port N` | `8765` | Port on `127.0.0.1`. If busy, the next free port (then any free port) is picked. |
| `--library DIR` | `./pinreap_library` | Where downloaded images go. |
| `--no-browser` | off | Don't auto-open the browser. |
| `--delay SEC` | `0.6` | Minimum delay between Pinterest API calls. |

### What you can do

1. **Search** — type a keyword in the top bar (or hero box, or press `/`) and hit Enter. Results fill the image wall as you scroll; a **Load more** button sits at the end as fallback. Keyword suggestions appear while typing.
2. **Open a pin** — click any card. The detail sheet shows the full image with a size switcher (`original`, `736x`, `474x`, `236x`), title, description, alt text, **clickable topic tags**, the **creator card** (avatar, followers, *View profile*), **board** (*Open board*), **upload date** with relative time, saves / reactions / shares / dimensions, source link, dominant color, image host and pin ID.
3. **Keep exploring** — related pins load below the image (*Related pins*, or *Similar pins (by title + tags)* when Pinterest's related endpoint rejects a new-style pin ID). Clicking one opens it and the **← Previous pin** button walks back. `←` / `→` step through the result list, `Esc` closes.
4. **Download** — choose a size in the top bar (or the chips under the image) and press **Download**. A ✓ appears on the card. **Open original ↗** opens the image in a new tab; **Copy image URL** copies the direct link.
5. **Saved** — the **Saved** button in the top bar opens your library: thumbnails, file names, size on disk, a lightbox preview, **Pin** to reopen the pin's detail, and **Delete** (with confirmation) to remove the file.

Files are saved under readable names (`neon-city-wallpaper-18225573485391300.jpg`, and `...-474x.jpg` for non-original sizes) with an `index.json` manifest in the library folder.

---

## CLI

```bash
pinreap search "dark fantasy art" -n 100 -o out          # download 100 originals
pinreap search "cyberpunk city" -n 10 --json             # print metadata, download nothing
pinreap pin https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/ -o out
pinreap pin 18225573485391300 -o out --size 474x
pinreap related 18225573485391300 -n 20 -o out
pinreap board https://www.pinterest.com/pinterestpredicts/swan-affair-is-your-new-favorite-aesthetic/ -n 50 -o out
pinreap user pinterest --boards
pinreap image https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg -o out --size orig
pinreap web
```

Common options for download commands: `-o/--out DIR`, `--size orig|736x|564x|474x|236x`, `--workers N`, `--overwrite`, `--json` (print instead of download), `--delay SEC`. `-n 0` means "everything". Run `pinreap --help` or `pinreap <command> --help` for details.

`npx pinreap ...` works identically without a global install.

---

## Node.js library

```js
import { PinterestClient } from "pinreap";

const client = new PinterestClient();            // bootstraps a session automatically

// 1. Search — async generator; limit: null keeps paging
for await (const pin of client.search("dark fantasy art", { limit: 20 })) {
  console.log(pin.id, "|", pin.title.slice(0, 50), "|", pin.imageUrl("orig"));
  console.log("   tags:", pin.tags.slice(0, 3), "by @" + pin.pinnerUsername, "on", pin.boardName);
}

// 2. Pin details — numeric id or any /pin/... URL
const pin = await client.getPin("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/");
console.log(pin.title, pin.width, "x", pin.height, pin.dominantColor);
console.log(pin.tags, pin.taggedTopics);
console.log(pin.pinnerInfo());
console.log(pin.toDetailDict());                 // everything the web UI shows

// 3. Related pins
for await (const rel of client.related(pin.id, { limit: 10 })) {
  console.log(rel.imageUrl("474x"));
}

// 4. Users and boards
const user = await client.user("pinterest");
console.log(user.fullName, user.followerCount, user.boardCount);
for await (const board of client.userBoards("pinterest", { limit: 5 })) {
  console.log(board.name, board.pinCount, board.url);
}
for await (const bp of client.boardPins("/pinterestpredicts/swan-affair-is-your-new-favorite-aesthetic/", { limit: 5 })) {
  console.log(bp.imageUrl("736x"));
}

// 5. Downloads
const result = await client.downloadPin(pin.id, "out", { size: "736x" });   // one pin
console.log(result.ok, result.path);

const results = await client.searchAndDownload("cyberpunk city", "out", { limit: 50, workers: 5, size: "orig" });
console.log(results.filter(r => r.ok).length, "saved;", results.filter(r => !r.ok).length, "failed");

// 6. Image helpers
import { downloadImage, fetchImage, rewriteImageSize } from "pinreap";

const url = rewriteImageSize(pin.imageUrl("orig"), "236x");   // https://i.pinimg.com/236x/....jpg
const buf = await fetchImage(url);                            // Buffer
const file = await downloadImage(pin.imageUrl("orig"), "out", { size: "236x" });   // Path
```

`searchAndDownload` / `downloadPins` accept the async generators from `search()` / `boardPins()`, so large downloads stream page by page without holding everything in memory. Each saved pin is appended to `<out>/metadata.jsonl` with its metadata and `local_path`.

**Cursor-by-cursor paging** (what the web UI uses):

```js
const { pins, cursor } = await client.searchPage("cyberpunk city", { pageSize: 25 });
const more = await client.searchPage("cyberpunk city", { cursor, pageSize: 25 });
const rel = await client.relatedPage(pin.id, { pageSize: 24 });
const { boards } = await client.userBoardsPage("pinterest", { pageSize: 12 });
const bp = await client.boardPinsPage(board.id, board.url, { pageSize: 25 });
const terms = await client.suggest("cyber");     // ["cybersigilism", "cyberpunk", ...]
```

**Customize:**

```js
const client = new PinterestClient({ minDelay: 1500, timeout: 30000, maxRetries: 4 });
```

`minDelay` is the minimum spacing in milliseconds between API calls. `maxRetries` applies to connection errors, HTTP 429 and 5xx responses.

**`downloadPins` options:** `{ size, workers, overwrite, metadata, onProgress, totalHint }`. `onProgress(done, total, result)` fires after each pin.

**Errors:**

```js
import { PinterestError, NotFoundError, RateLimitError, TransportError, ResourceError, BootstrapError, ImageDownloadError } from "pinreap";

try {
  await client.getPin("1");
} catch (err) {
  if (err instanceof NotFoundError) console.log("gone:", err.message, err.status, err.code);
}
```

### Model reference

**`Pin`** (`pin.raw` is the original Pinterest JSON)

| Property / method | What it is |
| --- | --- |
| `id`, `type`, `pageUrl` | Identifier, `"pin"`, and the `pinterest.com/pin/<id>/` URL |
| `title`, `description`, `altText`, `seoTitle`, `seoDescription` | Text fields (title falls back to grid title → description → alt text) |
| `tags`, `taggedTopics`, `hashtags` | Tag list, `[{ name, url }]` topics with Pinterest topic URLs, and raw hashtags |
| `imageUrl(size = "orig")`, `imageUrls`, `width`, `height` | Image variants (`orig`, `736x`, `564x`, `474x`, `236x`, …) |
| `imageSignature`, `dominantColor` | Pinterest metadata |
| `pinner`, `pinnerUsername`, `pinnerName`, `pinnerInfo()` | Creator info (raw dict / strings / profile card) |
| `board`, `boardId`, `boardName`, `boardUrl` | Board info |
| `link`, `domain`, `source`, `via` | Original source and "saved via" attribution |
| `createdAt` | Upload time (RFC 2822 string from Pinterest) |
| `repinCount`, `reactionCounts`, `shareCount`, `commentCount` | Stats |
| `isVideo`, `videoUrl`, `isPromoted` | Video and ad flags |
| `toDict(size)`, `toSummaryDict(size)`, `toDetailDict()` | JSON-ready payloads |

**`Board`**: `id`, `name`, `url`, `pageUrl`, `description`, `pinCount`, `followerCount`, `coverUrl`, `owner`, `ownerUsername`, `toDict()`.

**`User`**: `username`, `id`, `fullName`, `about`, `followerCount`, `followingCount`, `pinCount`, `boardCount`, `imageUrl`, `website`, `pageUrl`, `toDict()`.

**`DownloadResult`** (plain object): `{ ok, pin, path, skipped, error, meta }`.

---

## Security

The local server can read/write files in your library folder and fetch from the network, so it is locked down deliberately:

- **Loopback only.** `listen()` refuses any host other than `127.0.0.1`; requests whose `Host` header is not `127.0.0.1` / `localhost` / `::1` get `403` (DNS-rebinding protection).
- **Per-launch access token** (24 random bytes, constant-time compared). Required on every API call; the page is served only with it, then kept in an `HttpOnly; SameSite=Strict` cookie.
- **CSRF protection** on every POST/DELETE: custom `X-Requested-With: pinreap` header plus `Sec-Fetch-Site` and `Origin` checks.
- **Strict CSP** (`default-src 'self'`, images only from `i.pinimg.com` / `s.pinimg.com`, no inline script, `frame-ancestors 'none'`) plus `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, `Cache-Control: no-store`.
- **SSRF protection.** Downloads only from `https://i.pinimg.com/...`; the URL is always derived server-side from a resolved pin, never trusted from the browser. Other hosts, schemes and look-alike domains (`i.pinimg.com.evil.com`) are rejected.
- **No XSS.** Pinterest text never touches `innerHTML`; the UI builds DOM nodes with `textContent` / `createElement`. Link `href`s are limited to `http(s)://`.
- **Path traversal protection** on the library: only plain file names inside the library folder are served or deleted, and the resolved path must stay inside it.
- **Input validation:** pin ids, usernames, board URLs, cursors, sizes and limits are pattern-checked or clamped (query ≤ 200 chars, limit ≤ 50, batch ≤ 20, JSON body ≤ 64 KB).
- **No telemetry, no remote code, no external scripts or fonts.** The UI is three local files; the package has zero dependencies.

---

## How it works

Pinterest's website talks to JSON endpoints under `https://www.pinterest.com/resource/<Resource>/get/`:

| Resource | Used for | Key options |
| --- | --- | --- |
| `BaseSearchResource` | Keyword search | `query`, `scope`, `bookmarks`, `page_size` |
| `PinResource` | Single pin detail | `id`, `field_set_key: detailed` |
| `RelatedPinFeedResource` | Related pins | `pin`, `bookmarks`, `page_size` |
| `UserResource` | Profile | `username`, `field_set_key: profile` |
| `BoardsFeedResource` | A user's boards | `username`, `sort`, `bookmarks` |
| `BoardFeedResource` | Pins on a board | `board_id`, `bookmarks` |
| `AdvancedTypeaheadResource` | Search suggestions | `term`, `pin_scope` |

Each call is a GET with `?source_url=<page path>&data=<JSON {"options": {...}, "context": {}}>` (both URL-encoded) and the headers the web app sends (`X-APP-VERSION`, `X-Pinterest-AppState: active`, `X-Pinterest-PWS-Handler`, `X-Pinterest-Source-Url`, `X-Requested-With`, `Referer`, `Origin`).

`PinterestClient` bootstraps by loading `https://www.pinterest.com/` once: that sets the anonymous-cookie jar and exposes the current `app_version` in the page. If Pinterest answers `403 Invalid Resource Request` or a non-JSON body, the client drops the session, bootstraps a fresh one, and retries once.

Images live on `https://i.pinimg.com/<variant>/<xx>/<yy>/<zz>/<hash>.<ext>` where `<variant>` is `originals`, `736x`, `564x`, `474x`, `236x`, … The variant in an existing URL can be swapped freely (`rewriteImageSize`). When a requested smaller variant was never generated (Pinterest answers `403`), the downloader falls back to the original automatically.

**About pin IDs.** Pinterest returns an opaque ID (`e1_AfqPSh...`) in search, board and related feeds, while the detail endpoint only accepts the classic numeric ID (`/pin/<number>/`). The library handles both transparently:

- `getPin()` accepts numeric ids and full `/pin/...--<number>/` URLs; opaque ids raise a clear `NotFoundError` explaining what to use instead.
- Search/board cards still show everything Pinterest includes in the feed (title, tags, creator, board, stats, sizes), and downloads work from the feed data.
- Related pins work by ID for numeric pins; for opaque ids the web UI asks the server for a similarity search built from the pin's title and tags (shown as "Similar pins (by title + tags)").

---

## Limitations & notes

- **Opaque `e1_` pin IDs** can't be opened through `PinResource` (see above). With a pin's numeric ID in the URL, everything works; from a search result you get the feed data plus similar pins.
- Pinterest changes its internals. If a resource starts failing, `pinreap` surfaces a typed error (`ResourceError`, `NotFoundError`, …) instead of crashing; the bootstrap step is usually the first thing to update.
- The related feed and search are personalized/anonymous-session based, so two runs can return slightly different ordering.
- Large board downloads move through many API pages — keep `--delay` / `minDelay` sensible (default 0.6–0.8 s) and expect a few minutes for hundreds of pins.
- Respect Pinterest's Terms of Service and copyright when downloading images. Built for personal use. Not affiliated with Pinterest.

---

## Testing

```bash
npm test                       # everything: unit + server + live (live skips itself offline)
npm run test:offline           # only the 28 offline tests
PINREAP_SKIP_LIVE=1 npm test   # skip the live Pinterest tests explicitly
```

- `test/unit.test.js` — parsing (pin ids, usernames, boards), size rewriting, filenames, model mapping, input validators, path safety.
- `test/server.test.js` — the web API and security guards, fully offline with a fake Pinterest client: token auth, cookie rules, CSRF, host check, CSP/security headers, path traversal, SSRF host allow-list, input validation, search paging, detail, related fallback, users, boards, downloads, batch, library lifecycle.
- `test/live.test.js` — end-to-end against pinterest.com: bootstrap, search pagination, pin detail, related, user/boards/board pins, suggestions, downloads, typed errors.

All tests use `node:test` from the standard library — no test runner to install.

---

## Project layout

```
pinreap/
├── src/
│   ├── index.js     public exports
│   ├── client.js    PinterestClient (resource endpoints, paging, downloads)
│   ├── models.js    Pin / Board / User
│   ├── download.js  image download, resizing, batch downloads, filenames
│   ├── errors.js    error hierarchy
│   ├── server.js    HTTP server, library store, security rules (node:http only)
│   ├── cli.js       `pinreap` command
│   └── web/         index.html · app.css · app.js · favicon.svg (no build step)
├── test/            unit · server (offline) · live
├── docs/screenshots/
├── PUBLISHING.md    how to release to npm
├── package.json
└── LICENSE
```

---

## Publishing to npm

See [PUBLISHING.md](PUBLISHING.md). Short version: `npm login`, then from this folder:

```bash
npm pack --dry-run      # inspect what will ship
npm publish             # needs 2FA code; publishes pinreap
```

After that everyone can `npm install pinreap` or `npx pinreap`.

---

## License

MIT — see [LICENSE](LICENSE). Not affiliated with Pinterest.
