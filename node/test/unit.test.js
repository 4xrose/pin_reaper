import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePinId, parseUsername, parseBoardRef } from "../src/client.js";
import { Pin, pickImageUrl } from "../src/models.js";
import { rewriteImageSize, slugify, pinFilename, urlFilename, normalizeSize } from "../src/download.js";
import { validatePinId, validateQuery, validateLimit, validateCursor, validateUsername, safeName, ApiError } from "../src/server.js";

const IMAGES = {
  "236x": { width: 236, height: 419, url: "https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg" },
  "474x": { width: 474, height: 842, url: "https://i.pinimg.com/474x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg" },
  orig: { width: 1080, height: 1920, url: "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg" },
};

test("parsePinId handles numeric ids, slugged URLs and opaque ids", () => {
  assert.equal(parsePinId("18225573485391300"), "18225573485391300");
  assert.equal(parsePinId("https://www.pinterest.com/pin/18225573485391300/"), "18225573485391300");
  assert.equal(parsePinId("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/"), "18225573485391300");
  assert.equal(parsePinId("/pin/tokyo--297026537943205587/"), "297026537943205587");
  assert.equal(parsePinId("e1_AfqPShx_xwHNqcATQPJKgvmH8UA84igmCYNp-POz7S8NEan0LFL5"), "e1_AfqPShx_xwHNqcATQPJKgvmH8UA84igmCYNp-POz7S8NEan0LFL5");
  assert.throws(() => parsePinId("not a pin id!"));
  assert.throws(() => parsePinId(""));
});

test("parseUsername handles names and URLs", () => {
  assert.equal(parseUsername("pinterest"), "pinterest");
  assert.equal(parseUsername("@pinterest"), "pinterest");
  assert.equal(parseUsername("https://www.pinterest.com/pinterest/"), "pinterest");
  assert.equal(parseUsername("https://www.pinterest.com/pinterest/boards/"), "pinterest");
  assert.equal(parseUsername("/pinterest/"), "pinterest");
});

test("parseBoardRef handles ids and URLs", () => {
  assert.deepEqual(parseBoardRef("1097822915356787490"), { kind: "id", value: "1097822915356787490" });
  assert.deepEqual(parseBoardRef("https://www.pinterest.com/pinterestpredicts/swan-affair/"), { kind: "url", value: "/pinterestpredicts/swan-affair/" });
  assert.deepEqual(parseBoardRef("/someuser/some-board/"), { kind: "url", value: "/someuser/some-board/" });
  assert.throws(() => parseBoardRef("justoneword"));
});

test("rewriteImageSize swaps pinimg variants and ignores others", () => {
  const url = "https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg";
  assert.equal(rewriteImageSize(url, "orig"), "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg");
  assert.equal(rewriteImageSize(url, "original"), "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg");
  assert.equal(rewriteImageSize(url, "474x"), "https://i.pinimg.com/474x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg");
  const avatar = "https://i.pinimg.com/75x75_RS/fe/93/8b/fe938bcb26493957979cafd376ae07aa.jpg";
  assert.equal(rewriteImageSize(avatar, "orig"), avatar);
  assert.equal(rewriteImageSize("https://example.com/a.jpg", "orig"), "https://example.com/a.jpg");
  assert.equal(rewriteImageSize(url, "huge"), url);
  assert.equal(normalizeSize("Original"), "originals");
  assert.equal(normalizeSize(null), "");
});

test("slugify / pinFilename / urlFilename", () => {
  assert.equal(slugify("Cyberpunk Wallpaper: Futuristic City!"), "cyberpunk-wallpaper-futuristic-city");
  assert.equal(slugify("東京の夜"), "");
  const pin = new Pin("18225573485391300", { title: "Cyberpunk Wallpaper", images: IMAGES });
  assert.equal(pinFilename(pin, "orig"), "cyberpunk-wallpaper-18225573485391300.jpg");
  const opaque = new Pin("e1_abcdef", { title: "Hello World", images: { orig: { url: "https://i.pinimg.com/originals/aa/bb/cc/x.png" } } });
  const name = pinFilename(opaque, "orig");
  assert.match(name, /^hello-world-[0-9a-f]{10}\.png$/);
  assert.equal(name, pinFilename(opaque, "orig"));
  assert.match(urlFilename("https://i.pinimg.com/474x/aa/bb/cc/abcdef1234567890.jpg"), /^abcdef1234567890-cc\.jpg$/);
});

test("Pin model maps Pinterest payloads", () => {
  const pin = Pin.fromApi({
    id: "42", type: "pin", grid_title: "Grid Title", description: "A description", images: IMAGES,
    pinner: { username: "someone", full_name: "Some One", follower_count: 12 },
    board: { id: "99", name: "My Board", url: "/someone/my-board/" },
    link: "https://example.com/page", created_at: "Tue, 15 Dec 2026 13:18:21 +0000",
    reaction_counts: { "1": 5 }, share_count: 3, repin_count: 7, is_promoted: false,
    pin_join: { visual_annotation: ["Neon", "City"], annotations_with_links: { Neon: { url: "/ideas/neon/" } } },
  });
  assert.equal(pin.id, "42");
  assert.equal(pin.title, "Grid Title");
  assert.equal(pin.description, "A description");
  assert.equal(pin.pinnerUsername, "someone");
  assert.equal(pin.pinnerName, "Some One");
  assert.equal(pin.boardName, "My Board");
  assert.equal(pin.boardUrl, "/someone/my-board/");
  assert.equal(pin.link, "https://example.com/page");
  assert.equal(pin.width, 1080);
  assert.equal(pin.height, 1920);
  assert.deepEqual(Object.keys(pin.imageUrls).sort(), ["236x", "474x", "orig"]);
  assert.equal(pin.imageUrl("736x"), pin.imageUrl("orig"));
  assert.deepEqual(pin.tags, ["Neon", "City"]);
  assert.deepEqual(pin.taggedTopics, [{ name: "Neon", url: "/ideas/neon/" }, { name: "City", url: "" }]);
  assert.equal(pin.toSummaryDict("474x").image_url, IMAGES["474x"].url);
  assert.equal(pin.toDetailDict().pinner.username, "someone");
  assert.equal(pin.shareCount, 3);
  assert.equal(pin.repinCount, 7);
  const empty = Pin.fromApi({ id: "7" });
  assert.equal(empty.imageUrl(), null);
  assert.equal(empty.title, "");
  assert.equal(pickImageUrl({ a: { url: "https://x/1.jpg", width: 5 }, b: { url: "https://x/2.jpg", width: 50 } }, "zzz"), "https://x/2.jpg");
  assert.equal(pickImageUrl(null, "orig"), null);
});

test("input validators", () => {
  assert.equal(validatePinId("18225573485391300"), "18225573485391300");
  assert.throws(() => validatePinId("!!bad!!"), (e) => e instanceof ApiError && e.status === 400 && e.code === "invalid_pin_id");
  assert.equal(validateQuery("  neon city  "), "neon city");
  assert.throws(() => validateQuery(""), (e) => e.code === "invalid_query");
  assert.equal(validateQuery("x".repeat(500)).length, 200);
  assert.equal(validateLimit("99999"), 50);
  assert.equal(validateLimit("abc", 25, 50), 25);
  assert.equal(validateLimit("0"), 1);
  assert.equal(validateCursor("ABC_123-xyz=="), "ABC_123-xyz==");
  assert.equal(validateCursor(""), null);
  assert.throws(() => validateCursor("!!!bad!!!"), (e) => e.code === "invalid_cursor");
  assert.equal(validateUsername("someone"), "someone");
  assert.equal(validateUsername("https://www.pinterest.com/pinterest/"), "pinterest");
  assert.throws(() => validateUsername("!!bad!!"), (e) => e.code === "invalid_username");
});

test("safeName blocks traversal", () => {
  assert.equal(safeName("ok.jpg"), true);
  assert.equal(safeName("..\\server.js"), false);
  assert.equal(safeName("../index.json"), false);
  assert.equal(safeName("a/b.jpg"), false);
  assert.equal(safeName("a\\b.jpg"), false);
  assert.equal(safeName(""), false);
  assert.equal(safeName("a\0b.jpg"), false);
});
