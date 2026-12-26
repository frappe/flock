"""Stdlib-only HTTP client and webhook verifier for Flock backend APIs."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

_TIMESTAMP_RE = re.compile(r"[0-9]{1,12}")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
_MAX_JSON_BYTES = 8 * 1024 * 1024
_MAX_ERROR_BYTES = 64 * 1024
_DEFAULT_MAX_RECORDING_BYTES = 2 * 1024 * 1024 * 1024


class FlockError(Exception):
    """Error returned by a Flock gateway or control endpoint."""

    def __init__(
        self,
        code: str,
        status: int,
        message: str | None = None,
        *,
        retryable: bool | None = None,
    ) -> None:
        self.code = code
        self.status = status
        self.message = message or code
        self.retryable = (
            status >= 500 or status == 429 or code == "control_unavailable"
            if retryable is None
            else retryable
        )
        super().__init__(self.message)


class FlockUnavailableError(FlockError):
    """Transient network, timeout, or 5xx availability error."""


@dataclass(frozen=True, slots=True)
class RecordingArtifact:
    """Downloaded MP4 recording payload and metadata headers."""

    data: bytes
    content_type: str | None
    state: str | None
    duration_ms: int | None
    content_length: int | None = None


@dataclass(frozen=True, slots=True)
class WebhookVerification:
    """Result of verifying an incoming Flock webhook request."""

    valid: bool
    reason: str | None = None
    timestamp: int | None = None
    idempotency_key: str | None = None
    key_id: str | None = None
    payload_digest: str | None = None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuses HTTP redirects so Bearer secrets are never forwarded."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _compact(values: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in values.items() if v is not None}


def _parse_int_header(value: str | None) -> int | None:
    if value is None:
        return None
    try:
        return int(value)
    except ValueError:
        return None


def _build_safe_opener() -> urllib.request.OpenerDirector:
    opener = urllib.request.OpenerDirector()
    opener.add_handler(urllib.request.ProxyHandler())
    opener.add_handler(urllib.request.HTTPHandler())
    opener.add_handler(urllib.request.HTTPSHandler())
    opener.add_handler(NoRedirect())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    return opener


def _validate_base_url(url: str, *, allow_insecure_http: bool) -> str:
    base_url = url.strip().rstrip("/")
    if not base_url or _CONTROL_RE.search(base_url):
        raise FlockError("invalid_request", 0, "FlockClient requires a valid non-empty url", retryable=False)
    try:
        parsed = urllib.parse.urlsplit(base_url)
        port = parsed.port
    except ValueError as exc:
        raise FlockError("invalid_request", 0, "FlockClient requires a valid url", retryable=False) from exc
    host = (parsed.hostname or "").lower()
    loopback = host in _LOOPBACK_HOSTS
    scheme_ok = parsed.scheme == "https" or (parsed.scheme == "http" and (loopback or allow_insecure_http))
    if (
        not scheme_ok
        or not host
        or port == 0
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise FlockError(
            "invalid_request",
            0,
            "FlockClient requires https (or loopback http) without credentials, query, or fragment",
            retryable=False,
        )
    return base_url


def _validate_path_segment(value: str, label: str) -> str:
    if not isinstance(value, str) or not value or value in (".", "..") or _CONTROL_RE.search(value):
        raise FlockError("invalid_request", 0, f"Invalid {label}", retryable=False)
    return urllib.parse.quote(value, safe="")


def _read_bounded(stream: Any, max_bytes: int, status: int = 200) -> bytes:
    headers = getattr(stream, "headers", None)
    content_length = _parse_int_header(headers.get("Content-Length")) if headers is not None else None
    if content_length is not None and content_length > max_bytes:
        raise FlockError("response_too_large", status, "Response exceeded size limit", retryable=False)
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = stream.read(min(65536, max_bytes - total + 1))
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise FlockError("response_too_large", status, "Response exceeded size limit", retryable=False)
        chunks.append(chunk)
    remaining = getattr(stream, "length", None)
    transfer_encoding = headers.get("Transfer-Encoding") if headers is not None else None
    if (isinstance(remaining, int) and remaining > 0) or (
        content_length is not None and not transfer_encoding and total < content_length
    ):
        raise FlockUnavailableError("control_unavailable", 0, "Incomplete HTTP response body", retryable=True)
    return b"".join(chunks)


class FlockClient:
    """Synchronous stdlib-only client for the Flock gateway /v1/* API."""

    def __init__(
        self,
        url: str,
        secret: str,
        *,
        timeout: float = 5.0,
        allow_insecure_http: bool = False,
        opener: urllib.request.OpenerDirector | None = None,
    ) -> None:
        base_url = _validate_base_url(url, allow_insecure_http=allow_insecure_http)
        cleaned_secret = secret.strip()
        if not cleaned_secret or _CONTROL_RE.search(cleaned_secret):
            raise FlockError("invalid_request", 0, "FlockClient requires a valid non-empty secret", retryable=False)
        if isinstance(timeout, bool) or not math.isfinite(timeout) or timeout <= 0:
            raise FlockError("invalid_request", 0, "FlockClient timeout must be a positive number", retryable=False)
        self._base_url = base_url
        self._secret = cleaned_secret
        self._timeout = float(timeout)
        self._opener = opener if opener is not None else _build_safe_opener()

    def _open(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        *,
        headers: Mapping[str, str] | None = None,
        authenticate: bool = True,
        max_bytes: int = _MAX_JSON_BYTES,
    ) -> tuple[bytes, Any]:
        req_headers: dict[str, str] = {}
        if authenticate:
            req_headers["Authorization"] = f"Bearer {self._secret}"
        data: bytes | None = None
        if payload is not None:
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            req_headers["Content-Type"] = "application/json"
        if headers:
            req_headers.update(headers)
        request = urllib.request.Request(
            f"{self._base_url}{path}",
            data=data,
            headers=req_headers,
            method=method,
        )
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                status = getattr(response, "status", 200)
                return _read_bounded(response, max_bytes, status), response.headers
        except urllib.error.HTTPError as exc:
            try:
                raw_body = _read_bounded(exc, _MAX_ERROR_BYTES, exc.code)
            except FlockError as read_err:
                if read_err.code == "response_too_large":
                    raw_body = b""
                else:
                    raise
            except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as read_exc:
                raise FlockUnavailableError(
                    "control_unavailable",
                    exc.code if exc.code >= 500 else 0,
                    str(read_exc),
                    retryable=True,
                ) from read_exc
            code, message = self._decode_error(raw_body, exc.code, exc.reason)
            if 300 <= exc.code < 400:
                raise FlockError(
                    code or "redirect_refused",
                    exc.code,
                    message or f"HTTP {exc.code} redirect refused",
                    retryable=False,
                ) from exc
            if exc.code >= 500 or code == "control_unavailable":
                raise FlockUnavailableError(
                    code or "control_unavailable", exc.code, message, retryable=True
                ) from exc
            raise FlockError(code or "request_failed", exc.code, message) from exc
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as exc:
            raise FlockUnavailableError(
                "control_unavailable", 0, str(exc), retryable=True
            ) from exc

    @staticmethod
    def _decode_error(
        raw_body: bytes, status: int, reason: Any
    ) -> tuple[str | None, str | None]:
        if raw_body:
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
                if isinstance(parsed, dict):
                    code = parsed.get("code")
                    message = parsed.get("message")
                    return (
                        str(code) if code is not None else None,
                        str(message) if message is not None else None,
                    )
            except (UnicodeDecodeError, json.JSONDecodeError):
                pass
        return None, str(reason) if reason else f"HTTP {status}"

    def _json(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> Any:
        body, _ = self._open(method, path, payload)
        if not body:
            return None
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise FlockUnavailableError(
                "control_unavailable", 200, "Invalid JSON response", retryable=True
            ) from exc

    def rtp_capabilities(
        self, etag: str | None = None
    ) -> tuple[dict[str, Any] | None, str | None, bool]:
        req_headers = {"If-None-Match": etag} if etag else None
        try:
            body, resp_headers = self._open(
                "GET",
                "/v1/rtp-capabilities",
                headers=req_headers,
                authenticate=False,
            )
        except FlockError as exc:
            if exc.status == 304:
                cause = exc.__cause__
                resp_etag = (
                    cause.headers.get("ETag")
                    if isinstance(cause, urllib.error.HTTPError) and cause.headers
                    else None
                )
                return None, resp_etag or etag, True
            raise
        try:
            parsed = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise FlockUnavailableError(
                "control_unavailable", 200, "Invalid JSON response", retryable=True
            ) from exc
        return parsed, resp_headers.get("ETag"), False

    def ensure_room(
        self,
        room: str,
        *,
        external_id: str | None = None,
        settings: dict[str, Any] | None = None,
        operation_id: str | None = None,
    ) -> dict[str, Any]:
        payload = _compact(
            {
                "room": room,
                "external_id": external_id,
                "settings": settings,
                "operation_id": operation_id or str(uuid4()),
            }
        )
        return self._json("POST", "/v1/rooms/ensure", payload)

    def ensure_session(
        self,
        room: str,
        *,
        operation_id: str | None = None,
        e2ee_required: bool | None = None,
        caption_title: str | None = None,
    ) -> dict[str, Any]:
        payload = _compact(
            {
                "room": room,
                "operation_id": operation_id or str(uuid4()),
                "e2ee_required": e2ee_required,
                "caption_title": caption_title,
            }
        )
        return self._json("POST", "/v1/sessions/ensure", payload)

    def get_session(
        self, room: str, *, retire_idle: bool | None = None
    ) -> dict[str, Any] | None:
        return self._json(
            "POST", "/v1/sessions/get", _compact({"room": room, "retire_idle": retire_idle})
        )

    def end_session(
        self, room: str, session: str, *, operation_id: str | None = None
    ) -> dict[str, Any]:
        return self._json(
            "POST",
            "/v1/sessions/end",
            {
                "room": room,
                "session": session,
                "operation_id": operation_id or str(uuid4()),
            },
        )

    def create_grant(self, room: str, subject: str, **kwargs: Any) -> dict[str, Any]:
        payload = {"room": room, "subject": subject, **_compact(kwargs)}
        return self._json("POST", "/v1/grants", payload)

    def configure_webhook(
        self, url: str | None, *, secret: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"url": url}
        if secret is not None:
            payload["secret"] = secret
        return self._json("POST", "/v1/webhooks", payload)

    def moderate(
        self, kind: str, room: str, *, operation_id: str | None = None, **kwargs: Any
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "kind": kind,
            "room": room,
            "operation_id": operation_id or str(uuid4()),
            **_compact(kwargs),
        }
        if kind == "spotlight" and "subject" in kwargs and kwargs["subject"] is None:
            payload["subject"] = None
        return self._json("POST", "/v1/moderation", payload)

    def room_policy(self, room: str, session: str) -> dict[str, Any]:
        return self._json("POST", "/v1/rooms/policy", {"room": room, "session": session})

    def manage_room(
        self,
        room: str,
        session: str,
        actor: str,
        action: str,
        *,
        operation_id: str | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "room": room,
            "session": session,
            "actor": actor,
            "action": action,
            **_compact(kwargs),
        }
        if action != "snapshot":
            payload["operation_id"] = operation_id or str(uuid4())
        elif operation_id is not None:
            payload["operation_id"] = operation_id
        return self._json("POST", "/v1/rooms/manage", payload)

    def get_operation(self, operation_id: str) -> dict[str, Any]:
        encoded = _validate_path_segment(operation_id, "operation_id")
        return self._json("GET", f"/v1/operations/{encoded}")

    def get_room(self, project: str, room: str) -> dict[str, Any]:
        encoded_project = _validate_path_segment(project, "project")
        encoded_room = _validate_path_segment(room, "room")
        return self._json("GET", f"/v1/projects/{encoded_project}/rooms/{encoded_room}")

    def download_recording(
        self, capture: str, *, max_bytes: int = _DEFAULT_MAX_RECORDING_BYTES
    ) -> RecordingArtifact:
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes <= 0:
            raise FlockError("invalid_request", 0, "max_bytes must be a positive integer", retryable=False)
        body, resp_headers = self._open(
            "POST", "/v1/recording/artifact", {"capture": capture}, max_bytes=max_bytes
        )
        return RecordingArtifact(
            data=body,
            content_type=resp_headers.get("Content-Type"),
            state=resp_headers.get("X-Flock-Recording-State"),
            duration_ms=_parse_int_header(
                resp_headers.get("X-Flock-Recording-Duration-Ms")
            ),
            content_length=_parse_int_header(resp_headers.get("Content-Length")),
        )

    def ack_recording(self, capture: str) -> dict[str, Any]:
        return self._json("POST", "/v1/recording/ack", {"capture": capture})

    def delete_recording(self, capture: str) -> dict[str, Any]:
        return self._json("POST", "/v1/recording/delete", {"capture": capture})

    def recording_delivery_status(self, capture: str) -> dict[str, Any]:
        return self._json("POST", "/v1/recording/delivery-status", {"capture": capture})

    def get_transcription(self, capture: str) -> dict[str, Any]:
        return self._json("POST", "/v1/transcription/artifact", {"capture": capture})

    def ack_transcription(self, capture: str) -> dict[str, Any]:
        return self._json("POST", "/v1/transcription/ack", {"capture": capture})


def verify_webhook_signature(
    raw_body: bytes | str,
    headers: Mapping[str, str],
    secret: str | Sequence[str],
    *,
    max_age_seconds: int = 300,
    now: float | None = None,
) -> WebhookVerification:
    """Verify HMAC-SHA256 signature and timestamp freshness of a Flock webhook."""
    lowered = {k.lower(): v for k, v in headers.items()}
    ts = lowered.get("x-flock-timestamp")
    signature = lowered.get("x-flock-signature")
    idempotency_key = lowered.get("x-flock-idempotency-key")
    key_id = lowered.get("x-flock-key-id")

    if not ts or not signature:
        return WebhookVerification(
            valid=False,
            reason="missing_headers",
            idempotency_key=idempotency_key,
            key_id=key_id,
        )
    if not _TIMESTAMP_RE.fullmatch(ts):
        return WebhookVerification(
            valid=False,
            reason="invalid_timestamp",
            idempotency_key=idempotency_key,
            key_id=key_id,
        )

    parsed_ts = int(ts)
    current_time = time.time() if now is None else now
    if (
        isinstance(max_age_seconds, bool)
        or isinstance(current_time, bool)
        or not math.isfinite(max_age_seconds)
        or not math.isfinite(current_time)
        or max_age_seconds < 0
        or abs(current_time - parsed_ts) > max_age_seconds
    ):
        return WebhookVerification(
            valid=False,
            reason="timestamp_out_of_range",
            timestamp=parsed_ts,
            idempotency_key=idempotency_key,
            key_id=key_id,
        )

    secrets = (secret,) if isinstance(secret, str) else tuple(secret)
    candidates = [candidate for candidate in secrets if isinstance(candidate, str) and candidate.strip()]
    if not candidates:
        return WebhookVerification(
            valid=False,
            reason="invalid_secret",
            timestamp=parsed_ts,
            idempotency_key=idempotency_key,
            key_id=key_id,
        )

    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
    signed_payload = ts.encode("ascii") + b"." + body_bytes
    provided = signature.strip().lower()

    for candidate in candidates:
        expected = hmac.new(
            candidate.encode("utf-8"), signed_payload, hashlib.sha256
        ).hexdigest()
        if hmac.compare_digest(expected, provided):
            return WebhookVerification(
                valid=True,
                timestamp=parsed_ts,
                idempotency_key=idempotency_key,
                key_id=key_id,
                payload_digest=hashlib.sha256(signed_payload).hexdigest(),
            )

    return WebhookVerification(
        valid=False,
        reason="invalid_signature",
        timestamp=parsed_ts,
        idempotency_key=idempotency_key,
        key_id=key_id,
    )
