"""Tests for the local web UI and its API.

These tests never touch the network: a fake PinterestClient serves canned
payloads so the server's routes, validation and security checks can be tested
offline. One optional live test at the bottom is skipped without a connection.
"""

from __future__ import annotations

import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from pinscrape.download import DownloadResult
from pinscrape.exceptions import NotFoundError, RateLimitError
from pinscrape.models import Board, Pin, User
from pinscrape.server import COOKIE_NAME, TOKEN_HEADER, create_app, run_server

PIN_IMAGES = {
    "236x": {"width": 236, "height": 419, "url": "https://i.pinimg.com/236x/aa/bb/cc/abcdef1234567890.jpg"},
    "474x": {"width": 474, "height": 842, "url": "https://i.pinimg.com/474x/aa/bb/cc/abcdef1234567890.jpg"},
    "orig": {"width": 1080, "height": 1920, "url": "https://i.pinimg.com/originals/aa/bb/cc/abcdef1234567890.jpg"},
}

SUMMARY = {
    "id": "1234567890123456",
    "title": "Cyberpunk wallpaper",
    "image_url": PIN_IMAGES["474x"]["url"],
    "image_sizes": {k: v["url"] for k, v in PIN_IMAGES.items()},
    "page_url": "https://www.pinterest.com/pin/1234567890123456/",
    "pinner": "someone",
    "pinner_name": "Some One",
    "pinner_image": "https://i.pinimg.com/75x75_RS/x.jpg",
    "pinner_follower_count": 12,
    "board": "My Board",
    "board_id": "99",
    "board_url": "/someone/my-board/",
    "created_at": "Fri, 19 May 2023 18:32:58 +0000",
    "width": 1080,
    "height": 1920,
    "dominant_color": "#112233",
    "tags": ["Cyberpunk City", "Neon"],
    "is_promoted": False,
    "is_video": False,
}

DETAIL = {
    "id": "1234567890123456",
    "type": "pin",
    "title": "Cyberpunk wallpaper",
    "description": "A futuristic city at night.",
    "seo_description": "A neon city.",
    "alt_text": "neon city",
    "tags": ["Cyberpunk City", "Neon"],
    "tagged_topics": [{"name": "Cyberpunk City", "url": "/ideas/x/"}, {"name": "Neon", "url": ""}],
    "hashtags": [],
    "image_url": PIN_IMAGES["orig"]["url"],
    "image_sizes": {k: v["url"] for k, v in PIN_IMAGES.items()},
    "width": 1080,
    "height": 1920,
    "dominant_color": "#112233",
    "page_url": "https://www.pinterest.com/pin/1234567890123456/",
    "link": "https://example.com/page",
    "domain": "example.com",
    "source": {"site_name": "Example", "url": "https://example.com/page", "title": "Page", "favicon": "", "type": ""},
    "pinner": {"username": "someone", "full_name": "Some One", "follower_count": 12, "about": "", "image_url": "", "page_url": "https://www.pinterest.com/someone/"},
    "via": None,
    "board": {"id": "99", "name": "My Board", "url": "/someone/my-board/"},
    "created_at": "Fri, 19 May 2023 18:32:58 +0000",
    "repin_count": 100,
    "share_count": 20,
    "comment_count": 1,
    "reaction_counts": {"1": 720},
    "is_video": False,
    "video_url": None,
    "is_promoted": False,
}


class FakeClient:
    """Stands in for PinterestClient with canned data and no network."""

    def __init__(self):
        self.calls = []

    def search_page(self, query, *, cursor=None, page_size=25, scope="pins"):
        self.calls.append(("search_page", query, cursor, page_size))
        if query == "empty":
            return [], None
        pins = [Pin.from_api({"id": f"100{i}", "title": f"Pin {i} {query}", "images": PIN_IMAGES, "pinner": {"username": "u"}, "type": "pin"}) for i in range(3)]
        if query == "ratelimit":
            raise RateLimitError("slow down", status=429)
        return pins, ("CURSOR123" if cursor is None else None)

    def get_pin(self, pin_id):
        self.calls.append(("get_pin", pin_id))
        if pin_id == "4040":
            raise NotFoundError("Pin not found.", status=404)
        raw = {"id": pin_id, "title": DETAIL["title"], "images": PIN_IMAGES, "pinner": {"username": "someone", "full_name": "Some One"},
               "board": {"id": "99", "name": "My Board", "url": "/someone/my-board/"}, "description": "desc", "repin_count": 5,
               "created_at": "Fri, 19 May 2023 18:32:58 +0000", "type": "pin",
               "pin_join": {"visual_annotation": ["Cyberpunk City", "Neon"], "annotations_with_links": {"Cyberpunk City": {"url": "/ideas/x/"}}}}
        return Pin.from_api(raw)

    def related_page(self, pin_ref, *, cursor=None, page_size=25):
        self.calls.append(("related_page", pin_ref, cursor))
        if str(pin_ref).startswith("e1_"):
            raise NotFoundError("Pin not found.", status=404)
        pin = Pin.from_api({"id": "1000", "title": "Related one", "images": PIN_IMAGES, "pinner": {"username": "u"}, "type": "pin"})
        return [pin], None

    def suggest(self, term, *, count=6):
        return [f"{term} 1", f"{term} 2"]

    def user(self, username):
        self.calls.append(("user", username))
        if username == "ghost":
            raise NotFoundError("User not found.", status=404)
        return User.from_api({"username": username, "full_name": "Pinterest", "follower_count": 10, "pin_count": 5, "board_count": 1}, username=username)

    def user_boards_page(self, username, *, cursor=None, page_size=25):
        return [Board.from_api({"id": "555", "name": "Board " + username, "url": f"/{username}/board/", "pin_count": 3, "type": "board"})], None

    def get_board(self, board_ref):
        if "missing" in board_ref:
            raise NotFoundError("board missing")
        return Board.from_api({"id": "555", "name": "Resolved Board", "url": "/pinterestpredicts/board/", "owner": {"username": "owner"}})

    def board_pins_page(self, board_id, board_url=None, *, cursor=None, page_size=25):
        self.calls.append(("board_pins_page", board_id, board_url, cursor))
        pin = Pin.from_api({"id": "2000", "title": "Board pin", "images": PIN_IMAGES, "pinner": {"username": "u"}, "type": "pin"})
        return [pin], None


class ServerTestBase(unittest.TestCase):
    def setUp(self):
        self.client = FakeClient()
        self.lib = Path(tempfile.mkdtemp(prefix="pinscrape_lib_"))
        self.token = "test-token-123"
        self.app = create_app(client=self.client, library_dir=self.lib, token=self.token)
        self.app.testing = True
        self.http = self.app.test_client()
        self.h = {TOKEN_HEADER: self.token}
        # Patch the actual download so tests never leave localhost.
        import pinscrape.server as server_mod

        self._orig_download = server_mod.download_image
        self._downloads = []

        def fake_download(url, dest, **kwargs):
            self._downloads.append((url, str(dest)))
            dest = Path(dest)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(b"\xff\xd8\xff" + b"0" * 60)
            return dest

        server_mod.download_image = fake_download
        self._server_mod = server_mod

    def tearDown(self):
        self._server_mod.download_image = self._orig_download
        shutil.rmtree(self.lib, ignore_errors=True)

    def post(self, path, body=None, headers=None):
        hh = dict(self.h)
        hh.update({"X-Requested-With": "pinscrape", "Content-Type": "application/json"})
        if headers:
            hh.update(headers)
        return self.http.post(path, data=json.dumps(body or {}), headers=hh)

    def delete(self, path, headers=None):
        hh = dict(self.h)
        hh.update({"X-Requested-With": "pinscrape"})
        if headers:
            hh.update(headers)
        return self.http.delete(path, headers=hh)


class SecurityTests(ServerTestBase):
    def test_index_requires_token_and_sets_cookie(self):
        r = self.http.get("/")
        self.assertEqual(r.status_code, 403)
        r = self.http.get(f"/?token={self.token}")
        self.assertEqual(r.status_code, 200)
        self.assertIn(self.token, r.get_data(as_text=True))  # token embedded for the page
        self.assertIn("Content-Security-Policy", r.headers)
        self.assertEqual(r.headers.get("X-Frame-Options"), "DENY")
        cookie = r.headers.get("Set-Cookie", "")
        self.assertIn(COOKIE_NAME, cookie)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        # With the cookie, "/" works without ?token.
        r2 = self.http.get("/")
        self.assertEqual(r2.status_code, 200)
        # Wrong token rejected.
        self.assertEqual(self.http.get("/?token=wrong").status_code, 403)

    def test_api_requires_token(self):
        self.assertEqual(self.http.get("/api/health").status_code, 403)
        self.assertEqual(self.http.get("/api/health", headers={TOKEN_HEADER: "nope"}).status_code, 403)
        self.assertEqual(self.http.get("/api/health", headers=self.h).status_code, 200)

    def test_cookie_auth_for_read_only_file_requests(self):
        # <img> tags cannot send the X-Pin-Token header, so GET requests may use
        # the HttpOnly cookie set on "/".
        (self.lib / "saved.jpg").write_bytes(b"\xff\xd8\xff" + b"1" * 20)
        self.http.set_cookie(COOKIE_NAME, self.token)
        r = self.http.get("/api/library/file/saved.jpg")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.data[:3], b"\xff\xd8\xff")
        self.assertEqual(self.http.get("/api/health").status_code, 200)
        # The cookie alone never authorises a state change.
        r = self.http.post("/api/download", data=json.dumps({"pin_id": "1234567890123456"}),
                           headers={"Content-Type": "application/json", "X-Requested-With": "pinscrape"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.get_json()["code"], "unauthorized")
        # A wrong cookie is rejected.
        self.http.set_cookie(COOKIE_NAME, "wrong")
        self.assertEqual(self.http.get("/api/library/file/saved.jpg").status_code, 403)
        self.http.delete_cookie(COOKIE_NAME)

    def test_forbidden_host_header(self):
        r = self.http.get("/api/health", headers={**self.h, "Host": "evil.example.com"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.get_json()["code"], "forbidden_host")

    def test_state_changes_need_csrf_headers(self):
        body = {"pin_id": "1234567890123456"}
        # Missing X-Requested-With
        r = self.http.post("/api/download", data=json.dumps(body), headers={**self.h, "Content-Type": "application/json"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.get_json()["code"], "csrf")
        # Cross-site Sec-Fetch-Site
        r = self.post("/api/download", body, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(r.status_code, 403)
        # Cross-origin Origin header
        r = self.post("/api/download", body, headers={"Origin": "http://evil.example.com"})
        self.assertEqual(r.status_code, 403)
        # Same-origin passes the guard
        r = self.post("/api/download", body, headers={"Origin": "http://localhost"})
        self.assertEqual(r.status_code, 200)

    def test_security_headers_on_api(self):
        r = self.http.get("/api/health", headers=self.h)
        for key in ("X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Cross-Origin-Resource-Policy", "Permissions-Policy", "Cache-Control"):
            self.assertIn(key, r.headers)
        self.assertEqual(r.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(r.headers["Cache-Control"], "no-store")

    def test_static_only_serves_known_assets(self):
        r = self.http.get("/static/app.css")
        self.assertEqual(r.status_code, 200)
        for bad in ("/static/../server.py", "/static/%2e%2e/server.py", "/static/app.js.bak", "/static/nope.js"):
            self.assertEqual(self.http.get(bad).status_code, 404, bad)

    def test_path_traversal_on_library(self):
        (self.lib / "ok.jpg").write_bytes(b"x" * 10)
        for path in (
            "/api/library/file/..%2F..%2Fserver.py",
            "/api/library/file/..%5C..%5Cserver.py",
            "/api/library/file/%2e%2e%2findex.json",
            "/api/library/file/nope.jpg",
        ):
            r = self.http.get(path, headers=self.h)
            self.assertIn(r.status_code, (400, 404), path)

    def test_download_only_allows_pinimg_hosts(self):
        # A malicious pin payload with an internal URL must not be fetched.
        evilt = dict(SUMMARY, id="9999999999999999", image_url="http://127.0.0.1:80/secret", image_sizes={"orig": "http://127.0.0.1:80/secret"})
        self.client.get_pin = lambda pid: (_ for _ in ()).throw(NotFoundError("Pin not found."))
        try:
            r = self.post("/api/download", {"pin_id": evilt["id"], "pin": evilt, "size": "orig"})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.get_json()["code"], "untrusted_image_host")
            self.assertEqual(self._downloads, [])
            # file:// and other schemes are rejected too
            for url in ("file:///C:/Windows/win.ini", "https://evil.example.com/x.jpg", "https://i.pinimg.com.evil.com/x.jpg"):
                evil2 = dict(evilt, image_url=url, image_sizes={"orig": url})
                r = self.post("/api/download", {"pin_id": evilt["id"], "pin": evil2})
                self.assertEqual(r.status_code, 400, url)
            self.assertEqual(self._downloads, [])
        finally:
            del self.client.get_pin

    def test_invalid_inputs(self):
        cases = [
            ("/api/search", {}),
            ("/api/search?q=", {}),
            ("/api/search?q=x&limit=abc", {}),
            ("/api/search?q=x&cursor=%21%21bad%21%21", {}),
            ("/api/suggest", {}),
        ]
        for path, _ in cases:
            r = self.http.get(path, headers=self.h)
            self.assertIn(r.status_code, (200, 400), path)
        self.assertEqual(self.http.get("/api/search?q=x&cursor=%21%21bad%21%21", headers=self.h).status_code, 400)
        self.assertEqual(self.http.get("/api/search?q=", headers=self.h).status_code, 400)
        self.assertEqual(self.http.get("/api/pin/!!bad!!", headers=self.h).status_code, 400)
        self.assertEqual(self.http.get("/api/user/!!bad!!", headers=self.h).status_code, 400)
        self.assertEqual(self.http.get("/api/board?ref=", headers=self.h).status_code, 400)
        self.assertEqual(self.http.get("/api/board?ref=notaboarurl", headers=self.h).status_code, 400)
        self.assertEqual(self.post("/api/download", {"size": "orig"}).status_code, 400)
        self.assertEqual(self.post("/api/download", {"pin_id": "1234567890123456", "size": "999999x"}).status_code, 400)
        self.assertEqual(self.post("/api/download", "not-an-object").status_code, 400)
        self.assertEqual(self.post("/api/download_batch", {"items": "nope"}).status_code, 400)

    def test_limit_is_clamped(self):
        r = self.http.get("/api/search?q=test&limit=99999", headers=self.h)
        self.assertEqual(r.status_code, 200)
        call = [c for c in self.client.calls if c[0] == "search_page"][-1]
        self.assertEqual(call[3], 50)

    def test_large_body_rejected(self):
        big = {"pin_id": "1", "junk": "x" * (100 * 1024)}
        r = self.post("/api/download", big)
        self.assertEqual(r.status_code, 413)

    def test_json_errors_are_json(self):
        r = self.http.get("/api/does-not-exist", headers=self.h)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.get_json()["ok"], False)
        r = self.http.put("/api/search", headers={**self.h, "X-Requested-With": "pinscrape", "Origin": "http://localhost"})
        self.assertEqual(r.status_code, 405)
        self.assertEqual(r.get_json()["ok"], False)


class ApiTests(ServerTestBase):
    def test_search_first_page_and_pagination(self):
        r = self.http.get("/api/search?q=neon&limit=10", headers=self.h)
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertTrue(d["ok"])
        self.assertEqual(d["query"], "neon")
        self.assertEqual(len(d["pins"]), 3)
        self.assertEqual(d["cursor"], "CURSOR123")
        pin = d["pins"][0]
        self.assertEqual(pin["id"], "1000")
        self.assertIn("image_sizes", pin)
        self.assertIn("pinner", pin)
        # page 2 uses the cursor and reports no further cursor
        r2 = self.http.get("/api/search?q=neon&cursor=CURSOR123", headers=self.h)
        d2 = r2.get_json()
        self.assertIsNone(d2["cursor"])
        self.assertEqual(self.client.calls[-1][2], "CURSOR123")

    def test_search_empty_results(self):
        r = self.http.get("/api/search?q=empty", headers=self.h)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["pins"], [])

    def test_search_rate_limit_becomes_429(self):
        r = self.http.get("/api/search?q=ratelimit", headers=self.h)
        self.assertEqual(r.status_code, 429)
        self.assertEqual(r.get_json()["code"], "rate_limited")

    def test_pin_detail(self):
        r = self.http.get("/api/pin/1234567890123456", headers=self.h)
        self.assertEqual(r.status_code, 200)
        pin = r.get_json()["pin"]
        for key in ("title", "description", "tags", "tagged_topics", "pinner", "board", "created_at", "repin_count", "share_count", "reaction_counts", "image_sizes", "seo_description", "dominant_color"):
            self.assertIn(key, pin, key)
        self.assertEqual(pin["pinner"]["username"], "someone")
        self.assertEqual(pin["tags"], ["Cyberpunk City", "Neon"])
        self.assertEqual(pin["image_sizes"]["orig"], PIN_IMAGES["orig"]["url"])

    def test_pin_detail_accepts_url_and_slug(self):
        r = self.http.get("/api/pin/https://www.pinterest.com/pin/cyberpunk-wallpaper--1234567890123456/", headers=self.h)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["pin"]["id"], "1234567890123456")
        r = self.http.get("/api/pin/4040", headers=self.h)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.get_json()["code"], "not_found")

    def test_related_and_opaque_fallback(self):
        r = self.http.get("/api/related/1234567890123456?limit=5", headers=self.h)
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual(d["mode"], "related")
        self.assertEqual(len(d["pins"]), 1)
        # Opaque e1_ id: related endpoint 404s, server falls back to keyword search.
        r = self.http.get("/api/related/e1_opaque?limit=5&q=cyberpunk+city", headers=self.h)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["mode"], "similar")
        self.assertEqual(len(r.get_json()["pins"]), 3)
        # Opaque id without a fallback query cannot be resolved.
        r = self.http.get("/api/related/e1_opaque", headers=self.h)
        self.assertEqual(r.status_code, 404)

    def test_suggest(self):
        r = self.http.get("/api/suggest?q=cyb", headers=self.h)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["suggestions"], ["cyb 1", "cyb 2"])
        self.assertEqual(self.http.get("/api/suggest?q=", headers=self.h).get_json()["suggestions"], [])

    def test_user_and_boards(self):
        r = self.http.get("/api/user/pinterest", headers=self.h)
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual(d["user"]["username"], "pinterest")
        self.assertEqual(d["boards"][0]["name"], "Board pinterest")
        self.assertEqual(self.http.get("/api/user/ghost", headers=self.h).status_code, 404)
        # Username given as a URL
        r = self.http.get("/api/user/https://www.pinterest.com/pinterest/", headers=self.h)
        self.assertEqual(r.status_code, 200)

    def test_board_by_url_and_id(self):
        r = self.http.get("/api/board?ref=/pinterestpredicts/board/", headers=self.h)
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual(d["board"]["id"], "555")
        self.assertEqual(d["board"]["name"], "Resolved Board")
        self.assertEqual(len(d["pins"]), 1)
        call = [c for c in self.client.calls if c[0] == "board_pins_page"][-1]
        self.assertEqual(call[1], "555")
        self.assertEqual(call[2], "/pinterestpredicts/board/")
        # by raw numeric id
        r = self.http.get("/api/board?ref=555", headers=self.h)
        self.assertEqual(r.status_code, 200)
        # missing board
        r = self.http.get("/api/board?ref=/someone/missing/", headers=self.h)
        self.assertEqual(r.status_code, 404)

    def test_download_then_library_lifecycle(self):
        r = self.post("/api/download", {"pin_id": "1234567890123456", "size": "474x"})
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        item = d["item"]
        self.assertTrue(item["file"].endswith(".jpg"))
        self.assertEqual(item["pin_id"], "1234567890123456")
        self.assertEqual(item["size"], "474x")
        self.assertEqual(self._downloads[0][0], PIN_IMAGES["474x"]["url"])
        # file served back
        r = self.http.get(d["file_url"], headers=self.h)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.data.startswith(b"\xff\xd8\xff"))
        # listed in library
        r = self.http.get("/api/library", headers=self.h)
        self.assertEqual(len(r.get_json()["items"]), 1)
        # deleting removes both entry and file
        r = self.delete(f"/api/library/file/{item['file']}")
        self.assertEqual(r.status_code, 200)
        self.assertFalse((self.lib / item["file"]).exists())
        self.assertEqual(len(self.http.get("/api/library", headers=self.h).get_json()["items"]), 0)
        self.assertEqual(self.delete(f"/api/library/file/{item['file']}").status_code, 404)

    def test_download_for_unresolvable_pin_uses_client_payload(self):
        # get_pin returns 404 for this id; the supplied summary carries image_sizes.
        r = self.post("/api/download", {"pin_id": "1234567890123456", "pin": SUMMARY, "size": "orig"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self._downloads[0][0], PIN_IMAGES["orig"]["url"])

    def test_download_rejects_mismatched_pin(self):
        r = self.post("/api/download", {"pin_id": "1234567890123456", "pin": {**SUMMARY, "id": "9999999999999999"}})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["code"], "invalid_pin")

    def test_download_batch(self):
        items = [{"pin_id": "1234567890123456", "size": "474x"}, {"pin_id": "4040"}, {"pin_id": "!!bad!!"}]
        r = self.post("/api/download_batch", {"items": items, "size": "474x"})
        self.assertEqual(r.status_code, 200)
        res = r.get_json()["results"]
        self.assertEqual(len(res), 3)
        self.assertTrue(res[0]["ok"])
        self.assertFalse(res[1]["ok"])
        self.assertFalse(res[2]["ok"])
        self.assertEqual(len(self._downloads), 1)

    def test_health(self):
        r = self.http.get("/api/health", headers=self.h)
        d = r.get_json()
        self.assertTrue(d["ok"])
        self.assertEqual(d["library"], str(self.lib.resolve()))


class RunnerTests(unittest.TestCase):
    def test_run_server_refuses_non_local_host(self):
        with self.assertRaises(ValueError):
            run_server(host="0.0.0.0", open_browser=False)

    def test_create_app_uses_given_token(self):
        lib = Path(tempfile.mkdtemp(prefix="pinscrape_lib_"))
        try:
            app = create_app(client=FakeClient(), library_dir=lib, token="abc")
            self.assertEqual(app.config["PINSCRAPE_TOKEN"], "abc")
            self.assertFalse(app.config["PINSCRAPE_OWNED_CLIENT"])
        finally:
            shutil.rmtree(lib, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
