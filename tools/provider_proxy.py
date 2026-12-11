"""Opaque local Provider proxy. Never interprets netlist DTOs or RPC methods."""
import hmac
import http.client
import json
import os
import re
import select
import socket
import threading
import time
from urllib.parse import urlsplit

MAX_BYTES = 32 * 1024 * 1024
TIMEOUT_SECONDS = 15
PROTOCOL = "ngb-provider/1.0"
PATHS = ("/api/provider/config", "/api/provider/rpc", "/api/provider/events")


class ProviderProxyError(Exception):
    def __init__(self, code, message, status=502):
        super().__init__(message)
        self.code, self.status = code, status


def parse_provider_endpoint(value):
    match = re.fullmatch(r"http://(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})", value or "")
    if not match or int(match.group(2)) > 65535:
        raise ProviderProxyError("provider.invalid-endpoint", "--provider requires an explicit loopback HTTP address and port", 400)
    return match.group(1).strip("[]"), int(match.group(2))


def read_provider_token(env=None, token_fd=None):
    env = os.environ if env is None else env
    secret = None
    try:
        if token_fd is not None:
            if not re.fullmatch(r"(?:0|[1-9][0-9]{0,9})", str(token_fd)) or int(token_fd) > 2147483647:
                raise ProviderProxyError("provider.invalid-token-fd", "--provider-token-fd requires a valid file descriptor", 400)
            descriptor, parts, size = int(token_fd), [], 0
            try:
                while size <= 4096:
                    part = os.read(descriptor, min(1024, 4097 - size))
                    if not part:
                        break
                    parts.append(part)
                    size += len(part)
                    if b"\n" in part:
                        break
                secret = b"".join(parts).decode("utf8")
                if secret.endswith("\n"):
                    secret = secret[:-1]
                    if secret.endswith("\r"):
                        secret = secret[:-1]
            except (OSError, UnicodeError) as error:
                raise ProviderProxyError("provider.invalid-token-fd", "Could not read the provider token descriptor", 400) from error
            finally:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
        else:
            secret = env.get("NGB_PROVIDER_TOKEN")
    finally:
        env.pop("NGB_PROVIDER_TOKEN", None)
    if not isinstance(secret, str) or not re.fullmatch(r"[!-~]{1,4096}", secret):
        raise ProviderProxyError("provider.invalid-token", "A bounded provider token is required through environment or descriptor", 400)
    return secret


def authorize(handler, secret):
    host = urlsplit("http://" + handler.headers.get("Host", ""))
    origin = handler.headers.get("Origin")
    if (handler.client_address[0] not in ("127.0.0.1", "::1", "::ffff:127.0.0.1") or
            host.hostname not in ("127.0.0.1", "::1") or origin and origin != "http://" + host.netloc):
        raise ProviderProxyError("provider.forbidden", "Provider access requires a loopback same-origin request", 403)
    supplied = handler.headers.get("Authorization", "").encode("utf8")
    if not hmac.compare_digest(supplied, ("Bearer " + secret).encode("utf8")):
        raise ProviderProxyError("provider.unauthorized", "Provider access requires a paired session", 401)


def shutdown_connection(connection):
    try:
        transport = connection.sock or getattr(connection, "provider_response_socket", None)
        if transport:
            transport.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    connection.close()


class ProviderProxy:
    def __init__(self, provider_url, provider_token, browser_token, log, max_bytes=MAX_BYTES, timeout_seconds=TIMEOUT_SECONDS):
        self.endpoint = parse_provider_endpoint(provider_url) if provider_url else None
        if (type(max_bytes) is not int or not 1 <= max_bytes <= MAX_BYTES or
                not isinstance(timeout_seconds, (int, float)) or not 0 < timeout_seconds <= TIMEOUT_SECONDS):
            raise ProviderProxyError("provider.invalid-policy", "Invalid provider proxy resource budget", 400)
        if self.endpoint and (not isinstance(provider_token, str) or not re.fullmatch(r"[!-~]{1,4096}", provider_token)):
            raise ProviderProxyError("provider.invalid-token", "Provider token is unavailable", 400)
        self.provider_token, self.browser_token, self.log = provider_token, browser_token, log
        self.max_bytes, self.timeout = max_bytes, timeout_seconds
        self.slots = threading.BoundedSemaphore(8)
        self.active = {}
        self.clients = {}
        self.lock = threading.Lock()
        self.closed = False

    @staticmethod
    def json(handler, status, value):
        body = json.dumps(value, separators=(",", ":")).encode("utf8")
        handler.close_connection = True
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Connection", "close")
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)

    def record(self, error):
        try:
            self.log.write("error", "provider.request_failed", "Provider request failed", error=error,
                           operation="provider.request", code=getattr(error, "code", "provider.unreachable"))
        except Exception:
            pass

    def route(self, handler):
        path = handler.path.split("?", 1)[0]
        if path not in PATHS:
            return False
        connection, monitor, response = None, None, None
        stopped, cancelled = threading.Event(), threading.Event()
        counted, response_started = False, False
        try:
            authorize(handler, self.browser_token)
            if handler.path != path:
                raise ProviderProxyError("provider.invalid-request", "Provider proxy does not accept query parameters", 400)
            method = "POST" if path == "/api/provider/rpc" else "GET"
            if handler.command != method:
                raise ProviderProxyError("provider.invalid-request", "Invalid provider proxy method", 405)
            if path == "/api/provider/config":
                response_started = True
                self.json(handler, 200, {"enabled":bool(self.endpoint), "protocol":PROTOCOL})
                return True
            if not self.endpoint or self.closed:
                raise ProviderProxyError("provider.unreachable", "Provider integration is unavailable", 502)
            if not self.slots.acquire(False):
                raise ProviderProxyError("provider.busy", "Provider proxy capacity reached", 503)
            counted = True
            with self.lock:
                if self.closed:
                    cancelled.set()
                    return True
                self.clients[handler.connection] = cancelled
            stream = path.endswith("/events")
            last_id = handler.headers.get("Last-Event-ID")
            if stream and last_id is not None and (len(handler.headers.get_all("Last-Event-ID", [])) != 1 or
                    not re.fullmatch(r"[0-9]{1,16}", last_id) or int(last_id) > 9007199254740991):
                raise ProviderProxyError("provider.invalid-request", "Invalid provider event cursor", 400)
            if stream and (handler.headers.get("Transfer-Encoding") or handler.headers.get("Content-Length", "0") != "0"):
                raise ProviderProxyError("provider.invalid-request", "Provider events do not accept request bodies", 400)
            body = None
            if not stream:
                if handler.headers.get_content_type() != "application/json":
                    raise ProviderProxyError("provider.invalid-request", "Provider RPC requires JSON content type", 415)
                length = handler.headers.get("Content-Length", "0")
                if not re.fullmatch(r"[0-9]{1,10}", length) or handler.headers.get("Transfer-Encoding"):
                    raise ProviderProxyError("provider.invalid-request", "Expected a bounded provider request", 400)
                length = int(length)
                if length > self.max_bytes:
                    raise ProviderProxyError("provider.request-limit", "Provider request exceeds its byte budget", 413)
                upload_deadline = time.monotonic() + self.timeout
                body_parts, remaining_bytes = [], length
                while remaining_bytes:
                    remaining_time = upload_deadline - time.monotonic()
                    if remaining_time <= 0:
                        raise ProviderProxyError("provider.timeout", "Provider request timed out", 504)
                    handler.connection.settimeout(remaining_time)
                    part = handler.rfile.read1(min(65536, remaining_bytes))
                    if not part:
                        cancelled.set()
                        return True
                    body_parts.append(part)
                    remaining_bytes -= len(part)
                body = b"".join(body_parts)
            connection = http.client.HTTPConnection(*self.endpoint, timeout=self.timeout)
            with self.lock:
                if self.closed:
                    cancelled.set()
                    return True
                self.active[connection] = cancelled

            def watch_client():
                while not stopped.is_set():
                    try:
                        readable, _, _ = select.select([handler.connection], [], [], 0.1)
                        if readable and not handler.connection.recv(1, socket.MSG_PEEK):
                            cancelled.set()
                            shutdown_connection(connection)
                            return
                    except (OSError, ValueError):
                        cancelled.set()
                        shutdown_connection(connection)
                        return
                    stopped.wait(0.05)
            monitor = threading.Thread(target=watch_client, daemon=True)
            monitor.start()
            headers = {"Authorization":"Bearer " + self.provider_token, "Accept-Encoding":"identity",
                       "Accept":"text/event-stream" if stream else "application/json"}
            if stream and last_id is not None:
                headers["Last-Event-ID"] = last_id
            if body is not None:
                headers["Content-Type"] = "application/json"
            deadline = time.monotonic() + self.timeout
            connection.request(method, "/events" if stream else "/rpc", body=body, headers=headers)
            response = connection.getresponse()
            # HTTPConnection detaches sockets for close-delimited responses.
            # Retain only the transport handle so timeout/cancel still interrupts
            # the HTTPResponse reader; never retain or inspect its DTO contents.
            connection.provider_response_socket = getattr(getattr(response.fp, "raw", None), "_sock", None)
            if response.status != 200 or response.getheader("Content-Encoding", "identity") != "identity":
                raise ProviderProxyError("provider.unreachable", "Provider returned an unsuccessful response", 502)
            declared_length = response.getheader("Content-Length")
            response_length = declared_length if declared_length is not None else "0"
            if not re.fullmatch(r"[0-9]{1,16}", response_length):
                raise ProviderProxyError("provider.unreachable", "Provider returned invalid response framing", 502)
            if int(response_length) > self.max_bytes:
                raise ProviderProxyError("provider.response-limit", "Provider response exceeds its byte budget", 413)
            if stream:
                handler.close_connection = True
                handler.send_response(200)
                handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
                handler.send_header("Cache-Control", "no-store")
                handler.send_header("Connection", "close")
                handler.end_headers()
                handler.wfile.flush()
                response_started = True
            parts, size = [], 0
            while not response.isclosed():
                remaining = self.timeout if stream else deadline - time.monotonic()
                if remaining <= 0:
                    raise ProviderProxyError("provider.timeout", "Provider request timed out", 504)
                transport = connection.sock or connection.provider_response_socket
                if transport:
                    transport.settimeout(remaining)
                try:
                    part = response.read1(65536)
                except (BrokenPipeError, ConnectionResetError) as error:
                    raise ProviderProxyError("provider.unreachable", "Provider response was interrupted", 502) from error
                if not part:
                    break
                size += len(part)
                if size > self.max_bytes:
                    raise ProviderProxyError("provider.response-limit", "Provider response exceeds its byte budget", 413)
                if stream:
                    handler.wfile.write(part)
                    handler.wfile.flush()
                else:
                    parts.append(part)
            if declared_length is not None and size != int(response_length):
                raise ProviderProxyError("provider.unreachable", "Provider response was interrupted", 502)
            if not stream:
                body = b"".join(parts)
                response_started = True
                handler.close_connection = True
                handler.send_response(200)
                handler.send_header("Content-Type", "application/json; charset=utf-8")
                handler.send_header("Cache-Control", "no-store")
                handler.send_header("Connection", "close")
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError) as error:
            if response_started:
                cancelled.set()
            elif not cancelled.is_set():
                wrapped = ProviderProxyError("provider.unreachable", "Could not reach the provider", 502)
                wrapped.__cause__ = error
                self.record(wrapped)
                self.json(handler, wrapped.status, {"error":{"code":wrapped.code,"message":str(wrapped)}})
        except Exception as cause:
            if not cancelled.is_set():
                error = cause if isinstance(cause, ProviderProxyError) else ProviderProxyError(
                    "provider.timeout" if isinstance(cause, (TimeoutError, socket.timeout)) else "provider.unreachable",
                    "Provider request timed out" if isinstance(cause, (TimeoutError, socket.timeout)) else "Could not reach the provider",
                    504 if isinstance(cause, (TimeoutError, socket.timeout)) else 502)
                if error is not cause:
                    error.__cause__ = cause
                self.record(error)
                if not response_started:
                    self.json(handler, error.status, {"error":{"code":error.code,"message":str(error)}})
        finally:
            stopped.set()
            if connection:
                with self.lock:
                    self.active.pop(connection, None)
                shutdown_connection(connection)
            if response:
                response.close()
            if monitor:
                monitor.join(0.3)
            if counted:
                with self.lock:
                    self.clients.pop(handler.connection, None)
                self.slots.release()
            handler.close_connection = True
        return True

    def close(self):
        with self.lock:
            self.closed = True
            active = list(self.active.items())
            clients = list(self.clients.items())
        for transport, cancelled in clients:
            cancelled.set()
            try:
                transport.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        for connection, cancelled in active:
            cancelled.set()
            shutdown_connection(connection)
