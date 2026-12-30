"""Validated, bounded inputs from Control."""

import hashlib
import math
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

MAX_SEGMENT_BYTES = 2 * 1024 * 1024
SAFE_SOURCE_ID = re.compile(r'^[A-Za-z0-9_-]{1,64}$')


class WorkError(Exception):
    def __init__(self, code: str, *, transient: bool = False):
        super().__init__(code)
        self.code = code
        self.transient = transient


def origin(value: str, *, allow_http: bool = False) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme not in ({"https", "http"} if allow_http else {"https"})
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Expected an explicit origin without credentials, path, query or fragment")
    return f"{parsed.scheme}://{parsed.netloc}".rstrip("/")


def number(value, *, maximum: float = 4 * 60 * 60 * 1000) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WorkError("invalid_manifest")
    if not math.isfinite(value) or not 0 <= value <= maximum:
        raise WorkError("invalid_manifest")
    return value


def text(value, *, maximum=256) -> str:
    if not isinstance(value, str) or not value or len(value) > maximum:
        raise WorkError("invalid_manifest")
    return value


@dataclass(frozen=True)
class Source:
    source_id: str
    speaker_id: str
    speaker_name: str
    start_ms: float
    end_ms: float
    size: int
    sha256: str
    sample_rate: int

    @classmethod
    def parse(cls, value: dict):
        if not isinstance(value, dict):
            raise WorkError("invalid_manifest")
        start, end = number(value.get("start_ms")), number(value.get("end_ms"))
        size = value.get("size")
        rate = value.get("sample_rate")
        digest = value.get("sha256")
        if (
            end <= start
            or end - start > 30000
            or rate != 24000
            or isinstance(size, bool)
            or not isinstance(size, int)
            or not 0 < size <= MAX_SEGMENT_BYTES
            or size % 2
            or not isinstance(digest, str)
            or len(digest) != 64
            or any(c not in "0123456789abcdef" for c in digest)
            or abs(size / 2 / rate * 1000 - (end - start)) > 100
            or value.get("encoding", "pcm_s16le") != "pcm_s16le"
        ):
            raise WorkError("invalid_manifest")
        source_id = text(value.get("source_id"), maximum=64)
        if not SAFE_SOURCE_ID.fullmatch(source_id):
            raise WorkError("invalid_manifest")
        return cls(
            source_id,
            text(value.get("speaker_id"), maximum=256),
            text(value.get("speaker_name"), maximum=200),
            start,
            end,
            size,
            digest,
            rate,
        )

    def check_audio(self, data: bytes) -> None:
        if len(data) != self.size or hashlib.sha256(data).hexdigest() != self.sha256:
            raise WorkError("source_integrity_failed")
