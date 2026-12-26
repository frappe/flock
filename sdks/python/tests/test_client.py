"""Unit tests for the stdlib-only Flock Python backend SDK."""

from __future__ import annotations

import hashlib
import hmac
import http.server
import json
import threading
import unittest
from typing import Any

from flock_sdk import (
    FlockClient,
    FlockError,
    FlockUnavailableError,
    RecordingArtifact,
    verify_webhook_signature,
)


def _sign(body: bytes | str, secret: str, ts: int) -> str:
    raw = body.encode("utf-8") if isinstance(body, str) else body
    return hmac.new(
        secret.encode("utf-8"),
        f"{ts}.".encode("ascii") + raw,
        hashlib.sha256,
    ).hexdigest()


class _RecordingServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.routes: dict[tuple[str, str], Any] = {}
        server_ref = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return None

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw_body = self.rfile.read(length) if length else b""
                entry = {
                    "method": self.command,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "raw_body": raw_body,
                    "json": json.loads(raw_body.decode("utf-8")) if raw_body else None,
                }
                server_ref.requests.append(entry)
                responder = server_ref.routes.get((self.command, self.path))
                if responder is None:
                    self._send(404, {"code": "not_found", "message": "not found"})
                    return
                status, headers, body = responder(entry)
                self._send(status, body, headers)

            def _send(
                self,
                status: int,
                body: bytes | dict[str, Any] | None,
                headers: dict[str, str] | None = None,
            ) -> None:
                self.send_response(status)
                extra = headers or {}
                if isinstance(body, bytes):
                    payload = body
                elif body is None:
                    payload = b""
                else:
                    payload = json.dumps(body).encode("utf-8")
                    extra = {"Content-Type": "application/json", **extra}
                for key, value in extra.items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                if payload:
                    self.wfile.write(payload)

            def do_GET(self) -> None:
                self._handle()

            def do_POST(self) -> None:
                self._handle()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)


class FlockClientTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = _RecordingServer()
        self.client = FlockClient(self.server.url, "test-secret-token")

    def tearDown(self) -> None:
        self.server.close()

    def test_constructor_validation(self) -> None:
        for url, secret, timeout in (
            ("   ", "sec", 5.0),
            ("http://127.0.0.1:8000", "  ", 5.0),
            ("http://127.0.0.1:8000", "sec", 0),
            ("http://127.0.0.1:8000", "sec", -1),
            ("http://127.0.0.1:8000", "sec", float("nan")),
            ("http://127.0.0.1:8000", "sec", True),
        ):
            with self.assertRaises(FlockError) as ctx:
                FlockClient(url, secret, timeout=timeout)
            self.assertEqual(ctx.exception.code, "invalid_request")
            self.assertFalse(ctx.exception.retryable)

    def test_ensure_session_auto_operation_id_and_bearer_auth(self) -> None:
        self.server.routes[("POST", "/v1/sessions/ensure")] = lambda req: (
            200,
            {},
            {"project": "proj", "room": req["json"]["room"], "session": "sess-1", "status": "active"},
        )
        result = self.client.ensure_session("room-1", caption_title="Daily")
        self.assertEqual(result["session"], "sess-1")
        recorded = self.server.requests[-1]
        self.assertEqual(recorded["headers"]["authorization"], "Bearer test-secret-token")
        self.assertEqual(recorded["json"]["room"], "room-1")
        self.assertEqual(recorded["json"]["caption_title"], "Daily")
        self.assertEqual(len(recorded["json"]["operation_id"]), 36)
        self.assertNotIn("e2ee_required", recorded["json"])

    def test_ensure_room_get_and_end_session(self) -> None:
        self.server.routes[("POST", "/v1/rooms/ensure")] = lambda req: (
            200,
            {},
            {"room": req["json"]["room"]},
        )
        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            200,
            {},
            {"session": "sess-1", "status": "active"},
        )
        self.server.routes[("POST", "/v1/sessions/end")] = lambda req: (
            200,
            {},
            {"accepted": True},
        )
        self.client.ensure_room("r1", external_id="r1", settings={"meeting_type": "restricted"})
        self.assertEqual(len(self.server.requests[-1]["json"]["operation_id"]), 36)
        self.assertEqual(self.server.requests[-1]["json"]["settings"], {"meeting_type": "restricted"})

        self.client.get_session("r1", retire_idle=True)
        self.assertEqual(self.server.requests[-1]["json"], {"room": "r1", "retire_idle": True})

        self.client.end_session("r1", "sess-1", operation_id="op-end-1")
        self.assertEqual(
            self.server.requests[-1]["json"],
            {"room": "r1", "session": "sess-1", "operation_id": "op-end-1"},
        )

    def test_create_grant_and_configure_webhook(self) -> None:
        self.server.routes[("POST", "/v1/grants")] = lambda req: (
            200,
            {},
            {"token": "grant-jwt"},
        )
        self.server.routes[("POST", "/v1/webhooks")] = lambda req: (
            200,
            {},
            {"configured": True, "key_id": "k1"},
        )
        grant = self.client.create_grant(
            "room-1",
            "alice",
            role="host",
            ttl=300,
            display_name="Alice",
            approved=True,
            operation_id=None,
        )
        self.assertEqual(grant["token"], "grant-jwt")
        self.assertEqual(
            self.server.requests[-1]["json"],
            {
                "room": "room-1",
                "subject": "alice",
                "role": "host",
                "ttl": 300,
                "display_name": "Alice",
                "approved": True,
            },
        )

        wh = self.client.configure_webhook("https://example.com/hook", secret="s" * 32)
        self.assertTrue(wh["configured"])
        self.assertEqual(
            self.server.requests[-1]["json"],
            {"url": "https://example.com/hook", "secret": "s" * 32},
        )

    def test_moderation_and_room_management(self) -> None:
        self.server.routes[("POST", "/v1/moderation")] = lambda req: (200, {}, {"ok": True})
        self.server.routes[("POST", "/v1/rooms/policy")] = lambda req: (200, {}, {"roles": {}})
        self.server.routes[("POST", "/v1/rooms/manage")] = lambda req: (200, {}, {"ok": True})

        self.client.moderate("remove_participant", "room-1", subject="bob")
        self.assertEqual(self.server.requests[-1]["json"]["kind"], "remove_participant")
        self.assertEqual(self.server.requests[-1]["json"]["subject"], "bob")
        self.assertEqual(len(self.server.requests[-1]["json"]["operation_id"]), 36)

        self.client.moderate("spotlight", "room-1", subject=None)
        self.assertIn("subject", self.server.requests[-1]["json"])
        self.assertIsNone(self.server.requests[-1]["json"]["subject"])

        self.client.room_policy("room-1", "sess-1")
        self.assertEqual(
            self.server.requests[-1]["json"], {"room": "room-1", "session": "sess-1"}
        )

        self.client.manage_room(
            "room-1",
            "sess-1",
            "alice",
            "decide",
            decision="admit",
            entries=[{"id": "e1", "revision": "r1"}],
        )
        manage_body = self.server.requests[-1]["json"]
        self.assertEqual(len(manage_body["operation_id"]), 36)
        self.assertEqual(
            {k: v for k, v in manage_body.items() if k != "operation_id"},
            {
                "room": "room-1",
                "session": "sess-1",
                "actor": "alice",
                "action": "decide",
                "decision": "admit",
                "entries": [{"id": "e1", "revision": "r1"}],
            },
        )

        self.client.manage_room("room-1", "sess-1", "alice", "snapshot")
        self.assertNotIn("operation_id", self.server.requests[-1]["json"])

    def test_get_operation_and_get_room_url_encoding(self) -> None:
        self.server.routes[("GET", "/v1/operations/op%2F1%202%3Fx")] = lambda req: (
            200,
            {},
            {"status": "done"},
        )
        self.server.routes[("GET", "/v1/projects/p%2F1/rooms/r%202%233")] = lambda req: (
            200,
            {},
            {"project": "p/1", "id": "r 2#3", "participants": 2},
        )
        op = self.client.get_operation("op/1 2?x")
        self.assertEqual(op["status"], "done")
        room = self.client.get_room("p/1", "r 2#3")
        self.assertEqual(room["participants"], 2)

    def test_rtp_capabilities_200_and_304(self) -> None:
        def caps_handler(req: dict[str, Any]) -> tuple[int, dict[str, str], Any]:
            if req["headers"].get("if-none-match") == '"etag-1"':
                return 304, {"ETag": '"etag-1"'}, None
            return 200, {"ETag": '"etag-1"'}, {"codecs": [{"mimeType": "audio/opus"}]}

        self.server.routes[("GET", "/v1/rtp-capabilities")] = caps_handler

        caps, etag, not_modified = self.client.rtp_capabilities()
        self.assertFalse(not_modified)
        self.assertEqual(etag, '"etag-1"')
        self.assertEqual(caps, {"codecs": [{"mimeType": "audio/opus"}]})

        caps2, etag2, not_modified2 = self.client.rtp_capabilities(etag='"etag-1"')
        self.assertTrue(not_modified2)
        self.assertIsNone(caps2)
        self.assertEqual(etag2, '"etag-1"')

        self.client.rtp_capabilities(etag="")
        self.assertNotIn("if-none-match", self.server.requests[-1]["headers"])

    def test_recording_and_transcription_endpoints(self) -> None:
        mp4_bytes = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
        self.server.routes[("POST", "/v1/recording/artifact")] = lambda req: (
            200,
            {
                "Content-Type": "video/mp4",
                "X-Flock-Recording-State": "complete",
                "X-Flock-Recording-Duration-Ms": "12345",
            },
            mp4_bytes,
        )
        self.server.routes[("POST", "/v1/recording/ack")] = lambda req: (200, {}, {"acknowledged": True})
        self.server.routes[("POST", "/v1/recording/delete")] = lambda req: (200, {}, {"deleted": True})
        self.server.routes[("POST", "/v1/recording/delivery-status")] = lambda req: (
            200,
            {},
            {"acknowledged": True},
        )
        self.server.routes[("POST", "/v1/transcription/artifact")] = lambda req: (
            200,
            {},
            {"segments": [{"text": "hello"}]},
        )
        self.server.routes[("POST", "/v1/transcription/ack")] = lambda req: (
            200,
            {},
            {"acknowledged": True},
        )

        artifact = self.client.download_recording("cap-1")
        self.assertIsInstance(artifact, RecordingArtifact)
        self.assertEqual(artifact.data, mp4_bytes)
        self.assertEqual(artifact.content_type, "video/mp4")
        self.assertEqual(artifact.content_length, len(mp4_bytes))
        self.assertEqual(artifact.state, "complete")
        self.assertEqual(artifact.duration_ms, 12345)

        self.assertTrue(self.client.ack_recording("cap-1")["acknowledged"])
        self.assertTrue(self.client.delete_recording("cap-1")["deleted"])
        self.assertTrue(self.client.recording_delivery_status("cap-1")["acknowledged"])
        self.assertEqual(
            self.client.get_transcription("cap-1"), {"segments": [{"text": "hello"}]}
        )
        self.assertTrue(self.client.ack_transcription("cap-1")["acknowledged"])

    def test_error_mapping_403_429_503(self) -> None:
        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            403,
            {},
            {"code": "invalid_credentials", "message": "bad token"},
        )
        with self.assertRaises(FlockError) as ctx_403:
            self.client.get_session("r1")
        self.assertNotIsInstance(ctx_403.exception, FlockUnavailableError)
        self.assertEqual(ctx_403.exception.status, 403)
        self.assertEqual(ctx_403.exception.code, "invalid_credentials")
        self.assertFalse(ctx_403.exception.retryable)

        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            429,
            {},
            {"code": "project_room_limit", "message": "limit"},
        )
        with self.assertRaises(FlockError) as ctx_429:
            self.client.get_session("r1")
        self.assertNotIsInstance(ctx_429.exception, FlockUnavailableError)
        self.assertEqual(ctx_429.exception.status, 429)
        self.assertEqual(ctx_429.exception.code, "project_room_limit")
        self.assertTrue(ctx_429.exception.retryable)

        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            503,
            {},
            {"code": "control_unavailable", "message": "down"},
        )
        with self.assertRaises(FlockUnavailableError) as ctx_503:
            self.client.get_session("r1")
        self.assertEqual(ctx_503.exception.status, 503)
        self.assertEqual(ctx_503.exception.code, "control_unavailable")
        self.assertTrue(ctx_503.exception.retryable)

        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            200,
            {"Content-Type": "text/html"},
            b"<html>proxy error</html>",
        )
        with self.assertRaises(FlockUnavailableError) as ctx_html:
            self.client.get_session("r1")
        self.assertEqual(ctx_html.exception.code, "control_unavailable")
        self.assertTrue(ctx_html.exception.retryable)

    def test_redirect_302_refused_without_following(self) -> None:
        redirect_target_hit = False

        def target_handler(req: dict[str, Any]) -> tuple[int, dict[str, str], Any]:
            nonlocal redirect_target_hit
            redirect_target_hit = True
            return 200, {}, {"leaked": True}

        self.server.routes[("POST", "/v1/sessions/get")] = lambda req: (
            302,
            {"Location": f"{self.server.url}/stolen"},
            None,
        )
        self.server.routes[("GET", "/stolen")] = target_handler
        self.server.routes[("POST", "/stolen")] = target_handler

        with self.assertRaises(FlockError) as ctx:
            self.client.get_session("r1")
        self.assertEqual(ctx.exception.status, 302)
        self.assertFalse(ctx.exception.retryable)
        self.assertFalse(redirect_target_hit)

    def test_network_error_raises_unavailable(self) -> None:
        dead_client = FlockClient("http://127.0.0.1:1", "secret", timeout=0.5)
        with self.assertRaises(FlockUnavailableError) as ctx:
            dead_client.get_session("r1")
        self.assertEqual(ctx.exception.status, 0)
        self.assertEqual(ctx.exception.code, "control_unavailable")
        self.assertTrue(ctx.exception.retryable)


class WebhookVerificationTests(unittest.TestCase):
    def test_valid_bytes_and_str_and_case_insensitive_headers(self) -> None:
        secret = "a" * 32
        body_str = '{"event":"room_started","room":"r1"}'
        ts = 1_700_000_000
        sig = _sign(body_str, secret, ts)
        headers = {
            "X-Flock-Timestamp": str(ts),
            "X-Flock-Signature": sig.upper(),
            "X-Flock-Idempotency-Key": "evt-1",
            "X-Flock-Key-Id": "key-1",
        }
        res_bytes = verify_webhook_signature(
            body_str.encode("utf-8"), headers, secret, now=ts + 10
        )
        self.assertTrue(res_bytes.valid)
        self.assertIsNone(res_bytes.reason)
        self.assertEqual(res_bytes.timestamp, ts)
        self.assertEqual(res_bytes.idempotency_key, "evt-1")
        self.assertEqual(res_bytes.key_id, "key-1")

        res_str = verify_webhook_signature(body_str, headers, secret, now=ts - 10)
        self.assertTrue(res_str.valid)

    def test_rotated_secret_sequence(self) -> None:
        old_secret = "old-" + "x" * 32
        new_secret = "new-" + "y" * 32
        body = b'{"event":"room_ended"}'
        ts = 1_700_000_000
        headers = {
            "x-flock-timestamp": str(ts),
            "x-flock-signature": _sign(body, old_secret, ts),
        }
        result = verify_webhook_signature(body, headers, [new_secret, old_secret], now=ts)
        self.assertTrue(result.valid)

    def test_stale_and_future_timestamps_rejected(self) -> None:
        secret = "s" * 32
        body = b"{}"
        ts = 1_700_000_000
        headers = {
            "x-flock-timestamp": str(ts),
            "x-flock-signature": _sign(body, secret, ts),
        }
        stale = verify_webhook_signature(body, headers, secret, max_age_seconds=300, now=ts + 301)
        self.assertFalse(stale.valid)
        self.assertEqual(stale.reason, "timestamp_out_of_range")

        future = verify_webhook_signature(body, headers, secret, max_age_seconds=300, now=ts - 301)
        self.assertFalse(future.valid)
        self.assertEqual(future.reason, "timestamp_out_of_range")

    def test_bad_signature_invalid_timestamp_and_missing_headers(self) -> None:
        secret = "s" * 32
        body = b"{}"
        ts = 1_700_000_000

        bad_sig = verify_webhook_signature(
            body,
            {"x-flock-timestamp": str(ts), "x-flock-signature": "0" * 64},
            secret,
            now=ts,
        )
        self.assertFalse(bad_sig.valid)
        self.assertEqual(bad_sig.reason, "invalid_signature")

        for bad_ts in ("not-a-number", "-123", "1" * 13, "123.45"):
            invalid_ts = verify_webhook_signature(
                body,
                {"x-flock-timestamp": bad_ts, "x-flock-signature": "0" * 64},
                secret,
                now=ts,
            )
            self.assertFalse(invalid_ts.valid)
            self.assertEqual(invalid_ts.reason, "invalid_timestamp")

        missing = verify_webhook_signature(body, {"x-flock-timestamp": str(ts)}, secret, now=ts)
        self.assertFalse(missing.valid)
        self.assertEqual(missing.reason, "missing_headers")

        empty_secret = verify_webhook_signature(
            body,
            {"x-flock-timestamp": str(ts), "x-flock-signature": _sign(body, secret, ts)},
            ["", "   "],
            now=ts,
        )
        self.assertFalse(empty_secret.valid)
        self.assertEqual(empty_secret.reason, "invalid_secret")

        valid_res = verify_webhook_signature(
            body,
            {"x-flock-timestamp": str(ts), "x-flock-signature": _sign(body, secret, ts)},
            secret,
            now=ts,
        )
        self.assertTrue(valid_res.valid)
        self.assertEqual(
            valid_res.payload_digest,
            hashlib.sha256(f"{ts}.".encode() + body).hexdigest(),
        )

        for bad_age in (-1, float("nan")):
            bad_window = verify_webhook_signature(
                body,
                {"x-flock-timestamp": str(ts), "x-flock-signature": _sign(body, secret, ts)},
                secret,
                max_age_seconds=bad_age,
                now=ts,
            )
            self.assertFalse(bad_window.valid)
            self.assertEqual(bad_window.reason, "timestamp_out_of_range")

    def test_client_url_scheme_path_and_size_bounds(self) -> None:
        for bad_url in (
            "file:///etc/passwd",
            "http://flock.example.com",
            "https://user:pass@flock.example.com",
            "https://flock.example.com?a=1",
        ):
            with self.assertRaises(FlockError):
                FlockClient(bad_url, "secret")
        with self.assertRaises(FlockError):
            FlockClient("https://flock.example.com", "bad\r\nsecret")
        client = FlockClient("http://flock.example.com", "secret", allow_insecure_http=True)
        for bad_seg in ("", ".", "..", "a\nb"):
            with self.assertRaises(FlockError):
                client.get_operation(bad_seg)
        server = _RecordingServer()
        try:
            server.routes[("POST", "/v1/recording/artifact")] = lambda req: (
                200,
                {"Content-Type": "video/mp4"},
                b"x" * 64,
            )
            local = FlockClient(server.url, "secret")
            with self.assertRaises(FlockError) as ctx_large:
                local.download_recording("cap-1", max_bytes=16)
            self.assertEqual(ctx_large.exception.code, "response_too_large")
            self.assertFalse(ctx_large.exception.retryable)
        finally:
            server.close()

        import socket as _socket

        listener = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]

        def _serve_truncated() -> None:
            for status_line in (
                b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n",
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n",
            ):
                conn, _ = listener.accept()
                with conn:
                    conn.recv(4096)
                    conn.sendall(status_line + b"x" * 100)

        t = threading.Thread(target=_serve_truncated, daemon=True)
        t.start()
        try:
            trunc_client = FlockClient(f"http://127.0.0.1:{port}", "secret", timeout=2.0)
            with self.assertRaises(FlockUnavailableError) as ctx_trunc:
                trunc_client.download_recording("cap-1")
            self.assertTrue(ctx_trunc.exception.retryable)
            with self.assertRaises(FlockUnavailableError) as ctx_err_trunc:
                trunc_client.get_session("r1")
            self.assertTrue(ctx_err_trunc.exception.retryable)
        finally:
            t.join(timeout=2.0)
            listener.close()


if __name__ == "__main__":
    unittest.main()
