import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile, readFile, unlink } from "node:fs/promises";
import { createApp, listen, safeName } from "../src/server.js";
import { Board, Pin, User } from "../src/models.js";
import { NotFoundError, RateLimitError } from "../src/errors.js";

const IMAGES = {
  "236x": { width: 236, height: 419, url: "https://i.pinimg.com/236x/aa/bb/cc/abcdef1234567890.jpg" },
  "474x": { width: 474, height: 842, url: "https://i.pinimg.com/474x/aa/bb/cc/abcdef1234567890.jpg" },
  orig: { width: 1080, height: 1920, url: "https://i.pinimg.com/originals/aa/bb/cc/abcdef1234567890.jpg" },
};

const SUMMARY = {
  id: "1234567890123456", title: "Cyberpunk wallpaper", image_url: IMAGES["474x"].url,
  image_sizes: Object.fromEntries(Object.entries(IMAGES).map(([k, v]) => [k, v.url])),
  page_url: "https://www.pinterest.com/pin/1234567890123456/", pinner: "someone", pinner_name: "Some One",
  pinner_image: "https://i.pinimg.com/75x75_RS/x.jpg", pinner_follower_count: 12, board: "My Board",
  board_id: "99", board_url: "/someone/my-board/", created_at: "Fri, 19 May 2023 18:32:58 +0000",
  width: 1080, height: 1920, dominant_color: "#112233", tags: ["Cyberpunk City", "Neon"], is_promoted: false, is_video: false,
};

class FakeClient {
  constructor() { this.calls = []; }
  async searchPage(query, { cursor = null, pageSize = 25 } = {}) {
    this.calls.push(["searchPage", query, cursor, pageSize]);
    if (query === "empty") return { pins: [], cursor: null };
    if (query === "ratelimit") throw new RateLimitError("slow down", { status: 429 });
    const pins = [0, 1, 2].map((i) => Pin.fromApi({ id: `100${i}`, title: `Pin ${i} ${query}`, images: IMAGES, pinner: { username: "u" }, type: "pin" }));
    return { pins, cursor: cursor === null ? "CURSOR123" : null };
  }
  async getPin(pinId) {
    this.calls.push(["getPin", pinId]);
    if (pinId === "4040") throw new NotFoundError("Pin not found.", { status: 404 });
    return Pin.fromApi({
      id: pinId, title: "Cyberpunk wallpaper", images: IMAGES, pinner: { username: "someone", full_name: "Some One" },
      board: { id: "99", name: "My Board", url: "/someone/my-board/" }, description: "desc", repin_count: 5,
      created_at: "Fri, 19 May 2023 18:32:58 +0000", type: "pin",
      pin_join: { visual_annotation: ["Cyberpunk City", "Neon"], annotations_with_links: { "Cyberpunk City": { url: "/ideas/x/" } } },
    });
  }
  async relatedPage(pinRef, { cursor = null } = {}) {
    this.calls.push(["relatedPage", pinRef, cursor]);
    if (String(pinRef).startsWith("e1_")) throw new NotFoundError("Pin not found.", { status: 404 });
    return { pins: [Pin.fromApi({ id: "1000", title: "Related one", images: IMAGES, pinner: { username: "u" }, type: "pin" })], cursor: null };
  }
  async suggest(term) { return [`${term} 1`, `${term} 2`]; }
  async user(username) {
    if (username === "ghost") throw new NotFoundError("User not found.", { status: 404 });
    return User.fromApi({ username, full_name: "Pinterest", follower_count: 10, pin_count: 5, board_count: 1 }, username);
  }
  async userBoardsPage(username) { return { boards: [Board.fromApi({ id: "555", name: "Board " + username, url: `/${username}/board/`, pin_count: 3, type: "board" })], cursor: null }; }
  async getBoard(ref) {
    if (String(ref).includes("missing")) throw new NotFoundError("board missing");
    return Board.fromApi({ id: "555", name: "Resolved Board", url: "/pinterestpredicts/board/", owner: { username: "owner" } });
  }
  async boardPinsPage(boardId, boardUrl = null, { cursor = null } = {}) {
    this.calls.push(["boardPinsPage", boardId, boardUrl, cursor]);
    return { pins: [Pin.fromApi({ id: "2000", title: "Board pin", images: IMAGES, pinner: { username: "u" }, type: "pin" })], cursor: null };
  }
}

// Fake image server that mimics i.pinimg.com for the downloader.
// The server code only allows https://i.pinimg.com, so we swap downloadImage in
// the server module by importing a tiny subclass: instead, patch global fetch
// for i.pinimg.com to answer from this local HTTP server. Simpler: intercept
// globalThis.fetch before importing the server? The server imports downloadImage
// directly, so we patch its `fetch` via globalThis only for i.pinimg.com URLs.
const REAL_FETCH = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://i.pinimg.com/")) {
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0]), { status: 200, headers: { "content-type": "image/jpeg" } });
  }
  return REAL_FETCH(url, init);
};

let app, server, base, token, libDir, client;

async function req(method, p, { body = null, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  let payload = null;
  if (body !== null) { payload = JSON.stringify(body); h["Content-Type"] = "application/json"; }
  const res = await REAL_FETCH(base + p, { method, headers: h, body: payload, redirect: "manual" });
  if (raw) return res;
  let data = null;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("json")) { try { data = await res.json(); } catch { data = null; } }
  return { status: res.status, headers: res.headers, data };
}
const H = () => ({ "X-Pin-Token": token });
const W = () => ({ "X-Pin-Token": token, "X-Requested-With": "pinreap" });

before(async () => {
  client = new FakeClient();
  libDir = await mkdtemp(path.join(os.tmpdir(), "pinreap_lib_"));
  token = "test-token-123";
  app = await createApp({ client, libraryDir: libDir, token }).init();
  const started = await listen(app, 0);
  server = started.server;
  base = `http://127.0.0.1:${started.port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(libDir, { recursive: true, force: true });
  globalThis.fetch = REAL_FETCH;
});

test("index needs the token and sets an HttpOnly SameSite cookie", async () => {
  let r = await req("GET", "/");
  assert.equal(r.status, 403);
  r = await req("GET", `/?token=${token}`, { raw: true });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /PIN REAPER/);
  const csp = r.headers.get("content-security-policy");
  assert.match(csp, /default-src 'self'/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  const cookie = r.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  // cookie alone serves the page
  const cookieVal = cookie.split(";")[0];
  r = await req("GET", "/", { raw: true, headers: { Cookie: cookieVal } });
  assert.equal(r.status, 200);
  r = await req("GET", "/?token=wrong");
  assert.equal(r.status, 403);
});

test("api requires the token; cookie works for GETs only", async () => {
  assert.equal((await req("GET", "/api/health")).status, 403);
  assert.equal((await req("GET", "/api/health", { headers: { "X-Pin-Token": "nope" } })).status, 403);
  assert.equal((await req("GET", "/api/health", { headers: H() })).status, 200);
  // cookie auth for GET
  let r = await req("GET", "/api/health", { headers: { Cookie: `pinreap_token=${token}` } });
  assert.equal(r.status, 200);
  // cookie alone never authorises POST
  r = await req("POST", "/api/download", { body: { pin_id: "1234567890123456" }, headers: { Cookie: `pinreap_token=${token}`, "X-Requested-With": "pinreap" } });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "unauthorized");
});

test("host header must be localhost", async () => {
  // node's fetch forbids setting Host; use a raw request with node:http
  const status = await new Promise((resolve, reject) => {
    const u = new URL(base);
    const r = http.request({ host: u.hostname, port: u.port, path: "/api/health", method: "GET", headers: { Host: "evil.example.com", "X-Pin-Token": token } }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on("error", reject); r.end();
  });
  assert.equal(status, 403);
});

test("state-changing requests need CSRF headers", async () => {
  const body = { pin_id: "1234567890123456" };
  // missing X-Requested-With
  let r = await req("POST", "/api/download", { body, headers: H() });
  assert.equal(r.status, 403); assert.equal(r.data.code, "csrf");
  // cross-site Sec-Fetch-Site
  r = await req("POST", "/api/download", { body, headers: { ...W(), "Sec-Fetch-Site": "cross-site" } });
  assert.equal(r.status, 403);
  // cross-origin Origin
  r = await req("POST", "/api/download", { body, headers: { ...W(), Origin: "http://evil.example.com" } });
  assert.equal(r.status, 403);
  // same-origin passes
  r = await req("POST", "/api/download", { body, headers: { ...W(), Origin: base } });
  assert.equal(r.status, 200);
});

test("security headers on API and static files", async () => {
  let r = await req("GET", "/api/health", { headers: H() });
  for (const k of ["x-content-type-options", "x-frame-options", "referrer-policy", "cross-origin-resource-policy", "permissions-policy", "cache-control"]) assert.ok(r.headers.get(k), k);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cache-control"), "no-store");
  // static only serves the three known files
  assert.equal((await req("GET", "/static/app.css")).status, 200);
  for (const bad of ["/static/../server.js", "/static/%2e%2e/server.js", "/static/package.json", "/static/nope.js"]) {
    assert.equal((await req("GET", bad)).status, 404, bad);
  }
});

test("path traversal on library is blocked", async () => {
  await writeFile(path.join(libDir, "ok.jpg"), Buffer.from("xxxx"));
  for (const p of ["/api/library/file/..%2F..%2Fpackage.json", "/api/library/file/..%5C..%5Cpackage.json", "/api/library/file/nope.jpg"]) {
    const r = await req("GET", p, { headers: H() });
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  let r = await req("GET", "/api/library/file/ok.jpg", { headers: H() });
  assert.equal(r.status, 200);
  r = await req("DELETE", "/api/library/file/..%2Fok.jpg", { headers: W() });
  assert.equal(r.status, 400);
});

test("downloads are restricted to i.pinimg.com", async () => {
  const orig = client.getPin.bind(client);
  client.getPin = async () => { throw new NotFoundError("Pin not found.", { status: 404 }); };
  try {
    const evil = { ...SUMMARY, id: "9999999999999999", image_url: "http://127.0.0.1:80/secret", image_sizes: { orig: "http://127.0.0.1:80/secret" } };
    let r = await req("POST", "/api/download", { body: { pin_id: evil.id, pin: evil, size: "orig" }, headers: W() });
    assert.equal(r.status, 400); assert.equal(r.data.code, "untrusted_image_host");
    for (const url of ["file:///C:/Windows/win.ini", "https://evil.example.com/x.jpg", "https://i.pinimg.com.evil.com/x.jpg"]) {
      const e2 = { ...evil, image_url: url, image_sizes: { orig: url } };
      r = await req("POST", "/api/download", { body: { pin_id: evil.id, pin: e2 }, headers: W() });
      assert.equal(r.status, 400, url);
    }
  } finally { client.getPin = orig; }
});

test("invalid inputs are rejected", async () => {
  assert.equal((await req("GET", "/api/search", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/search?q=", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/search?q=x&cursor=!!!bad!!!", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/pin/!!bad!!", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/user/!!bad!!", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/board?ref=", { headers: H() })).status, 400);
  assert.equal((await req("GET", "/api/board?ref=notaboarurl", { headers: H() })).status, 400);
  assert.equal((await req("POST", "/api/download", { body: { size: "orig" }, headers: W() })).status, 400);
  assert.equal((await req("POST", "/api/download", { body: { pin_id: "1234567890123456", size: "999999x" }, headers: W() })).status, 400);
  assert.equal((await req("POST", "/api/download", { body: "not-an-object", headers: W() })).status, 400);
  assert.equal((await req("POST", "/api/download_batch", { body: { items: "nope" }, headers: W() })).status, 400);
  // non-json content type
  const r = await req("POST", "/api/download", { headers: { ...W() } });
  assert.equal(r.status, 400);
});

test("limit is clamped and suggest handles empty input", async () => {
  const r = await req("GET", "/api/search?q=test&limit=99999", { headers: H() });
  assert.equal(r.status, 200);
  const call = client.calls.filter((c) => c[0] === "searchPage").pop();
  assert.equal(call[3], 50);
  const s = await req("GET", "/api/suggest?q=", { headers: H() });
  assert.deepEqual(s.data.suggestions, []);
  const s2 = await req("GET", "/api/suggest?q=cyb", { headers: H() });
  assert.deepEqual(s2.data.suggestions, ["cyb 1", "cyb 2"]);
});

test("large body is rejected with 413", async () => {
  const big = JSON.stringify({ pin_id: "1", junk: "x".repeat(100 * 1024) });
  const r = await REAL_FETCH(base + "/api/download", { method: "POST", headers: { ...W(), "Content-Type": "application/json" }, body: big }).catch(() => null);
  if (r) assert.equal(r.status, 413);
});

test("json errors and unknown routes", async () => {
  let r = await req("GET", "/api/does-not-exist", { headers: H() });
  assert.equal(r.status, 404); assert.equal(r.data.ok, false);
  r = await req("PUT", "/api/search", { headers: W() });
  assert.equal(r.status, 404);
});

test("search paging and empty results and rate limit", async () => {
  let r = await req("GET", "/api/search?q=neon&limit=10", { headers: H() });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.query, "neon");
  assert.equal(r.data.pins.length, 3);
  assert.equal(r.data.cursor, "CURSOR123");
  assert.ok(r.data.pins[0].image_sizes);
  r = await req("GET", "/api/search?q=neon&cursor=CURSOR123", { headers: H() });
  assert.equal(r.data.cursor, null);
  assert.equal((await req("GET", "/api/search?q=empty", { headers: H() })).data.pins.length, 0);
  const rl = await req("GET", "/api/search?q=ratelimit", { headers: H() });
  assert.equal(rl.status, 429); assert.equal(rl.data.code, "rate_limited");
});

test("pin detail, URL forms and 404", async () => {
  let r = await req("GET", "/api/pin/1234567890123456", { headers: H() });
  assert.equal(r.status, 200);
  const pin = r.data.pin;
  for (const k of ["title", "description", "tags", "tagged_topics", "pinner", "board", "created_at", "repin_count", "share_count", "reaction_counts", "image_sizes", "seo_description", "dominant_color"]) assert.ok(k in pin, k);
  assert.equal(pin.pinner.username, "someone");
  assert.deepEqual(pin.tags, ["Cyberpunk City", "Neon"]);
  assert.equal(pin.image_sizes.orig, IMAGES.orig.url);
  r = await req("GET", "/api/pin/https%3A%2F%2Fwww.pinterest.com%2Fpin%2Fcyberpunk-wallpaper--1234567890123456%2F", { headers: H() });
  assert.equal(r.status, 200);
  assert.equal(r.data.pin.id, "1234567890123456");
  r = await req("GET", "/api/pin/4040", { headers: H() });
  assert.equal(r.status, 404); assert.equal(r.data.code, "not_found");
});

test("related works and falls back for opaque ids", async () => {
  let r = await req("GET", "/api/related/1234567890123456?limit=5", { headers: H() });
  assert.equal(r.status, 200); assert.equal(r.data.mode, "related"); assert.equal(r.data.pins.length, 1);
  r = await req("GET", "/api/related/e1_opaque?limit=5&q=cyberpunk+city", { headers: H() });
  assert.equal(r.status, 200); assert.equal(r.data.mode, "similar"); assert.equal(r.data.pins.length, 3);
  r = await req("GET", "/api/related/e1_opaque", { headers: H() });
  assert.equal(r.status, 404);
});

test("user and boards", async () => {
  let r = await req("GET", "/api/user/pinterest", { headers: H() });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.username, "pinterest");
  assert.equal(r.data.boards[0].name, "Board pinterest");
  assert.equal((await req("GET", "/api/user/ghost", { headers: H() })).status, 404);
  r = await req("GET", "/api/user/https%3A%2F%2Fwww.pinterest.com%2Fpinterest%2F", { headers: H() });
  assert.equal(r.status, 200);
});

test("board by URL and by numeric id", async () => {
  let r = await req("GET", "/api/board?ref=/pinterestpredicts/board/", { headers: H() });
  assert.equal(r.status, 200);
  assert.equal(r.data.board.name, "Resolved Board");
  assert.equal(r.data.pins.length, 1);
  const call = client.calls.filter((c) => c[0] === "boardPinsPage").pop();
  assert.equal(call[1], "555"); assert.equal(call[2], "/pinterestpredicts/board/");
  r = await req("GET", "/api/board?ref=555", { headers: H() });
  assert.equal(r.status, 200);
  r = await req("GET", "/api/board?ref=/someone/missing/", { headers: H() });
  assert.equal(r.status, 404);
});

test("download then library lifecycle", async () => {
  let r = await req("POST", "/api/download", { body: { pin_id: "1234567890123456", size: "474x" }, headers: W() });
  assert.equal(r.status, 200);
  const item = r.data.item;
  assert.match(item.file, /\.jpg$/);
  assert.equal(item.pin_id, "1234567890123456");
  assert.equal(item.size, "474x");
  assert.equal(item.image_url, IMAGES["474x"].url);
  r = await req("GET", r.data.file_url, { headers: H() });
  assert.equal(r.status, 200);
  r = await req("GET", "/api/library", { headers: H() });
  const count = r.data.items.length;
  assert.ok(count >= 1);
  r = await req("DELETE", `/api/library/file/${encodeURIComponent(item.file)}`, { headers: W() });
  assert.equal(r.status, 200);
  assert.equal((await req("DELETE", `/api/library/file/${encodeURIComponent(item.file)}`, { headers: W() })).status, 404);
  r = await req("GET", "/api/library", { headers: H() });
  assert.equal(r.data.items.length, count - 1);
});

test("download for unresolvable pin uses the supplied payload", async () => {
  const orig = client.getPin.bind(client);
  client.getPin = async () => { throw new NotFoundError("Pin not found.", { status: 404 }); };
  try {
    const r = await req("POST", "/api/download", { body: { pin_id: "1234567890123456", pin: SUMMARY, size: "orig" }, headers: W() });
    assert.equal(r.status, 200);
    assert.equal(r.data.item.image_url, IMAGES.orig.url);
  } finally { client.getPin = orig; }
});

test("download rejects a mismatched pin payload", async () => {
  const r = await req("POST", "/api/download", { body: { pin_id: "1234567890123456", pin: { ...SUMMARY, id: "9999999999999999" } }, headers: W() });
  assert.equal(r.status, 400); assert.equal(r.data.code, "invalid_pin");
});

test("batch download reports per-item results", async () => {
  const orig = client.getPin.bind(client);
  let n = 0;
  client.getPin = async (id) => { n++; if (id === "4040") throw new NotFoundError("Pin not found.", { status: 404 }); return orig(id); };
  try {
    const items = [{ pin_id: "1234567890123456" }, { pin_id: "4040" }, { pin_id: "!!bad!!" }];
    const r = await req("POST", "/api/download_batch", { body: { items, size: "474x" }, headers: W() });
    assert.equal(r.status, 200);
    assert.equal(r.data.results.length, 3);
    assert.equal(r.data.results[0].ok, true);
    assert.equal(r.data.results[1].ok, false);
    assert.equal(r.data.results[2].ok, false);
  } finally { client.getPin = orig; }
});
