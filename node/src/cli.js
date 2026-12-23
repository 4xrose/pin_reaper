#!/usr/bin/env node
/** Command-line interface for pinreap. */

import { PinterestClient } from "./client.js";
import { downloadPins } from "./download.js";
import { PinterestError } from "./errors.js";
import { VERSION } from "./index.js";

const HELP = `pinreap ${VERSION} — Pinterest search & image download for Node.js

Usage:
  pinreap search <query...> [-n 50] [-o downloads] [--size orig] [--workers 5] [--json]
  pinreap pin <id-or-url> [-o downloads] [--size orig] [--json]
  pinreap related <id-or-url> [-n 25] [-o downloads] [--json]
  pinreap board <url-or-id> [-n 100] [-o downloads] [--json]
  pinreap user <username> [--boards] [-n 25]
  pinreap image <url> [-o downloads] [--size orig]
  pinreap web [--port 8765] [--library ./pinreap_library] [--no-browser] [--delay 0.6]

Common options:
  -n, --limit N      max pins (0 = everything)
  -o, --out DIR      output directory (default: downloads)
  --size SIZE        orig | 736x | 564x | 474x | 236x
  --workers N        parallel image downloads (default 5)
  --overwrite        re-download files that already exist
  --json             print metadata as JSON instead of downloading
  --delay SEC        minimum delay between Pinterest API calls (default 0.8)
  -h, --help         show help
  -v, --version      show version

Examples:
  pinreap search "dark fantasy art" -n 100 -o out
  pinreap pin https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/
  pinreap board https://www.pinterest.com/pinterestpredicts/swan-affair-is-your-new-favorite-aesthetic/ -n 50
  pinreap user pinterest --boards
  pinreap web
`;

const BOOL_FLAGS = new Set(["json", "overwrite", "boards", "no-browser", "help", "version", "h", "v"]);
const ALIASES = { n: "limit", o: "out", h: "help", v: "version" };

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (arg.startsWith("--") || (arg.startsWith("-") && arg.length === 2)) {
      let name = arg.replace(/^--?/, "");
      let value = null;
      const eq = name.indexOf("=");
      if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
      name = ALIASES[name] || name;
      if (BOOL_FLAGS.has(name) && value === null) { flags[name] = true; continue; }
      if (value === null) {
        if (i + 1 >= argv.length) throw new Error(`option --${name} needs a value`);
        value = argv[++i];
      }
      flags[name] = value;
    } else positionals.push(arg);
  }
  return { positionals, flags };
}

function num(v, fallback) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function makeClient(flags) {
  return new PinterestClient({ minDelay: num(flags.delay, 0.8) * 1000, timeout: 30000 });
}

function progress(done, total, res) {
  if (res.ok) process.stdout.write(`[${done}/${total ?? "?"}] ${res.skipped ? "skip" : "ok  "} ${res.path ? res.path.split(/[\\/]/).pop() : "?"}\n`);
  else process.stdout.write(`[${done}/${total ?? "?"}] FAIL ${res.error}\n`);
}

function summarize(results, outDir) {
  const ok = results.filter((r) => r.ok).length;
  const skipped = results.filter((r) => r.ok && r.skipped).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`done: ${ok} saved (${skipped} already on disk), ${failed.length} failed -> ${outDir}`);
  for (const r of failed) console.log(`  failed ${r.pin ? r.pin.id || "?" : "?"}: ${r.error}`);
  return failed.length ? 1 : 0;
}

function limitOf(flags, fallback) {
  const n = num(flags.limit, fallback);
  return n <= 0 ? null : n;
}

async function main(argv) {
  let parsed;
  try { parsed = parseArgs(argv); } catch (err) { console.error(`error: ${err.message}`); return 1; }
  const { positionals, flags } = parsed;
  const cmd = positionals[0];
  if (flags.version) { console.log(VERSION); return 0; }
  if (!cmd || flags.help || cmd === "help") { console.log(HELP); return 0; }

  const out = flags.out || "downloads";
  const size = flags.size || "orig";
  const workers = num(flags.workers, 5);

  try {
    if (cmd === "search") {
      const query = positionals.slice(1).join(" ").trim();
      if (!query) throw new Error("search needs a query");
      const client = makeClient(flags);
      const limit = limitOf(flags, 50);
      if (flags.json) {
        const pins = [];
        for await (const p of client.search(query, { limit, pageSize: num(flags["page-size"], 25) })) pins.push(p.toDict(size));
        console.log(JSON.stringify(pins, null, 2));
        return 0;
      }
      console.log(`search: ${JSON.stringify(query)} (limit ${limit ?? "all"})`);
      const res = await client.searchAndDownload(query, flags.out || "downloads", { limit, size, workers, overwrite: !!flags.overwrite, onProgress: progress, pageSize: num(flags["page-size"], 25) });
      return summarize(res, flags.out || "downloads");
    }
    if (cmd === "pin") {
      const target = positionals[1];
      if (!target) throw new Error("pin needs an id or URL");
      const client = makeClient(flags);
      const pin = await client.getPin(target);
      if (flags.json) { console.log(JSON.stringify(pin.toDict(size), null, 2)); return 0; }
      const res = await downloadPins([pin], flags.out || "downloads", { size, workers: 1, overwrite: !!flags.overwrite, onProgress: progress, totalHint: 1 });
      return summarize(res, flags.out || "downloads");
    }
    if (cmd === "related") {
      const target = positionals[1];
      if (!target) throw new Error("related needs a pin id or URL");
      const client = makeClient(flags);
      const limit = limitOf(flags, 25);
      if (flags.json) {
        const pins = [];
        for await (const p of client.related(target, { limit, pageSize: num(flags["page-size"], 25) })) pins.push(p.toDict(size));
        console.log(JSON.stringify(pins, null, 2));
        return 0;
      }
      console.log(`related: ${target}`);
      const res = await downloadPins(client.related(target, { limit, pageSize: num(flags["page-size"], 25) }), flags.out || "downloads", { size, workers, overwrite: !!flags.overwrite, onProgress: progress, totalHint: limit });
      return summarize(res, flags.out || "downloads");
    }
    if (cmd === "board") {
      const target = positionals[1];
      if (!target) throw new Error("board needs a board URL or id");
      const client = makeClient(flags);
      const limit = limitOf(flags, 100);
      if (flags.json) {
        const pins = [];
        for await (const p of client.boardPins(target, { limit, pageSize: num(flags["page-size"], 25) })) pins.push(p.toDict(size));
        console.log(JSON.stringify(pins, null, 2));
        return 0;
      }
      console.log(`board: ${target}`);
      const res = await client.boardDownload(target, flags.out || "downloads", { limit, size, workers, overwrite: !!flags.overwrite, onProgress: progress, pageSize: num(flags["page-size"], 25) });
      return summarize(res, flags.out || "downloads");
    }
    if (cmd === "user") {
      const username = positionals[1];
      if (!username) throw new Error("user needs a username");
      const client = makeClient(flags);
      const user = await client.user(username);
      const data = user.toDict();
      if (flags.boards) {
        data.boards = [];
        for await (const b of client.userBoards(username, { limit: limitOf(flags, 25) })) data.boards.push(b.toDict());
      }
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    if (cmd === "image") {
      const url = positionals[1];
      if (!url) throw new Error("image needs a URL");
      const client = makeClient(flags);
      let dest = flags.out || "downloads";
      if (!/[\\/]$/.test(dest) && !/\.[a-z0-9]{2,5}$/i.test(dest)) dest += "/";
      const saved = await client.downloadImage(url, dest, { size: flags.size || null, overwrite: !!flags.overwrite });
      console.log(saved);
      return 0;
    }
    if (cmd === "web") {
      const { runServer } = await import("./server.js");
      await runServer({
        port: num(flags.port, 8765),
        libraryDir: flags.library || "pinreap_library",
        openBrowser: !flags["no-browser"],
        minDelay: num(flags.delay, 0.6) * 1000,
      });
      return 0;
    }
    console.error(`error: unknown command ${JSON.stringify(cmd)}\n`);
    console.error(HELP);
    return 1;
  } catch (err) {
    if (err instanceof PinterestError || err instanceof Error) { console.error(`error: ${err.message}`); return 1; }
    throw err;
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
  console.error(`error: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
