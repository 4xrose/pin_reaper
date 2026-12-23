"""Data models for pins, boards and users returned by Pinterest."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional

# Ordered from best to smallest. Used when picking an image variant.
IMAGE_SIZE_ORDER = (
    "orig",
    "736x",
    "600x315",
    "564x",
    "474x",
    "236x",
    "170x",
    "136x136",
    "75x75",
    "60x60",
)

# Sizes we are allowed to splice into an i.pinimg.com URL.
RESIZABLE_SIZES = frozenset(
    {"originals", "736x", "600x315", "564x", "474x", "236x", "170x", "136x136", "75x75", "60x60"}
)


def _first_text(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _as_list(value: Any) -> List[Any]:
    return value if isinstance(value, list) else []


def pick_image_url(images: Mapping[str, Any], size: str = "orig") -> Optional[str]:
    """Pick the best image URL from a Pinterest ``images`` mapping.

    ``size`` is tried first (``orig``, ``736x``, ``564x``, ``474x``, ``236x`` ...);
    if that variant is missing, the next best available one is used.
    """
    if not isinstance(images, Mapping):
        return None

    order: List[str] = []
    if size:
        order.append(size)
        if size in ("originals", "original"):
            order.append("orig")
        elif size == "orig":
            order.append("originals")
    order.extend(s for s in IMAGE_SIZE_ORDER if s not in order)

    for key in order:
        entry = images.get(key)
        if isinstance(entry, dict) and entry.get("url"):
            return str(entry["url"])

    # Unknown key not in our order list: pick the one with the largest width.
    best = None
    for entry in images.values():
        if isinstance(entry, dict) and entry.get("url"):
            width = entry.get("width") or 0
            if best is None or width > best[0]:
                best = (width, str(entry["url"]))
    return best[1] if best else None


def _image_dims(images: Mapping[str, Any], url: Optional[str]) -> tuple[Optional[int], Optional[int]]:
    if not isinstance(images, Mapping) or not url:
        return None, None
    for entry in images.values():
        if isinstance(entry, dict) and entry.get("url") == url:
            return entry.get("width"), entry.get("height")
    return None, None


@dataclass
class Pin:
    """A single Pinterest pin (image post)."""

    id: str
    raw: Dict[str, Any] = field(default_factory=dict)

    # --- construction -------------------------------------------------
    @classmethod
    def from_api(cls, data: Mapping[str, Any]) -> "Pin":
        data = dict(data or {})
        return cls(id=str(data.get("id") or ""), raw=data)

    # --- basic fields -------------------------------------------------
    @property
    def type(self) -> str:
        return str(self.raw.get("type") or "pin")

    @property
    def title(self) -> str:
        """Display title, falling back to description and alt text."""
        return _first_text(
            self.raw.get("title"),
            self.raw.get("grid_title"),
            self.raw.get("description"),
            self.raw.get("seo_alt_text"),
            self.raw.get("auto_alt_text"),
            self.raw.get("alt_text"),
            self.raw.get("unauth_on_page_description"),
        )

    @property
    def description(self) -> str:
        return _first_text(
            self.raw.get("description"),
            self.raw.get("unauth_on_page_description"),
            self.raw.get("closeup_unified_description"),
            self.raw.get("grid_description"),
        )

    @property
    def alt_text(self) -> str:
        return _first_text(self.raw.get("seo_alt_text"), self.raw.get("auto_alt_text"), self.raw.get("alt_text"))

    @property
    def link(self) -> Optional[str]:
        for key in ("link", "original_link", "utm_link"):
            value = self.raw.get(key)
            if isinstance(value, str) and value:
                return value
        rich = _as_dict(self.raw.get("rich_summary"))
        return rich.get("url") or None

    @property
    def domain(self) -> str:
        value = self.raw.get("domain")
        if isinstance(value, str) and value:
            return value
        link_domain = _as_dict(self.raw.get("link_domain")).get("id")
        return str(link_domain or "")

    @property
    def created_at(self) -> Optional[str]:
        return self.raw.get("created_at")

    @property
    def dominant_color(self) -> Optional[str]:
        return self.raw.get("dominant_color")

    @property
    def is_promoted(self) -> bool:
        return bool(self.raw.get("is_promoted") or self.raw.get("promoted_is_lead_ad"))

    @property
    def width(self) -> Optional[int]:
        return _image_dims(self.images, self.image_url())[0]

    @property
    def height(self) -> Optional[int]:
        return _image_dims(self.images, self.image_url())[1]

    @property
    def repin_count(self) -> Optional[int]:
        value = self.raw.get("repin_count")
        return value if isinstance(value, int) else None

    @property
    def reaction_counts(self) -> Dict[str, Any]:
        return _as_dict(self.raw.get("reaction_counts"))

    @property
    def share_count(self) -> Optional[int]:
        value = self.raw.get("share_count")
        return value if isinstance(value, int) else None

    @property
    def comment_count(self) -> Optional[int]:
        value = self.raw.get("comment_count")
        return value if isinstance(value, int) else None

    @property
    def is_video(self) -> bool:
        return bool(self.raw.get("is_video") or self.raw.get("videos"))

    # --- text and tags --------------------------------------------------
    @property
    def seo_title(self) -> str:
        return _first_text(self.raw.get("seo_title"))

    @property
    def seo_description(self) -> str:
        return _first_text(self.raw.get("seo_description"))

    @property
    def hashtags(self) -> List[str]:
        return [str(h).strip() for h in _as_list(self.raw.get("hashtags")) if isinstance(h, (str, int)) and str(h).strip()]

    @property
    def tags(self) -> List[str]:
        """Topic tags Pinterest associates with the pin (visual annotations + hashtags)."""
        seen: Dict[str, None] = {}
        annotations = _as_list(_as_dict(self.raw.get("pin_join")).get("visual_annotation"))
        for value in annotations:
            if isinstance(value, str) and value.strip():
                seen.setdefault(value.strip(), None)
        for tag in self.hashtags:
            seen.setdefault(tag.lstrip("#"), None)
        return list(seen.keys())

    @property
    def tagged_topics(self) -> List[Dict[str, str]]:
        """Tags with their Pinterest topic URLs, when available."""
        links = _as_dict(_as_dict(self.raw.get("pin_join")).get("annotations_with_links"))
        result: List[Dict[str, str]] = []
        for name in self.tags:
            entry = _as_dict(links.get(name))
            result.append({"name": name, "url": _first_text(entry.get("url"))})
        return result

    @property
    def source(self) -> Dict[str, str]:
        """Where the pin was originally saved from, when Pinterest reports it."""
        rich = _as_dict(self.raw.get("rich_summary"))
        return {
            "site_name": _first_text(rich.get("site_name"), rich.get("id")),
            "url": _first_text(rich.get("url"), self.link),
            "title": _first_text(rich.get("title")),
            "favicon": _first_text(rich.get("favicon")),
            "type": _first_text(rich.get("type_name")),
        }

    @property
    def via(self) -> Optional[Dict[str, Any]]:
        """The user this pin was saved from, if any."""
        via = _as_dict(self.raw.get("via_pinner"))
        if not via.get("username"):
            return None
        return {
            "username": _first_text(via.get("username")),
            "full_name": _first_text(via.get("full_name")),
            "follower_count": via.get("follower_count") if isinstance(via.get("follower_count"), int) else None,
            "image_url": _first_text(via.get("image_xlarge_url"), via.get("image_medium_url"), via.get("image_small_url")),
        }

    # --- related objects ----------------------------------------------
    @property
    def pinner(self) -> Dict[str, Any]:
        return _as_dict(self.raw.get("pinner"))

    @property
    def pinner_username(self) -> str:
        return _first_text(self.pinner.get("username"))

    @property
    def pinner_name(self) -> str:
        return _first_text(self.pinner.get("full_name"), self.pinner_username)

    @property
    def board(self) -> Dict[str, Any]:
        return _as_dict(self.raw.get("board"))

    @property
    def board_name(self) -> str:
        return _first_text(self.board.get("name"))

    @property
    def board_url(self) -> str:
        return _first_text(self.board.get("url"))

    @property
    def board_id(self) -> str:
        return _first_text(self.board.get("id"))

    # --- images -------------------------------------------------------
    @property
    def images(self) -> Dict[str, Any]:
        """Mapping of size key -> ``{"url", "width", "height"}``."""
        return _as_dict(self.raw.get("images"))

    @property
    def image_signature(self) -> str:
        return _first_text(self.raw.get("image_signature"))

    def image_url(self, size: str = "orig") -> Optional[str]:
        """Return the image URL for ``size`` (best available fallback)."""
        return pick_image_url(self.images, size)

    @property
    def image_urls(self) -> Dict[str, str]:
        """All available variants as ``{size: url}``."""
        return {
            str(k): str(v["url"])
            for k, v in self.images.items()
            if isinstance(v, dict) and v.get("url")
        }

    @property
    def video_url(self) -> Optional[str]:
        videos = _as_dict(self.raw.get("videos"))
        for key in ("video_list", "video_list_medium"):
            entries = _as_dict(videos.get(key))
            for entry in entries.values():
                if isinstance(entry, dict) and entry.get("url"):
                    return str(entry["url"])
        return None

    # --- serialization ------------------------------------------------
    @property
    def page_url(self) -> str:
        return f"https://www.pinterest.com/pin/{self.id}/"

    def to_summary_dict(self, size: str = "474x") -> Dict[str, Any]:
        """Lightweight grid-card payload (used for search / board / related lists)."""
        pinner = self.pinner
        return {
            "id": self.id,
            "title": self.title[:180],
            "image_url": self.image_url(size),
            "image_sizes": self.image_urls,
            "page_url": self.page_url,
            "pinner": self.pinner_username,
            "pinner_name": self.pinner_name,
            "pinner_image": _first_text(
                pinner.get("image_xlarge_url"), pinner.get("image_large_url"), pinner.get("image_medium_url"), pinner.get("image_small_url")
            ),
            "pinner_follower_count": pinner.get("follower_count") if isinstance(pinner.get("follower_count"), int) else None,
            "board": self.board_name,
            "board_id": self.board_id,
            "board_url": self.board_url,
            "created_at": self.created_at,
            "width": self.width,
            "height": self.height,
            "dominant_color": self.dominant_color,
            "tags": self.tags[:8],
            "is_promoted": self.is_promoted,
            "is_video": self.is_video,
        }

    def to_dict(self, size: str = "orig") -> Dict[str, Any]:
        pinner = self.pinner
        return {
            "id": self.id,
            "title": self.title[:180],
            "description": self.description[:600],
            "image_url": self.image_url(size),
            "image_sizes": self.image_urls,
            "page_url": self.page_url,
            "link": self.link,
            "domain": self.domain,
            "pinner": self.pinner_username,
            "pinner_name": self.pinner_name,
            "pinner_image": _first_text(
                pinner.get("image_xlarge_url"), pinner.get("image_large_url"), pinner.get("image_medium_url"), pinner.get("image_small_url")
            ),
            "pinner_follower_count": pinner.get("follower_count") if isinstance(pinner.get("follower_count"), int) else None,
            "board": self.board_name,
            "board_id": self.board_id,
            "board_url": self.board_url,
            "created_at": self.created_at,
            "width": self.width,
            "height": self.height,
            "dominant_color": self.dominant_color,
            "tags": self.tags[:12],
            "hashtags": self.hashtags,
            "reaction_counts": self.reaction_counts,
            "share_count": self.share_count,
            "is_promoted": self.is_promoted,
            "is_video": self.is_video,
            "repin_count": self.repin_count,
            "video_url": self.video_url,
        }

    def pinner_info(self) -> Dict[str, Any]:
        p = self.pinner
        return {
            "username": self.pinner_username,
            "full_name": self.pinner_name,
            "follower_count": p.get("follower_count") if isinstance(p.get("follower_count"), int) else None,
            "about": _first_text(p.get("about")),
            "image_url": _first_text(p.get("image_xlarge_url"), p.get("image_large_url"), p.get("image_medium_url"), p.get("image_small_url")),
            "page_url": f"https://www.pinterest.com/{self.pinner_username}/" if self.pinner_username else "",
        }

    def to_detail_dict(self) -> Dict[str, Any]:
        """Everything the web UI shows in the pin detail view."""
        return {
            "id": self.id,
            "type": self.type,
            "title": self.title,
            "description": self.description,
            "seo_title": self.seo_title,
            "seo_description": self.seo_description,
            "alt_text": self.alt_text,
            "tags": self.tags,
            "tagged_topics": self.tagged_topics,
            "hashtags": self.hashtags,
            "image_url": self.image_url("orig"),
            "image_sizes": self.image_urls,
            "width": self.width,
            "height": self.height,
            "dominant_color": self.dominant_color,
            "page_url": self.page_url,
            "link": self.link,
            "domain": self.domain,
            "source": self.source,
            "pinner": self.pinner_info(),
            "via": self.via,
            "board": {
                "id": self.board_id,
                "name": self.board_name,
                "url": self.board_url,
            },
            "created_at": self.created_at,
            "repin_count": self.repin_count,
            "share_count": self.share_count,
            "comment_count": self.comment_count,
            "reaction_counts": self.reaction_counts,
            "is_video": self.is_video,
            "video_url": self.video_url,
            "is_promoted": self.is_promoted,
        }

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"Pin(id={self.id!r}, title={self.title[:40]!r}, image={self.image_url()!r})"


@dataclass
class Board:
    """A Pinterest board."""

    id: str
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_api(cls, data: Mapping[str, Any]) -> "Board":
        data = dict(data or {})
        return cls(id=str(data.get("id") or ""), raw=data)

    @property
    def name(self) -> str:
        return _first_text(self.raw.get("name"))

    @property
    def url(self) -> str:
        return _first_text(self.raw.get("url"))

    @property
    def page_url(self) -> str:
        url = self.url
        if url.startswith("http"):
            return url
        return "https://www.pinterest.com" + (url if url.startswith("/") else "/" + url)

    @property
    def description(self) -> str:
        return _first_text(self.raw.get("description"))

    @property
    def pin_count(self) -> Optional[int]:
        value = self.raw.get("pin_count")
        return value if isinstance(value, int) else None

    @property
    def follower_count(self) -> Optional[int]:
        value = self.raw.get("follower_count")
        return value if isinstance(value, int) else None

    @property
    def cover_url(self) -> Optional[str]:
        for key in ("image_cover_hd_url", "image_cover_url", "image_cover"):
            value = self.raw.get(key)
            if isinstance(value, str) and value:
                return value
        cover = self.raw.get("cover_pin")
        if isinstance(cover, dict):
            return pick_image_url(_as_dict(cover.get("images")), "474x")
        return None

    @property
    def owner(self) -> Dict[str, Any]:
        return _as_dict(self.raw.get("owner"))

    @property
    def owner_username(self) -> str:
        return _first_text(self.owner.get("username"))

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "url": self.url,
            "type": _first_text(self.raw.get("type"), "board"),
            "description": self.description,
            "pin_count": self.pin_count,
            "follower_count": self.follower_count,
            "cover_url": self.cover_url,
            "owner": self.owner_username,
        }

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"Board(id={self.id!r}, name={self.name!r}, pins={self.pin_count!r})"


@dataclass
class User:
    """A Pinterest user profile."""

    username: str
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_api(cls, data: Mapping[str, Any], username: str = "") -> "User":
        data = dict(data or {})
        return cls(username=str(data.get("username") or username), raw=data)

    @property
    def id(self) -> str:
        return _first_text(self.raw.get("id"))

    @property
    def full_name(self) -> str:
        return _first_text(self.raw.get("full_name"), self.username)

    @property
    def about(self) -> str:
        return _first_text(self.raw.get("about"))

    @property
    def follower_count(self) -> Optional[int]:
        value = self.raw.get("follower_count")
        return value if isinstance(value, int) else None

    @property
    def following_count(self) -> Optional[int]:
        value = self.raw.get("following_count")
        if isinstance(value, int):
            return value
        value = self.raw.get("interest_following_count")
        return value if isinstance(value, int) else None

    @property
    def pin_count(self) -> Optional[int]:
        for key in ("pin_count", "pins_done_count", "native_pin_count"):
            value = self.raw.get(key)
            if isinstance(value, int):
                return value
        return None

    @property
    def board_count(self) -> Optional[int]:
        value = self.raw.get("board_count")
        return value if isinstance(value, int) else None

    @property
    def image_url(self) -> Optional[str]:
        for key in ("image_xlarge_url", "image_large_url", "image_medium_url", "image_small_url"):
            value = self.raw.get(key)
            if isinstance(value, str) and value:
                return value
        return None

    @property
    def website(self) -> Optional[str]:
        for key in ("listed_website_url", "website_url", "domain_url"):
            value = self.raw.get(key)
            if isinstance(value, str) and value:
                return value
        return None

    @property
    def page_url(self) -> str:
        return f"https://www.pinterest.com/{self.username}/"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "username": self.username,
            "full_name": self.full_name,
            "about": self.about,
            "follower_count": self.follower_count,
            "following_count": self.following_count,
            "pin_count": self.pin_count,
            "board_count": self.board_count,
            "image_url": self.image_url,
            "website": self.website,
            "page_url": self.page_url,
        }

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"User(username={self.username!r}, name={self.full_name!r}, followers={self.follower_count!r})"
