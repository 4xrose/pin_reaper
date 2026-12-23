"""pinscrape - a small Python library for searching Pinterest and downloading images.

Quick start::

    from pinscrape import PinterestClient

    client = PinterestClient()
    for pin in client.search("cyberpunk city", limit=10):
        print(pin.title, pin.image_url("orig"))

    client.search_and_download("cyberpunk city", "out", limit=50)
"""

from .client import PinterestClient, parse_board_ref, parse_pin_id, parse_username
from .download import (
    DownloadResult,
    download_image,
    download_pins,
    fetch_image,
    pin_filename,
    rewrite_image_size,
    search_and_download,
    slugify,
    url_filename,
)
from .exceptions import (
    BootstrapError,
    ImageDownloadError,
    NotFoundError,
    PinterestError,
    RateLimitError,
    ResourceError,
    TransportError,
)
from .models import Board, Pin, User

__version__ = "0.1.0"

__all__ = [
    "PinterestClient",
    "Pin",
    "Board",
    "User",
    "DownloadResult",
    "PinterestError",
    "BootstrapError",
    "TransportError",
    "ResourceError",
    "RateLimitError",
    "NotFoundError",
    "ImageDownloadError",
    "download_image",
    "download_pins",
    "fetch_image",
    "search_and_download",
    "rewrite_image_size",
    "pin_filename",
    "slugify",
    "url_filename",
    "parse_pin_id",
    "parse_username",
    "parse_board_ref",
    "__version__",
]
