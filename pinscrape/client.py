"""Pinterest web client built on the site's internal ``/resource/`` endpoints."""

from __future__ import annotations

import json
import random
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple
from urllib.parse import quote, urlparse

import requests

from .download import (
    DEFAULT_USER_AGENT,
    DownloadResult,
    ProgressCallback,
    download_image as _download_image,
    download_pins as _download_pins,
    fetch_image as _fetch_image,
)
from .exceptions import (
    BootstrapError,
    NotFoundError,
    PinterestError,
    RateLimitError,
    ResourceError,
    TransportError,
)
from .models import Board, Pin, User

BASE_URL = "https://www.pinterest.com"
HOME_URL = BASE_URL + "/"

_APP_VERSION_RE = re.compile(r'"app_version"\s*:\s*"([^"]+)"')
_PIN_PATH_RE = re.compile(r"/pin/(?:[^/?#]*--)?([^/?#]+)")
_PIN_ID_RE = re.compile(r"^[A-Za-z0-9_\-]+$")

_HTML_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Upgrade-Insecure-Requests": "1",
}


# ---------------------------------------------------------------------------
# Parsing helpers
# ---------------------------------------------------------------------------
def parse_pin_id(value: str) -> str:
    """Extract a pin id from a numeric id, an e1_ id, or a pin URL.

    Accepts ``18225573485391300``, ``https://www.pinterest.com/pin/18225573485391300/``
    and slugged URLs like ``.../pin/cyberpunk-wallpaper--18225573485391300/``.
    """
    if value is None:
        raise ValueError("pin id or URL is required")
    s = str(value).strip()
    if not s:
        raise ValueError("pin id or URL is required")
    if s.isdigit():
        return s
    m = _PIN_PATH_RE.search(s)
    if m:
        return m.group(1)
    if "/" in s and "pinterest." in s:
        # URL without a /pin/ segment, e.g. shortened links: use the last path token.
        tail = [p for p in urlparse(s).path.split("/") if p]
        if tail:
            return tail[-1]
    if _PIN_ID_RE.match(s):
        return s
    raise ValueError(f"cannot parse a pin id from {value!r}")


def parse_username(value: str) -> str:
    """Extract a username from a raw name or a profile URL."""
    if value is None:
        raise ValueError("username or URL is required")
    s = str(value).strip()
    if not s:
        raise ValueError("username or URL is required")
    if "://" in s or s.startswith("/") or "/" in s:
        path = urlparse(s).path if "://" in s else s
        parts = [p for p in path.split("/") if p]
        if not parts:
            raise ValueError(f"cannot parse a username from {value!r}")
        return parts[0].lstrip("@")
    return s.lstrip("@")


def parse_board_ref(value: str) -> Tuple[str, str]:
    """Return ``("id", board_id)`` or ``("url", "/user/board/")`` for a board reference."""
    if value is None:
        raise ValueError("board URL or id is required")
    s = str(value).strip()
    if not s:
        raise ValueError("board URL or id is required")
    if s.isdigit():
        return "id", s
    path = urlparse(s).path if "://" in s else s
    parts = [p for p in path.split("/") if p]
    if len(parts) >= 2:
        return "url", f"/{parts[0]}/{parts[1]}/"
    if len(parts) == 1 and parts[0].isdigit():
        return "id", parts[0]
    raise ValueError(f"cannot parse a board reference from {value!r}")


# ---------------------------------------------------------------------------
# Client
# ---------------------------------------------------------------------------
class PinterestClient:
    """Scrape pins, boards and users from Pinterest's public web session.

    ``PinterestClient`` bootstraps a logged-out browser session (cookies plus
    the current ``X-APP-VERSION``) and talks to the same ``/resource/`` JSON
    endpoints the Pinterest web app uses.

    Example
    -------
    >>> from pinscrape import PinterestClient
    >>> client = PinterestClient()
    >>> for pin in client.search("cyberpunk city", limit=5):
    ...     print(pin.title, pin.image_url("orig"))
    >>> client.search_and_download("cyberpunk city", "out", limit=20)
    """

    def __init__(
        self,
        *,
        timeout: float = 30.0,
        max_retries: int = 4,
        min_delay: float = 0.8,
        user_agent: Optional[str] = None,
        base_url: str = BASE_URL,
    ):
        self.timeout = float(timeout)
        self.max_retries = max(0, int(max_retries))
        self.min_delay = max(0.0, float(min_delay))
        self.user_agent = user_agent or DEFAULT_USER_AGENT
        self.base_url = base_url.rstrip("/")

        self._session = self._new_session()
        self._app_version: Optional[str] = None
        self._boot_lock = threading.Lock()
        self._rate_lock = threading.Lock()
        self._request_lock = threading.RLock()
        self._last_api_call = 0.0

    # -- session plumbing ---------------------------------------------
    def _new_session(self) -> requests.Session:
        s = requests.Session()
        s.headers.update(
            {
                "User-Agent": self.user_agent,
                "Accept-Language": "en-US,en;q=0.9",
            }
        )
        return s

    def _bootstrap(self) -> str:
        """Load the home page to pick up cookies and the current app version."""
        try:
            resp = self._http_get(HOME_URL, headers=_HTML_HEADERS)
        except PinterestError as exc:
            raise BootstrapError(f"could not reach Pinterest: {exc}") from exc
        if resp.status_code != 200:
            raise BootstrapError(f"Pinterest home page returned HTTP {resp.status_code}")
        match = _APP_VERSION_RE.search(resp.text)
        if not match:
            raise BootstrapError(
                "could not find Pinterest's app version in the home page; "
                "the site layout may have changed"
            )
        self._app_version = match.group(1)
        return self._app_version

    def ensure_session(self) -> str:
        """Return the app version, bootstrapping the session if needed."""
        if self._app_version:
            return self._app_version
        with self._boot_lock:
            if not self._app_version:
                self._bootstrap()
        return self._app_version or ""

    def _refresh_session(self) -> str:
        """Drop cookies and app version, then bootstrap a fresh session."""
        with self._boot_lock:
            try:
                self._session.close()
            except Exception:
                pass
            self._session = self._new_session()
            self._app_version = None
            self._bootstrap()
        return self._app_version or ""

    def close(self) -> None:
        try:
            self._session.close()
        except Exception:
            pass

    def __enter__(self) -> "PinterestClient":
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.close()

    # -- transport -----------------------------------------------------
    def _backoff(self, attempt: int) -> None:
        delay = min(0.7 * (2 ** attempt), 20.0) + random.uniform(0.0, 0.4)
        time.sleep(delay)

    def _http_get(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        retries: Optional[int] = None,
    ) -> requests.Response:
        """GET with retries for connection errors, 429 and 5xx responses."""
        attempts = self.max_retries if retries is None else retries
        last_exc: Optional[BaseException] = None
        last_resp: Optional[requests.Response] = None

        for attempt in range(attempts + 1):
            try:
                resp = self._session.get(url, headers=headers, timeout=self.timeout)
            except requests.RequestException as exc:
                last_exc = exc
                if attempt < attempts:
                    self._backoff(attempt)
                    continue
                raise TransportError(
                    f"network error after {attempts + 1} attempt(s): {exc}",
                    url=url,
                    cause=exc,
                ) from exc

            last_resp = resp
            if resp.status_code == 429 or 500 <= resp.status_code < 600:
                if attempt < attempts:
                    retry_after = resp.headers.get("Retry-After")
                    if retry_after and retry_after.strip().isdigit():
                        time.sleep(min(float(retry_after.strip()), 30.0))
                    else:
                        self._backoff(attempt)
                    continue
                if resp.status_code == 429:
                    raise RateLimitError(
                        "Pinterest rate-limited the request (HTTP 429); "
                        "slow down or raise min_delay",
                        status=429,
                        resource=url,
                    )
                raise ResourceError(
                    f"Pinterest returned HTTP {resp.status_code}", status=resp.status_code, resource=url
                )
            return resp

        raise TransportError(f"request failed: {last_exc or last_resp}", url=url)

    def _throttle(self) -> None:
        if self.min_delay <= 0:
            return
        with self._rate_lock:
            now = time.monotonic()
            wait = self._last_api_call + self.min_delay - now
            if wait > 0:
                time.sleep(wait)
            self._last_api_call = time.monotonic()

    def _resource(
        self,
        resource: str,
        options: Dict[str, Any],
        *,
        source_url: str,
        handler: str = "www/[username].js",
        context: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Call a Pinterest resource endpoint and return its ``resource_response``."""
        with self._request_lock:
            return self._resource_locked(resource, options, source_url=source_url, handler=handler, context=context)

    def _resource_locked(
        self,
        resource: str,
        options: Dict[str, Any],
        *,
        source_url: str,
        handler: str,
        context: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        payload = {"options": options, "context": context or {}}
        encoded_data = quote(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), safe="")
        encoded_source = quote(source_url, safe="")

        for refresh_attempt in range(2):
            app_version = self.ensure_session()
            self._throttle()
            url = (
                f"{self.base_url}/resource/{resource}/get/"
                f"?source_url={encoded_source}&data={encoded_data}"
            )
            headers = {
                "X-Requested-With": "XMLHttpRequest",
                "X-APP-VERSION": app_version,
                "X-Pinterest-AppState": "active",
                "X-Pinterest-PWS-Handler": handler,
                "X-Pinterest-Source-Url": source_url,
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Origin": self.base_url,
                "Referer": self.base_url + source_url,
            }
            resp = self._http_get(url, headers=headers)
            content_type = resp.headers.get("Content-Type", "").lower()

            # A plain-text "Invalid Resource Request" (or 401) means the session
            # or app version is stale. Bootstrapping again usually fixes it.
            if resp.status_code in (401, 403) or "json" not in content_type:
                if resp.status_code in (401, 403) and refresh_attempt == 0:
                    self._refresh_session()
                    continue
                if resp.status_code == 200 and "json" not in content_type and refresh_attempt == 0:
                    self._refresh_session()
                    continue
                body = resp.text[:160].replace("\n", " ").strip()
                raise ResourceError(
                    f"Pinterest rejected {resource} (HTTP {resp.status_code}): {body or 'non-JSON response'}",
                    status=resp.status_code,
                    resource=resource,
                )

            try:
                data = resp.json()
            except ValueError as exc:
                if refresh_attempt == 0:
                    self._refresh_session()
                    continue
                raise ResourceError(
                    f"invalid JSON from {resource}: {resp.text[:120]!r}", status=resp.status_code, resource=resource
                ) from exc

            rr = data.get("resource_response") if isinstance(data, dict) else None
            if not isinstance(rr, dict):
                raise ResourceError(
                    f"unexpected response shape from {resource}", status=resp.status_code, resource=resource, payload=data
                )

            error = rr.get("error")
            if isinstance(error, dict):
                status = error.get("http_status") or resp.status_code
                code = error.get("code")
                message = error.get("message") or f"Pinterest error {code}"
                if status == 404 or code == 6432:
                    raise NotFoundError(message, status=status, code=code, resource=resource, payload=error)
                if status == 429:
                    raise RateLimitError(message, status=status, code=code, resource=resource, payload=error)
                raise ResourceError(message, status=status, code=code, resource=resource, payload=error)

            status_text = rr.get("status")
            code = rr.get("code")
            if status_text not in (None, "success") or code not in (None, 0):
                message = rr.get("message") or f"Pinterest error {code}"
                klass = NotFoundError if code == 6432 else ResourceError
                raise klass(message, status=resp.status_code, code=code, resource=resource, payload=rr)

            return rr

        raise ResourceError(f"Pinterest rejected {resource} after refreshing the session", resource=resource)

    # -- pins ------------------------------------------------------------
    def search(
        self,
        query: str,
        *,
        limit: Optional[int] = 50,
        page_size: int = 25,
        scope: str = "pins",
    ) -> Iterator[Pin]:
        """Search pins by keyword, yielding :class:`Pin` objects lazily.

        Set ``limit=None`` to keep paging until Pinterest runs out of results.
        """
        if not query or not str(query).strip():
            raise ValueError("search query is required")
        query = str(query).strip()
        page_size = max(1, int(page_size))
        if limit is not None and limit <= 0:
            return

        source_url = f"/search/{scope}/?q={quote(query)}"
        handler = "www/search/[scope].js"
        bookmarks: List[str] = []
        seen_ids: set = set()
        yielded = 0
        empty_pages = 0
        previous_bookmark: Optional[str] = None

        while True:
            options = {
                "article": "",
                "appliedProductFilters": "---",
                "price_max": None,
                "price_min": None,
                "query": query,
                "scope": scope,
                "auto_correction_disabled": "",
                "top_pin_id": "",
                "filters": "",
                "page_size": page_size,
                "bookmarks": bookmarks,
            }
            rr = self._resource("BaseSearchResource", options, source_url=source_url, handler=handler)
            data = rr.get("data")
            results = data.get("results") if isinstance(data, dict) else data
            if not isinstance(results, list) or not results:
                break

            new_on_page = 0
            for item in results:
                if not isinstance(item, dict):
                    continue
                if item.get("type") not in (None, "pin"):
                    continue
                if not isinstance(item.get("images"), dict) or not item["images"]:
                    continue
                pin = Pin.from_api(item)
                if not pin.id or pin.id in seen_ids:
                    continue
                seen_ids.add(pin.id)
                new_on_page += 1
                yield pin
                yielded += 1
                if limit is not None and yielded >= limit:
                    return

            bookmark = rr.get("bookmark")
            if not bookmark or bookmark == previous_bookmark:
                break
            empty_pages = empty_pages + 1 if new_on_page == 0 else 0
            if empty_pages >= 3:
                break
            previous_bookmark = bookmark
            bookmarks = [bookmark]

    def search_pins(self, query: str, *, limit: Optional[int] = 50, page_size: int = 25, scope: str = "pins") -> List[Pin]:
        """Eager version of :meth:`search` that returns a list."""
        return list(self.search(query, limit=limit, page_size=page_size, scope=scope))

    def get_pin(self, pin_id_or_url: str) -> Pin:
        """Fetch the full details of a pin by numeric id or pin URL."""
        pid = parse_pin_id(pin_id_or_url)
        try:
            rr = self._resource(
                "PinResource",
                {"id": pid, "field_set_key": "detailed"},
                source_url=f"/pin/{pid}/",
            )
        except NotFoundError as exc:
            if pid.startswith("e1_"):
                raise NotFoundError(
                    "Pinterest's new opaque 'e1_...' pin ids cannot be opened directly. "
                    "Pass the pin's numeric id or full /pin/...--<number>/ URL instead.",
                    status=exc.status,
                    code=exc.code,
                    resource="PinResource",
                    payload=exc.payload,
                ) from exc
            raise
        data = rr.get("data")
        if not isinstance(data, dict) or not data:
            raise ResourceError("pin response contained no data", resource="PinResource", payload=rr)
        return Pin.from_api(data)

    def related(self, pin_id_or_url: str, *, limit: Optional[int] = 25, page_size: int = 25) -> Iterator[Pin]:
        """Yield pins related to a pin (numeric id or URL)."""
        pid = parse_pin_id(pin_id_or_url)
        source_url = f"/pin/{pid}/"
        bookmarks: List[str] = []
        seen_ids: set = set()
        yielded = 0
        previous_bookmark: Optional[str] = None

        while True:
            options = {"pin": pid, "page_size": max(1, int(page_size)), "bookmarks": bookmarks}
            rr = self._resource("RelatedPinFeedResource", options, source_url=source_url)
            data = rr.get("data")
            results = data.get("results") if isinstance(data, dict) else data
            if not isinstance(results, list) or not results:
                break

            for item in results:
                if not isinstance(item, dict) or not isinstance(item.get("images"), dict):
                    continue
                pin = Pin.from_api(item)
                if not pin.id or pin.id in seen_ids:
                    continue
                seen_ids.add(pin.id)
                yield pin
                yielded += 1
                if limit is not None and yielded >= limit:
                    return

            bookmark = rr.get("bookmark")
            if not bookmark or bookmark == previous_bookmark:
                break
            previous_bookmark = bookmark
            bookmarks = [bookmark]

    # -- users and boards -----------------------------------------------
    def user(self, username_or_url: str) -> User:
        """Fetch a user profile."""
        username = parse_username(username_or_url)
        rr = self._resource(
            "UserResource",
            {"username": username, "field_set_key": "profile"},
            source_url=f"/{username}/",
        )
        data = rr.get("data")
        if not isinstance(data, dict) or not data:
            raise NotFoundError(f"user {username!r} not found", resource="UserResource", payload=rr)
        return User.from_api(data, username=username)

    def user_boards(
        self,
        username_or_url: str,
        *,
        limit: Optional[int] = 25,
        page_size: int = 25,
    ) -> Iterator[Board]:
        """Yield a user's boards, newest first."""
        username = parse_username(username_or_url)
        source_url = f"/{username}/boards/"
        handler = "www/[username]/[tab].js"
        bookmarks: List[str] = []
        seen: set = set()
        yielded = 0
        previous_bookmark: Optional[str] = None

        while True:
            options = {
                "field_set_key": "profile_grid_item",
                "filter_stories": False,
                "sort": "last_pinned_to",
                "username": username,
                "page_size": max(1, int(page_size)),
                "bookmarks": bookmarks,
            }
            rr = self._resource("BoardsFeedResource", options, source_url=source_url, handler=handler)
            data = rr.get("data")
            results = data.get("results") if isinstance(data, dict) else data
            if not isinstance(results, list) or not results:
                break

            for item in results:
                if not isinstance(item, dict):
                    continue
                board = Board.from_api(item)
                key = board.id or board.url
                if not key or key in seen:
                    continue
                seen.add(key)
                yield board
                yielded += 1
                if limit is not None and yielded >= limit:
                    return

            bookmark = rr.get("bookmark")
            if not bookmark or bookmark == previous_bookmark:
                break
            previous_bookmark = bookmark
            bookmarks = [bookmark]

    def get_board(self, board_ref: str) -> Board:
        """Resolve a board URL (``/user/board/``) or numeric board id to a Board."""
        kind, value = parse_board_ref(board_ref)
        if kind == "id":
            return Board(id=value, raw={"id": value})
        username, slug = [p for p in value.split("/") if p][:2]
        wanted = f"/{username}/{slug}".lower()
        for board in self.user_boards(username, limit=None):
            url = board.url.rstrip("/").lower()
            if url == wanted or url.endswith("/" + slug.lower()):
                return board
        raise NotFoundError(f"board {value!r} was not found in {username!r}'s boards", resource="BoardsFeedResource")

    def board_pins(
        self,
        board_ref: str,
        *,
        limit: Optional[int] = 50,
        page_size: int = 25,
    ) -> Iterator[Pin]:
        """Yield pins from a board (URL or numeric id)."""
        kind, value = parse_board_ref(board_ref)
        if kind == "id":
            board_id = value
            source_url = "/"
            handler = "www/[username].js"
        else:
            board = self.get_board(value)
            board_id = board.id
            source_url = board.url if board.url.startswith("/") else "/" + board.url.lstrip("/")
            handler = "www/board/[board_id].js"

        bookmarks: List[str] = []
        seen_ids: set = set()
        yielded = 0
        previous_bookmark: Optional[str] = None

        while True:
            options = {"board_id": board_id, "page_size": max(1, int(page_size)), "bookmarks": bookmarks}
            rr = self._resource("BoardFeedResource", options, source_url=source_url, handler=handler)
            data = rr.get("data")
            results = data.get("results") if isinstance(data, dict) else data
            if not isinstance(results, list) or not results:
                break

            for item in results:
                if not isinstance(item, dict) or not isinstance(item.get("images"), dict):
                    continue
                pin = Pin.from_api(item)
                if not pin.id or pin.id in seen_ids:
                    continue
                seen_ids.add(pin.id)
                yield pin
                yielded += 1
                if limit is not None and yielded >= limit:
                    return

            bookmark = rr.get("bookmark")
            if not bookmark or bookmark == previous_bookmark:
                break
            previous_bookmark = bookmark
            bookmarks = [bookmark]

    # -- images ----------------------------------------------------------
    @staticmethod
    def image_bytes(url: str, *, size: Optional[str] = None) -> bytes:
        """Fetch any image URL into memory (optionally resizing pinimg URLs)."""
        return _fetch_image(url, size=size)

    def download_image(
        self,
        url: str,
        dest: Optional[str] = None,
        *,
        size: Optional[str] = None,
        overwrite: bool = False,
    ) -> Path:
        """Download any image URL to disk."""
        return _download_image(url, dest, size=size, overwrite=overwrite, session=self._session)

    def download_pin(
        self,
        pin_or_ref: Any,
        out_dir: str,
        *,
        size: str = "orig",
        overwrite: bool = False,
        metadata: bool = True,
    ) -> DownloadResult:
        """Download the image of one pin (Pin object, numeric id, or URL)."""
        pin = pin_or_ref if isinstance(pin_or_ref, Pin) else self.get_pin(str(pin_or_ref))
        results = _download_pins(
            [pin], out_dir, size=size, workers=1, overwrite=overwrite, metadata=metadata, total_hint=1
        )
        if not results:
            return DownloadResult(pin=pin, path=None, ok=False, error="no download attempted")
        return results[0]

    def search_and_download(
        self,
        query: str,
        out_dir: str,
        *,
        limit: Optional[int] = 50,
        size: str = "orig",
        workers: int = 4,
        overwrite: bool = False,
        metadata: bool = True,
        page_size: int = 25,
        on_progress: Optional[ProgressCallback] = None,
    ) -> List[DownloadResult]:
        """Search ``query`` and download up to ``limit`` pin images into ``out_dir``."""
        pins = self.search(query, limit=limit, page_size=page_size)
        return _download_pins(
            pins,
            out_dir,
            size=size,
            workers=workers,
            overwrite=overwrite,
            metadata=metadata,
            on_progress=on_progress,
            total_hint=limit,
        )

    def board_download(
        self,
        board_ref: str,
        out_dir: str,
        *,
        limit: Optional[int] = 100,
        size: str = "orig",
        workers: int = 4,
        overwrite: bool = False,
        metadata: bool = True,
        page_size: int = 25,
        on_progress: Optional[ProgressCallback] = None,
    ) -> List[DownloadResult]:
        """Download the images of a board (URL or numeric id)."""
        pins = self.board_pins(board_ref, limit=limit, page_size=page_size)
        return _download_pins(
            pins,
            out_dir,
            size=size,
            workers=workers,
            overwrite=overwrite,
            metadata=metadata,
            on_progress=on_progress,
            total_hint=limit,
        )

    # -- cursor-based paging (used by the web UI / API) --------------------
    @staticmethod
    def _pins_from_results(results: Any) -> List[Pin]:
        pins: List[Pin] = []
        if not isinstance(results, list):
            return pins
        for item in results:
            if not isinstance(item, dict):
                continue
            if item.get("type") not in (None, "pin"):
                continue
            if not isinstance(item.get("images"), dict) or not item["images"]:
                continue
            pin = Pin.from_api(item)
            if pin.id:
                pins.append(pin)
        return pins

    def search_page(
        self,
        query: str,
        *,
        cursor: Optional[str] = None,
        page_size: int = 25,
        scope: str = "pins",
    ) -> Tuple[List[Pin], Optional[str]]:
        """Fetch one page of keyword search results.

        Returns ``(pins, next_cursor)``. Pass ``next_cursor`` back as ``cursor``
        to get the following page; ``None`` means there are no more results.
        """
        if not query or not str(query).strip():
            raise ValueError("search query is required")
        query = str(query).strip()
        page_size = max(1, min(int(page_size), 100))
        options = {
            "article": "",
            "appliedProductFilters": "---",
            "price_max": None,
            "price_min": None,
            "query": query,
            "scope": scope,
            "auto_correction_disabled": "",
            "top_pin_id": "",
            "filters": "",
            "page_size": page_size,
            "bookmarks": [cursor] if cursor else [],
        }
        rr = self._resource(
            "BaseSearchResource",
            options,
            source_url=f"/search/{scope}/?q={quote(query)}",
            handler="www/search/[scope].js",
        )
        data = rr.get("data")
        results = data.get("results") if isinstance(data, dict) else data
        pins = self._pins_from_results(results)
        next_cursor = rr.get("bookmark") or None
        if next_cursor == cursor:
            next_cursor = None
        return pins, next_cursor

    def related_page(
        self,
        pin_id_or_url: str,
        *,
        cursor: Optional[str] = None,
        page_size: int = 25,
    ) -> Tuple[List[Pin], Optional[str]]:
        """Fetch one page of pins related to a pin."""
        pid = parse_pin_id(pin_id_or_url)
        options = {
            "pin": pid,
            "page_size": max(1, min(int(page_size), 100)),
            "bookmarks": [cursor] if cursor else [],
        }
        rr = self._resource("RelatedPinFeedResource", options, source_url=f"/pin/{pid}/")
        data = rr.get("data")
        results = data.get("results") if isinstance(data, dict) else data
        pins = self._pins_from_results(results)
        next_cursor = rr.get("bookmark") or None
        if next_cursor == cursor:
            next_cursor = None
        return pins, next_cursor

    def user_boards_page(
        self,
        username_or_url: str,
        *,
        cursor: Optional[str] = None,
        page_size: int = 25,
    ) -> Tuple[List[Board], Optional[str]]:
        """Fetch one page of a user's boards."""
        username = parse_username(username_or_url)
        options = {
            "field_set_key": "profile_grid_item",
            "filter_stories": False,
            "sort": "last_pinned_to",
            "username": username,
            "page_size": max(1, min(int(page_size), 100)),
            "bookmarks": [cursor] if cursor else [],
        }
        rr = self._resource(
            "BoardsFeedResource",
            options,
            source_url=f"/{username}/boards/",
            handler="www/[username]/[tab].js",
        )
        data = rr.get("data")
        results = data.get("results") if isinstance(data, dict) else data
        boards: List[Board] = []
        if isinstance(results, list):
            for item in results:
                if not isinstance(item, dict):
                    continue
                # The feed can also contain modules ("All Pins", create-board
                # placeholders...). Real boards carry type "board" plus a name.
                if item.get("type") not in (None, "board"):
                    continue
                if not item.get("name") or not (item.get("url") or item.get("id")):
                    continue
                board = Board.from_api(item)
                if board.id or board.url:
                    boards.append(board)
        next_cursor = rr.get("bookmark") or None
        if next_cursor == cursor:
            next_cursor = None
        return boards, next_cursor

    def board_pins_page(
        self,
        board_id: str,
        board_url: Optional[str] = None,
        *,
        cursor: Optional[str] = None,
        page_size: int = 25,
    ) -> Tuple[List[Pin], Optional[str]]:
        """Fetch one page of pins from a board.

        ``board_url`` (``/user/board/``) gives Pinterest the page context it
        expects; when omitted, the numeric ``board_id`` alone is used.
        """
        board_id = str(board_id).strip()
        if not board_id.isdigit():
            raise ValueError("board_id must be numeric")
        if board_url:
            url = board_url if board_url.startswith("/") else "/" + board_url.lstrip("/")
            if not url.endswith("/"):
                url += "/"
            source_url = url
            handler = "www/board/[board_id].js"
        else:
            source_url = "/"
            handler = "www/[username].js"
        options = {
            "board_id": board_id,
            "page_size": max(1, min(int(page_size), 100)),
            "bookmarks": [cursor] if cursor else [],
        }
        rr = self._resource("BoardFeedResource", options, source_url=source_url, handler=handler)
        data = rr.get("data")
        results = data.get("results") if isinstance(data, dict) else data
        pins = self._pins_from_results(results)
        next_cursor = rr.get("bookmark") or None
        if next_cursor == cursor:
            next_cursor = None
        return pins, next_cursor

    def suggest(self, term: str, *, count: int = 6) -> List[str]:
        """Keyword autocomplete suggestions for the search box (best effort)."""
        term = str(term or "").strip()
        if not term:
            return []
        try:
            rr = self._resource(
                "AdvancedTypeaheadResource",
                {"pin_scope": "pins", "autocomplete_request_surface": 0, "term": term[:100], "count": max(1, min(int(count), 10))},
                source_url="/",
            )
        except PinterestError:
            return []
        data = rr.get("data")
        items = data.get("items") if isinstance(data, dict) else data
        out: List[str] = []
        if isinstance(items, list):
            for item in items:
                if isinstance(item, str):
                    text = item
                elif isinstance(item, dict):
                    text = ""
                    for key in ("query", "term", "name", "text"):
                        if isinstance(item.get(key), str):
                            text = item[key]
                            break
                else:
                    continue
                text = text.strip()
                if text and text.lower() not in {t.lower() for t in out}:
                    out.append(text)
        return out[:count]
