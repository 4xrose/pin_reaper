"""Exceptions raised by pinscrape."""

from __future__ import annotations

from typing import Any, Optional


class PinterestError(Exception):
    """Base class for every pinscrape error."""


class BootstrapError(PinterestError):
    """Could not establish a session with Pinterest."""


class TransportError(PinterestError):
    """Network-level failure after all retries."""

    def __init__(self, message: str, *, url: str = "", cause: Optional[BaseException] = None):
        super().__init__(message)
        self.url = url
        self.__cause__ = cause


class ResourceError(PinterestError):
    """Pinterest answered with a resource-level error."""

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        code: Optional[int] = None,
        resource: str = "",
        payload: Any = None,
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.resource = resource
        self.payload = payload


class RateLimitError(ResourceError):
    """Pinterest is throttling the session."""


class NotFoundError(ResourceError):
    """The requested pin, board or user does not exist."""


class ImageDownloadError(PinterestError):
    """An image could not be downloaded."""

    def __init__(self, message: str, *, url: str = "", cause: Optional[BaseException] = None):
        super().__init__(message)
        self.url = url
        self.__cause__ = cause
