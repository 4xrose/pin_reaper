/** Pinterest web client built on the site's internal `/resource/` endpoints. */

import {
  BootstrapError, NotFoundError, PinterestError, RateLimitError, ResourceError, TransportError,
} from "./errors.js";
import { Board, Pin, User } from "./models.js";
import {
  downloadImage as _downloadImage, downloadPins as _downloadPins, fetchImage as _fetchImage, DEFAULT_USER_AGENT,
} from "./download.js";

export const BASE_URL = "https://www.pinterest.com";
const APP_VERSION_RE = /"app_version"\s*:\s*"([^"]+)"/;
const PIN_PATH_RE = /\/pin\/(?:[^/?#]*--)?([^/?#]+)/;
const PIN_ID_RE = /^[A-Za-z0-9_-]+$/;

const HTML_HEADERS = {
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------
export function parsePinId(value) {
  if (value === null || value === undefined) throw new Error("pin id or URL is required");
  const s = String(value).trim();
  if (!s) throw new Error("pin id or URL is required");
  if (/^\d+$/.test(s)) return s;
  const m = PIN_PATH_RE.exec(s);
  if (m) return m[1];
  if (s.includes("/") && s.includes("pinterest.")) {
    try {
      const tail = new URL(s).pathname.split("/").filter(Boolean);
      if (tail.length) return tail[tail.length - 1];
    } catch { /* fall through */ }
  }
  if (PIN_ID_RE.test(s)) return s;
  throw new Error(`cannot parse a pin id from ${JSON.stringify(value)}`);
}

export function parseUsername(value) {
  if (value === null || value === undefined) throw new Error("username or URL is required");
  const s = String(value).trim();
  if (!s) throw new Error("username or URL is required");
  if (s.includes("://") || s.startsWith("/") || s.includes("/")) {
    let p = s;
    if (s.includes("://")) { try { p = new URL(s).pathname; } catch { /* ignore */ } }
    const parts = p.split("/").filter(Boolean);
    if (!parts.length) throw new Error(`cannot parse a username from ${JSON.stringify(value)}`);
    return parts[0].replace(/^@+/, "");
  }
  return s.replace(/^@+/, "");
}

export function parseBoardRef(value) {
  if (value === null || value === undefined) throw new Error("board URL or id is required");
  const s = String(value).trim();
  if (!s) throw new Error("board URL or id is required");
  if (/^\d+$/.test(s)) return { kind: "id", value: s };
  let p = s;
  if (s.includes("://")) { try { p = new URL(s).pathname; } catch { /* ignore */ } }
  const parts = p.split("/").filter(Boolean);
  if (parts.length >= 2) return { kind: "url", value: `/${parts[0]}/${parts[1]}/` };
  if (parts.length === 1 && /^\d+$/.test(parts[0])) return { kind: "id", value: parts[0] };
  throw new Error(`cannot parse a board reference from ${JSON.stringify(value)}`);
}

function parseSetCookies(resp) {
  if (typeof resp.headers.getSetCookie === "function") return resp.headers.getSetCookie();
  const single = resp.headers.get("set-cookie");
  return single ? [single] : [];
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
export class PinterestClient {
  constructor({ timeout = 30000, maxRetries = 4, minDelay = 800, userAgent = DEFAULT_USER_AGENT, baseUrl = BASE_URL } = {}) {
    this.timeout = Number(timeout) || 30000;
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.minDelay = Math.max(0, Number(minDelay) || 0);
    this.userAgent = userAgent || DEFAULT_USER_AGENT;
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");

    this._cookies = new Map();
    this._appVersion = null;
    this._bootPromise = null;
    this._lastApiCall = 0;
    this._lock = Promise.resolve();
  }

  // -- session plumbing --------------------------------------------------
  _cookieHeader() {
    return Array.from(this._cookies.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  _storeCookies(resp) {
    for (const line of parseSetCookies(resp)) {
      const first = line.split(";")[0];
      const eq = first.indexOf("=");
      if (eq > 0) {
        const name = first.slice(0, eq).trim();
        const val = first.slice(eq + 1).trim();
        if (val === "" || /max-age=0/i.test(line)) this._cookies.delete(name);
        else this._cookies.set(name, val);
      }
    }
  }

  async _rawGet(url, headers = {}, retries = null, redirect = "follow") {
    const attempts = retries === null ? this.maxRetries : retries;
    let lastErr = null;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      let resp;
      try {
        const h = { "User-Agent": this.userAgent, "Accept-Language": "en-US,en;q=0.9", ...headers };
        const cookie = this._cookieHeader();
        if (cookie && !h.Cookie) h.Cookie = cookie;
        resp = await fetch(url, { headers: h, redirect, signal: AbortSignal.timeout(this.timeout) });
      } catch (err) {
        lastErr = err;
        if (attempt < attempts) { await this._backoff(attempt); continue; }
        throw new TransportError(`network error after ${attempts + 1} attempt(s): ${err && err.message}`, { url, cause: err });
      }
      this._storeCookies(resp);
      if (resp.status === 429 || (resp.status >= 500 && resp.status < 600)) {
        if (attempt < attempts) {
          const ra = resp.headers.get("retry-after");
          if (ra && /^\d+$/.test(ra.trim())) await sleep(Math.min(Number(ra.trim()), 30) * 1000);
          else await this._backoff(attempt);
          continue;
        }
        if (resp.status === 429) throw new RateLimitError("Pinterest rate-limited the request (HTTP 429); slow down or raise minDelay", { status: 429, resource: url });
        throw new ResourceError(`Pinterest returned HTTP ${resp.status}`, { status: resp.status, resource: url });
      }
      return resp;
    }
    throw new TransportError(`request failed: ${lastErr && lastErr.message}`, { url, cause: lastErr });
  }

  async _backoff(attempt) {
    const delay = Math.min(0.7 * 2 ** attempt, 20) + Math.random() * 0.4;
    await sleep(delay * 1000);
  }

  async _bootstrap() {
    let resp;
    try {
      resp = await this._rawGet(this.baseUrl + "/", HTML_HEADERS, this.maxRetries, "follow");
    } catch (err) {
      if (err instanceof PinterestError) throw new BootstrapError(`could not reach Pinterest: ${err.message}`);
      throw new BootstrapError(`could not reach Pinterest: ${err && err.message}`);
    }
    if (resp.status !== 200) throw new BootstrapError(`Pinterest home page returned HTTP ${resp.status}`);
    const text = await resp.text();
    const m = APP_VERSION_RE.exec(text);
    if (!m) throw new BootstrapError("could not find Pinterest's app version in the home page; the site layout may have changed");
    this._appVersion = m[1];
    return this._appVersion;
  }

  async ensureSession() {
    if (this._appVersion) return this._appVersion;
    if (!this._bootPromise) {
      this._bootPromise = this._bootstrap().finally(() => { this._bootPromise = null; });
    }
    return this._bootPromise;
  }

  async _refreshSession() {
    this._cookies.clear();
    this._appVersion = null;
    return this.ensureSession();
  }

  _withLock(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.catch(() => {});
    return run;
  }

  async _throttle() {
    if (this.minDelay <= 0) return;
    const now = Date.now();
    const wait = this._lastApiCall + this.minDelay - now;
    if (wait > 0) await sleep(wait);
    this._lastApiCall = Date.now();
  }

  _resource(resource, options, { sourceUrl, handler = "www/[username].js", context = {} } = {}) {
    return this._withLock(() => this._resourceLocked(resource, options, { sourceUrl, handler, context }));
  }

  async _resourceLocked(resource, options, { sourceUrl, handler, context }) {
    const payload = JSON.stringify({ options, context });
    const encodedData = encodeURIComponent(payload);
    const encodedSource = encodeURIComponent(sourceUrl);

    for (let refreshAttempt = 0; refreshAttempt < 2; refreshAttempt++) {
      const appVersion = await this.ensureSession();
      await this._throttle();
      const url = `${this.baseUrl}/resource/${resource}/get/?source_url=${encodedSource}&data=${encodedData}`;
      const headers = {
        "X-Requested-With": "XMLHttpRequest",
        "X-APP-VERSION": appVersion,
        "X-Pinterest-AppState": "active",
        "X-Pinterest-PWS-Handler": handler,
        "X-Pinterest-Source-Url": sourceUrl,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Origin": this.baseUrl,
        "Referer": this.baseUrl + sourceUrl,
        "User-Agent": this.userAgent,
      };
      const resp = await this._rawGet(url, headers);
      const contentType = (resp.headers.get("content-type") || "").toLowerCase();
      const text = await resp.text();

      if (resp.status === 401 || resp.status === 403 || !contentType.includes("json")) {
        if ((resp.status === 401 || resp.status === 403 || (resp.status === 200 && !contentType.includes("json"))) && refreshAttempt === 0) {
          await this._refreshSession();
          continue;
        }
        const body = text.slice(0, 160).replace(/\n/g, " ").trim();
        throw new ResourceError(`Pinterest rejected ${resource} (HTTP ${resp.status}): ${body || "non-JSON response"}`, { status: resp.status, resource });
      }

      let data;
      try { data = JSON.parse(text); } catch {
        if (refreshAttempt === 0) { await this._refreshSession(); continue; }
        throw new ResourceError(`invalid JSON from ${resource}: ${JSON.stringify(text.slice(0, 120))}`, { status: resp.status, resource });
      }

      const rr = data && typeof data === "object" ? data.resource_response : null;
      if (!rr || typeof rr !== "object") throw new ResourceError(`unexpected response shape from ${resource}`, { status: resp.status, resource, payload: data });

      if (rr.error && typeof rr.error === "object") {
        const status = rr.error.http_status || resp.status;
        const code = rr.error.code;
        const message = rr.error.message || `Pinterest error ${code}`;
        if (status === 404 || code === 6432) throw new NotFoundError(message, { status, code, resource, payload: rr.error });
        if (status === 429) throw new RateLimitError(message, { status, code, resource, payload: rr.error });
        throw new ResourceError(message, { status, code, resource, payload: rr.error });
      }

      const statusText = rr.status;
      const code = rr.code;
      if ((statusText !== null && statusText !== undefined && statusText !== "success") || (code !== null && code !== undefined && code !== 0)) {
        const message = rr.message || `Pinterest error ${code}`;
        if (code === 6432) throw new NotFoundError(message, { status: resp.status, code, resource, payload: rr });
        throw new ResourceError(message, { status: resp.status, code, resource, payload: rr });
      }
      return rr;
    }
    throw new ResourceError(`Pinterest rejected ${resource} after refreshing the session`, { resource });
  }

  static _pinsFromResults(results) {
    const pins = [];
    if (!Array.isArray(results)) return pins;
    for (const item of results) {
      if (!item || typeof item !== "object") continue;
      if (item.type !== null && item.type !== undefined && item.type !== "pin") continue;
      if (!item.images || typeof item.images !== "object" || !Object.keys(item.images).length) continue;
      const pin = Pin.fromApi(item);
      if (pin.id) pins.push(pin);
    }
    return pins;
  }

  // -- paged API (cursor by cursor) ---------------------------------------
  async searchPage(query, { cursor = null, pageSize = 25, scope = "pins" } = {}) {
    if (!query || !String(query).trim()) throw new Error("search query is required");
    const q = String(query).trim();
    const n = Math.max(1, Math.min(100, Number(pageSize) || 25));
    const options = {
      article: "", appliedProductFilters: "---", price_max: null, price_min: null, query: q, scope,
      auto_correction_disabled: "", top_pin_id: "", filters: "", page_size: n, bookmarks: cursor ? [cursor] : [],
    };
    const rr = await this._resource("BaseSearchResource", options, { sourceUrl: `/search/${scope}/?q=${encodeURIComponent(q)}`, handler: "www/search/[scope].js" });
    const data = rr.data;
    const results = data && typeof data === "object" && !Array.isArray(data) ? data.results : data;
    let next = rr.bookmark || null;
    if (next === cursor) next = null;
    return { pins: PinterestClient._pinsFromResults(results), cursor: next };
  }

  async relatedPage(pinRef, { cursor = null, pageSize = 25 } = {}) {
    const pid = parsePinId(pinRef);
    const options = { pin: pid, page_size: Math.max(1, Math.min(100, Number(pageSize) || 25)), bookmarks: cursor ? [cursor] : [] };
    const rr = await this._resource("RelatedPinFeedResource", options, { sourceUrl: `/pin/${pid}/` });
    const data = rr.data;
    const results = data && typeof data === "object" && !Array.isArray(data) ? data.results : data;
    let next = rr.bookmark || null;
    if (next === cursor) next = null;
    return { pins: PinterestClient._pinsFromResults(results), cursor: next };
  }

  async userBoardsPage(usernameRef, { cursor = null, pageSize = 25 } = {}) {
    const username = parseUsername(usernameRef);
    const options = {
      field_set_key: "profile_grid_item", filter_stories: false, sort: "last_pinned_to", username,
      page_size: Math.max(1, Math.min(100, Number(pageSize) || 25)), bookmarks: cursor ? [cursor] : [],
    };
    const rr = await this._resource("BoardsFeedResource", options, { sourceUrl: `/${username}/boards/`, handler: "www/[username]/[tab].js" });
    const data = rr.data;
    const results = data && typeof data === "object" && !Array.isArray(data) ? data.results : data;
    const boards = [];
    if (Array.isArray(results)) {
      for (const item of results) {
        if (!item || typeof item !== "object") continue;
        if (item.type !== null && item.type !== undefined && item.type !== "board") continue;
        if (!item.name || !(item.url || item.id)) continue;
        const board = Board.fromApi(item);
        if (board.id || board.url) boards.push(board);
      }
    }
    let next = rr.bookmark || null;
    if (next === cursor) next = null;
    return { boards, cursor: next };
  }

  async boardPinsPage(boardId, boardUrl = null, { cursor = null, pageSize = 25 } = {}) {
    const bid = String(boardId ?? "").trim();
    if (!/^\d+$/.test(bid)) throw new Error("boardId must be numeric");
    let sourceUrl = "/";
    let handler = "www/[username].js";
    if (boardUrl) {
      sourceUrl = boardUrl.startsWith("/") ? boardUrl : "/" + boardUrl.replace(/^\/+/, "");
      if (!sourceUrl.endsWith("/")) sourceUrl += "/";
      handler = "www/board/[board_id].js";
    }
    const options = { board_id: bid, page_size: Math.max(1, Math.min(100, Number(pageSize) || 25)), bookmarks: cursor ? [cursor] : [] };
    const rr = await this._resource("BoardFeedResource", options, { sourceUrl, handler });
    const data = rr.data;
    const results = data && typeof data === "object" && !Array.isArray(data) ? data.results : data;
    let next = rr.bookmark || null;
    if (next === cursor) next = null;
    return { pins: PinterestClient._pinsFromResults(results), cursor: next };
  }

  async suggest(term, count = 6) {
    const t = String(term ?? "").trim();
    if (!t) return [];
    let rr;
    try {
      rr = await this._resource("AdvancedTypeaheadResource", { pin_scope: "pins", autocomplete_request_surface: 0, term: t.slice(0, 100), count: Math.max(1, Math.min(10, Number(count) || 6)) }, { sourceUrl: "/" });
    } catch (err) {
      if (err instanceof PinterestError) return [];
      throw err;
    }
    const data = rr.data;
    const items = data && typeof data === "object" && !Array.isArray(data) ? data.items : data;
    const out = [];
    const seen = new Set();
    if (Array.isArray(items)) {
      for (const item of items) {
        let text = "";
        if (typeof item === "string") text = item;
        else if (item && typeof item === "object") {
          for (const key of ["query", "term", "name", "text"]) if (typeof item[key] === "string") { text = item[key]; break; }
        } else continue;
        text = text.trim();
        if (text && !seen.has(text.toLowerCase())) { seen.add(text.toLowerCase()); out.push(text); }
      }
    }
    return out.slice(0, Math.max(1, Number(count) || 6));
  }

  // -- generators -----------------------------------------------------------
  async *search(query, { limit = 50, pageSize = 25, scope = "pins" } = {}) {
    if (!query || !String(query).trim()) throw new Error("search query is required");
    let cursor = null;
    let yielded = 0;
    let previous = null;
    let emptyPages = 0;
    while (true) {
      const { pins, cursor: next } = await this.searchPage(query, { cursor, pageSize, scope });
      if (!pins.length) break;
      let newOnPage = 0;
      for (const pin of pins) {
        yield pin;
        yielded += 1;
        if (limit !== null && limit !== undefined && yielded >= limit) return;
      }
      newOnPage = pins.length;
      if (!next || next === previous) break;
      emptyPages = newOnPage === 0 ? emptyPages + 1 : 0;
      if (emptyPages >= 3) break;
      previous = next;
      cursor = next;
    }
  }

  async *related(pinRef, { limit = 25, pageSize = 25 } = {}) {
    let cursor = null;
    let yielded = 0;
    let previous = null;
    while (true) {
      const { pins, cursor: next } = await this.relatedPage(pinRef, { cursor, pageSize });
      if (!pins.length) break;
      for (const pin of pins) {
        yield pin;
        yielded += 1;
        if (limit !== null && limit !== undefined && yielded >= limit) return;
      }
      if (!next || next === previous) break;
      previous = next;
      cursor = next;
    }
  }

  async *userBoards(usernameRef, { limit = 25, pageSize = 25 } = {}) {
    let cursor = null;
    let yielded = 0;
    let previous = null;
    while (true) {
      const { boards, cursor: next } = await this.userBoardsPage(usernameRef, { cursor, pageSize });
      if (!boards.length) break;
      for (const board of boards) {
        yield board;
        yielded += 1;
        if (limit !== null && limit !== undefined && yielded >= limit) return;
      }
      if (!next || next === previous) break;
      previous = next;
      cursor = next;
    }
  }

  async *boardPins(boardRef, { limit = 50, pageSize = 25 } = {}) {
    const { kind, value } = parseBoardRef(boardRef);
    let boardId;
    let boardUrl = null;
    if (kind === "id") boardId = value;
    else {
      const board = await this.getBoard(value);
      boardId = board.id;
      boardUrl = board.url.startsWith("/") ? board.url : "/" + board.url.replace(/^\/+/, "");
    }
    let cursor = null;
    let yielded = 0;
    let previous = null;
    while (true) {
      const { pins, cursor: next } = await this.boardPinsPage(boardId, boardUrl, { cursor, pageSize });
      if (!pins.length) break;
      for (const pin of pins) {
        yield pin;
        yielded += 1;
        if (limit !== null && limit !== undefined && yielded >= limit) return;
      }
      if (!next || next === previous) break;
      previous = next;
      cursor = next;
    }
  }

  // -- single objects -------------------------------------------------------
  async getPin(pinRef) {
    const pid = parsePinId(pinRef);
    try {
      const rr = await this._resource("PinResource", { id: pid, field_set_key: "detailed" }, { sourceUrl: `/pin/${pid}/` });
      const data = rr.data;
      if (!data || typeof data !== "object") throw new ResourceError("pin response contained no data", { resource: "PinResource", payload: rr });
      return Pin.fromApi(data);
    } catch (err) {
      if (err instanceof NotFoundError && /^e1[_-]/.test(pid)) {
        throw new NotFoundError(
          "Pinterest's new opaque 'e1_...' pin ids cannot be opened directly. Pass the pin's numeric id or full /pin/...--<number>/ URL instead.",
          { status: err.status, code: err.code, resource: "PinResource", payload: err.payload },
        );
      }
      throw err;
    }
  }

  async user(usernameRef) {
    const username = parseUsername(usernameRef);
    const rr = await this._resource("UserResource", { username, field_set_key: "profile" }, { sourceUrl: `/${username}/` });
    const data = rr.data;
    if (!data || typeof data !== "object") throw new NotFoundError(`user ${JSON.stringify(username)} not found`, { resource: "UserResource", payload: rr });
    return User.fromApi(data, username);
  }

  async getBoard(boardRef) {
    const { kind, value } = parseBoardRef(boardRef);
    if (kind === "id") return new Board(value, { id: value });
    const [username, slug] = value.split("/").filter(Boolean).slice(0, 2);
    const wanted = `/${username}/${slug}`.toLowerCase();
    for await (const board of this.userBoards(username, { limit: null })) {
      const url = board.url.replace(/\/+$/, "").toLowerCase();
      if (url === wanted || url.endsWith("/" + slug.toLowerCase())) return board;
    }
    throw new NotFoundError(`board ${JSON.stringify(value)} was not found in ${JSON.stringify(username)}'s boards`, { resource: "BoardsFeedResource" });
  }

  // -- images ---------------------------------------------------------------
  static fetchImage(url, opts = {}) { return _fetchImage(url, opts); }
  fetchImage(url, opts = {}) { return _fetchImage(url, opts); }
  downloadImage(url, dest = null, opts = {}) { return _downloadImage(url, dest, { headers: { Referer: "https://www.pinterest.com/" }, ...opts }); }

  async downloadPin(pinOrRef, outDir, { size = "orig", overwrite = false, metadata = true } = {}) {
    const pin = pinOrRef instanceof Pin ? pinOrRef : await this.getPin(String(pinOrRef));
    const results = await _downloadPins([pin], outDir, { size, workers: 1, overwrite, metadata, totalHint: 1 });
    return results[0] || { ok: false, pin, path: null, skipped: false, error: "no download attempted" };
  }

  searchAndDownload(query, outDir, { limit = 50, size = "orig", workers = 4, overwrite = false, metadata = true, pageSize = 25, onProgress = null } = {}) {
    const pins = this.search(query, { limit, pageSize });
    return _downloadPins(pins, outDir, { size, workers, overwrite, metadata, onProgress, totalHint: limit });
  }

  boardDownload(boardRef, outDir, { limit = 100, size = "orig", workers = 4, overwrite = false, metadata = true, pageSize = 25, onProgress = null } = {}) {
    const pins = this.boardPins(boardRef, { limit, pageSize });
    return _downloadPins(pins, outDir, { size, workers, overwrite, metadata, onProgress, totalHint: limit });
  }
}
