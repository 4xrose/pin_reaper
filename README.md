# PIN REAPER — `pinscrape`

Search Pinterest by keyword, browse a full image wall, inspect every pin (tags, creator, board, upload date, stats), follow related pins, and download any image — all from a **local, private web UI**, a **CLI**, or a **Python library**.

> Built on Pinterest's own public web endpoints. No API keys, no login, no browser automation. Everything runs on your machine; the UI only binds to `127.0.0.1`.

<p><img src="docs/screenshots/01-home.png" width="230" alt="Home"> <img src="docs/screenshots/02-search-wall.png" width="230" alt="Search results wall"> <img src="docs/screenshots/03-pin-detail.png" width="230" alt="Pin detail sheet"></p>
<p><img src="docs/screenshots/04-tags-creator.png" width="230" alt="Tags, creator, board"> <img src="docs/screenshots/06-related-pins.png" width="230" alt="Related pins"> <img src="docs/screenshots/07-creator-profile.png" width="230" alt="Creator profile"></p>
<p><img src="docs/screenshots/08-board-view.png" width="230" alt="Board view"> <img src="docs/screenshots/09-saved-library.png" width="230" alt="Saved library"> <img src="docs/screenshots/10-saved-lightbox.png" width="230" alt="Saved image preview"></p>

*(Screenshots are from the responsive layout captured at a narrow window width — the UI expands to a multi-column wall on desktop.)*

---

## Table of contents

- [Features](#features)
- [Install](#install)
- [The web UI](#the-web-ui)
- [CLI](#cli)
- [Python library](#python-library)
- [Local HTTP API](#local-http-api)
- [Security](#security)
- [How it works](#how-it-works)
- [Limitations & notes](#limitations--notes)
- [Testing](#testing)
- [Project layout](#project-layout)
- [License](#license)

---

## Features

**Search & browse**
- Keyword search with infinite scroll (Pinterest's own feed, 25 pins per request, cursor-paged).
- Full-height image wall with lazy-loaded thumbnails, video/ad badges and hover info.
- Keyword autocomplete suggestions while typing.
- Recently viewed pins, remembered locally in your browser.

**Pin detail view** — click any card and get everything Pinterest exposes:
- Full-size image preview with size switcher (`original`, `736x`, `474x`, `236x`).
- Title, full description, alt text and Pinterest's SEO description.
- **Topic tags** (clickable — they start a new search) and hashtags.
- **Creator card**: avatar, display name, @username, follower count, "View profile".
- **Board**: name, URL, "Open board".
- **Upload date** with both absolute and relative time ("Jul 24, 2023 (3y ago)").
- Stats: saves (repins), reactions, shares, image dimensions.
- Details: source domain, original source link, board URL, dominant color (with swatch), image host, pin ID, "saved via" attributions.
- **Related pins** below the image, paged, with a "back to previous pin" trail. When Pinterest's related endpoint doesn't accept a pin's new-style ID, the app automatically falls back to a similarity search built from that pin's own title and tags.

**Creator profiles & boards**
- User page with avatar, bio, followers / pins / boards counters, and all public boards with covers.
- Board view with every pin, infinite scroll, and the same save/open actions.

**Download library**
- One-click save from any card or detail view, in the size you pick (global size selector in the top bar).
- Multi-select-ready batch API endpoint.
- Saved view: thumbnails, file names, size on disk, "View" lightbox, "Pin" (reopen its detail), "Delete" (with confirmation).
- Files are named readably (`neon-city-wallpaper-18225573485391300.jpg`) and stored in `./pinscrape_library` by default.
- `metadata.jsonl` manifest for CLI downloads.

**Under the hood**
- Pure `requests` + `flask`; no browser, no undetected-chromedriver, no headless Chromium.
- Session bootstrap (cookies + live `X-APP-VERSION`) and automatic session refresh when Pinterest rotates it.
- Retries with exponential backoff, jitter, and `Retry-After` support; configurable rate limiting.
- Typed error hierarchy (`NotFoundError`, `RateLimitError`, `TransportError`, `ResourceError`, …).
- 42 tests: 35 fully offline, plus 7 live end-to-end tests that skip themselves when Pinterest isn't reachable.

---

## Install

Requires **Python 3.9+**. Dependencies: `requests`, `flask`. That's it.

**From PyPI** (once the maintainer publishes a release — see [PUBLISHING.md](PUBLISHING.md)):

```bash
pip install pin-reaper
```

> The PyPI distribution is called **`pin-reaper`** because the name `pinscrape` is already used by an unrelated
> project. The import name is still `import pinscrape` and the command is still `pinscrape`.

**Straight from GitHub** (works right now):

```bash
pip install "git+https://github.com/4xrose/pin_reaper.git"
```

**Node.js instead of Python?** The same client, CLI and PIN REAPER web UI ship as a zero-dependency npm package in [`node/`](node/) — see [node/README.md](node/README.md):

```bash
npm install pinreap        # once published (see node/PUBLISHING.md)
npx pinreap web            # local web UI
npx pinreap search "cyberpunk city" -n 20
```

or from this repo: `npm install -g ./node`.

**Or install it from a clone** (works from anywhere):

```bash
git clone https://github.com/4xrose/pin_reaper.git
cd pin_reaper
pip install .
```

That puts `pinscrape` on your `PATH` and makes `import pinscrape` work from any directory, in any script, virtualenv or Jupyter notebook. The web UI's HTML/CSS/JS is bundled inside the package, so `pinscrape web` works from anywhere too.

**Or build a wheel once and install/copy that file anywhere:**

```bash
pip install build
python -m build               # creates dist/pin_reaper-0.2.0-py3-none-any.whl (+ .tar.gz source)
pip install dist/pin_reaper-0.2.0-py3-none-any.whl
```

The wheel is pure Python with zero platform-specific code — copy it to another machine (or upload it to any private index) and `pip install pin_reaper-0.2.0-py3-none-any.whl` reproduces the same install there. The built artifacts for this version are in `dist/`.

**Just the library, no install** (for one-off scripts):

```bash
pip install -r requirements.txt
# then either run from the repo folder, or add it to PYTHONPATH:
#   set PYTHONPATH=C:\path\to\pin_reaper
```

Verify an install from any directory:

```bash
python -c "import pinscrape; print(pinscrape.__file__, pinscrape.__version__)"
pinscrape --help
```

---

## The web UI

```bash
pinscrape web
```

The launcher prints a URL such as:

```
pinscrape web UI
  open:    http://127.0.0.1:8765/?token=YOUR_SESSION_TOKEN
  library: C:\Users\you\pin_reaper\pinscrape_library
  stop:    Ctrl+C
```

Open that link (the browser opens automatically unless `--no-browser`). The `?token=` is a random per-launch access token that protects the local server; after the first load it is stored in an HttpOnly cookie, so you can reload `http://127.0.0.1:8765/` freely as long as that terminal session lives.

Options:

| Flag | Default | Description |
| --- | --- | --- |
| `--port N` | `8765` | Port on `127.0.0.1`. If busy, the next free port is picked automatically. |
| `--library DIR` | `./pinscrape_library` | Where downloaded images go. |
| `--no-browser` | off | Don't auto-open the browser. |
| `--delay SEC` | `0.6` | Minimum delay between Pinterest API calls (throttle). |

### Walkthrough

1. **Search** — type a keyword in the top bar (or the hero box, or hit `/`) and press Enter. Results fill the wall; scrolling loads more automatically. A "Load more" button sits at the end as a fallback.
2. **Open a pin** — click a card. The detail sheet opens with the image, info panel, and related pins underneath.
3. **Explore** — click a topic tag to search it; click **View profile** to open the creator; click **Open board** to browse the board; click any related pin to jump to it (the **← Previous pin** button brings you back). Arrow keys `←` / `→` step through the result list, `Esc` closes.
4. **Download** — pick a size in the top bar (or the chips under the image), then hit **Download**. The image lands in your library; a ✓ appears on the card. **Open original ↗** opens the image in a new tab; **Copy image URL** copies the direct link.
5. **Saved** — the **Saved** button in the top bar shows your library. Click a thumbnail for a lightbox, **Pin** to reopen its detail, **Delete** to remove the file.

---

## CLI

```bash
# Search and download 100 originals into ./out
pinscrape search "dark fantasy art" -n 100 -o out

# Just look: print metadata as JSON, download nothing
pinscrape search "cyberpunk city" -n 10 --json

# One pin by URL (slugged URLs work too) or numeric id
pinscrape pin https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/ -o out
pinscrape pin 18225573485391300 -o out --size 474x

# Pins related to a pin
pinscrape related 18225573485391300 -n 20 -o out

# A whole board (URL or numeric board id); -n 0 means "everything"
pinscrape board https://www.pinterest.com/pinterestpredicts/swan-affair-is-your-new-favorite-aesthetic/ -n 50 -o out

# A user profile, with boards
pinscrape user pinterest --boards

# Any image URL; pinimg sizes can be rewritten on the fly
pinscrape image https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg -o out --size orig

# The local web UI
pinscrape web
```

Common options for the download commands: `-o/--out`, `--size orig|736x|564x|474x|236x`, `--workers`, `--overwrite`, `--json` (print instead of download), `--delay`. Run `pinscrape <command> --help` for the full list.

`python -m pinscrape ...` works identically if you don't want to install the entry point.

---

## Python library

```python
from pinscrape import PinterestClient

client = PinterestClient()                      # bootstraps a session automatically

# 1. Search (lazy generator; limit=None keeps paging)
for pin in client.search("dark fantasy art", limit=20):
    print(pin.id, "|", pin.title[:50], "|", pin.image_url("orig"))
    print("   tags:", pin.tags[:3], "by @" + pin.pinner_username, "on", pin.board_name)

# 2. Pin details (numeric id or any /pin/... URL)
pin = client.get_pin("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/")
print(pin.title, pin.width, "x", pin.height, pin.dominant_color)
print(pin.tags, pin.tagged_topics)
print(pin.pinner_info())
print(pin.to_detail_dict())                     # everything the web UI shows

# 3. Related pins
for rel in client.related(pin.id, limit=10):
    print(rel.image_url("474x"))

# 4. Users and boards
user = client.user("pinterest")
print(user.full_name, user.follower_count, user.board_count)
for board in client.user_boards("pinterest", limit=5):
    print(board.name, board.pin_count, board.url)
for bp in client.board_pins("/pinterestpredicts/swan-affair-is-your-new-favorite-aesthetic/", limit=5):
    print(bp.image_url("736x"))

# 5. Downloads
result = client.download_pin(pin.id, "out", size="736x")       # one pin
print(result.ok, result.path)

results = client.search_and_download("cyberpunk city", "out", limit=50, workers=5, size="orig")
results = client.board_download(board.url, "out", limit=30)
print(sum(r.ok for r in results), "saved;", sum(not r.ok for r in results), "failed")

# 6. Image helpers
from pinscrape import download_image, fetch_image, rewrite_image_size

url = rewrite_image_size(pin.image_url("orig"), "236x")        # https://i.pinimg.com/236x/...jpg
data = fetch_image(url)                                         # bytes
path = download_image(url, "out")                               # Path

client.close()                                                  # or use `with PinterestClient() as client:`
```

`search_and_download` / `download_pins` accept the lazy generator from `search()` / `board_pins()`, so a large download streams page by page without collecting everything in memory. Each saved pin is appended to `<out>/metadata.jsonl` with its metadata and `local_path`.

**Pagination, cursor by cursor** (what the web UI uses):

```python
pins, cursor = client.search_page("cyberpunk city", page_size=25)
more, cursor = client.search_page("cyberpunk city", cursor=cursor, page_size=25)
pins, cursor = client.related_page(pin.id, page_size=24)
boards, cursor = client.user_boards_page("pinterest", page_size=12)
pins, cursor = client.board_pins_page(board.id, board.url, page_size=25)
terms = client.suggest("cyber")                 # ["cybersigilism", "cyberpunk", ...]
```

**Customize the client**

```python
client = PinterestClient(min_delay=1.5, timeout=30, max_retries=4)
```

`min_delay` is the minimum spacing between API calls, `max_retries` applies to connection errors, HTTP 429 and 5xx responses.

**Errors**

```python
from pinscrape import (
    PinterestError, NotFoundError, RateLimitError, TransportError,
    ResourceError, BootstrapError, ImageDownloadError,
)

try:
    pin = client.get_pin("1")
except NotFoundError as exc:
    print("gone:", exc)
```

### Model reference

**`Pin`** (`pin.raw` holds the original Pinterest JSON)

| Property / method | What it is |
| --- | --- |
| `id`, `type`, `page_url` | Identifier, `"pin"`, and the `pinterest.com/pin/<id>/` URL |
| `title`, `description`, `alt_text`, `seo_title`, `seo_description` | Text fields (title falls back to grid title → description → alt text) |
| `tags`, `tagged_topics`, `hashtags` | Mixed: a plain list of tags, `[{name, url}]` topics, and hashtags |
| `image_url(size="orig")`, `image_urls`, `width`, `height` | Image variants (`orig`, `736x`, `564x`, `474x`, `236x`, …) |
| `image_signature`, `dominant_color` | Pinterest metadata |
| `pinner`, `pinner_username`, `pinner_name`, `pinner_info()` | Creator info (dict / strings / profile card) |
| `board`, `board_id`, `board_name`, `board_url` | Board info |
| `link`, `domain`, `source`, `via` | Original source and "saved via" attribution |
| `created_at` | Upload time (RFC 2822 string from Pinterest) |
| `repin_count`, `reaction_counts`, `share_count`, `comment_count` | Stats |
| `is_video`, `video_url`, `is_promoted` | Video and ad flags |
| `to_dict(size)`, `to_summary_dict(size)`, `to_detail_dict()` | JSON-ready payloads |

**`Board`**: `id`, `name`, `url`, `page_url`, `description`, `pin_count`, `follower_count`, `cover_url`, `owner`, `owner_username`, `to_dict()`.

**`User`**: `username`, `id`, `full_name`, `about`, `follower_count`, `following_count`, `pin_count`, `board_count`, `image_url`, `website`, `page_url`, `to_dict()`.

**`DownloadResult`**: `pin`, `path`, `ok`, `skipped`, `error`.

---

## Local HTTP API

The web UI is a thin client over a JSON API on `127.0.0.1`. All endpoints require the `X-Pin-Token` header (or, for `GET`, the session cookie). `POST`/`DELETE` additionally require `X-Requested-With: pinscrape`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Status, version, library path |
| `GET` | `/api/search?q=&limit=&cursor=` | Search page → `{pins, cursor}` |
| `GET` | `/api/pin/<id-or-url>` | Full pin detail |
| `GET` | `/api/related/<id-or-url>?limit=&cursor=&q=&exclude=` | Related pins (`mode: related` or `mode: similar` fallback) |
| `GET` | `/api/suggest?q=` | Keyword autocomplete |
| `GET` | `/api/user/<username-or-url>?limit=&cursor=` | Profile + first page of boards |
| `GET` | `/api/board?ref=<url-or-id>&limit=&cursor=` | Board info + first page of pins |
| `POST` | `/api/download` | `{pin_id, size, pin?}` → saves one image to the library |
| `POST` | `/api/download_batch` | `{items: [{pin_id, pin?}], size}` → up to 20 items |
| `GET` | `/api/library` | Saved items |
| `GET` | `/api/library/file/<name>` | Serve a saved image |
| `DELETE` | `/api/library/file/<name>` | Delete a saved image |

Errors are always JSON: `{"ok": false, "error": "message", "code": "not_found"}` with a matching HTTP status (400 invalid input, 403 auth/CSRF, 404 not found, 413 body too large, 429 Pinterest throttling, 502 Pinterest unreachable).

---

## Security

The server exposes local files and a network fetcher, so it is locked down deliberately:

- **Loopback only.** `run_server` refuses any host other than `127.0.0.1`; the app rejects requests whose `Host` header is not `127.0.0.1` / `localhost` (DNS-rebinding protection).
- **Per-launch access token** (24 random bytes). Required on every API call; the page is served only with it, and the token is kept in an `HttpOnly; SameSite=Strict` cookie afterwards.
- **CSRF protection** on every state-changing request: custom `X-Requested-With: pinscrape` header plus `Sec-Fetch-Site` / `Origin` checks.
- **Strict CSP** (`default-src 'self'`, images only from `i.pinimg.com` / `s.pinimg.com`, no inline script, `frame-ancestors 'none'`), plus `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, `Cache-Control: no-store`.
- **SSRF protection.** Downloads are restricted to `https://i.pinimg.com/...` — the URL that is fetched is always derived server-side from a resolved pin, never trusted from the browser. Other hosts, other schemes and look-alike domains (`i.pinimg.com.evil.com`) are rejected.
- **No XSS.** Pinterest text never touches `innerHTML`; the UI builds DOM nodes with `textContent` and `createElement`. Link `href`s are limited to `http(s)://`.
- **Path traversal protection** on the library: only plain file names inside the library folder are served or deleted, and the resolved path is verified to be inside the library.
- **Input validation**: pin ids, usernames, board URLs, cursors, sizes and limits are all pattern-checked or clamped (query ≤ 200 chars, limit ≤ 50, batch ≤ 20, JSON body ≤ 64 KB).
- **No telemetry, no remote code, no external scripts or fonts.** The UI is three local files.

If you want to inspect it yourself: `pinscrape/server.py` is ~600 lines and every rule above is a short, commented block.

---

## How it works

Pinterest's website is a React app that talks to its own JSON endpoints under `https://www.pinterest.com/resource/<Resource>/get/`:

| Resource | Used for | Key options |
| --- | --- | --- |
| `BaseSearchResource` | Keyword search | `query`, `scope`, `bookmarks`, `page_size` |
| `PinResource` | Single pin detail | `id`, `field_set_key: detailed` |
| `RelatedPinFeedResource` | Related pins | `pin`, `bookmarks`, `page_size` |
| `UserResource` | Profile | `username`, `field_set_key: profile` |
| `BoardsFeedResource` | A user's boards | `username`, `sort`, `bookmarks` |
| `BoardFeedResource` | Pins on a board | `board_id`, `bookmarks` |
| `AdvancedTypeaheadResource` | Search suggestions | `term`, `pin_scope` |

Each call is a `GET` with two query parameters:

```
?source_url=<page path, URL-encoded>&data=<JSON {"options": {...}, "context": {}}, URL-encoded>
```

and a handful of headers the web app sends (`X-APP-VERSION`, `X-Pinterest-AppState: active`, `X-Pinterest-PWS-Handler`, `X-Pinterest-Source-Url`, `X-Requested-With`, `Referer`, `Origin`).

`PinterestClient` bootstraps by loading `https://www.pinterest.com/` once, which sets the anonymous-cookie jar and exposes the current `app_version` in the page. If Pinterest answers `403 Invalid Resource Request` or a non-JSON body, the client drops the session, bootstraps a fresh one and retries once.

Images live on `https://i.pinimg.com/<variant>/<xx>/<yy>/<zz>/<hash>.<ext>` where `<variant>` is `originals`, `736x`, `564x`, `474x`, `236x`, … The variant in an existing URL can be swapped freely (`rewrite_image_size`).

**About pin IDs.** Pinterest currently returns an opaque ID (`e1_AfqPSh...`) in search, board and related feeds, while the detail endpoint only accepts the classic numeric ID (`/pin/<number>/`). The library handles both transparently:

- `get_pin()` accepts numeric ids and full `/pin/...--<number>/` URLs; opaque ids raise a clear `NotFoundError` explaining what to use instead.
- Search/board cards still show everything Pinterest includes in the feed (title, tags, creator, board, stats, sizes), and downloads work from the feed data.
- Related pins work by ID for numeric pins; for opaque ids the web UI asks the server for a similarity search built from the pin's title and tags (shown as "Similar pins (by title + tags)").

---

## Limitations & notes

- **Opaque `e1_` pin IDs** can't be opened through `PinResource` (see above). If you have a pin's URL with the numeric ID, everything works; from a search result you get the feed data plus similar pins.
- Pinterest changes its internals. If a resource starts failing, `pinscrape` surfaces a clear `ResourceError` instead of crashing; the bootstrap step is usually the first thing to update.
- The related feed and search are personalized/anonymous-session based, so two runs can return slightly different ordering.
- Large board downloads move through many API pages — keep `min_delay` sensible (default 0.6–0.8s) and expect a few minutes for hundreds of pins.
- Respect Pinterest's Terms of Service and copyright when downloading images. This tool is for personal use.

---

## Testing

```bash
python -m unittest discover -s tests -v
```

- `tests/test_pinscrape.py` — model parsing, id/URL parsing, size rewriting, filename building, and live end-to-end tests (skipped automatically when Pinterest isn't reachable).
- `tests/test_server.py` — the web API and security guards, fully offline using a fake Pinterest client and a patched downloader: auth, CSRF, host check, CSP headers, path traversal, SSRF host allow-list, input validation, pagination, downloads, library lifecycle.

The suite runs in a couple of seconds offline.

---

## Project layout

```
pinscrape/
├── pinscrape/
│   ├── __init__.py      public exports
│   ├── client.py        PinterestClient (resource endpoints, pagination, downloads)
│   ├── models.py        Pin / Board / User
│   ├── download.py      image download, resizing, batch downloads, filenames
│   ├── exceptions.py    error hierarchy
│   ├── server.py        Flask app, library store, security rules
│   ├── cli.py           `pinscrape` command
│   └── web/             index.html · app.css · app.js · favicon.svg (no build step)
├── tests/               offline + live tests
├── docs/screenshots/    UI screenshots
├── .github/workflows/   publish.yml (tests → build → PyPI trusted publishing)
├── PUBLISHING.md        how to release to PyPI
├── requirements.txt
├── pyproject.toml
└── LICENSE
```

---

## License

MIT — see [LICENSE](LICENSE). Not affiliated with Pinterest.
