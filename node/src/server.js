/**
 * pinreap web UI — a small HTTP server using only node:http.
 *
 * Binds to 127.0.0.1 only. Every request needs the random per-launch token
 * (header X-Pin-Token, or the HttpOnly cookie for GETs); state-changing
 * requests also need X-Requested-With: pinreap and a same-origin Origin.
 * JSON bodies are capped at 64 KB and every input is validated.
 */

import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { PinterestClient, parseBoardRef, parsePinId, parseUsername } from "./client.js";
import { downloadImage, pinFilename } from "./download.js";
import {
  BootstrapError, ImageDownloadError, NotFoundError, PinterestError, RateLimitError, ResourceError, TransportError,
} from "./errors.js";
import { Pin } from "./models.js";

export const VERSION = "0.1.0";

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
const TOKEN_HEADER = "x-pin-token";
const COOKIE_NAME = "pinreap_token";

export const PIN_ID_RE = /^[A-Za-z0-9_-]{4,140}$/;
export const USERNAME_RE = /^[A-Za-z0-9_.-]{1,60}$/;
export const BOARD_URL_RE = /^\/[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.%-]{1,140}\/?$/;
export const CURSOR_RE = /^[A-Za-z0-9_\-=+/%.~]{1,4096}$/;
export const SIZE_RE = /^(orig|original|originals|736x|600x315|564x|474x|236x|170x|136x136|75x75|60x60)$/;
const MAX_QUERY_LEN = 200;
const MAX_BATCH = 20;
const MAX_BODY = 64 * 1024;
const MAX_LIBRARY_ITEMS = 5000;
const STATIC_FILES = new Map([
  ["app.css", "text/css; charset=utf-8"],
  ["app.js", "text/javascript; charset=utf-8"],
  ["favicon.svg", "image/svg+xml"],
]);

export class ApiError extends Error {
  constructor(message, status = 400, code = "bad_request") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
export function safeName(filename) {
  return Boolean(
    filename && typeof filename === "string" && filename.length <= 180 &&
    !filename.includes("/") && !filename.includes("\\") && !filename.includes("..") &&
    !filename.includes("\0") && path.basename(filename) === filename,
  );
}

export class Library {
  constructor(directory) {
    this.dir = path.resolve(String(directory));
    this.indexPath = path.join(this.dir, "index.json");
    this.items = [];
    this._write = Promise.resolve();
  }

  async init() {
    await mkdir(this.dir, { recursive: true });
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const data = JSON.parse(raw);
      if (Array.isArray(data)) this.items = data.filter((i) => i && typeof i === "object");
    } catch { this.items = []; }
    return this;
  }

  async _save() {
    const tmp = this.indexPath + ".tmp";
    const data = JSON.stringify(this.items, null, 1);
    this._write = this._write.then(() => writeFile(tmp, data, "utf8")).then(() => rename(tmp, this.indexPath));
    return this._write;
  }

  list() { return [...this.items].reverse(); }

  async add(pin, filePath, size) {
    const st = await stat(filePath);
    const entry = {
      pin_id: pin.id, file: path.basename(filePath), title: pin.title.slice(0, 300),
      pinner: pin.pinnerUsername, pinner_name: pin.pinnerName, size, bytes: st.size,
      image_url: pin.imageUrl(size), page_url: pin.pageUrl,
      saved_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      width: pin.width, height: pin.height,
    };
    this.items = this.items.filter((i) => !(i.pin_id === pin.id && i.size === size));
    this.items.push(entry);
    if (this.items.length > MAX_LIBRARY_ITEMS) this.items = this.items.slice(-MAX_LIBRARY_ITEMS);
    await this._save();
    return entry;
  }

  filePath(filename) {
    if (!safeName(filename)) return null;
    const p = path.resolve(this.dir, filename);
    if (path.dirname(p) !== this.dir) return null;
    return p;
  }

  async remove(filename) {
    const p = this.filePath(filename);
    if (!p) return false;
    try { await stat(p); } catch { return false; }
    try { await unlink(p); } catch { return false; }
    this.items = this.items.filter((i) => i.file !== filename);
    await this._save();
    return true;
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------
function safeEqual(a, b) {
  const ha = createHash("sha256").update(String(a ?? "")).digest();
  const hb = createHash("sha256").update(String(b ?? "")).digest();
  return timingSafeEqual(ha, hb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, securityHeaders({ "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length }));
  res.end(body);
}

function securityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cache-Control": "no-store",
    ...extra,
  };
}

const CSP =
  "default-src 'self'; img-src 'self' https://i.pinimg.com https://s.pinimg.com data:; " +
  "style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new ApiError("request body too large", 413, "too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (err) => reject(err));
  });
}

async function readJson(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (!ct.includes("json")) throw new ApiError("JSON body required", 400, "invalid_body");
  const text = await readBody(req);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new ApiError("invalid JSON body", 400, "invalid_body"); }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
export function validatePinId(raw) {
  const v = String(raw ?? "").trim();
  if (!PIN_ID_RE.test(v)) throw new ApiError("invalid pin id", 400, "invalid_pin_id");
  return v;
}

export function validateQuery(raw) {
  if (typeof raw !== "string") throw new ApiError("q is required", 400, "invalid_query");
  const cleaned = Array.from(raw).filter((ch) => ch >= " " || ch === "\t").join("").trim();
  if (!cleaned) throw new ApiError("q is required", 400, "invalid_query");
  return cleaned.slice(0, MAX_QUERY_LEN).trim();
}

export function validateLimit(raw, def = 25, max = 50) {
  const n = raw === undefined || raw === null || raw === "" ? def : Number(raw);
  return Math.max(1, Math.min(Number.isFinite(n) ? Math.trunc(n) : def, max));
}

export function validateCursor(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const v = String(raw);
  if (!CURSOR_RE.test(v)) throw new ApiError("invalid cursor", 400, "invalid_cursor");
  return v;
}

export function validateUsername(raw) {
  let value;
  try { value = parseUsername(raw); } catch (err) { throw new ApiError(err.message, 400, "invalid_username"); }
  if (!USERNAME_RE.test(value)) throw new ApiError("invalid username", 400, "invalid_username");
  return value;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
export function createApp({ client = null, libraryDir = null, token = null, minDelay = 600 } = {}) {
  const ownedClient = client === null;
  const pinClient = client || new PinterestClient({ minDelay });
  const authToken = token || randomBytes(24).toString("base64url");
  let library = null;
  let downloadChain = Promise.resolve();

  const app = {
    token: authToken,
    client: pinClient,
    ownedClient,
    libraryDir: libraryDir ? path.resolve(String(libraryDir)) : path.resolve("pinreap_library"),
    async init() { library = await new Library(app.libraryDir).init(); app.library = library; return app; },
    getLibrary() { return library; },
    close() { if (ownedClient && typeof pinClient.close === "function") pinClient.close(); },
  };

  function errorResponse(res, err) {
    if (err instanceof ApiError) return sendJson(res, err.status, { ok: false, error: err.message, code: err.code });
    if (err instanceof NotFoundError) return sendJson(res, 404, { ok: false, error: err.message, code: "not_found" });
    if (err instanceof RateLimitError) return sendJson(res, 429, { ok: false, error: "Pinterest is rate limiting this session. Wait a moment and try again.", code: "rate_limited" });
    if (err instanceof TransportError || err instanceof BootstrapError) return sendJson(res, 502, { ok: false, error: "Could not reach Pinterest. Check the connection and try again.", code: "upstream_unreachable" });
    if (err instanceof ResourceError) return sendJson(res, 502, { ok: false, error: err.message, code: "upstream_error" });
    console.error("pinreap: unhandled error:", err && err.stack ? err.stack : err);
    return sendJson(res, 500, { ok: false, error: "internal error", code: "internal_error" });
  }

  async function savePin(pin, size, pinPayload = null) {
    if (!SIZE_RE.test(size)) throw new ApiError("invalid size", 400, "invalid_size");
    if (size === "original" || size === "originals") size = "orig";
    let url = pin.imageUrl(size);
    if (!url && pinPayload && typeof pinPayload === "object" && pinPayload.image_sizes && typeof pinPayload.image_sizes === "object") {
      const images = {};
      for (const [k, v] of Object.entries(pinPayload.image_sizes)) if (typeof v === "string") images[k] = { url: v };
      pin = new Pin(pin.id, { ...pin.raw, images });
      url = pin.imageUrl(size);
    }
    if (!url) throw new ApiError("this pin has no downloadable image", 404, "no_image");
    let parsed;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== "https:" || parsed.hostname !== "i.pinimg.com") {
      throw new ApiError("refusing to download from an untrusted host", 400, "untrusted_image_host");
    }
    const filename = pinFilename(pin, size);
    if (!safeName(filename)) throw new ApiError("could not build a safe filename", 500, "internal_error");
    const target = path.join(library.dir, filename);
    const run = downloadChain.then(async () => {
      const saved = await downloadImage(url, target, { overwrite: true, retries: 3 });
      const resolved = path.resolve(saved);
      if (path.dirname(resolved) !== library.dir) throw new ApiError("invalid library path", 500, "internal_error");
      return library.add(pin, resolved, size);
    });
    downloadChain = run.catch(() => {});
    try { return await run; } catch (err) { if (err instanceof ImageDownloadError) throw new ApiError(`download failed: ${err.message}`, 502, "download_failed"); throw err; }
  }

  async function route(req, res, url) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();

    if (!["127.0.0.1", "localhost", "::1"].includes(host)) return sendJson(res, 403, { ok: false, error: "forbidden host", code: "forbidden_host" });

    // static assets
    if (pathname.startsWith("/static/")) {
      const name = pathname.slice("/static/".length);
      if (!STATIC_FILES.has(name)) return sendJson(res, 404, { ok: false, error: "not found", code: "not_found" });
      try {
        const data = await readFile(path.join(WEB_DIR, name));
        res.writeHead(200, securityHeaders({ "Content-Type": STATIC_FILES.get(name), "Content-Length": data.length }));
        return res.end(data);
      } catch { return sendJson(res, 404, { ok: false, error: "not found", code: "not_found" }); }
    }

    if (library === null) await app.init();

    // index
    if (pathname === "/" && method === "GET") {
      const cookies = parseCookies(req.headers.cookie);
      const supplied = url.searchParams.get("token") || cookies[COOKIE_NAME] || "";
      if (!safeEqual(supplied, authToken)) {
        res.writeHead(403, securityHeaders({ "Content-Type": "text/html; charset=utf-8" }));
        return res.end("<!doctype html><meta charset='utf-8'><title>pinreap</title><body style='font-family:system-ui;background:#111;color:#eee;padding:3rem'><h1>pinreap</h1><p>Open the local URL printed in the terminal (it contains this session's access token).</p></body>");
      }
      let html = await readFile(path.join(WEB_DIR, "index.html"), "utf8");
      html = html.replaceAll("__PINREAP_TOKEN__", authToken);
      res.writeHead(200, securityHeaders({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": CSP,
        "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(authToken)}; Path=/; Max-Age=43200; HttpOnly; SameSite=Strict`,
      }));
      return res.end(html);
    }

    // API auth
    if (!pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "not found", code: "not_found" });
    let supplied = String(req.headers[TOKEN_HEADER] || "");
    if (!supplied && method === "GET") supplied = parseCookies(req.headers.cookie)[COOKIE_NAME] || "";
    if (!supplied || !safeEqual(supplied, authToken)) return sendJson(res, 403, { ok: false, error: "missing or invalid token", code: "unauthorized" });
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      if (req.headers["x-requested-with"] !== "pinreap") return sendJson(res, 403, { ok: false, error: "cross-site request rejected", code: "csrf" });
      const sfs = req.headers["sec-fetch-site"];
      if (sfs !== undefined && sfs !== "same-origin") return sendJson(res, 403, { ok: false, error: "cross-site request rejected", code: "csrf" });
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== `http://${req.headers.host}`) return sendJson(res, 403, { ok: false, error: "cross-site request rejected", code: "csrf" });
    }

    // ---- routes -----------------------------------------------------------
    try {
      if (pathname === "/api/health" && method === "GET") {
        return sendJson(res, 200, { ok: true, version: VERSION, library: library.dir });
      }

      if (pathname === "/api/search" && method === "GET") {
        const q = validateQuery(url.searchParams.get("q"));
        const cursor = validateCursor(url.searchParams.get("cursor"));
        const limit = validateLimit(url.searchParams.get("limit"), 25, 50);
        const { pins, cursor: next } = await pinClient.searchPage(q, { cursor, pageSize: limit });
        return sendJson(res, 200, { ok: true, query: q, pins: pins.map((p) => p.toSummaryDict("474x")), cursor: next });
      }

      if (pathname === "/api/suggest" && method === "GET") {
        const term = (url.searchParams.get("q") || "").slice(0, 60);
        if (!term.trim()) return sendJson(res, 200, { ok: true, suggestions: [] });
        const suggestions = await pinClient.suggest(term);
        return sendJson(res, 200, { ok: true, suggestions });
      }

      if (pathname.startsWith("/api/pin/") && method === "GET") {
        const ref = decodeURIComponent(pathname.slice("/api/pin/".length));
        let pid;
        try { pid = parsePinId(ref); } catch (err) { throw new ApiError(err.message, 400, "invalid_pin_id"); }
        if (!PIN_ID_RE.test(pid)) throw new ApiError("invalid pin id", 400, "invalid_pin_id");
        const pin = await pinClient.getPin(pid);
        return sendJson(res, 200, { ok: true, pin: pin.toDetailDict() });
      }

      if (pathname.startsWith("/api/related/") && method === "GET") {
        const ref = decodeURIComponent(pathname.slice("/api/related/".length));
        let pid;
        try { pid = parsePinId(ref); } catch (err) { throw new ApiError(err.message, 400, "invalid_pin_id"); }
        if (!PIN_ID_RE.test(pid)) throw new ApiError("invalid pin id", 400, "invalid_pin_id");
        const cursor = validateCursor(url.searchParams.get("cursor"));
        const limit = validateLimit(url.searchParams.get("limit"), 24, 50);
        const fallbackQ = url.searchParams.get("q") ? validateQuery(url.searchParams.get("q")) : null;
        const exclude = url.searchParams.get("exclude") || pid;
        let mode = "related";
        let result;
        try {
          result = await pinClient.relatedPage(pid, { cursor, pageSize: limit });
        } catch (err) {
          if (!(err instanceof NotFoundError) || !fallbackQ) throw err;
          mode = "similar";
          result = await pinClient.searchPage(fallbackQ, { cursor, pageSize: limit });
          result = { cursor: result.cursor, pins: result.pins.filter((p) => p.id !== exclude) };
        }
        return sendJson(res, 200, { ok: true, pins: result.pins.map((p) => p.toSummaryDict("474x")), cursor: result.cursor, mode });
      }

      if (pathname.startsWith("/api/user/") && method === "GET") {
        const ref = decodeURIComponent(pathname.slice("/api/user/".length));
        const username = validateUsername(ref);
        const user = await pinClient.user(username);
        const { boards, cursor } = await pinClient.userBoardsPage(username, { cursor: validateCursor(url.searchParams.get("cursor")), pageSize: validateLimit(url.searchParams.get("limit"), 12, 50) });
        return sendJson(res, 200, { ok: true, user: user.toDict(), boards: boards.map((b) => b.toDict()), cursor });
      }

      if (pathname === "/api/board" && method === "GET") {
        const ref = (url.searchParams.get("ref") || "").trim();
        if (!ref) throw new ApiError("board ref is required", 400, "invalid_board");
        let parsed;
        try { parsed = parseBoardRef(ref); } catch (err) { throw new ApiError(err.message, 400, "invalid_board"); }
        const cursor = validateCursor(url.searchParams.get("cursor"));
        const limit = validateLimit(url.searchParams.get("limit"), 24, 50);
        let board;
        let boardUrl = null;
        if (parsed.kind === "id") {
          if (!/^\d+$/.test(parsed.value)) throw new ApiError("invalid board id", 400, "invalid_board");
          board = { id: parsed.value, name: "", url: "", owner: "", description: "", pin_count: null, follower_count: null, cover_url: null };
        } else {
          if (!BOARD_URL_RE.test(parsed.value)) throw new ApiError("invalid board url", 400, "invalid_board");
          const resolved = await pinClient.getBoard(parsed.value);
          board = resolved.toDict();
          boardUrl = resolved.url.startsWith("/") ? resolved.url : "/" + resolved.url.replace(/^\/+/, "");
        }
        const { pins, cursor: next } = await pinClient.boardPinsPage(board.id, boardUrl, { cursor, pageSize: limit });
        return sendJson(res, 200, { ok: true, board, pins: pins.map((p) => p.toSummaryDict("474x")), cursor: next });
      }

      if (pathname === "/api/download" && method === "POST") {
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("JSON body required", 400, "invalid_body");
        const pinPayload = body.pin && typeof body.pin === "object" && !Array.isArray(body.pin) ? body.pin : null;
        if (!pinPayload && !body.pin_id) throw new ApiError("pin_id or pin is required", 400, "invalid_pin");
        const size = String(body.size || "orig").toLowerCase();
        if (!SIZE_RE.test(size)) throw new ApiError("invalid size", 400, "invalid_size");
        let pin = pinPayload ? new Pin(validatePinId(pinPayload.id), pinPayload) : null;
        if (body.pin_id) {
          const pid = validatePinId(body.pin_id);
          if (pin && pin.id !== pid) throw new ApiError("pin and pin_id disagree", 400, "invalid_pin");
          try { pin = await pinClient.getPin(pid); } catch (err) { if (!(err instanceof NotFoundError) || !pin) throw err; }
        }
        if (!pin) throw new ApiError("pin_id or pin is required", 400, "invalid_pin");
        const entry = await savePin(pin, size, pinPayload);
        return sendJson(res, 200, { ok: true, item: entry, file_url: `/api/library/file/${entry.file}` });
      }

      if (pathname === "/api/download_batch" && method === "POST") {
        const body = await readJson(req);
        if (!body || typeof body !== "object" || !Array.isArray(body.items)) throw new ApiError("JSON body with an items list is required", 400, "invalid_body");
        const items = body.items.slice(0, MAX_BATCH);
        const size = String(body.size || "orig").toLowerCase();
        if (!SIZE_RE.test(size)) throw new ApiError("invalid size", 400, "invalid_size");
        const results = [];
        for (const item of items) {
          try {
            if (!item || typeof item !== "object") throw new ApiError("invalid item", 400, "invalid_pin");
            const pinPayload = item.pin && typeof item.pin === "object" && !Array.isArray(item.pin) ? item.pin : null;
            let pin = pinPayload ? new Pin(validatePinId(pinPayload.id), pinPayload) : null;
            if (item.pin_id) {
              const pid = validatePinId(item.pin_id);
              try { pin = await pinClient.getPin(pid); } catch (err) { if (!(err instanceof NotFoundError) || !pin) throw err; }
            }
            if (!pin) throw new ApiError("invalid item", 400, "invalid_pin");
            const entry = await savePin(pin, size, pinPayload);
            results.push({ ok: true, pin_id: pin.id, item: entry });
          } catch (err) {
            results.push({ ok: false, pin_id: String(item && item.pin_id || ""), error: err.message || "item failed" });
          }
        }
        return sendJson(res, 200, { ok: true, results });
      }

      if (pathname === "/api/library" && method === "GET") {
        return sendJson(res, 200, { ok: true, items: library.list(), dir: library.dir });
      }

      if (pathname.startsWith("/api/library/file/")) {
        const filename = decodeURIComponent(pathname.slice("/api/library/file/".length));
        if (method === "GET") {
          if (!safeName(filename)) throw new ApiError("invalid filename", 400, "invalid_filename");
          const p = library.filePath(filename);
          if (!p) throw new ApiError("file not found", 404, "not_found");
          let data;
          try { const st = await stat(p); if (!st.isFile() || st.size > 80 * 1024 * 1024) throw new Error("bad"); data = await readFile(p); }
          catch { throw new ApiError("file not found", 404, "not_found"); }
          res.writeHead(200, securityHeaders({ "Content-Type": lookupMime(filename), "Content-Length": data.length }));
          return res.end(data);
        }
        if (method === "DELETE") {
          if (!safeName(filename)) throw new ApiError("invalid filename", 400, "invalid_filename");
          if (!(await library.remove(filename))) throw new ApiError("file not found", 404, "not_found");
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { ok: false, error: "not found", code: "not_found" });
    } catch (err) {
      return errorResponse(res, err);
    }
  }

  app.handler = async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      await route(req, res, url);
    } catch (err) {
      if (!res.headersSent) errorResponse(res, err);
      else try { res.end(); } catch { /* ignore */ }
    }
  };

  return app;
}

function lookupMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  return { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif", ".mp4": "video/mp4" }[ext] || "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
export function openBrowser(url) {
  try {
    let cmd;
    let args;
    if (process.platform === "win32") { cmd = "cmd"; args = ["/c", "start", "", url]; }
    else if (process.platform === "darwin") { cmd = "open"; args = [url]; }
    else { cmd = "xdg-open"; args = [url]; }
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* ignore */ }
}

export function listen(app, port = 8765, host = "127.0.0.1") {
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("pinreap's web UI only binds to 127.0.0.1");
  return new Promise((resolve, reject) => {
    const tryPort = (candidate, attemptsLeft) => {
      const server = http.createServer(app.handler);
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
          const next = candidate === 0 ? 0 : candidate + 1;
          tryPort(attemptsLeft === 1 ? 0 : next, attemptsLeft - 1);
        } else reject(err);
      });
      server.listen(candidate, "127.0.0.1", () => resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/?token=${encodeURIComponent(app.token)}` }));
    };
    tryPort(Number(port) || 0, 2);
  });
}

export async function runServer({ port = 8765, host = "127.0.0.1", libraryDir = "pinreap_library", openBrowser: shouldOpen = true, minDelay = 600 } = {}) {
  const app = await createApp({ libraryDir, minDelay }).init();
  const { server, port: actual, url } = await listen(app, port, host);
  console.log("pinreap web UI");
  console.log(`  open:    ${url}`);
  console.log(`  library: ${app.libraryDir}`);
  console.log("  stop:    Ctrl+C");
  if (shouldOpen) openBrowser(url);
  await new Promise((resolve) => {
    const stop = () => { server.close(() => resolve()); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

export { WEB_DIR, TOKEN_HEADER, COOKIE_NAME };
