"""Local web UI for pinscrape.

Runs a small Flask server bound to ``127.0.0.1`` only. Every request must carry
a random per-launch token; the token is embedded in the page served from ``/``
and sent back as the ``X-Pin-Token`` header. No CORS, no external scripts, strict
CSP, and all inputs are validated before they reach Pinterest.

Start it from the CLI::

    pinscrape web --port 8765

or from Python::

    from pinscrape.server import run_server
    run_server()
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import socket
import threading
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from flask import Flask, Response, g, jsonify, request, send_from_directory

from .client import PinterestClient, parse_board_ref, parse_pin_id, parse_username
from .download import download_image
from .exceptions import (
    BootstrapError,
    ImageDownloadError,
    NotFoundError,
    PinterestError,
    RateLimitError,
    ResourceError,
    TransportError,
)
from .models import Pin

__version__ = "0.2.0"

LOG = logging.getLogger("pinscrape.server")

WEB_DIR = Path(__file__).resolve().parent / "web"
TOKEN_HEADER = "X-Pin-Token"
COOKIE_NAME = "pinscrape_token"

PIN_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{4,140}$")
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,60}$")
BOARD_URL_RE = re.compile(r"^/[A-Za-z0-9_.\-]{1,60}/[A-Za-z0-9_.\-%]{1,140}/?$")
CURSOR_RE = re.compile(r"^[A-Za-z0-9_\-=+/%.~]{1,4096}$")
SIZE_RE = re.compile(r"^(orig|original|originals|736x|600x315|564x|474x|236x|170x|136x136|75x75|60x60)$")
ALLOWED_IMAGE_HOSTS = frozenset({"i.pinimg.com"})
ALLOWED_SIZES = frozenset({"orig", "736x", "474x", "236x", "564x", "170x", "136x136"})
MAX_QUERY_LEN = 200
MAX_BATCH = 20
MAX_LIBRARY_ITEMS = 5000
MAX_LIBRARY_FILE_BYTES = 80 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "bad_request"):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# ---------------------------------------------------------------------------
# Library storage
# ---------------------------------------------------------------------------
class Library:
    """Flat folder of downloaded images plus an ``index.json`` manifest."""

    def __init__(self, directory: os.PathLike | str):
        self.dir = Path(directory).expanduser().resolve()
        self.dir.mkdir(parents=True, exist_ok=True)
        self.index_path = self.dir / "index.json"
        self._lock = threading.Lock()
        self._items: List[Dict[str, Any]] = []
        self._load()

    def _load(self) -> None:
        if not self.index_path.exists():
            return
        try:
            data = json.loads(self.index_path.read_text(encoding="utf-8"))
            if isinstance(data, list):
                self._items = [i for i in data if isinstance(i, dict)]
        except (OSError, ValueError):
            LOG.warning("library index was unreadable; starting a fresh one")
            self._items = []

    def _save(self) -> None:
        tmp = self.index_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._items, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.index_path)

    def items(self) -> List[Dict[str, Any]]:
        with self._lock:
            return list(reversed(self._items))

    def has(self, pin_id: str, size: str) -> bool:
        with self._lock:
            return any(i.get("pin_id") == pin_id and i.get("size") == size for i in self._items)

    def add(self, pin: Pin, path: Path, size: str) -> Dict[str, Any]:
        entry = {
            "pin_id": pin.id,
            "file": path.name,
            "title": pin.title[:300],
            "pinner": pin.pinner_username,
            "pinner_name": pin.pinner_name,
            "size": size,
            "bytes": path.stat().st_size,
            "image_url": pin.image_url(size),
            "page_url": pin.page_url,
            "saved_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "width": pin.width,
            "height": pin.height,
        }
        with self._lock:
            # Replace an older entry for the same pin and size if the file changed.
            self._items = [i for i in self._items if not (i.get("pin_id") == pin.id and i.get("size") == size)]
            self._items.append(entry)
            if len(self._items) > MAX_LIBRARY_ITEMS:
                self._items = self._items[-MAX_LIBRARY_ITEMS:]
            self._save()
        return entry

    def remove(self, filename: str) -> bool:
        """Delete a saved image. Only plain file names inside the library are accepted."""
        if not self.safe_name(filename):
            return False
        path = self.dir / filename
        if not path.exists() or not path.is_file():
            return False
        try:
            path.unlink()
        except OSError:
            return False
        with self._lock:
            self._items = [i for i in self._items if i.get("file") != filename]
            self._save()
        return True

    def file_path(self, filename: str) -> Optional[Path]:
        if not self.safe_name(filename):
            return None
        path = (self.dir / filename).resolve()
        try:
            path.relative_to(self.dir)
        except ValueError:
            return None
        if not path.exists() or not path.is_file():
            return None
        if path.stat().st_size > MAX_LIBRARY_FILE_BYTES:
            return None
        return path

    @staticmethod
    def safe_name(filename: str) -> bool:
        return bool(
            filename
            and len(filename) <= 180
            and "/" not in filename
            and "\\" not in filename
            and ".." not in filename
            and "\x00" not in filename
            and Path(filename).name == filename
        )


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------
def create_app(
    *,
    client: Optional[PinterestClient] = None,
    library_dir: Optional[os.PathLike | str] = None,
    token: Optional[str] = None,
    min_delay: float = 0.6,
) -> Flask:
    """Build the Flask app. Pass an existing ``client`` or one is created."""
    app = Flask(__name__, static_folder=None)
    app.config["JSON_SORT_KEYS"] = False
    app.config["MAX_CONTENT_LENGTH"] = 64 * 1024  # API bodies are tiny JSON
    app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

    owned_client = client is None
    pin_client = client or PinterestClient(min_delay=min_delay)
    library = Library(library_dir or Path.cwd() / "pinscrape_library")
    auth_token = token or secrets.token_urlsafe(24)
    app.config["PINSCRAPE_TOKEN"] = auth_token
    app.config["PINSCRAPE_LIBRARY"] = library
    app.config["PINSCRAPE_CLIENT"] = pin_client
    app.config["PINSCRAPE_OWNED_CLIENT"] = owned_client
    download_lock = threading.Lock()

    # -- helpers ---------------------------------------------------------
    def index_page() -> Response:
        html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
        html = html.replace("__PINSCRAPE_TOKEN__", auth_token)
        return Response(html, mimetype="text/html")

    def json_error(message: str, status: int, code: str) -> Response:
        return jsonify({"ok": False, "error": message, "code": code}), status  # type: ignore[return-value]

    # -- request guards --------------------------------------------------
    @app.before_request
    def _guard() -> Optional[Response]:
        # 1. DNS-rebinding protection: only answer to localhost names.
        host = (request.host or "").split(":")[0].lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            return json_error("forbidden host", 403, "forbidden_host")

        path = request.path or "/"

        # 2. Static assets carry no data; serve them without the token.
        if path.startswith("/static/"):
            return None

        # 3. The page itself: accept ?token=... once (sets a cookie) or the cookie.
        if path == "/":
            supplied = request.args.get("token") or request.cookies.get(COOKIE_NAME) or ""
            if not secrets.compare_digest(str(supplied), auth_token):
                return Response(
                    "<!doctype html><meta charset='utf-8'><title>pinscrape</title>"
                    "<body style='font-family:system-ui;background:#111;color:#eee;padding:3rem'>"
                    "<h1>pinscrape</h1><p>Open the local URL printed in the terminal "
                    "(it contains this session's access token).</p></body>",
                    status=403,
                    mimetype="text/html",
                )
            resp = index_page()
            resp.set_cookie(
                COOKIE_NAME,
                auth_token,
                max_age=12 * 3600,
                httponly=True,
                samesite="Strict",
                secure=False,  # plain http on 127.0.0.1; Secure would drop the cookie
                path="/",
            )
            return resp

        # 4. API: require the token header. Read-only requests (image previews
        #    and downloads of saved files) may instead present the HttpOnly
        #    SameSite=Strict cookie, since <img> tags cannot send custom headers.
        #    State-changing requests additionally need a same-origin signal so a
        #    cross-site form cannot trigger them.
        supplied = request.headers.get(TOKEN_HEADER, "")
        if not supplied and request.method == "GET":
            supplied = request.cookies.get(COOKIE_NAME) or ""
        if not supplied or not secrets.compare_digest(supplied, auth_token):
            return json_error("missing or invalid token", 403, "unauthorized")
        if request.method in ("POST", "PUT", "PATCH", "DELETE"):
            if request.headers.get("X-Requested-With") != "pinscrape":
                return json_error("cross-site request rejected", 403, "csrf")
            if request.headers.get("Sec-Fetch-Site") not in (None, "same-origin"):
                return json_error("cross-site request rejected", 403, "csrf")
            if request.headers.get("Origin") not in (None, f"http://{request.host}"):
                return json_error("cross-site request rejected", 403, "csrf")
        g.pin_client = pin_client
        return None

    @app.after_request
    def _headers(resp: Response) -> Response:
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        resp.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
        resp.headers.setdefault("Cross-Origin-Resource-Policy", "same-origin")
        resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        resp.headers.setdefault("Cache-Control", "no-store")
        if resp.mimetype == "text/html":
            resp.headers.setdefault(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' https://i.pinimg.com https://s.pinimg.com data:; "
                "style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; "
                "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            )
        return resp

    # -- error handlers --------------------------------------------------
    @app.errorhandler(ApiError)
    def _api_error(exc: ApiError) -> Response:
        return json_error(exc.message, exc.status, exc.code)

    @app.errorhandler(404)
    def _not_found(_exc: Any) -> Response:
        if request.path.startswith("/api/"):
            return json_error("not found", 404, "not_found")
        return json_error("not found", 404, "not_found")

    @app.errorhandler(405)
    def _method_not_allowed(_exc: Any) -> Response:
        return json_error("method not allowed", 405, "method_not_allowed")

    @app.errorhandler(413)
    def _too_large(_exc: Any) -> Response:
        return json_error("request body too large", 413, "too_large")

    @app.errorhandler(PinterestError)
    def _pinterest_error(exc: PinterestError) -> Response:
        if isinstance(exc, NotFoundError):
            return json_error(str(exc), 404, "not_found")
        if isinstance(exc, RateLimitError):
            return json_error("Pinterest is rate limiting this session. Wait a moment and try again.", 429, "rate_limited")
        if isinstance(exc, (TransportError, BootstrapError)):
            return json_error("Could not reach Pinterest. Check the connection and try again.", 502, "upstream_unreachable")
        if isinstance(exc, ResourceError):
            return json_error(str(exc), 502, "upstream_error")
        return json_error("Pinterest request failed.", 502, "upstream_error")

    @app.errorhandler(Exception)
    def _unhandled(exc: Exception) -> Response:
        LOG.exception("unhandled error on %s", request.path)
        return json_error("internal error", 500, "internal_error")

    # -- input validation ------------------------------------------------
    def _pin_id(raw: str) -> str:
        value = str(raw or "").strip()
        if not PIN_ID_RE.match(value):
            raise ApiError("invalid pin id", 400, "invalid_pin_id")
        return value

    def _query(raw: Any, field: str = "q") -> str:
        if not isinstance(raw, str):
            raise ApiError(f"{field} is required", 400, "invalid_query")
        value = "".join(ch for ch in raw if ch.isprintable()).strip()
        if not value:
            raise ApiError(f"{field} is required", 400, "invalid_query")
        if len(value) > MAX_QUERY_LEN:
            value = value[:MAX_QUERY_LEN].strip()
        return value

    def _limit(raw: Any, default: int = 25, maximum: int = 50) -> int:
        try:
            value = int(raw) if raw not in (None, "") else default
        except (TypeError, ValueError):
            value = default
        return max(1, min(value, maximum))

    def _cursor(raw: Any) -> Optional[str]:
        if raw in (None, ""):
            return None
        value = str(raw)
        if not CURSOR_RE.match(value):
            raise ApiError("invalid cursor", 400, "invalid_cursor")
        return value

    def _username(raw: str) -> str:
        try:
            value = parse_username(raw)
        except ValueError as exc:
            raise ApiError(str(exc), 400, "invalid_username") from exc
        if not USERNAME_RE.match(value):
            raise ApiError("invalid username", 400, "invalid_username")
        return value

    def _pin_from_dict(data: Any) -> Pin:
        if not isinstance(data, dict):
            raise ApiError("pin payload must be an object", 400, "invalid_pin")
        pin_id = _pin_id(data.get("id"))
        return Pin(id=pin_id, raw=data)

    # -- API routes --------------------------------------------------------
    @app.get("/api/health")
    def api_health() -> Response:
        return jsonify({"ok": True, "version": __version__, "library": str(library.dir)})

    @app.get("/api/search")
    def api_search() -> Response:
        query = _query(request.args.get("q"))
        cursor = _cursor(request.args.get("cursor"))
        limit = _limit(request.args.get("limit"), default=25, maximum=50)
        pins, next_cursor = pin_client.search_page(query, cursor=cursor, page_size=limit)
        return jsonify(
            {
                "ok": True,
                "query": query,
                "pins": [p.to_summary_dict("474x") for p in pins],
                "cursor": next_cursor,
            }
        )

    @app.get("/api/pin/<path:pin_ref>")
    def api_pin(pin_ref: str) -> Response:
        try:
            pid = parse_pin_id(pin_ref)
        except ValueError as exc:
            raise ApiError(str(exc), 400, "invalid_pin_id") from exc
        if not PIN_ID_RE.match(pid):
            raise ApiError("invalid pin id", 400, "invalid_pin_id")
        pin = pin_client.get_pin(pid)
        return jsonify({"ok": True, "pin": pin.to_detail_dict()})

    @app.get("/api/related/<path:pin_ref>")
    def api_related(pin_ref: str) -> Response:
        try:
            pid = parse_pin_id(pin_ref)
        except ValueError as exc:
            raise ApiError(str(exc), 400, "invalid_pin_id") from exc
        if not PIN_ID_RE.match(pid):
            raise ApiError("invalid pin id", 400, "invalid_pin_id")
        cursor = _cursor(request.args.get("cursor"))
        limit = _limit(request.args.get("limit"), default=24, maximum=50)
        fallback_q = request.args.get("q")
        fallback_q = _query(fallback_q) if fallback_q else None
        exclude = request.args.get("exclude") or pid

        try:
            pins, next_cursor = pin_client.related_page(pid, cursor=cursor, page_size=limit)
            mode = "related"
        except NotFoundError:
            # Pinterest's new opaque pin ids cannot be used with the related
            # endpoint. Fall back to a keyword search built from the pin's own
            # title/tags, which gives the viewer visually similar pins.
            if not fallback_q:
                raise
            pins, next_cursor = pin_client.search_page(fallback_q, cursor=cursor, page_size=limit)
            pins = [p for p in pins if p.id != exclude]
            mode = "similar"

        return jsonify(
            {
                "ok": True,
                "pins": [p.to_summary_dict("474x") for p in pins],
                "cursor": next_cursor,
                "mode": mode,
            }
        )

    @app.get("/api/suggest")
    def api_suggest() -> Response:
        term = request.args.get("q", "")
        if not isinstance(term, str) or not term.strip():
            return jsonify({"ok": True, "suggestions": []})
        term = "".join(ch for ch in term if ch.isprintable()).strip()[:60]
        return jsonify({"ok": True, "suggestions": pin_client.suggest(term)})

    @app.get("/api/user/<path:username_ref>")
    def api_user(username_ref: str) -> Response:
        username = _username(username_ref)
        user = pin_client.user(username)
        boards, next_cursor = pin_client.user_boards_page(
            username, cursor=_cursor(request.args.get("cursor")), page_size=_limit(request.args.get("limit"), 12, 50)
        )
        return jsonify(
            {
                "ok": True,
                "user": user.to_dict(),
                "boards": [b.to_dict() for b in boards],
                "cursor": next_cursor,
            }
        )

    @app.get("/api/board")
    def api_board() -> Response:
        ref = (request.args.get("ref") or "").strip()
        if not ref:
            raise ApiError("board ref is required", 400, "invalid_board")
        try:
            kind, value = parse_board_ref(ref)
        except ValueError as exc:
            raise ApiError(str(exc), 400, "invalid_board") from exc
        cursor = _cursor(request.args.get("cursor"))
        limit = _limit(request.args.get("limit"), default=24, maximum=50)

        if kind == "id":
            if not value.isdigit():
                raise ApiError("invalid board id", 400, "invalid_board")
            board = {"id": value, "name": "", "url": "", "owner": "", "description": "", "pin_count": None, "follower_count": None, "cover_url": None}
            board_url = None
        else:
            if not BOARD_URL_RE.match(value):
                raise ApiError("invalid board url", 400, "invalid_board")
            resolved = pin_client.get_board(value)
            board = resolved.to_dict()
            board_url = resolved.url if resolved.url.startswith("/") else "/" + resolved.url.lstrip("/")

        pins, next_cursor = pin_client.board_pins_page(board["id"], board_url, cursor=cursor, page_size=limit)
        return jsonify(
            {
                "ok": True,
                "board": board,
                "pins": [p.to_summary_dict("474x") for p in pins],
                "cursor": next_cursor,
            }
        )

    # -- downloads -----------------------------------------------------------
    def _save_pin(pin: Pin, size: str, pin_payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if not SIZE_RE.match(size):
            raise ApiError("invalid size", 400, "invalid_size")
        size = "orig" if size in ("original", "originals") else size

        url = pin.image_url(size)
        if not url:
            # The viewer may have sent the summary it already holds (for opaque
            # e1_ ids that the pin endpoint cannot resolve). Borrow its images.
            if isinstance(pin_payload, dict) and isinstance(pin_payload.get("image_sizes"), dict):
                raw = dict(pin.raw)
                raw["images"] = {str(k): {"url": v} for k, v in pin_payload["image_sizes"].items() if isinstance(v, str)}
                pin = Pin(id=pin.id, raw=raw)
                url = pin.image_url(size)
        if not url:
            raise ApiError("this pin has no downloadable image", 404, "no_image")

        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.hostname not in ALLOWED_IMAGE_HOSTS:
            raise ApiError("refusing to download from an untrusted host", 400, "untrusted_image_host")

        filename = safe_filename(pin, size)
        target = library.dir / filename
        try:
            with download_lock:
                saved = download_image(url, target, overwrite=True, retries=3)
                # Never keep a file outside the library directory.
                saved.resolve().relative_to(library.dir)
                entry = library.add(pin, saved, size)
        except ImageDownloadError as exc:
            raise ApiError(f"download failed: {exc}", 502, "download_failed") from exc
        except ValueError as exc:
            raise ApiError("invalid library path", 500, "internal_error") from exc
        return entry

    def safe_filename(pin: Pin, size: str) -> str:
        from .download import pin_filename

        name = pin_filename(pin, size)
        if not Library.safe_name(name) or not name.lower().endswith((".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif")):
            raise ApiError("could not build a safe filename", 500, "internal_error")
        return name

    @app.post("/api/download")
    def api_download() -> Response:
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            raise ApiError("JSON body required", 400, "invalid_body")
        pin_obj = payload.get("pin")
        pin_payload = pin_obj if isinstance(pin_obj, dict) else None
        pin_ref = payload.get("pin_id")
        if pin_payload is None and not pin_ref:
            raise ApiError("pin_id or pin is required", 400, "invalid_pin")
        size = str(payload.get("size") or "orig").lower()
        if not SIZE_RE.match(size):
            raise ApiError("invalid size", 400, "invalid_size")

        pin: Optional[Pin] = None
        if pin_payload is not None:
            pin = _pin_from_dict(pin_payload)
        if pin_ref:
            pid = _pin_id(pin_ref)
            if pin_payload is not None and pin is not None and pin.id != pid:
                raise ApiError("pin and pin_id disagree", 400, "invalid_pin")
            # Resolve the canonical pin on the server so the image URL never
            # comes from the browser. Fall back to the supplied payload for
            # opaque ids that Pinterest will not resolve directly.
            try:
                pin = pin_client.get_pin(pid)
            except NotFoundError:
                if pin is None:
                    raise
        assert pin is not None
        entry = _save_pin(pin, size, pin_payload)
        return jsonify({"ok": True, "item": entry, "file_url": f"/api/library/file/{entry['file']}"})

    @app.post("/api/download_batch")
    def api_download_batch() -> Response:
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
            raise ApiError("JSON body with an items list is required", 400, "invalid_body")
        items = payload["items"][:MAX_BATCH]
        size = str(payload.get("size") or "orig").lower()
        if not SIZE_RE.match(size):
            raise ApiError("invalid size", 400, "invalid_size")
        results: List[Dict[str, Any]] = []
        for item in items:
            try:
                if not isinstance(item, dict):
                    raise ApiError("invalid item", 400, "invalid_pin")
                pin_payload = item.get("pin") if isinstance(item.get("pin"), dict) else None
                pin_ref = item.get("pin_id")
                pin = _pin_from_dict(pin_payload) if pin_payload is not None else None
                if pin_ref:
                    pid = _pin_id(pin_ref)
                    try:
                        pin = pin_client.get_pin(pid)
                    except NotFoundError:
                        if pin is None:
                            raise
                if pin is None:
                    raise ApiError("invalid item", 400, "invalid_pin")
                entry = _save_pin(pin, size, pin_payload)
                results.append({"ok": True, "pin_id": pin.id, "item": entry})
            except (ApiError, PinterestError) as exc:
                results.append({"ok": False, "pin_id": str(item.get("pin_id") if isinstance(item, dict) else ""), "error": str(exc)})
            except Exception as exc:  # keep going for the rest of the batch
                LOG.exception("batch item failed")
                results.append({"ok": False, "pin_id": "", "error": "internal error"})
        return jsonify({"ok": True, "results": results})

    @app.get("/api/library")
    def api_library() -> Response:
        return jsonify({"ok": True, "items": library.items(), "dir": str(library.dir)})

    @app.get("/api/library/file/<path:filename>")
    def api_library_file(filename: str) -> Response:
        path = library.file_path(filename)
        if path is None:
            raise ApiError("file not found", 404, "not_found")
        return send_from_directory(library.dir, path.name, mimetype=None, max_age=0)

    @app.delete("/api/library/file/<path:filename>")
    def api_library_delete(filename: str) -> Response:
        if not library.safe_name(filename):
            raise ApiError("invalid filename", 400, "invalid_filename")
        if not library.remove(filename):
            raise ApiError("file not found", 404, "not_found")
        return jsonify({"ok": True})

    # -- static assets -------------------------------------------------------
    @app.get("/static/<path:filename>")
    def static_files(filename: str) -> Response:
        # Only the three first-party assets exist; everything else is a 404.
        if filename not in ("app.css", "app.js", "favicon.svg"):
            return json_error("not found", 404, "not_found")
        return send_from_directory(WEB_DIR, filename, max_age=0)

    # -- server lifecycle ----------------------------------------------------
    return app


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------
def _pick_port(host: str, port: int) -> int:
    for candidate in (port, port + 1, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((host, candidate))
                return sock.getsockname()[1]
            except OSError:
                continue
    raise RuntimeError("no free port available")


def run_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    *,
    library_dir: Optional[os.PathLike | str] = None,
    open_browser: bool = True,
    min_delay: float = 0.6,
    ready: Optional[threading.Event] = None,
) -> None:
    """Start the local web UI. Blocks until interrupted."""
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError("pinscrape's web UI only binds to 127.0.0.1")
    host = "127.0.0.1"
    actual_port = _pick_port(host, int(port))
    app = create_app(library_dir=library_dir, min_delay=min_delay)
    token = app.config["PINSCRAPE_TOKEN"]
    url = f"http://{host}:{actual_port}/?token={token}"

    print("pinscrape web UI")
    print(f"  open:    {url}")
    print(f"  library: {app.config['PINSCRAPE_LIBRARY'].dir}")
    print("  stop:    Ctrl+C")
    if ready is not None:
        ready.set()

    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass

    app.run(host=host, port=actual_port, threaded=True, debug=False, use_reloader=False)
