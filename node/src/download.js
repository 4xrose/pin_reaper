/** Image downloading helpers for pinreap. */

import { createHash } from "node:crypto";
import { mkdir, open, rename, stat, unlink, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { ImageDownloadError } from "./errors.js";
import { RESIZABLE_SIZES, Pin } from "./models.js";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_CONTENT_PREFIXES = ["image/", "video/", "application/octet-stream"];
const PINIMG_RE = /^(https?:\/\/i\.pinimg\.com\/)([^/]+)(\/.*)$/;
const TARGET_SIZE_RE = /^\d+x\d*$/;
const EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif|mp4)$/i;

export function normalizeSize(size) {
  if (size === null || size === undefined) return "";
  const s = String(size).trim().toLowerCase();
  if (["orig", "original", "originals", "full", "raw"].includes(s)) return "originals";
  return s;
}

export function rewriteImageSize(url, size) {
  const target = normalizeSize(size);
  if (!target || !url) return url;
  const m = PINIMG_RE.exec(url);
  if (!m) return url;
  const current = m[2];
  if (!RESIZABLE_SIZES.has(current)) return url;
  if (target !== "originals" && !TARGET_SIZE_RE.test(target)) return url;
  if (target === current) return url;
  return `${m[1]}${target}${m[3]}`;
}

function extensionFromUrl(url) {
  try {
    const ext = path.posix.extname(new URL(url).pathname).toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"].includes(ext)) return ext;
  } catch { /* ignore */ }
  return ".jpg";
}

function extensionFromContentType(contentType, fallback = ".jpg") {
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/gif": ".gif",
    "image/webp": ".webp", "image/avif": ".avif", "image/bmp": ".bmp",
  };
  return map[ct] || fallback;
}

export function slugify(text, maxLen = 60) {
  if (!text) return "";
  let s = String(text).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen);
    s = cut.replace(/-[^-]*$/, "") || cut;
  }
  return s;
}

export function shortPinId(pin) {
  const pid = pin.id || "";
  if (/^\d+$/.test(pid)) return pid;
  return createHash("sha1").update(pid).digest("hex").slice(0, 10);
}

export function pinFilename(pin, size = "orig") {
  const url = pin.imageUrl(size) || "";
  const ext = extensionFromUrl(url);
  const slug = slugify(pin.title || pin.description || "", 60) || "pin";
  // Keep non-original sizes in their own file so a 474x save never overwrites the original.
  const variant = normalizeSize(size);
  const suffix = variant && variant !== "originals" ? `-${variant}` : "";
  return `${slug}-${shortPinId(pin)}${suffix}${ext}`;
}

export function urlFilename(url) {
  let stem = "";
  let parent = "";
  try {
    const u = new URL(url);
    const base = path.posix.basename(u.pathname);
    stem = decodeURIComponent(base.replace(/\.[^.]+$/, "")).replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 24)
      || createHash("sha1").update(url).digest("hex").slice(0, 12);
    parent = path.posix.basename(path.posix.dirname(u.pathname));
  } catch {
    stem = createHash("sha1").update(String(url)).digest("hex").slice(0, 12);
  }
  const ext = extensionFromUrl(url);
  return parent ? `${stem}-${parent}${ext}` : `${stem}${ext}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultHeaders() {
  return {
    "User-Agent": DEFAULT_USER_AGENT,
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.pinterest.com/",
  };
}

async function existsNonEmpty(p) {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
  } catch { return false; }
}

/**
 * Download an image (or video) URL to disk.
 * `dest` may be a file path, a directory (existing or ending in / \), or omitted.
 */
/**
 * Pinimg does not always keep smaller renditions for older pins and answers
 * 403 for a variant that was never generated. When a resized URL fails that
 * way, the original URL is the safest fallback.
 */
function candidateUrls(url, size) {
  if (!size) return [url];
  const resized = rewriteImageSize(url, size);
  return resized !== url ? [resized, url] : [url];
}

export async function downloadImage(url, dest = null, { size = null, overwrite = false, timeout = 30000, retries = 3, headers = null } = {}) {
  if (!url) throw new ImageDownloadError("empty image URL");
  const candidates = candidateUrls(url, size);
  let lastVariantError = null;
  for (const candidate of candidates) {
    try {
      return await downloadOne(candidate, dest, { overwrite, timeout, retries, headers });
    } catch (err) {
      // Only fall back to the original URL when the variant simply does not exist.
      if (candidate !== candidates[candidates.length - 1] && err instanceof ImageDownloadError && /HTTP 40[34]/.test(err.message)) {
        lastVariantError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastVariantError || new ImageDownloadError(`failed to download ${url}`, { url });
}

async function downloadOne(url, dest, { overwrite, timeout, retries, headers }) {
  let target;
  if (dest === null || dest === undefined || dest === "") target = path.resolve(urlFilename(url));
  else {
    const s = String(dest);
    let isDir = s.endsWith("/") || s.endsWith("\\");
    if (!isDir) { try { isDir = (await stat(s)).isDirectory(); } catch { /* not existing */ } }
    // A path with no extension that does not exist yet is treated as a folder.
    if (!isDir && !path.extname(s)) isDir = true;
    target = isDir ? path.join(s, urlFilename(url)) : s;
  }
  await mkdir(path.dirname(target), { recursive: true });
  if (!overwrite && (await existsNonEmpty(target))) return target;

  const tmp = target + ".part";
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, { headers: { ...defaultHeaders(), ...(headers || {}) }, signal: AbortSignal.timeout(timeout), redirect: "follow" });
      if (resp.status === 429 || (resp.status >= 500 && resp.status <= 504)) {
        lastError = new ImageDownloadError(`HTTP ${resp.status}`, { url });
        if (attempt < retries) {
          const ra = resp.headers.get("retry-after");
          const wait = ra && /^\d+$/.test(ra) ? Number(ra) : 1.5 * (attempt + 1);
          await sleep(Math.min(wait, 20) * 1000);
          continue;
        }
        throw lastError;
      }
      if (resp.status !== 200) throw new ImageDownloadError(`HTTP ${resp.status} for ${url}`, { url });
      const contentType = resp.headers.get("content-type") || "";
      const ctBase = contentType.split(";")[0].trim().toLowerCase();
      if (ctBase && !ALLOWED_CONTENT_PREFIXES.some((p) => ctBase.startsWith(p))) {
        throw new ImageDownloadError(`unexpected content type ${contentType} for ${url}`, { url });
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length === 0) throw new ImageDownloadError(`empty response for ${url}`, { url });
      await writeFile(tmp, buf);

      let finalTarget = target;
      const desiredExt = extensionFromContentType(contentType, path.extname(target) || extensionFromUrl(url));
      const currentExt = path.extname(target);
      if (desiredExt && ![".jpg", ".jpeg", ".png", ".gif", ".webp", ".mp4", ".bmp", ".avif"].includes(currentExt.toLowerCase())) {
        finalTarget = (currentExt ? target.slice(0, -currentExt.length) : target) + desiredExt;
      }
      await rename(tmp, finalTarget);
      return finalTarget;
    } catch (err) {
      if (err instanceof ImageDownloadError && !/HTTP (429|5\d\d)/.test(err.message)) { await safeUnlink(tmp); throw err; }
      lastError = err;
      await safeUnlink(tmp);
      if (attempt < retries) { await sleep(1500 * (attempt + 1)); continue; }
    }
  }
  throw new ImageDownloadError(`failed to download ${url}: ${lastError && lastError.message}`, { url, cause: lastError });
}

async function safeUnlink(p) { try { await unlink(p); } catch { /* ignore */ } }

/** Fetch an image into memory and return a Buffer. */
export async function fetchImage(url, { size = null, timeout = 30000, retries = 3, headers = null } = {}) {
  if (!url) throw new ImageDownloadError("empty image URL");
  const candidates = candidateUrls(url, size);
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      return await fetchOne(candidate, { timeout, retries, headers });
    } catch (err) {
      if (candidate !== candidates[candidates.length - 1] && err instanceof ImageDownloadError && /HTTP 40[34]/.test(err.message)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new ImageDownloadError(`failed to fetch ${url}`, { url });
}

async function fetchOne(url, { timeout, retries, headers }) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, { headers: { ...defaultHeaders(), ...(headers || {}) }, signal: AbortSignal.timeout(timeout), redirect: "follow" });
      if (resp.status === 200) {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length === 0) throw new ImageDownloadError(`empty response for ${url}`, { url });
        return buf;
      }
      if ((resp.status === 429 || (resp.status >= 500 && resp.status <= 504)) && attempt < retries) { await sleep(1500 * (attempt + 1)); continue; }
      throw new ImageDownloadError(`HTTP ${resp.status} for ${url}`, { url });
    } catch (err) {
      if (err instanceof ImageDownloadError && !/HTTP (429|5\d\d)/.test(err.message)) throw err;
      lastError = err;
      if (attempt < retries) { await sleep(1500 * (attempt + 1)); continue; }
    }
  }
  throw new ImageDownloadError(`failed to fetch ${url}: ${lastError && lastError.message}`, { url, cause: lastError });
}

/**
 * Download the images of many pins (async iterable or array) with bounded concurrency.
 * A metadata.jsonl manifest is appended to outDir unless metadata:false.
 */
export async function downloadPins(pins, outDir, {
  size = "orig", workers = 4, overwrite = false, metadata = true, onProgress = null, timeout = 30000, retries = 3, totalHint = null,
} = {}) {
  const outPath = path.resolve(String(outDir));
  await mkdir(outPath, { recursive: true });
  const metaPath = path.join(outPath, "metadata.jsonl");
  const results = [];
  const seen = new Set();
  const iterator = pins[Symbol.asyncIterator] ? pins[Symbol.asyncIterator]() : pins[Symbol.iterator]();
  let workersN = Math.max(1, Math.min(32, Number(workers) || 1));
  const pending = new Set();
  let exhausted = false;
  let writeChain = Promise.resolve();

  const startOne = (pin) => {
    if (pin.id && seen.has(pin.id)) return;
    if (pin.id) seen.add(pin.id);
    const promise = (async () => {
      const url = pin.imageUrl(size);
      if (!url) return record({ ok: false, pin, path: null, skipped: false, error: "pin has no image" });
      const target = path.join(outPath, pinFilename(pin, size));
      const existed = (await existsNonEmpty(target)) && !overwrite;
      try {
        const saved = await downloadImage(url, target, { overwrite, timeout, retries });
        let meta = null;
        if (metadata) {
          meta = pin.toDict(size);
          meta.local_path = saved;
          meta.ok = true;
        }
        return record({ ok: true, pin, path: saved, skipped: existed, meta });
      } catch (err) {
        return record({ ok: false, pin, path: null, skipped: false, error: err.message });
      }
    })();
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
  };

  const record = (entry) => {
    results.push(entry);
    if (entry.meta) {
      entry.meta.index = results.length;
      const line = JSON.stringify(entry.meta) + "\n";
      writeChain = writeChain.then(() => appendFile(metaPath, line, "utf8"));
    }
    if (onProgress) { try { onProgress(results.length, totalHint, entry); } catch { /* ignore */ } }
  };

  while (true) {
    while (!exhausted && pending.size < workersN * 3) {
      const n = await iterator.next();
      if (n.done) { exhausted = true; break; }
      if (n.value) startOne(n.value);
    }
    if (pending.size === 0) { if (exhausted) break; continue; }
    await Promise.race(pending);
  }
  await writeChain;
  return results;
}

export async function searchAndDownload(client, query, outDir, { limit = 50, size = "orig", workers = 4, overwrite = false, metadata = true, pageSize = 25, onProgress = null } = {}) {
  const pins = client.search(query, { limit, pageSize });
  return downloadPins(pins, outDir, { size, workers, overwrite, metadata, onProgress, totalHint: limit });
}
