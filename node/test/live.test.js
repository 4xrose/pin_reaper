// Live tests hit pinterest.com. They skip themselves when offline or when
// PINREAP_SKIP_LIVE=1 (used by CI).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, readFile, readdir, stat } from "node:fs/promises";
import { PinterestClient, NotFoundError, downloadImage, fetchImage, rewriteImageSize } from "../src/index.js";

const SKIP = process.env.PINREAP_SKIP_LIVE === "1";

async function online() {
  if (SKIP) return false;
  try {
    const r = await fetch("https://www.pinterest.com/", { signal: AbortSignal.timeout(8000) });
    return r.status === 200;
  } catch { return false; }
}

let live = false;
let client;
let tmp;

before(async () => {
  live = await online();
  if (!live) return;
  client = new PinterestClient({ minDelay: 800 });
  tmp = await mkdtemp(path.join(os.tmpdir(), "pinreap_live_"));
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("bootstrap gets the app version", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const v = await client.ensureSession();
  assert.match(v, /^[0-9a-f]{4,}$/);
});

test("search paginates and yields pins with images", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const pins = [];
  for await (const p of client.search("dark fantasy art", { limit: 7, pageSize: 3 })) pins.push(p);
  assert.equal(pins.length, 7);
  assert.equal(new Set(pins.map((p) => p.id)).size, 7);
  for (const p of pins) assert.match(p.imageUrl("orig"), /^https:\/\/i\.pinimg\.com\//);
});

test("getPin by URL / numeric id, and related", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const pin = await client.getPin("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/");
  assert.equal(pin.id, "18225573485391300");
  assert.ok(pin.title.length > 0);
  assert.ok(pin.imageUrl("orig"));
  assert.equal((await client.getPin("18225573485391300")).id, pin.id);
  const d = pin.toDetailDict();
  assert.ok(d.tags.length > 0);
  assert.ok(d.pinner.username);
  assert.ok(d.board.name);
  const related = [];
  for await (const r of client.related(pin.id, { limit: 3 })) related.push(r);
  assert.equal(related.length, 3);
});

test("user, boards and board pins", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const user = await client.user("pinterest");
  assert.equal(user.username, "pinterest");
  assert.ok(user.followerCount > 0);
  const boards = [];
  for await (const b of client.userBoards("pinterest", { limit: 2 })) boards.push(b);
  assert.equal(boards.length, 2);
  const pins = [];
  for await (const p of client.boardPins(boards[0].url, { limit: 2 })) pins.push(p);
  assert.equal(pins.length, 2);
  assert.ok(pins[0].imageUrl("orig"));
});

test("suggest returns keyword suggestions", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const s = await client.suggest("cyber");
  assert.ok(Array.isArray(s));
  assert.ok(s.length >= 1);
});

test("searchAndDownload writes files + metadata manifest", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const out = path.join(tmp, "search");
  const results = await client.searchAndDownload("cyberpunk city", out, { limit: 3, workers: 2, size: "474x" });
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.ok));
  for (const r of results) { const st = await stat(r.path); assert.ok(st.size > 0); }
  const lines = (await readFile(path.join(out, "metadata.jsonl"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 3);
  const meta = JSON.parse(lines[0]);
  assert.ok(meta.local_path && meta.image_url);
  assert.ok((await readdir(out)).filter((f) => f !== "metadata.jsonl").length >= 3);
});

test("direct image download and resizing", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  const orig = "https://i.pinimg.com/originals/ff/50/12/ff50120346766eeab68981d1c792e572.jpg";
  const small = rewriteImageSize(orig, "236x");
  assert.match(small, /\/236x\//);
  const saved = await downloadImage(orig, path.join(tmp, "direct") + path.sep, { size: "236x" });
  const st = await stat(saved);
  assert.ok(st.size > 0);
  const big = await fetchImage(orig);
  const tiny = await fetchImage(orig, { size: "236x" });
  assert.ok(big.length > tiny.length);
});

test("errors are typed", async (t) => {
  if (!live) return t.skip("Pinterest not reachable");
  await assert.rejects(() => client.getPin("1"), (e) => e instanceof NotFoundError && e.status === 404);
  await assert.rejects(() => client.user("zz_nonexistent_user_abc123984"), (e) => e instanceof NotFoundError);
});
