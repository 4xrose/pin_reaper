"""Command-line interface for pinscrape.

Examples::

    pinscrape search "dark fantasy art" -n 100 -o out
    pinscrape pin https://www.pinterest.com/pin/18225573485391300/
    pinscrape board https://www.pinterest.com/pinterest/... -n 50 -o out
    pinscrape related 18225573485391300 -n 20 --json
    pinscrape user pinterest --boards
    pinscrape image https://i.pinimg.com/236x/...jpg -o out --size orig
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, List, Optional

from .client import PinterestClient
from .download import DownloadResult, download_pins
from .exceptions import PinterestError


def _fix_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:
            pass


def _progress(done: int, total: Optional[int], result: DownloadResult) -> None:
    if result.ok:
        state = "skip" if result.skipped else "ok  "
        name = result.path.name if result.path else "?"
        print(f"[{done}/{total or '?'}] {state} {name}")
    else:
        print(f"[{done}/{total or '?'}] FAIL {result.error}")


def _print_json(data: Any) -> None:
    print(json.dumps(data, ensure_ascii=False, indent=2))


def _make_client(args: argparse.Namespace) -> PinterestClient:
    return PinterestClient(min_delay=args.delay, timeout=30.0)


def _run_search(args: argparse.Namespace) -> int:
    client = _make_client(args)
    if args.json:
        pins = client.search_pins(args.query, limit=args.limit, page_size=args.page_size, scope=args.scope)
        _print_json([p.to_dict(args.size) for p in pins])
        return 0
    print(f"search: {args.query!r} (limit {args.limit if args.limit is not None else 'all'})")
    results = client.search_and_download(
        args.query,
        args.out,
        limit=args.limit,
        size=args.size,
        workers=args.workers,
        overwrite=args.overwrite,
        page_size=args.page_size,
        on_progress=_progress,
    )
    return _summarize(results, args.out)


def _run_pin(args: argparse.Namespace) -> int:
    client = _make_client(args)
    pin = client.get_pin(args.target)
    if args.json:
        _print_json(pin.to_dict(args.size))
        return 0
    results = download_pins(
        [pin], args.out, size=args.size, workers=1, overwrite=args.overwrite, on_progress=_progress, total_hint=1
    )
    return _summarize(results, args.out)


def _run_related(args: argparse.Namespace) -> int:
    client = _make_client(args)
    pins = client.related(args.target, limit=args.limit, page_size=args.page_size)
    if args.json:
        _print_json([p.to_dict(args.size) for p in pins])
        return 0
    print(f"related: {args.target}")
    results = download_pins(
        pins,
        args.out,
        size=args.size,
        workers=args.workers,
        overwrite=args.overwrite,
        on_progress=_progress,
        total_hint=args.limit,
    )
    return _summarize(results, args.out)


def _run_board(args: argparse.Namespace) -> int:
    client = _make_client(args)
    if args.json:
        pins = client.board_pins(args.target, limit=args.limit, page_size=args.page_size)
        _print_json([p.to_dict(args.size) for p in pins])
        return 0
    print(f"board: {args.target}")
    results = client.board_download(
        args.target,
        args.out,
        limit=args.limit,
        size=args.size,
        workers=args.workers,
        overwrite=args.overwrite,
        page_size=args.page_size,
        on_progress=_progress,
    )
    return _summarize(results, args.out)


def _run_user(args: argparse.Namespace) -> int:
    client = _make_client(args)
    user = client.user(args.username)
    data = user.to_dict()
    if args.boards:
        boards = client.user_boards(args.username, limit=args.limit)
        data["boards"] = [b.to_dict() for b in boards]
    _print_json(data)
    return 0


def _run_image(args: argparse.Namespace) -> int:
    client = _make_client(args)
    out = Path(args.out)
    # "pinscrape image URL -o out" means a folder unless -o names a file.
    if not out.suffix and not str(args.out).endswith(("/", "\\")):
        dest: Any = str(out) + os.sep
    else:
        dest = str(out)
    path = client.download_image(args.url, dest, size=args.size, overwrite=args.overwrite)
    print(path)
    return 0


def _run_web(args: argparse.Namespace) -> int:
    from .server import run_server

    try:
        run_server(
            port=args.port,
            library_dir=args.library,
            open_browser=not args.no_browser,
            min_delay=args.delay,
        )
    except KeyboardInterrupt:
        print("\nstopped")
    return 0


def _summarize(results: List[DownloadResult], out_dir: str) -> int:
    ok = sum(1 for r in results if r.ok)
    failed = [r for r in results if not r.ok]
    skipped = sum(1 for r in results if r.ok and r.skipped)
    print(f"done: {ok} saved ({skipped} already on disk), {len(failed)} failed -> {out_dir}")
    for r in failed:
        print(f"  failed {r.pin.id or '?'}: {r.error}")
    return 0 if not failed else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pinscrape",
        description="Search Pinterest and download pin images from the command line.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_download_options(sp: argparse.ArgumentParser, out_default: Optional[str]) -> None:
        sp.add_argument("-o", "--out", default=out_default, help="output directory")
        sp.add_argument("--size", default="orig", help="image size: orig, 736x, 564x, 474x, 236x ... (default: orig)")
        sp.add_argument("--workers", type=int, default=5, help="parallel image downloads (default: 5)")
        sp.add_argument("--overwrite", action="store_true", help="re-download files that already exist")
        sp.add_argument("--json", action="store_true", help="print metadata as JSON instead of downloading")
        sp.add_argument("--delay", type=float, default=0.8, help="minimum delay in seconds between API calls")

    sp = sub.add_parser("search", help="search pins by keyword and download them")
    sp.add_argument("query", help="keywords to search for")
    sp.add_argument("-n", "--limit", type=int, default=50, help="max pins (default: 50, 0 = all)")
    sp.add_argument("--page-size", type=int, default=25, help="results per API page (default: 25)")
    sp.add_argument("--scope", default="pins", help="search scope (default: pins)")
    add_download_options(sp, "downloads")
    sp.set_defaults(func=_run_search)

    sp = sub.add_parser("pin", help="fetch one pin by id or URL")
    sp.add_argument("target", help="numeric pin id or /pin/... URL")
    add_download_options(sp, "downloads")
    sp.set_defaults(func=_run_pin)

    sp = sub.add_parser("related", help="fetch pins related to a pin")
    sp.add_argument("target", help="numeric pin id or /pin/... URL")
    sp.add_argument("-n", "--limit", type=int, default=25, help="max pins (default: 25)")
    sp.add_argument("--page-size", type=int, default=25, help="results per API page")
    add_download_options(sp, "downloads")
    sp.set_defaults(func=_run_related)

    sp = sub.add_parser("board", help="fetch pins from a board URL or id")
    sp.add_argument("target", help="board URL (/user/board/) or numeric board id")
    sp.add_argument("-n", "--limit", type=int, default=100, help="max pins (default: 100, 0 = all)")
    sp.add_argument("--page-size", type=int, default=25, help="results per API page")
    add_download_options(sp, "downloads")
    sp.set_defaults(func=_run_board)

    sp = sub.add_parser("user", help="show a user profile (and optionally their boards)")
    sp.add_argument("username", help="username or profile URL")
    sp.add_argument("--boards", action="store_true", help="also list the user's boards")
    sp.add_argument("-n", "--limit", type=int, default=25, help="max boards when --boards is used")
    sp.add_argument("--delay", type=float, default=0.8, help="minimum delay in seconds between API calls")
    sp.set_defaults(func=_run_user)

    sp = sub.add_parser("image", help="download any image URL")
    sp.add_argument("url", help="image URL (i.pinimg.com size can be rewritten with --size)")
    sp.add_argument("-o", "--out", default="downloads", help="output directory or file path")
    sp.add_argument("--size", default=None, help="rewrite pinimg size: orig, 736x, 564x, 474x, 236x ...")
    sp.add_argument("--overwrite", action="store_true")
    sp.add_argument("--delay", type=float, default=0.8)
    sp.set_defaults(func=_run_image)

    sp = sub.add_parser("web", help="open the PIN REAPER local web UI (search, gallery, related pins, library)")
    sp.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1 (default: 8765, auto-picks a free one)")
    sp.add_argument("--library", default="pinscrape_library", help="folder for saved images (default: ./pinscrape_library)")
    sp.add_argument("--no-browser", action="store_true", help="do not open the browser automatically")
    sp.add_argument("--delay", type=float, default=0.6, help="minimum delay in seconds between Pinterest API calls")
    sp.set_defaults(func=_run_web)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    _fix_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)
    # -n 0 / negative means "no limit" for the paging commands.
    if getattr(args, "limit", None) is not None and args.limit <= 0 and args.command != "user":
        args.limit = None
    try:
        return int(args.func(args))
    except (PinterestError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
