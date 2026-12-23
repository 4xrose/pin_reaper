"""Tests for pinscrape.

Offline unit tests always run. Live tests hit pinterest.com and are skipped
when the network (or Pinterest) is unavailable. Run with::

    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from pinscrape import (
    NotFoundError,
    Pin,
    PinterestClient,
    download_image,
    fetch_image,
    pin_filename,
    rewrite_image_size,
    slugify,
)
from pinscrape.client import parse_board_ref, parse_pin_id, parse_username

SAMPLE_IMAGES = {
    "236x": {"width": 236, "height": 419, "url": "https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg"},
    "474x": {"width": 474, "height": 842, "url": "https://i.pinimg.com/474x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg"},
    "orig": {"width": 1080, "height": 1920, "url": "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg"},
}


class OfflineUnitTests(unittest.TestCase):
    def test_parse_pin_id(self):
        self.assertEqual(parse_pin_id("18225573485391300"), "18225573485391300")
        self.assertEqual(parse_pin_id("https://www.pinterest.com/pin/18225573485391300/"), "18225573485391300")
        self.assertEqual(
            parse_pin_id("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/"),
            "18225573485391300",
        )
        self.assertEqual(parse_pin_id("/pin/tokyo--297026537943205587/"), "297026537943205587")
        self.assertEqual(parse_pin_id("e1_AfqPShx_xwHNqcATQPJKgvmH8UA84igmCYNp-POz7S8NEan0LFL5"), "e1_AfqPShx_xwHNqcATQPJKgvmH8UA84igmCYNp-POz7S8NEan0LFL5")
        with self.assertRaises(ValueError):
            parse_pin_id("not a pin id!")

    def test_parse_username(self):
        self.assertEqual(parse_username("pinterest"), "pinterest")
        self.assertEqual(parse_username("@pinterest"), "pinterest")
        self.assertEqual(parse_username("https://www.pinterest.com/pinterest/"), "pinterest")
        self.assertEqual(parse_username("https://www.pinterest.com/pinterest/boards/"), "pinterest")
        self.assertEqual(parse_username("/pinterest/"), "pinterest")

    def test_parse_board_ref(self):
        self.assertEqual(parse_board_ref("1097822915356787490"), ("id", "1097822915356787490"))
        self.assertEqual(
            parse_board_ref("https://www.pinterest.com/pinterestpredicts/swan-affair/"),
            ("url", "/pinterestpredicts/swan-affair/"),
        )
        self.assertEqual(parse_board_ref("/someuser/some-board/"), ("url", "/someuser/some-board/"))
        with self.assertRaises(ValueError):
            parse_board_ref("justoneword")

    def test_rewrite_image_size(self):
        url = "https://i.pinimg.com/236x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg"
        self.assertEqual(
            rewrite_image_size(url, "orig"),
            "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg",
        )
        self.assertEqual(
            rewrite_image_size(url, "original"),
            "https://i.pinimg.com/originals/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg",
        )
        self.assertEqual(
            rewrite_image_size(url, "474x"),
            "https://i.pinimg.com/474x/97/9c/41/979c417b5cdc67e890c73837c7c42a81.jpg",
        )
        # Profile avatars are not touched.
        avatar = "https://i.pinimg.com/75x75_RS/fe/93/8b/fe938bcb26493957979cafd376ae07aa.jpg"
        self.assertEqual(rewrite_image_size(avatar, "orig"), avatar)
        # Other hosts are not touched.
        self.assertEqual(rewrite_image_size("https://example.com/a.jpg", "orig"), "https://example.com/a.jpg")
        # Nonsense target sizes are ignored.
        self.assertEqual(rewrite_image_size(url, "huge"), url)

    def test_slugify_and_filename(self):
        self.assertEqual(slugify("Cyberpunk Wallpaper: Futuristic City!"), "cyberpunk-wallpaper-futuristic-city")
        self.assertEqual(slugify("東京の夜"), "")
        pin = Pin(
            id="18225573485391300",
            raw={"title": "Cyberpunk Wallpaper", "images": SAMPLE_IMAGES},
        )
        self.assertEqual(pin_filename(pin, "orig"), "cyberpunk-wallpaper-18225573485391300.jpg")
        opaque = Pin(id="e1_abcdef", raw={"title": "Hello World", "images": {"orig": {"url": "https://i.pinimg.com/originals/aa/bb/cc/x.png"}}})
        name = pin_filename(opaque, "orig")
        self.assertTrue(name.startswith("hello-world-"))
        self.assertTrue(name.endswith(".png"))
        # Deterministic for the same pin.
        self.assertEqual(name, pin_filename(opaque, "orig"))

    def test_pin_model(self):
        raw = {
            "id": "42",
            "type": "pin",
            "grid_title": "Grid Title",
            "description": "A description",
            "images": SAMPLE_IMAGES,
            "pinner": {"username": "someone", "full_name": "Some One"},
            "board": {"id": "99", "name": "My Board", "url": "/someone/my-board/"},
            "link": "https://example.com/page",
            "created_at": "Tue, 15 Dec 2026 13:18:21 +0000",
            "reaction_counts": {"1": 5},
            "is_promoted": False,
        }
        pin = Pin.from_api(raw)
        self.assertEqual(pin.id, "42")
        self.assertEqual(pin.title, "Grid Title")
        self.assertEqual(pin.description, "A description")
        self.assertEqual(pin.pinner_username, "someone")
        self.assertEqual(pin.pinner_name, "Some One")
        self.assertEqual(pin.board_name, "My Board")
        self.assertEqual(pin.board_url, "/someone/my-board/")
        self.assertEqual(pin.link, "https://example.com/page")
        self.assertEqual((pin.width, pin.height), (1080, 1920))
        self.assertEqual(sorted(pin.image_urls), ["236x", "474x", "orig"])
        # Fallback when a requested size is missing.
        self.assertEqual(pin.image_url("736x"), pin.image_url("orig"))
        d = pin.to_dict("474x")
        self.assertEqual(d["image_url"], SAMPLE_IMAGES["474x"]["url"])
        self.assertEqual(d["pinner"], "someone")
        self.assertFalse(d["is_promoted"])
        # Pin with no images at all.
        empty = Pin.from_api({"id": "7"})
        self.assertIsNone(empty.image_url())
        self.assertEqual(empty.title, "")


def _network_available() -> bool:
    if os.environ.get("PINSCRAPE_SKIP_LIVE") == "1":
        return False
    try:
        import requests

        requests.get("https://www.pinterest.com/", timeout=10)
        return True
    except Exception:
        return False


@unittest.skipUnless(_network_available(), "Pinterest is not reachable from this environment")
class LiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = PinterestClient(min_delay=0.8)
        cls.tmp = Path(tempfile.mkdtemp(prefix="pinscrape_test_"))

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_01_bootstrap(self):
        self.assertTrue(self.client.ensure_session())

    def test_02_search_and_pagination(self):
        pins = list(self.client.search("dark fantasy art", limit=7, page_size=3))
        self.assertEqual(len(pins), 7)
        self.assertEqual(len({p.id for p in pins}), 7)
        for pin in pins:
            self.assertTrue(pin.id)
            self.assertTrue(pin.image_url("orig").startswith("https://i.pinimg.com/"))

    def test_03_get_pin_and_related(self):
        pin = self.client.get_pin("https://www.pinterest.com/pin/cyberpunk-wallpaper--18225573485391300/")
        self.assertEqual(pin.id, "18225573485391300")
        self.assertTrue(pin.title)
        self.assertIsNotNone(pin.image_url("orig"))
        self.assertEqual(self.client.get_pin("18225573485391300").id, pin.id)
        related = list(self.client.related(pin.id, limit=3))
        self.assertEqual(len(related), 3)

    def test_04_user_and_boards(self):
        user = self.client.user("pinterest")
        self.assertEqual(user.username, "pinterest")
        self.assertGreater(user.follower_count or 0, 0)
        boards = list(self.client.user_boards("pinterest", limit=2))
        self.assertEqual(len(boards), 2)
        self.assertTrue(boards[0].id)
        pins = list(self.client.board_pins(boards[0].url, limit=2))
        self.assertEqual(len(pins), 2)
        self.assertTrue(pins[0].image_url("orig"))

    def test_05_search_and_download(self):
        out = self.tmp / "search"
        results = self.client.search_and_download("cyberpunk city", out, limit=3, workers=2, size="474x")
        self.assertEqual(len(results), 3)
        self.assertTrue(all(r.ok for r in results))
        for r in results:
            self.assertTrue(r.path and r.path.exists() and r.path.stat().st_size > 0)
        lines = (out / "metadata.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 3)
        meta = json.loads(lines[0])
        self.assertIn("local_path", meta)
        self.assertIn("image_url", meta)

    def test_06_direct_image(self):
        orig = SAMPLE_IMAGES["orig"]["url"]
        small = rewrite_image_size(orig, "236x")
        path = download_image(small, self.tmp / "direct" / "small.jpg")
        self.assertTrue(path.exists() and path.stat().st_size > 0)
        big_bytes = fetch_image(orig)
        small_bytes = fetch_image(small)
        self.assertGreater(len(big_bytes), len(small_bytes))

    def test_07_errors(self):
        with self.assertRaises(NotFoundError):
            self.client.get_pin("1")
        with self.assertRaises(NotFoundError):
            self.client.user("zz_nonexistent_user_abc123984")


if __name__ == "__main__":
    unittest.main()
