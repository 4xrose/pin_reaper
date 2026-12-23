/** Data models for pins, boards and users returned by Pinterest. */

export const IMAGE_SIZE_ORDER = ["orig", "736x", "600x315", "564x", "474x", "236x", "170x", "136x136", "75x75", "60x60"];
export const RESIZABLE_SIZES = new Set(["originals", "736x", "600x315", "564x", "474x", "236x", "170x", "136x136", "75x75", "60x60"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asObj = (v) => (isObj(v) ? v : {});
const asArr = (v) => (Array.isArray(v) ? v : []);

export function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function pickImageUrl(images, size = "orig") {
  if (!isObj(images)) return null;
  const order = [];
  if (size) {
    order.push(size);
    if (size === "originals" || size === "original") order.push("orig");
    else if (size === "orig") order.push("originals");
  }
  for (const s of IMAGE_SIZE_ORDER) if (!order.includes(s)) order.push(s);
  for (const key of order) {
    const entry = images[key];
    if (isObj(entry) && entry.url) return String(entry.url);
  }
  let best = null;
  for (const entry of Object.values(images)) {
    if (isObj(entry) && entry.url) {
      const width = Number(entry.width) || 0;
      if (!best || width > best[0]) best = [width, String(entry.url)];
    }
  }
  return best ? best[1] : null;
}

function imageDims(images, url) {
  if (!isObj(images) || !url) return [null, null];
  for (const entry of Object.values(images)) {
    if (isObj(entry) && entry.url === url) return [entry.width ?? null, entry.height ?? null];
  }
  return [null, null];
}

export class Pin {
  constructor(id, raw = {}) {
    this.id = String(id ?? "");
    this.raw = raw;
  }

  static fromApi(data) {
    const raw = { ...asObj(data) };
    return new Pin(raw.id ?? "", raw);
  }

  get type() { return String(this.raw.type || "pin"); }

  get title() {
    return firstText(
      this.raw.title, this.raw.grid_title, this.raw.description, this.raw.seo_alt_text,
      this.raw.auto_alt_text, this.raw.alt_text, this.raw.unauth_on_page_description,
    );
  }

  get description() {
    return firstText(
      this.raw.description, this.raw.unauth_on_page_description, this.raw.closeup_unified_description, this.raw.grid_description,
    );
  }

  get altText() {
    return firstText(this.raw.seo_alt_text, this.raw.auto_alt_text, this.raw.alt_text);
  }

  get link() {
    for (const key of ["link", "original_link", "utm_link"]) {
      const v = this.raw[key];
      if (typeof v === "string" && v) return v;
    }
    const rich = asObj(this.raw.rich_summary);
    return rich.url || null;
  }

  get domain() {
    if (typeof this.raw.domain === "string" && this.raw.domain) return this.raw.domain;
    return String(asObj(this.raw.link_domain).id || "");
  }

  get createdAt() { return this.raw.created_at ?? null; }
  get dominantColor() { return this.raw.dominant_color ?? null; }
  get isPromoted() { return Boolean(this.raw.is_promoted || this.raw.promoted_is_lead_ad); }
  get isVideo() { return Boolean(this.raw.is_video || this.raw.videos); }

  get images() { return asObj(this.raw.images); }

  get imageSignature() { return firstText(this.raw.image_signature); }

  imageUrl(size = "orig") { return pickImageUrl(this.images, size); }

  get imageUrls() {
    const out = {};
    for (const [k, v] of Object.entries(this.images)) {
      if (isObj(v) && v.url) out[String(k)] = String(v.url);
    }
    return out;
  }

  get width() { return imageDims(this.images, this.imageUrl())[0]; }
  get height() { return imageDims(this.images, this.imageUrl())[1]; }
  get repinCount() { return Number.isInteger(this.raw.repin_count) ? this.raw.repin_count : null; }
  get reactionCounts() { return asObj(this.raw.reaction_counts); }
  get shareCount() { return Number.isInteger(this.raw.share_count) ? this.raw.share_count : null; }
  get commentCount() { return Number.isInteger(this.raw.comment_count) ? this.raw.comment_count : null; }

  get seoTitle() { return firstText(this.raw.seo_title); }
  get seoDescription() { return firstText(this.raw.seo_description); }

  get hashtags() {
    return asArr(this.raw.hashtags).filter((h) => typeof h === "string" && h.trim()).map((h) => h.trim());
  }

  get tags() {
    const seen = new Set();
    const out = [];
    for (const v of asArr(asObj(this.raw.pin_join).visual_annotation)) {
      if (typeof v === "string" && v.trim() && !seen.has(v.trim())) { seen.add(v.trim()); out.push(v.trim()); }
    }
    for (const tag of this.hashtags) {
      const t = tag.replace(/^#+/, "");
      if (t && !seen.has(t)) { seen.add(t); out.push(t); }
    }
    return out;
  }

  get taggedTopics() {
    const links = asObj(asObj(this.raw.pin_join).annotations_with_links);
    return this.tags.map((name) => ({ name, url: firstText(asObj(links[name]).url) }));
  }

  get source() {
    const rich = asObj(this.raw.rich_summary);
    return {
      site_name: firstText(rich.site_name, rich.id),
      url: firstText(rich.url, this.link),
      title: firstText(rich.title),
      favicon: firstText(rich.favicon),
      type: firstText(rich.type_name),
    };
  }

  get via() {
    const via = asObj(this.raw.via_pinner);
    if (!via.username) return null;
    return {
      username: firstText(via.username),
      full_name: firstText(via.full_name),
      follower_count: Number.isInteger(via.follower_count) ? via.follower_count : null,
      image_url: firstText(via.image_xlarge_url, via.image_medium_url, via.image_small_url),
    };
  }

  get pinner() { return asObj(this.raw.pinner); }
  get pinnerUsername() { return firstText(this.pinner.username); }
  get pinnerName() { return firstText(this.pinner.full_name, this.pinnerUsername); }
  get board() { return asObj(this.raw.board); }
  get boardName() { return firstText(this.board.name); }
  get boardUrl() { return firstText(this.board.url); }
  get boardId() { return firstText(this.board.id); }

  get videoUrl() {
    const videos = asObj(this.raw.videos);
    for (const key of ["video_list", "video_list_medium"]) {
      for (const entry of Object.values(asObj(videos[key]))) {
        if (isObj(entry) && entry.url) return String(entry.url);
      }
    }
    return null;
  }

  get pageUrl() { return `https://www.pinterest.com/pin/${this.id}/`; }

  pinnerInfo() {
    const p = this.pinner;
    return {
      username: this.pinnerUsername,
      full_name: this.pinnerName,
      follower_count: Number.isInteger(p.follower_count) ? p.follower_count : null,
      about: firstText(p.about),
      image_url: firstText(p.image_xlarge_url, p.image_large_url, p.image_medium_url, p.image_small_url),
      page_url: this.pinnerUsername ? `https://www.pinterest.com/${this.pinnerUsername}/` : "",
    };
  }

  toSummaryDict(size = "474x") {
    const pinner = this.pinner;
    return {
      id: this.id,
      title: this.title.slice(0, 180),
      image_url: this.imageUrl(size),
      image_sizes: this.imageUrls,
      page_url: this.pageUrl,
      pinner: this.pinnerUsername,
      pinner_name: this.pinnerName,
      pinner_image: firstText(pinner.image_xlarge_url, pinner.image_large_url, pinner.image_medium_url, pinner.image_small_url),
      pinner_follower_count: Number.isInteger(pinner.follower_count) ? pinner.follower_count : null,
      board: this.boardName,
      board_id: this.boardId,
      board_url: this.boardUrl,
      created_at: this.createdAt,
      width: this.width,
      height: this.height,
      dominant_color: this.dominantColor,
      tags: this.tags.slice(0, 8),
      is_promoted: this.isPromoted,
      is_video: this.isVideo,
    };
  }

  toDict(size = "orig") {
    const pinner = this.pinner;
    return {
      id: this.id,
      title: this.title.slice(0, 180),
      description: this.description.slice(0, 600),
      image_url: this.imageUrl(size),
      image_sizes: this.imageUrls,
      page_url: this.pageUrl,
      link: this.link,
      domain: this.domain,
      pinner: this.pinnerUsername,
      pinner_name: this.pinnerName,
      pinner_image: firstText(pinner.image_xlarge_url, pinner.image_large_url, pinner.image_medium_url, pinner.image_small_url),
      pinner_follower_count: Number.isInteger(pinner.follower_count) ? pinner.follower_count : null,
      board: this.boardName,
      board_id: this.boardId,
      board_url: this.boardUrl,
      created_at: this.createdAt,
      width: this.width,
      height: this.height,
      dominant_color: this.dominantColor,
      tags: this.tags.slice(0, 12),
      hashtags: this.hashtags,
      reaction_counts: this.reactionCounts,
      share_count: this.shareCount,
      is_promoted: this.isPromoted,
      is_video: this.isVideo,
      repin_count: this.repinCount,
      video_url: this.videoUrl,
    };
  }

  toDetailDict() {
    return {
      id: this.id,
      type: this.type,
      title: this.title,
      description: this.description,
      seo_title: this.seoTitle,
      seo_description: this.seoDescription,
      alt_text: this.altText,
      tags: this.tags,
      tagged_topics: this.taggedTopics,
      hashtags: this.hashtags,
      image_url: this.imageUrl("orig"),
      image_sizes: this.imageUrls,
      width: this.width,
      height: this.height,
      dominant_color: this.dominantColor,
      page_url: this.pageUrl,
      link: this.link,
      domain: this.domain,
      source: this.source,
      pinner: this.pinnerInfo(),
      via: this.via,
      board: { id: this.boardId, name: this.boardName, url: this.boardUrl },
      created_at: this.createdAt,
      repin_count: this.repinCount,
      share_count: this.shareCount,
      comment_count: this.commentCount,
      reaction_counts: this.reactionCounts,
      is_video: this.isVideo,
      video_url: this.videoUrl,
      is_promoted: this.isPromoted,
    };
  }
}

export class Board {
  constructor(id, raw = {}) {
    this.id = String(id ?? "");
    this.raw = raw;
  }

  static fromApi(data) {
    const raw = { ...asObj(data) };
    return new Board(raw.id ?? "", raw);
  }

  get name() { return firstText(this.raw.name); }
  get url() { return firstText(this.raw.url); }

  get pageUrl() {
    const url = this.url;
    if (url.startsWith("http")) return url;
    return "https://www.pinterest.com" + (url.startsWith("/") ? url : "/" + url);
  }

  get description() { return firstText(this.raw.description); }
  get pinCount() { return Number.isInteger(this.raw.pin_count) ? this.raw.pin_count : null; }
  get followerCount() { return Number.isInteger(this.raw.follower_count) ? this.raw.follower_count : null; }

  get coverUrl() {
    for (const key of ["image_cover_hd_url", "image_cover_url", "image_cover"]) {
      const v = this.raw[key];
      if (typeof v === "string" && v) return v;
    }
    const cover = this.raw.cover_pin;
    if (isObj(cover)) return pickImageUrl(asObj(cover.images), "474x");
    return null;
  }

  get owner() { return asObj(this.raw.owner); }
  get ownerUsername() { return firstText(this.owner.username); }

  toDict() {
    return {
      id: this.id,
      name: this.name,
      url: this.url,
      type: firstText(this.raw.type, "board"),
      description: this.description,
      pin_count: this.pinCount,
      follower_count: this.followerCount,
      cover_url: this.coverUrl,
      owner: this.ownerUsername,
    };
  }
}

export class User {
  constructor(username, raw = {}) {
    this.username = String(username ?? "");
    this.raw = raw;
  }

  static fromApi(data, username = "") {
    const raw = { ...asObj(data) };
    return new User(raw.username || username, raw);
  }

  get id() { return firstText(this.raw.id); }
  get fullName() { return firstText(this.raw.full_name, this.username); }
  get about() { return firstText(this.raw.about); }
  get followerCount() { return Number.isInteger(this.raw.follower_count) ? this.raw.follower_count : null; }

  get followingCount() {
    if (Number.isInteger(this.raw.following_count)) return this.raw.following_count;
    return Number.isInteger(this.raw.interest_following_count) ? this.raw.interest_following_count : null;
  }

  get pinCount() {
    for (const key of ["pin_count", "pins_done_count", "native_pin_count"]) {
      if (Number.isInteger(this.raw[key])) return this.raw[key];
    }
    return null;
  }

  get boardCount() { return Number.isInteger(this.raw.board_count) ? this.raw.board_count : null; }

  get imageUrl() {
    for (const key of ["image_xlarge_url", "image_large_url", "image_medium_url", "image_small_url"]) {
      const v = this.raw[key];
      if (typeof v === "string" && v) return v;
    }
    return null;
  }

  get website() {
    for (const key of ["listed_website_url", "website_url", "domain_url"]) {
      const v = this.raw[key];
      if (typeof v === "string" && v) return v;
    }
    return null;
  }

  get pageUrl() { return `https://www.pinterest.com/${this.username}/`; }

  toDict() {
    return {
      username: this.username,
      full_name: this.fullName,
      about: this.about,
      follower_count: this.followerCount,
      following_count: this.followingCount,
      pin_count: this.pinCount,
      board_count: this.boardCount,
      image_url: this.imageUrl,
      website: this.website,
      page_url: this.pageUrl,
    };
  }
}
