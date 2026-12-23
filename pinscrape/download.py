"""Image downloading helpers for pinscrape."""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Tuple, Union
from urllib.parse import unquote, urlparse

import requests

from .exceptions import ImageDownloadError
from .models import RESIZABLE_SIZES, Pin

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
IMAGE_HOSTS = ("i.pinimg.com", "i.pinimg.com/", "v1.pinimg.com")
_ALLOWED_CONTENT_PREFIXES = ("image/", "video/", "application/octet-stream")
_PINIMG_RE = re.compile(r"^(https?://i\.pinimg\.com/)([^/]+)(/.*)$")
_TARGET_SIZE_RE = re.compile(r"^\d+x\d*$")

PathLike = Union[str, os.PathLike]


# ---------------------------------------------------------------------------
# URL utilities
# ---------------------------------------------------------------------------
def normalize_size(size: str) -> str:
    """Map friendly size names to the folder names used by i.pinimg.com."""
    if size is None:
        return ""
    s = str(size).strip().lower()
    if s in ("orig", "original", "originals", "full", "raw"):
        return "originals"
    return s


def rewrite_image_size(url: str, size: str) -> str:
    """Ask i.pinimg.com for another size of the same image.

    Works for standard pin images such as
    ``https://i.pinimg.com/236x/ab/cd/ef/<hash>.jpg``. Profile avatars
    (``..._RS``) and non-pinimg URLs are returned untouched.
    """
    target = normalize_size(size)
    if not target or not url:
        return url
    m = _PINIMG_RE.match(url)
    if not m:
        return url
    current = m.group(2)
    if current not in RESIZABLE_SIZES:
        return url
    if target != "originals" and not _TARGET_SIZE_RE.match(target):
        return url
    if target == current:
        return url
    return f"{m.group(1)}{target}{m.group(3)}"


def _extension_from_url(url: str) -> str:
    path = urlparse(url).path
    suffix = Path(path).suffix.lower()
    if suffix in (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"):
        return suffix
    return ".jpg"


def _extension_from_content_type(content_type: str, fallback: str = ".jpg") -> str:
    ct = (content_type or "").split(";")[0].strip().lower()
    mapping = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "image/avif": ".avif",
        "image/bmp": ".bmp",
    }
    return mapping.get(ct, fallback)


def slugify(text: str, max_len: int = 60) -> str:
    """Turn a title into a safe, lowercase ASCII filename fragment."""
    if not text:
        return ""
    text = unicodedata.normalize("NFKD", text)
    text = text.encode("ascii", "ignore").decode("ascii")
    text = re.sub(r"[^a-zA-Z0-9]+", "-", text).strip("-").lower()
    if len(text) > max_len:
        text = text[:max_len].rsplit("-", 1)[0].strip("-") or text[:max_len]
    return text


def short_pin_id(pin: Pin) -> str:
    pid = pin.id or ""
    if pid.isdigit():
        return pid
    return hashlib.sha1(pid.encode("utf-8")).hexdigest()[:10]


def pin_filename(pin: Pin, size: str = "orig", max_slug: int = 60) -> str:
    """Build a readable, collision-resistant filename for a pin."""
    url = pin.image_url(size) or ""
    ext = _extension_from_url(url)
    slug = slugify(pin.title or pin.description or "", max_len=max_slug)
    short = short_pin_id(pin)
    slug = slug or "pin"
    return f"{slug}-{short}{ext}"


def url_filename(url: str) -> str:
    """Build a filename from a bare image URL."""
    parsed = urlparse(url)
    stem = Path(unquote(parsed.path)).stem
    stem = re.sub(r"[^a-zA-Z0-9_-]+", "", stem)[:24] or hashlib.sha1(url.encode()).hexdigest()[:12]
    parent = Path(parsed.path).parent.name
    ext = _extension_from_url(url)
    return f"{stem}-{parent}{ext}" if parent else f"{stem}{ext}"


# ---------------------------------------------------------------------------
# Single-file download
# ---------------------------------------------------------------------------
def _make_session(session: Optional[requests.Session] = None) -> requests.Session:
    if session is not None:
        return session
    s = requests.Session()
    s.headers.update(
        {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://www.pinterest.com/",
        }
    )
    return s


def download_image(
    url: str,
    dest: Optional[PathLike] = None,
    *,
    size: Optional[str] = None,
    overwrite: bool = False,
    session: Optional[requests.Session] = None,
    timeout: float = 30.0,
    retries: int = 3,
) -> Path:
    """Download an image (or video) URL to disk.

    Parameters
    ----------
    url:
        Any image URL. ``i.pinimg.com`` URLs can be resized on the fly with
        ``size`` (``"orig"``, ``"736x"``, ``"564x"``, ``"474x"``, ``"236x"`` ...).
    dest:
        File path, directory, or ``None`` to save into the current directory.
        If a directory is given, a name is derived from the URL.
    overwrite:
        Skip the download and return the existing file when it is non-empty.
    """
    if not url:
        raise ImageDownloadError("empty image URL")
    if size:
        url = rewrite_image_size(url, size)

    if dest is None:
        target = Path.cwd() / url_filename(url)
    else:
        target = Path(dest)
        if target.exists() and target.is_dir():
            target = target / url_filename(url)
        elif str(dest).endswith(("/", "\\")):
            target = target / url_filename(url)

    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and target.stat().st_size > 0 and not overwrite:
        return target

    http = _make_session(session)
    last_error: Optional[BaseException] = None
    tmp = target.with_name(target.name + ".part")

    for attempt in range(retries + 1):
        try:
            with http.get(url, stream=True, timeout=timeout) as resp:
                if resp.status_code in (429, 500, 502, 503, 504):
                    last_error = ImageDownloadError(f"HTTP {resp.status_code}", url=url)
                    if attempt < retries:
                        delay = resp.headers.get("Retry-After")
                        wait = float(delay) if delay and delay.isdigit() else 1.5 * (attempt + 1)
                        time.sleep(min(wait, 20))
                        continue
                    raise last_error
                if resp.status_code != 200:
                    raise ImageDownloadError(f"HTTP {resp.status_code} for {url}", url=url)

                content_type = resp.headers.get("Content-Type", "")
                ct_base = content_type.split(";")[0].strip().lower()
                if ct_base and not any(ct_base.startswith(p) for p in _ALLOWED_CONTENT_PREFIXES):
                    raise ImageDownloadError(f"unexpected content type {content_type!r} for {url}", url=url)

                with open(tmp, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=64 * 1024):
                        if chunk:
                            fh.write(chunk)

                if tmp.stat().st_size == 0:
                    raise ImageDownloadError(f"empty response for {url}", url=url)

                # Trust the server's content type for the extension when the
                # URL does not clearly name an image format.
                desired_ext = _extension_from_content_type(content_type, fallback=target.suffix or _extension_from_url(url))
                final_target = target
                if desired_ext and target.suffix.lower() not in (".jpg", ".jpeg", ".png", ".gif", ".webp", ".mp4", ".bmp", ".avif"):
                    final_target = target.with_suffix(desired_ext)

                os.replace(tmp, final_target)
                return final_target
        except ImageDownloadError:
            _safe_unlink(tmp)
            raise
        except (requests.RequestException, OSError) as exc:
            last_error = exc
            _safe_unlink(tmp)
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
                continue

    raise ImageDownloadError(f"failed to download {url}: {last_error}", url=url, cause=last_error if isinstance(last_error, BaseException) else None)


def _safe_unlink(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def fetch_image(
    url: str,
    *,
    size: Optional[str] = None,
    session: Optional[requests.Session] = None,
    timeout: float = 30.0,
    retries: int = 3,
) -> bytes:
    """Fetch an image into memory and return its bytes."""
    if not url:
        raise ImageDownloadError("empty image URL")
    if size:
        url = rewrite_image_size(url, size)
    http = _make_session(session)
    last_error: Optional[BaseException] = None
    for attempt in range(retries + 1):
        try:
            resp = http.get(url, timeout=timeout)
            if resp.status_code == 200:
                if not resp.content:
                    raise ImageDownloadError(f"empty response for {url}", url=url)
                return resp.content
            if resp.status_code in (429, 500, 502, 503, 504) and attempt < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise ImageDownloadError(f"HTTP {resp.status_code} for {url}", url=url)
        except ImageDownloadError:
            raise
        except requests.RequestException as exc:
            last_error = exc
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
    raise ImageDownloadError(f"failed to fetch {url}: {last_error}", url=url, cause=last_error if isinstance(last_error, BaseException) else None)


# ---------------------------------------------------------------------------
# Batch download
# ---------------------------------------------------------------------------
@dataclass
class DownloadResult:
    """Outcome for one pin in a batch download."""

    pin: Pin
    path: Optional[Path]
    ok: bool
    skipped: bool = False
    error: Optional[str] = None

    def to_dict(self, size: str = "orig") -> Dict[str, Any]:
        data = self.pin.to_dict(size)
        data["local_path"] = str(self.path) if self.path else None
        data["ok"] = self.ok
        data["skipped"] = self.skipped
        if self.error:
            data["error"] = self.error
        return data


ProgressCallback = Callable[[int, Optional[int], DownloadResult], None]


def download_pins(
    pins: Iterable[Pin],
    out_dir: PathLike,
    *,
    size: str = "orig",
    workers: int = 4,
    overwrite: bool = False,
    metadata: bool = True,
    on_progress: Optional[ProgressCallback] = None,
    timeout: float = 30.0,
    retries: int = 3,
    total_hint: Optional[int] = None,
) -> List[DownloadResult]:
    """Download the images of many pins concurrently.

    ``pins`` may be any iterable, including the lazy generator returned by
    ``PinterestClient.search`` / ``board_pins``. A ``metadata.jsonl`` file is
    appended to ``out_dir`` with one JSON object per downloaded pin.
    """
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    thread_local = threading.local()
    workers = max(1, int(workers or 1))

    def worker(pin: Pin) -> Tuple[DownloadResult, Optional[Dict[str, Any]]]:
        session = getattr(thread_local, "session", None)
        if session is None:
            session = _make_session()
            thread_local.session = session

        url = pin.image_url(size)
        if not url:
            return DownloadResult(pin=pin, path=None, ok=False, error="pin has no image"), None

        filename = pin_filename(pin, size)
        target = out_path / filename
        existed = target.exists() and target.stat().st_size > 0 and not overwrite
        try:
            saved = download_image(
                url,
                target,
                overwrite=overwrite,
                session=session,
                timeout=timeout,
                retries=retries,
            )
        except ImageDownloadError as exc:
            return DownloadResult(pin=pin, path=None, ok=False, error=str(exc)), None

        meta = pin.to_dict(size)
        meta["local_path"] = str(saved)
        meta["ok"] = True
        return DownloadResult(pin=pin, path=saved, ok=True, skipped=existed), meta

    results: List[DownloadResult] = []
    metadata_path = out_path / "metadata.jsonl"
    seen_ids: set = set()

    # Keep a bounded number of in-flight downloads when iterating lazily.
    pending_limit = max(workers * 3, workers)
    pending: Dict[Any, Pin] = {}

    def emit(results_ready: List[Tuple[DownloadResult, Optional[Dict[str, Any]]]]) -> None:
        for result, meta in results_ready:
            results.append(result)
            if meta is not None:
                meta["index"] = len(results)
                if metadata:
                    with open(metadata_path, "a", encoding="utf-8") as fh:
                        fh.write(json.dumps(meta, ensure_ascii=False) + "\n")
            if on_progress is not None:
                try:
                    on_progress(len(results), total_hint, result)
                except Exception:
                    pass

    with ThreadPoolExecutor(max_workers=workers) as pool:
        pin_iter: Iterator[Pin] = iter(pins)
        exhausted = False
        while True:
            while not exhausted and len(pending) < pending_limit:
                try:
                    pin = next(pin_iter)
                except StopIteration:
                    exhausted = True
                    break
                if pin.id and pin.id in seen_ids:
                    continue
                if pin.id:
                    seen_ids.add(pin.id)
                fut = pool.submit(worker, pin)
                pending[fut] = pin

            if not pending:
                if exhausted:
                    break
                continue

            # Wait for at least one future to finish.
            for fut in as_completed(list(pending.keys()), timeout=None):
                pending.pop(fut, None)
                try:
                    ready = fut.result()
                except Exception as exc:  # pragma: no cover - defensive
                    results.append(DownloadResult(pin=Pin(id=""), path=None, ok=False, error=str(exc)))
                    if on_progress is not None:
                        try:
                            on_progress(len(results), total_hint, results[-1])
                        except Exception:
                            pass
                    break
                emit([ready])
                # Only handle one completion per loop so new pins get submitted
                # as slots free up, keeping the pipeline moving.
                break

    return results


def search_and_download(
    client: Any,
    query: str,
    out_dir: PathLike,
    *,
    limit: Optional[int] = 50,
    size: str = "orig",
    workers: int = 4,
    overwrite: bool = False,
    metadata: bool = True,
    page_size: int = 25,
    on_progress: Optional[ProgressCallback] = None,
) -> List[DownloadResult]:
    """Convenience wrapper: search a keyword and download the results."""
    pins = client.search(query, limit=limit, page_size=page_size)
    return download_pins(
        pins,
        out_dir,
        size=size,
        workers=workers,
        overwrite=overwrite,
        metadata=metadata,
        on_progress=on_progress,
        total_hint=limit,
    )
