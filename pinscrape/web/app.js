/* PIN REAPER web UI — no dependencies. Talks only to the local pinscrape server. */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const configEl = $("#pin-config");
  let TOKEN = "";
  try { TOKEN = JSON.parse(configEl.textContent || "{}").token || ""; } catch (_) { TOKEN = ""; }

  const api = {
    async call(path, opts = {}) {
      const method = opts.method || "GET";
      const headers = { "X-Pin-Token": TOKEN };
      if (method !== "GET") {
        headers["Content-Type"] = "application/json";
        headers["X-Requested-With"] = "pinscrape";
      }
      let resp;
      try {
        resp = await fetch(path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: "same-origin" });
      } catch (_) {
        throw new Error("The local pinscrape server is not reachable. Is the terminal still running?");
      }
      let data = null;
      try { data = await resp.json(); } catch (_) { data = null; }
      if (!resp.ok || !data || data.ok === false) {
        const msg = (data && data.error) || `Request failed (HTTP ${resp.status})`;
        const err = new Error(msg);
        err.status = resp.status;
        throw err;
      }
      return data;
    },
    get(path) { return this.call(path); },
    post(path, body) { return this.call(path, { method: "POST", body }); },
  };

  /*
   * IMPORTANT: Pinterest data is untrusted text. Never use innerHTML with it.
   * Build DOM nodes with el()/textContent and only assign image URLs that point
   * at i.pinimg.com (plus our own /api/library/file/...).
   */
  const SAFE_URL_ATTRS = new Set(["href", "src", "xlink:href", "action", "formaction"]);

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = String(v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else if (k === "dataset") Object.assign(node.dataset, v);
        else if (SAFE_URL_ATTRS.has(k)) {
          // Only allow http(s) URLs in link attributes — never javascript:/data:.
          const value = String(v).trim();
          if (/^https?:\/\//i.test(value)) node.setAttribute(k, value);
        } else node.setAttribute(k, String(v));
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const PINIMG_RE = /^https:\/\/i\.pinimg\.com\/[\w\-./%]+$/;
  const AVATAR_RE = /^https:\/\/(i|s)\.pinimg\.com\/[\w\-./%]+$/;
  function safeImg(url, allowAvatar = false) {
    if (typeof url !== "string") return null;
    const re = allowAvatar ? AVATAR_RE : PINIMG_RE;
    return re.test(url) ? url : null;
  }
  // Ask i.pinimg.com for a smaller rendition of a pin image.
  function thumbUrl(url, size = "474x") {
    if (typeof url !== "string") return null;
    const m = /^https:\/\/i\.pinimg\.com\/([^/]+)(\/.*)$/.exec(url);
    if (!m) return null;
    return `https://i.pinimg.com/${size}${m[2]}`;
  }
  // Use our local proxy-free cache? No: images are loaded straight from i.pinimg.com.

  function fmtNum(n) {
    if (typeof n !== "number" || Number.isNaN(n)) return "—";
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return String(n);
  }
  function fmtDate(s) {
    if (!s) return null;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return null;
    const abs = d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 60) return { rel: "just now", abs };
    if (diff < 3600) return { rel: `${Math.floor(diff / 60)}m ago`, abs };
    if (diff < 86400) return { rel: `${Math.floor(diff / 3600)}h ago`, abs };
    if (diff < 86400 * 30) return { rel: `${Math.floor(diff / 86400)}d ago`, abs };
    const years = Math.floor(diff / (86400 * 365));
    if (years >= 1) return { rel: years === 1 ? "1y ago" : `${years}y ago`, abs };
    return { rel: `${Math.floor(diff / (86400 * 30))}mo ago`, abs };
  }
  function reactionTotal(pin) {
    const rc = pin && pin.reaction_counts;
    if (!rc || typeof rc !== "object") return 0;
    return Object.values(rc).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);
  }

  // -------- app state --------
  const state = {
    view: "home",
    size: localStorage.getItem("pinscrape.size") || "orig",
    browse: null, // { title, sub, kind, query?, boardRef?, boardUrl?, username?, pins, cursor, loading, done, mode, selectMode, selected }
    detail: null, // { pin, related, cursor, loading, loadingMore, done, mode, size }
    saved: [], // library items
    savedKeys: new Set(), // "pinId:size" strings
    history: [], // recently viewed pins
    overlayStack: [], // open detail pins, for back navigation
  };

  // -------- toasts --------
  const toastsEl = $("#toasts");
  function toast(message, kind = "", ms = 3200) {
    const node = el("div", { class: `toast ${kind}`, text: message });
    toastsEl.append(node);
    setTimeout(() => { node.classList.add("out"); setTimeout(() => node.remove(), 300); }, ms);
  }

  // -------- saved/local library --------
  async function refreshLibrary() {
    try {
      const data = await api.get("/api/library");
      state.saved = data.items || [];
      state.savedKeys = new Set(state.saved.map((i) => `${i.pin_id}:${i.size}`));
    } catch (_) { /* non-fatal */ }
    $("#saved-count").textContent = String(state.saved.length);
    if (state.view === "saved") renderSaved();
  }
  function syncCardSaved(card) {
    const id = card.dataset.pinId;
    if (!id) return;
    const size = state.size;
    const btn = $(".card-save", card);
    if (!btn) return;
    const saved = state.savedKeys.has(`${id}:${size}`);
    btn.classList.toggle("saved", saved);
    btn.textContent = saved ? "✓" : "↓";
    btn.title = saved ? "Already saved (click to save again)" : `Save ${size} to library`;
  }

  // -------- pin cards --------
  function makeCard(pin, { compact = false, onOpen = null } = {}) {
    const card = el("article", { class: "card", tabindex: "0", role: "button", "aria-label": pin.title || "Pin" });
    card.dataset.pinId = pin.id;

    const imgWrap = el("div", { class: "card-img-wrap" });
    const img = el("img", { class: "card-img", alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" });
    const url = safeImg(thumbUrl(pin.image_url, "474x"));
    if (url) img.src = url;
    img.addEventListener("load", () => { img.classList.add("loaded"); imgWrap.classList.add("ready"); });
    img.addEventListener("error", () => { imgWrap.classList.add("ready"); img.style.minHeight = "120px"; });
    imgWrap.append(img);

    if (pin.is_video) imgWrap.append(el("span", { class: "card-badge", text: "video" }));
    else if (pin.is_promoted) imgWrap.append(el("span", { class: "card-badge", text: "ad" }));

    const overlay = el("div", { class: "card-overlay" });
    if (!compact) {
      const title = pin.title || pin.pinner_name || "Untitled pin";
      overlay.append(el("div", { class: "card-title", text: title }));
      const subBits = [];
      if (pin.pinner) subBits.push("@" + pin.pinner);
      if (pin.width && pin.height) subBits.push(`${pin.width}×${pin.height}`);
      if (subBits.length) overlay.append(el("div", { class: "card-sub", text: subBits.join(" · ") }));
      imgWrap.append(overlay);
    }

    const saveBtn = el("button", { class: "card-save", type: "button", "aria-label": "Save image to library" });
    saveBtn.addEventListener("click", (ev) => { ev.stopPropagation(); saveCardPin(card, pin, saveBtn); });
    imgWrap.append(saveBtn);
    card.append(imgWrap);
    syncCardSaved(card);

    const open = () => (onOpen ? onOpen(pin) : openPin(pin));
    card.addEventListener("click", open);
    card.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(); }
    });
    return card;
  }

  async function saveCardPin(card, pin, btn) {
    const size = state.size;
    btn.classList.add("busy");
    try {
      const data = await api.post("/api/download", { pin_id: pin.id, pin, size });
      state.savedKeys.add(`${pin.id}:${size}`);
      await refreshLibrary();
      syncCardSaved(card);
      toast(`Saved ${data.item.title || "pin"} (${size})`, "ok", 2200);
      if (state.detail && state.detail.pin.id === pin.id) refreshDetailDownloadState();
    } catch (err) {
      toast(err.message, "err", 4200);
    } finally {
      btn.classList.remove("busy");
      syncCardSaved(card);
    }
  }

  function fillGrid(gridEl, pins, opts = {}) {
    const frag = document.createDocumentFragment();
    for (const pin of pins) {
      if (opts.excludeId && pin.id === opts.excludeId) continue;
      frag.append(makeCard(pin, opts));
    }
    gridEl.append(frag);
  }

  // -------- views --------
  function setView(view) {
    state.view = view;
    $("#view-home").hidden = view !== "home";
    $("#view-browse").hidden = view !== "browse";
    $("#view-saved").hidden = view !== "saved";
    window.scrollTo({ top: 0 });
  }

  function showStatus(text, isError = false) {
    const box = $("#browse-status");
    if (!text) { box.hidden = true; box.textContent = ""; return; }
    box.hidden = false;
    box.classList.toggle("error", isError);
    box.textContent = text;
  }

  // -------- browse (search / board / user) --------
  function resetBrowse(cfg) {
    state.browse = {
      title: cfg.title || "",
      sub: cfg.sub || "",
      kind: cfg.kind,
      query: cfg.query || "",
      boardRef: cfg.boardRef || "",
      boardUrl: cfg.boardUrl || "",
      username: cfg.username || "",
      pins: [],
      cursor: null,
      loading: false,
      done: false,
      selectMode: false,
      selected: new Set(),
      user: cfg.user || null,
      boards: cfg.boards || [],
      boardsCursor: null,
    };
    $("#browse-title").textContent = state.browse.title;
    $("#browse-sub").textContent = state.browse.sub;
    $("#grid").replaceChildren();
    $("#load-more-wrap").hidden = true;
    $("#select-mode-btn").hidden = true;
    $("#select-mode-btn").textContent = "Select";
    showStatus("");
    setView("browse");
  }

  async function browseNext() {
    const b = state.browse;
    if (!b || b.loading || b.done) return;
    b.loading = true;
    $("#load-more").disabled = true;
    $("#load-more").classList.add("busy");
    $("#load-state").textContent = "Loading…";
    try {
      let data;
      if (b.kind === "search") {
        const params = new URLSearchParams({ q: b.query, limit: "25" });
        if (b.cursor) params.set("cursor", b.cursor);
        data = await api.get(`/api/search?${params}`);
      } else if (b.kind === "board") {
        const params = new URLSearchParams({ ref: b.boardRef, limit: "25" });
        if (b.cursor) params.set("cursor", b.cursor);
        data = await api.get(`/api/board?${params}`);
        if (data.board && data.board.name) {
          b.title = data.board.name;
          $("#browse-title").textContent = b.title;
          const parts = [];
          if (data.board.owner) parts.push("@" + data.board.owner);
          if (typeof data.board.pin_count === "number") parts.push(`${data.board.pin_count} pins`);
          if (typeof data.board.follower_count === "number") parts.push(`${fmtNum(data.board.follower_count)} followers`);
          if (data.board.description) parts.push(data.board.description);
          b.sub = parts.join(" · ");
          $("#browse-sub").textContent = b.sub;
        }
      } else {
        b.done = true;
        return;
      }
      const pins = (data.pins || []).filter((p) => !b.pins.some((x) => x.id === p.id));
      b.pins.push(...pins);
      b.cursor = data.cursor || null;
      b.done = !b.cursor;
      fillGrid($("#grid"), pins, {});
      $("#select-mode-btn").hidden = b.selectMode || b.pins.length === 0;
      if (b.pins.length === 0) showStatus("No pins found. Try different keywords.");
      else showStatus("");
      $("#load-more-wrap").hidden = b.done || b.pins.length === 0;
      $("#load-state").textContent = b.done ? `${b.pins.length} pins · end of results` : `${b.pins.length} pins loaded`;
      $("#browse-sub").textContent = (() => {
        const base = b.kind === "search" ? "Keyword search" : b.sub;
        return `${base}${base ? " · " : ""}${b.pins.length} pins loaded`;
      })();
    } catch (err) {
      showStatus(err.message, true);
    } finally {
      b.loading = false;
      $("#load-more").disabled = false;
      $("#load-more").classList.remove("busy");
    }
  }

  async function startSearch(query) {
    const q = String(query || "").trim().slice(0, 200);
    if (!q) { toast("Type something to search for.", "err"); return; }
    closeSuggestions();
    for (const input of [$("#search-input"), $("#hero-input")]) {
      input.value = q;
      if (document.activeElement === input) input.blur();
    }
    $("#search-input").value = q;
    resetBrowse({ kind: "search", title: `“${q}”`, sub: "Keyword search", query: q });
    history.replaceState(null, "", location.pathname + location.search);
    await browseNext();
    // Fill the wall right away so the grid scrolls.
    if (state.browse && !state.browse.done) {
      try { await browseNext(); } catch (_) { /* handled */ }
    }
  }

  async function startBoard(boardRef, boardUrl, title) {
    resetBrowse({ kind: "board", title: title || "Board", sub: "Board", boardRef, boardUrl: boardUrl || boardRef });
    await browseNext();
  }

  async function startUser(username) {
    resetBrowse({ kind: "user", title: "@" + username, sub: "Loading profile…", username });
    try {
      const data = await api.get(`/api/user/${encodeURIComponent(username)}`);
      const u = data.user;
      state.browse.user = u;
      state.browse.title = u.full_name || "@" + u.username;
      $("#browse-title").textContent = state.browse.title;
      const bits = [];
      if (u.username) bits.push("@" + u.username);
      if (typeof u.follower_count === "number") bits.push(`${fmtNum(u.follower_count)} followers`);
      if (typeof u.pin_count === "number") bits.push(`${fmtNum(u.pin_count)} pins`);
      if (typeof u.board_count === "number") bits.push(`${fmtNum(u.board_count)} boards`);
      state.browse.sub = bits.join(" · ");
      $("#browse-sub").textContent = state.browse.sub + (u.about ? ` — ${u.about}` : "");
      renderUserPage(u, data.boards || [], data.cursor);
    } catch (err) {
      showStatus(err.message, true);
    }
  }

  function renderUserPage(u, boards, cursor) {
    const grid = $("#grid");
    grid.replaceChildren();
    showStatus("");

    // profile header card
    const avatar = safeImg(u.image_url, true);
    const head = el("div", { class: "user-head" });
    if (avatar) head.append(el("img", { class: "user-avatar", src: avatar, alt: "", referrerpolicy: "no-referrer" }));
    else head.append(el("span", { class: "user-avatar avatar-fallback", text: (u.full_name || u.username || "?").slice(0, 1).toUpperCase() }));
    const headMain = el("div", { class: "user-head-main" },
      el("h2", { text: u.full_name || u.username }),
      el("p", { class: "muted small", text: "@" + u.username + (u.about ? " — " + u.about : "") }),
      el("div", { class: "user-stats" },
        el("span", { class: "tag", text: `${fmtNum(u.follower_count)} followers` }),
        el("span", { class: "tag", text: `${fmtNum(u.pin_count)} pins` }),
        el("span", { class: "tag", text: `${fmtNum(u.board_count)} boards` }),
        u.website && /^https?:\/\//i.test(u.website) ? el("a", { class: "tag", href: u.website, target: "_blank", rel: "noopener noreferrer nofollow", text: "website ↗" }) : null,
      ),
    );
    head.append(headMain);
    grid.append(el("div", { class: "user-block" }, head));

    if (boards.length) {
      grid.append(el("h3", { class: "section-h", text: `Boards (${boards.length})` }));
      const row = el("div", { class: "boards-grid" });
      for (const b of boards) {
        const cover = safeImg(b.cover_url, true);
        const card = el("button", { class: "board-card", type: "button" });
        const cw = el("div", { class: "board-cover" });
        if (cover) cw.append(el("img", { src: cover, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }));
        card.append(cw, el("div", { class: "board-name", text: b.name || "Untitled board" }),
          el("div", { class: "board-meta", text: `${fmtNum(b.pin_count)} pins${typeof b.follower_count === "number" ? " · " + fmtNum(b.follower_count) + " followers" : ""}` }));
        card.addEventListener("click", () => startBoard(b.url || b.id, b.url, b.name));
        row.append(card);
      }
      grid.append(row);
      if (cursor) {
        const more = el("button", { class: "btn", type: "button", text: "More boards" });
        more.addEventListener("click", async () => {
          more.classList.add("busy");
          try {
            const data = await api.get(`/api/user/${encodeURIComponent(u.username)}?cursor=${encodeURIComponent(cursor)}&limit=12`);
            renderUserPage(u, boards.concat(data.boards || []), data.cursor);
          } catch (err) { toast(err.message, "err"); }
          finally { more.classList.remove("busy"); }
        });
        grid.append(el("div", { class: "load-more-wrap" }, more));
      }
    } else {
      grid.append(el("div", { class: "empty" }, el("p", { text: "No public boards." })));
    }
    grid.append(el("p", { class: "muted small", style: "margin:22px 0 0" },
      "Tip: open any board above (or a board link from a pin) to browse and save its pins."));
  }

  // -------- detail overlay --------
  const overlay = $("#overlay");
  let lastFocus = null;

  function openOverlay() { overlay.hidden = false; document.body.classList.add("no-scroll"); }
  function closeOverlayIfIdle() {
    if (!overlay.hidden && !$("#lightbox")?.hidden) return;
    if (overlay.hidden) return;
    overlay.hidden = true;
    state.detail = null;
    document.body.classList.remove("no-scroll");
    if (lastFocus && document.contains(lastFocus)) { try { lastFocus.focus(); } catch (_) {} }
    lastFocus = null;
  }

  function pushRecent(pin) {
    const slim = pinToSlim(pin);
    state.history = [slim, ...state.history.filter((p) => p.id !== slim.id)].slice(0, 18);
    try { localStorage.setItem("pinscrape.recent", JSON.stringify(state.history)); } catch (_) {}
  }
  function pinToSlim(p) {
    return {
      id: p.id, title: p.title, image_url: p.image_url_sizes ? pickSize(p.image_url_sizes, "474x") : p.image_url,
      image_sizes: p.image_sizes || {}, pinner: p.pinner, pinner_name: p.pinner_name, width: p.width, height: p.height,
      is_video: !!p.is_video, is_promoted: !!p.is_promoted, board: p.board, board_url: p.board_url,
    };
  }
  function pickSize(sizes, size) {
    if (!sizes || typeof sizes !== "object") return null;
    return sizes[size] || sizes.orig || sizes.originals || Object.values(sizes)[0] || null;
  }
  function loadRecent() {
    try { state.history = JSON.parse(localStorage.getItem("pinscrape.recent") || "[]"); } catch (_) { state.history = []; }
    renderRecent();
  }
  function renderRecent() {
    const block = $("#recent-block");
    const grid = $("#recent-grid");
    grid.replaceChildren();
    if (!state.history.length) { block.hidden = true; return; }
    block.hidden = false;
    fillGrid(grid, state.history.map((p) => ({ ...p, image_url: pickSize(p.image_sizes, "236x") || p.image_url })), { compact: true });
  }

  async function openPin(pin, opts = {}) {
    if (!pin || !pin.id) return;
    if (overlay.hidden) lastFocus = document.activeElement;
    if (!opts.noStack) {
      // Remember the viewer for "previous pin".
      if (state.detail && state.detail.pin && state.detail.pin.id !== pin.id) {
        if (!opts.fromRelated) state.overlayStack.push(state.detail.pin);
      }
    } else if (opts.noStack && opts.clearStack) {
      state.overlayStack = [];
    }
    pin = normalizePin({ ...pin });
    pushRecent(pin);
    state.detail = {
      pin: { ...pin },
      related: [],
      cursor: null,
      relatedLoading: true,
      relatedDone: false,
      mode: "",
      size: state.size,
      detailLoaded: false,
      detailPromise: null,
    };
    const d = state.detail;
    openOverlay();
    $("#d-back").hidden = state.overlayStack.length === 0;
    $("#d-title").textContent = pin.title || pin.pinner_name || pin.id;
    renderDetailInfo();
    renderDetailImage();
    $("#d-related").replaceChildren();
    $("#d-related-more-wrap").hidden = true;
    $("#d-related-mode").textContent = "";
    $("#d-related-title").textContent = "Related pins";
    $("#d-body")?.scrollTo?.({ top: 0 });
    $(".sheet").scrollTop = 0;

    // Fetch the rich detail (tags, creator, board, stats, SEO). Opaque e1_ ids
    // may 404, in which case whatever the grid already gave us stays on screen.
    try {
      const res = await api.get(`/api/pin/${encodeURIComponent(pin.id)}`);
      if (state.detail === d) {
        d.pin = normalizePin({ ...pin, ...res.pin, id: pin.id });
        d.detailLoaded = true;
        renderDetailInfo();
        renderDetailImage();
      }
    } catch (err) {
      if (state.detail === d) {
        d.detailLoaded = true;
        // silently keep the summary data; only complain on a real transport error
        if (!/not found/i.test(err.message)) setRelatedTitle("Related pins");
      }
    }
    if (state.detail === d) loadRelated(true);
  }

  function currentPin() { return state.detail ? state.detail.pin : null; }

  function renderDetailImage() {
    const d = state.detail;
    if (!d) return;
    const pin = d.pin;
    const frame = $("#d-frame");
    const img = $("#d-img");
    frame.classList.remove("ready");
    const url = safeImg(pickSize(pin.image_sizes, d.size) || pin.image_url);
    img.onload = () => frame.classList.add("ready");
    img.onerror = () => frame.classList.add("ready");
    if (url) img.src = url; else img.removeAttribute("src");
    img.alt = pin.title ? String(pin.title).slice(0, 200) : "Pin image";
    $("#d-loading").textContent = url ? "Loading image…" : "No preview available";

    // sizes
    const sizesEl = $("#d-sizes");
    sizesEl.replaceChildren();
    const sizes = pin.image_sizes && typeof pin.image_sizes === "object" ? pin.image_sizes : {};
    const order = ["orig", "736x", "474x", "236x"];
    const shown = order.filter((s) => sizes[s] || (s === "orig" && pin.image_url));
    for (const s of shown) {
      const btn = el("button", { class: `size-chip${s === d.size ? " active" : ""}`, type: "button", text: s === "orig" ? "original" : s });
      btn.addEventListener("click", () => { d.size = s; renderDetailImage(); refreshDetailDownloadState(); });
      sizesEl.append(btn);
    }
  }

  function refreshDetailDownloadState() {
    const d = state.detail;
    if (!d) return;
    const btn = $("#d-download");
    const saved = state.savedKeys.has(`${d.pin.id}:${d.size}`);
    btn.textContent = saved ? "Saved ✓ (download again)" : `Download ${d.size === "orig" ? "original" : d.size}`;
  }

  // Grid summaries and the detailed payload differ in shape (e.g. pinner is a
  // string in search results, an object in the pin endpoint). Make them match.
  function normalizePin(pin) {
    if (!pin || typeof pin !== "object") return pin;
    if (typeof pin.pinner === "string") {
      pin.pinner = {
        username: pin.pinner,
        full_name: pin.pinner_name || pin.pinner,
        image_url: pin.pinner_image || "",
        follower_count: typeof pin.pinner_follower_count === "number" ? pin.pinner_follower_count : null,
        about: "",
      };
    }
    if (typeof pin.board === "string") {
      pin.board = { name: pin.board, url: pin.board_url || "", id: pin.board_id || "" };
    }
    if (!pin.image_sizes && pin.image_url) pin.image_sizes = { orig: pin.image_url };
    if (!Array.isArray(pin.tags)) pin.tags = [];
    return pin;
  }

  function renderDetailInfo() {
    const d = state.detail;
    if (!d) return;
    const pin = normalizePin(d.pin);

    // title + desc
    const titleEl = $("#d-title");
    if (pin.title) { titleEl.textContent = pin.title; titleEl.classList.remove("none"); }
    else { titleEl.textContent = "Untitled pin"; titleEl.classList.add("none"); }
    const descEl = $("#d-desc");
    descEl.textContent = pin.description || pin.alt_text || "";
    descEl.hidden = !descEl.textContent;

    // stats
    const stats = $("#d-stats");
    stats.replaceChildren();
    const saves = pin.repin_count;
    const reactions = reactionTotal(pin);
    const shares = pin.share_count;
    const likes = typeof reactions === "number" && reactions > 0 ? reactions : null;
    stat("Saves", typeof saves === "number" ? fmtNum(saves) : "—");
    stat("Reactions", likes !== null ? fmtNum(likes) : "—");
    stat("Shares", typeof shares === "number" ? fmtNum(shares) : "—");
    stat("Size", pin.width && pin.height ? `${pin.width}×${pin.height}` : "—");
    function stat(label, value) {
      stats.append(el("div", { class: "stat" }, el("b", { text: value }), el("span", { text: label })));
    }

    // tags
    const tagsEl = $("#d-tags");
    tagsEl.replaceChildren();
    const topics = Array.isArray(pin.tagged_topics) ? pin.tagged_topics : [];
    const tags = (topics.length ? topics.map((t) => ({ name: t.name, url: t.url })) : (pin.tags || []).map((t) => ({ name: t, url: "" })));
    if (!tags.length) tagsEl.append(el("span", { class: "muted small", text: "No topic tags on this pin." }));
    for (const t of tags) {
      const name = String(t.name || "").trim();
      if (!name) continue;
      // Clicking a tag searches it — a quick way to explore the theme.
      const btn = el("button", { class: "tag", type: "button", text: "#" + name.replace(/^#/, "") });
      btn.addEventListener("click", () => { closeDetail(); startSearch(name); });
      tagsEl.append(btn);
    }

    // creator
    const creatorEl = $("#d-creator");
    creatorEl.replaceChildren();
    const p = pin.pinner || {};
    if (p.username) {
      const av = safeImg(p.image_url, true);
      const avEl = av ? el("img", { src: av, alt: "", referrerpolicy: "no-referrer", loading: "lazy" })
        : el("span", { class: "avatar-fallback", text: (p.full_name || p.username || "?").slice(0, 1).toUpperCase() });
      const viewBtn = el("button", { class: "btn tiny", type: "button", text: "View profile" });
      viewBtn.addEventListener("click", () => { closeDetail(); startUser(p.username); });
      creatorEl.append(avEl, el("div", { class: "creator-main" },
        el("div", { class: "creator-name", text: p.full_name || p.username }),
        el("div", { class: "creator-sub", text: "@" + p.username + (typeof p.follower_count === "number" ? ` · ${fmtNum(p.follower_count)} followers` : "") + (p.about ? ` · ${p.about}` : "") }),
      ), viewBtn);
      creatorEl.classList.add("clickable");
    } else {
      creatorEl.append(el("span", { class: "muted small", text: "Creator hidden for this pin." }));
    }

    // board
    const boardEl = $("#d-board");
    boardEl.replaceChildren();
    const b = pin.board || {};
    if (b.name || b.id) {
      const viewBtn = el("button", { class: "btn tiny", type: "button", text: "Open board" });
      viewBtn.addEventListener("click", () => { closeDetail(); startBoard(b.url || b.id, b.url, b.name || "Board"); });
      boardEl.append(el("div", { class: "board-line" },
        el("div", null, el("div", { class: "creator-name", text: b.name || "Untitled board" }),
          el("div", { class: "creator-sub", text: b.url || "" })), viewBtn));
    } else {
      boardEl.append(el("span", { class: "muted small", text: "Not on a public board." }));
    }

    // meta details
    const meta = $("#d-meta");
    meta.replaceChildren();
    const rows = [];
    const when = fmtDate(pin.created_at);
    if (when) rows.push(["Uploaded", el("span", null, `${when.abs} `, el("span", { class: "muted", text: `(${when.rel})` }))]);
    else rows.push(["Uploaded", el("span", { class: "none", text: "unknown" })]);
    if (pin.domain) rows.push(["Domain", pin.domain === "Uploaded by user" ? el("span", { class: "none", text: "Uploaded directly" }) : document.createTextNode(pin.domain)]);
    if (pin.link && /^https?:\/\//i.test(pin.link)) rows.push(["Source link", el("a", { href: pin.link, target: "_blank", rel: "noopener noreferrer nofollow", text: truncate(pin.link, 64) })]);
    else if (pin.link) rows.push(["Source link", el("span", { class: "none", text: truncate(pin.link, 64) })]);
    else rows.push(["Source link", el("span", { class: "none", text: "none" })]);
    if (pin.board && pin.board.url) rows.push(["Board URL", el("code", { text: pin.board.url })]);
    if (pin.dominant_color) {
      const sw = el("span", { class: "swatch" });
      sw.style.background = pin.dominant_color;
      rows.push(["Dominant color", el("span", null, sw, el("code", { text: pin.dominant_color }))]);
    }
    const full = pickSize(pin.image_sizes, "orig") || pin.image_url;
    if (full) rows.push(["Image host", el("code", { text: "i.pinimg.com" })]);
    rows.push(["Pin ID", el("code", { text: pin.id })]);
    if (pin.via && pin.via.username) rows.push(["Saved via", el("span", { text: `@${pin.via.username}${pin.via.full_name ? " (" + pin.via.full_name + ")" : ""}` })]);

    for (const [k, v] of rows) meta.append(el("dt", { text: k }), el("dd", null, v));

    // SEO
    if (pin.seo_description) {
      $("#d-seo-block").hidden = false;
      $("#d-seo").textContent = pin.seo_description;
    } else {
      $("#d-seo-block").hidden = true;
    }
    refreshDetailDownloadState();
  }

  function truncate(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + "…" : s; }

  async function loadRelated(reset) {
    const d = state.detail;
    if (!d) return;
    if (!reset && (d.relatedLoading || d.relatedDone)) return;
    if (reset) { d.related = []; d.cursor = null; d.relatedDone = false; $("#d-related").replaceChildren(); }
    d.relatedLoading = true;
    $("#d-related-more-wrap").hidden = true;
    try {
      const params = new URLSearchParams({ limit: "24" });
      if (d.cursor) params.set("cursor", d.cursor);
      // Fallback query for opaque ids that the related endpoint cannot open.
      const fallback = [d.pin.title, ...(d.pin.tags || []).slice(0, 2), d.pin.board && d.pin.board.name].filter(Boolean).join(" ").slice(0, 120);
      if (fallback) params.set("q", fallback);
      params.set("exclude", d.pin.id);
      const data = await api.get(`/api/related/${encodeURIComponent(d.pin.id)}?${params}`);
      if (state.detail !== d) return;
      d.mode = data.mode;
      d.cursor = data.cursor || null;
      d.relatedDone = !d.cursor;
      const known = new Set(d.related.map((p) => p.id));
      const fresh = (data.pins || []).filter((p) => p.id !== d.pin.id && !known.has(p.id));
      d.related.push(...fresh);
      // Clicking a related pin opens it and remembers the current one for "Back".
      fillGrid($("#d-related"), fresh, { compact: false, onOpen: (pin) => openPin(pin, { fromRelated: false }) });
      const modeText = data.mode === "similar" ? "Similar pins (by title + tags)" : "Pins related to this one";
      setRelatedTitle(d.related.length ? `Related pins` : "No related pins found");
      $("#d-related-mode").textContent = modeText;
      if (d.related.length === 0 && d.mode === "similar") {
        $("#d-related").append(el("div", { class: "empty" }, el("p", { text: "Pinterest had nothing similar for this pin." })));
      }
      $("#d-related-more-wrap").hidden = d.relatedDone || d.related.length === 0;
    } catch (err) {
      if (state.detail !== d) return;
      setRelatedTitle("Related pins unavailable");
      $("#d-related-mode").textContent = err.message;
      d.relatedDone = true;
    } finally {
      if (state.detail === d) d.relatedLoading = false;
    }
  }
  function setRelatedTitle(t) { const n = $("#d-related-title"); if (n) n.textContent = t; }

  function closeDetail() {
    if (overlay.hidden) return;
    overlay.hidden = true;
    state.detail = null;
    state.overlayStack = [];
    if (lightboxHidden()) document.body.classList.remove("no-scroll");
    if (lastFocus && document.contains(lastFocus)) { try { lastFocus.focus(); } catch (_) {} }
    lastFocus = null;
  }
  function lightboxHidden() { const lb = $("#lightbox"); return !lb || lb.hidden; }

  function stepDetail(delta) {
    const d = state.detail;
    if (!d) return;
    const b = state.browse;
    if (!b || !b.pins || b.pins.length < 2) return;
    const idx = b.pins.findIndex((p) => p.id === d.pin.id);
    if (idx < 0) return;
    const next = b.pins[idx + delta];
    if (!next) { toast(delta > 0 ? "That was the last pin in the list." : "That was the first pin in the list.", "", 1600); return; }
    openPin(next, { noStack: true });
  }

  function detailDownload() {
    const d = state.detail;
    if (!d) return;
    const btn = $("#d-download");
    if (btn.classList.contains("busy")) return;
    btn.classList.add("busy");
    api.post("/api/download", { pin_id: d.pin.id, pin: d.pin, size: d.size })
      .then(async (data) => {
        toast(`Saved ${data.item.title || "pin"} (${d.size}) to your library`, "ok", 2400);
        await refreshLibrary();
        refreshDetailDownloadState();
        $$(`#grid .card[data-pin-id="${cssEscape(d.pin.id)}"], #d-related .card[data-pin-id="${cssEscape(d.pin.id)}"], #saved-grid .card[data-pin-id="${cssEscape(d.pin.id)}"]`).forEach(syncCardSaved);
      })
      .catch((err) => toast(err.message, "err", 4500))
      .finally(() => btn.classList.remove("busy"));
  }
  function cssEscape(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"); }

  // -------- saved view --------
  function renderSaved() {
    const grid = $("#saved-grid");
    grid.replaceChildren();
    const items = state.saved || [];
    $("#saved-empty").hidden = items.length > 0;
    const bytes = items.reduce((a, b) => a + (b.bytes || 0), 0);
    $("#saved-sub").textContent = items.length ? `${items.length} images · ${(bytes / 1048576).toFixed(1)} MB on disk` : "Nothing saved yet";
    for (const item of items) {
      const card = el("article", { class: "card saved-card" });
      card.dataset.pinId = item.pin_id || "";
      const wrap = el("div", { class: "card-img-wrap" });
      const img = el("img", { class: "card-img", alt: item.title || "Saved image", loading: "lazy", decoding: "async" });
      img.src = `/api/library/file/${encodeURIComponent(item.file)}`;
      img.addEventListener("load", () => { img.classList.add("loaded"); wrap.classList.add("ready"); });
      img.addEventListener("error", () => wrap.classList.add("ready"));
      wrap.append(img);
      wrap.addEventListener("click", () => openLightbox(item));
      card.append(wrap, el("div", { class: "saved-meta" },
        el("div", { class: "saved-title", title: item.title || "", text: item.title || "Untitled pin" }),
        el("div", { class: "saved-name", title: item.file, text: `${item.file}` }),
        el("div", { class: "saved-actions" },
          el("button", { class: "btn", type: "button", text: "View", onclick: () => openLightbox(item) }),
          el("button", { class: "btn ghost", type: "button", text: "Pin", onclick: () => openPin(restorePinFromItem(item)) }),
          el("button", { class: "btn ghost danger", type: "button", text: "Delete", onclick: () => deleteSaved(item) }),
        ),
      ));
      grid.append(card);
    }
  }
  function restorePinFromItem(item) {
    return {
      id: item.pin_id, title: item.title, image_url: item.image_url, image_sizes: item.image_url ? { [item.size || "orig"]: item.image_url } : {},
      pinner: item.pinner, pinner_name: item.pinner_name, width: item.width, height: item.height,
      board: { name: "", url: "" }, is_video: false, is_promoted: false,
    };
  }
  async function deleteSaved(item) {
    if (!confirm(`Delete “${item.file}” from your library? This removes the file from disk.`)) return;
    try {
      await api.call(`/api/library/file/${encodeURIComponent(item.file)}`, { method: "DELETE" });
      toast("Deleted.", "ok", 1600);
      await refreshLibrary();
      renderSaved();
    } catch (err) { toast(err.message, "err"); }
  }

  function openLightbox(item) {
    const lb = $("#lightbox");
    $("#lightbox-img").src = `/api/library/file/${encodeURIComponent(item.file)}`;
    $("#lightbox-img").alt = item.title || "";
    $("#lightbox-cap").textContent = `${item.file} · ${(item.bytes / 1024).toFixed(0)} KB${item.width && item.height ? ` · ${item.width}×${item.height}` : ""}${item.pinner ? ` · @${item.pinner}` : ""}`;
    lb.hidden = false;
    document.body.classList.add("no-scroll");
  }
  function closeLightbox() {
    $("#lightbox").hidden = true;
    $("#lightbox-img").removeAttribute("src");
    if (overlay.hidden) document.body.classList.remove("no-scroll");
  }

  // -------- suggestions --------
  let suggestTimer = null, suggestAbort = 0;
  const suggestEl = $("#suggestions");
  function closeSuggestions() {
    clearTimeout(suggestTimer);
    suggestAbort += 1; // invalidate any in-flight suggestion fetch
    suggestEl.hidden = true;
    suggestEl.replaceChildren();
  }
  function bindSuggest(input) {
    input.addEventListener("input", () => {
      clearTimeout(suggestTimer);
      const val = input.value.trim();
      if (val.length < 2) { closeSuggestions(); return; }
      const seq = ++suggestAbort;
      suggestTimer = setTimeout(async () => {
        try {
          const data = await api.get(`/api/suggest?q=${encodeURIComponent(val)}`);
          if (seq !== suggestAbort) return;
          const list = data.suggestions || [];
          suggestEl.replaceChildren();
          if (!list.length) { suggestEl.hidden = true; return; }
          for (const s of list) {
            const li = el("li", { text: s });
            li.addEventListener("mousedown", (ev) => { ev.preventDefault(); closeSuggestions(); startSearch(s); });
            suggestEl.append(li);
          }
          suggestEl.hidden = false;
        } catch (_) { closeSuggestions(); }
      }, 220);
    });
    input.addEventListener("blur", () => setTimeout(closeSuggestions, 120));
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { closeSuggestions(); input.blur(); }
    });
  }

  // -------- wiring --------
  function init() {
    // restore size
    const sizeSel = $("#size-select");
    if (!["orig", "736x", "474x", "236x"].includes(state.size)) state.size = "orig";
    sizeSel.value = state.size;
    sizeSel.addEventListener("change", () => {
      state.size = sizeSel.value;
      try { localStorage.setItem("pinscrape.size", state.size); } catch (_) {}
      $$(".card").forEach(syncCardSaved);
    });

    // search bars
    $("#search-form").addEventListener("submit", (ev) => { ev.preventDefault(); closeSuggestions(); $("#search-input").blur(); startSearch($("#search-input").value); });
    $("#hero-form").addEventListener("submit", (ev) => { ev.preventDefault(); closeSuggestions(); $("#hero-input").blur(); startSearch($("#hero-input").value); });
    bindSuggest($("#search-input"));
    bindSuggest($("#hero-input"));
    $$(".chip").forEach((c) => c.addEventListener("click", () => startSearch(c.dataset.q || c.textContent)));

    // nav
    $("#brand").addEventListener("click", () => { setView("home"); loadRecent(); });
    $("#nav-saved").addEventListener("click", async () => { setView("saved"); await refreshLibrary(); renderSaved(); });
    $("#saved-refresh").addEventListener("click", async () => { await refreshLibrary(); renderSaved(); });
    $("#back-btn").addEventListener("click", () => { setView("home"); loadRecent(); });
    $("#clear-recent").addEventListener("click", () => {
      state.history = [];
      try { localStorage.removeItem("pinscrape.recent"); } catch (_) {}
      renderRecent();
    });

    // load more
    $("#load-more").addEventListener("click", () => browseNext());
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) if (entry.isIntersecting) browseNext();
    }, { rootMargin: "600px 0px" });
    io.observe($("#sentinel"));

    // detail overlay
    $("#d-close").addEventListener("click", closeDetail);
    $("#overlay-backdrop").addEventListener("click", closeDetail);
    $("#d-prev").addEventListener("click", () => stepDetail(-1));
    $("#d-next").addEventListener("click", () => stepDetail(1));
    $("#d-back").addEventListener("click", () => {
      const prev = state.overlayStack.pop();
      if (prev) openPin(prev, { noStack: true });
      else $("#d-back").hidden = true;
    });
    $("#d-download").addEventListener("click", detailDownload);
    $("#d-open").addEventListener("click", () => {
      const d = state.detail; if (!d) return;
      const url = safeImg(pickSize(d.pin.image_sizes, d.size) || d.pin.image_url);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    });
    $("#d-copy").addEventListener("click", async () => {
      const d = state.detail; if (!d) return;
      const url = safeImg(pickSize(d.pin.image_sizes, d.size) || d.pin.image_url);
      if (!url) return;
      try { await navigator.clipboard.writeText(url); toast("Image URL copied.", "ok", 1600); }
      catch (_) { toast("Clipboard is blocked here — use “Open original”.", "err", 2800); }
    });
    $("#d-related-more").addEventListener("click", () => loadRelated(false));

    // lightbox
    $("#lightbox-close").addEventListener("click", closeLightbox);
    $("#lightbox-backdrop").addEventListener("click", closeLightbox);

    // keyboard
    document.addEventListener("keydown", (ev) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName || "");
      const lb = $("#lightbox");
      if (!lb.hidden) { if (ev.key === "Escape") { ev.preventDefault(); closeLightbox(); } return; }
      if (!overlay.hidden) {
        if (ev.key === "Escape") { ev.preventDefault(); closeDetail(); }
        else if (ev.key === "ArrowLeft" && !typing) { ev.preventDefault(); stepDetail(-1); }
        else if (ev.key === "ArrowRight" && !typing) { ev.preventDefault(); stepDetail(1); }
        return;
      }
      if (ev.key === "/" && !typing && state.view !== "home") { ev.preventDefault(); $("#search-input").focus(); $("#search-input").select(); }
      else if (ev.key === "/" && !typing) { ev.preventDefault(); $("#hero-input").focus(); }
    });

    loadRecent();
    refreshLibrary();
    setView("home");
  }

  document.addEventListener("DOMContentLoaded", init);
})();
