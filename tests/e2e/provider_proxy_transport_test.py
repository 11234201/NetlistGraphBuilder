"""Exercise actual HTTPResponse closure with Windows' closed-socket timeout rule."""
import io
import json
import socket
import sys
import threading
import unittest
from email.message import Message
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import provider_proxy


class WindowsSocket:
    closed_timeout_calls = 0

    def __init__(self, transport):
        self.transport = transport

    def settimeout(self, value):
        if self.transport.fileno() < 0:
            type(self).closed_timeout_calls += 1
            raise OSError(10038, "Socket operation on a non-socket")
        self.transport.settimeout(value)

    def __getattr__(self, name):
        return getattr(self.transport, name)


class WindowsConnection(HTTPConnection):
    wrapped = 0

    def getresponse(self):
        response = super().getresponse()
        raw = getattr(response.fp, "raw", None)
        if raw is not None and getattr(raw, "_sock", None) is not None:
            raw._sock = WindowsSocket(raw._sock)
            type(self).wrapped += 1
        return response


class Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.do_POST()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        mode = self.server.mode
        body = b"event: revision.changed\ndata: {}\n\n" if self.path == "/events" else b'{"opaque":true}'
        if mode == "zero":
            body = b""
        self.send_response(200)
        self.send_header("Connection", "close")
        self.send_header("Content-Length", str(65 if mode == "limit" else len(body) + (5 if mode == "truncated" else 0)))
        self.end_headers()
        self.close_connection = True
        try:
            if mode == "slow":
                self.wfile.write(body[:1]); self.wfile.flush()
                self.server.started.set(); self.server.release.wait(1)
                self.wfile.write(body[1:])
            else:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class Frontend:
    def __init__(self, stream=False):
        self.connection, self.peer = socket.socketpair()
        self.client_address = ("127.0.0.1", 1)
        self.path = "/api/provider/events" if stream else "/api/provider/rpc"
        self.command = "GET" if stream else "POST"
        self.headers = Message()
        for key, value in [("Host", "127.0.0.1:12345"), ("Authorization", "Bearer browser-pair"),
                           ("Content-Type", "application/json"), ("Content-Length", "0" if stream else "2")]:
            self.headers[key] = value
        self.rfile, self.wfile = io.BytesIO(b"{}"), io.BytesIO()
        self.status, self.reply_headers = None, {}

    def send_response(self, status):
        self.status = status

    def send_header(self, key, value):
        self.reply_headers[key] = value

    def end_headers(self):
        pass

    def close(self):
        self.connection.close(); self.peer.close()


class TransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        cls.server.daemon_threads = True
        cls.thread = threading.Thread(target=lambda: cls.server.serve_forever(poll_interval=0.01), daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join(1)

    def run_proxy(self, mode="normal", stream=False, timeout=0.2, cancel=False):
        self.server.mode, self.server.started, self.server.release = mode, threading.Event(), threading.Event()
        logs = []
        class Log:
            def write(self, *args, **details):
                logs.append((args, details))
        proxy = provider_proxy.ProviderProxy("http://127.0.0.1:" + str(self.server.server_port),
            "upstream-secret", "browser-pair", Log(), max_bytes=64, timeout_seconds=timeout)
        handler = Frontend(stream)
        WindowsSocket.closed_timeout_calls, WindowsConnection.wrapped = 0, 0
        canceller = None
        if cancel:
            def disconnect():
                self.server.started.wait(1); handler.peer.close()
            canceller = threading.Thread(target=disconnect, daemon=True); canceller.start()
        try:
            with patch.object(provider_proxy.http.client, "HTTPConnection", WindowsConnection):
                self.assertTrue(proxy.route(handler))
            self.assertEqual(WindowsSocket.closed_timeout_calls, 0)
            self.assertGreater(WindowsConnection.wrapped, 0)
            self.assertEqual(proxy.active, {}); self.assertEqual(proxy.clients, {})
            return handler.status, handler.wfile.getvalue(), logs
        finally:
            self.server.release.set(); proxy.close(); handler.close()
            if canceller:
                canceller.join(1)

    def test_content_length_close_returns_complete_opaque_body(self):
        status, body, logs = self.run_proxy()
        self.assertEqual((status, body, logs), (200, b'{"opaque":true}', []))

    def test_sse_content_length_close_has_no_false_disconnect_failure(self):
        status, body, logs = self.run_proxy(stream=True)
        self.assertEqual(status, 200); self.assertIn(b"revision.changed", body); self.assertEqual(logs, [])

    def test_zero_body_remains_valid(self):
        self.assertEqual(self.run_proxy("zero")[:2], (200, b""))

    def test_truncated_close_is_still_a_logged_502(self):
        status, body, logs = self.run_proxy("truncated")
        self.assertEqual(status, 502); self.assertEqual(json.loads(body)["error"]["code"], "provider.unreachable")
        self.assertEqual(len(logs), 1); self.assertEqual(logs[0][1]["operation"], "provider.request")
        self.assertIsInstance(logs[0][1]["error"], provider_proxy.ProviderProxyError)

    def test_declared_response_budget_is_still_enforced(self):
        status, body, logs = self.run_proxy("limit")
        self.assertEqual(status, 413); self.assertEqual(json.loads(body)["error"]["code"], "provider.response-limit")
        self.assertEqual(len(logs), 1)

    def test_timeout_preserves_its_original_socket_failure(self):
        status, body, logs = self.run_proxy("slow", timeout=0.05)
        self.assertEqual(status, 504); self.assertEqual(json.loads(body)["error"]["code"], "provider.timeout")
        self.assertEqual(len(logs), 1); self.assertIsInstance(logs[0][1]["error"].__cause__, TimeoutError)

    def test_client_cancellation_releases_transport_without_failure_logs(self):
        _, _, logs = self.run_proxy("slow", timeout=0.5, cancel=True)
        self.assertEqual(logs, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
