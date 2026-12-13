"""Bounded, loopback-only read-only selection/revision SSE transport."""
import hmac
import json
import re
import threading
import time
from collections import deque
from urllib.parse import parse_qs, urlsplit

from workbench_protocol import CommandError, token
from workbench_transport import peer_closed


def normalize_workbench_event(value):
    count = [0]
    def byte_length(text):
        try:
            return len(text.encode("utf8"))
        except UnicodeError:
            raise CommandError("INVALID_ARGUMENT", "Event strings require valid UTF-8")
    def copy(item, depth=0):
        count[0] += 1
        if count[0] > 2048 or depth > 10:
            raise CommandError("INVALID_ARGUMENT", "Event data exceeds its structural budget")
        if item is None or type(item) is bool:
            return item
        if type(item) in (int, float):
            if not float("-inf") < item < float("inf"):
                raise CommandError("INVALID_ARGUMENT", "Expected finite event numbers")
            return item
        if isinstance(item, str) and byte_length(item) <= 4096:
            return item
        if isinstance(item, list):
            return [copy(child, depth + 1) for child in item]
        if isinstance(item, dict):
            result = {}
            for key, child in item.items():
                if not isinstance(key, str) or byte_length(key) > 128 or key in ("__proto__", "prototype", "constructor"):
                    raise CommandError("INVALID_ARGUMENT", "Invalid event data key")
                result[key] = copy(child, depth + 1)
            return result
        raise CommandError("INVALID_ARGUMENT", "Expected bounded JSON event data")
    event = copy(value)
    if (not isinstance(event, dict) or event.get("topic") not in ("selection", "revision") or
            event.get("side") not in (None, "A", "B") or
            type(event.get("documentRevision")) is not int or not 0 <= event["documentRevision"] <= 9007199254740991 or
            "objectRef" not in event or event["objectRef"] is not None and not isinstance(event["objectRef"], dict) or
            not isinstance(event.get("occurrencePath"), list) or len(event["occurrencePath"]) > 64 or
            any(not isinstance(part, str) or byte_length(part) > 1024 for part in event["occurrencePath"]) or
            any(key not in ("topic", "side", "documentRevision", "objectRef", "occurrencePath", "sourceScope") for key in event)):
        raise CommandError("INVALID_ARGUMENT", "Invalid workbench event envelope")
    if "sourceScope" in event:
        scope, ref = event["sourceScope"], event["objectRef"]
        keys = {"documentId", "designId", "sourceRevision", "moduleName", "rootModuleName", "occurrencePath"}
        if (not isinstance(scope, dict) or not keys.issubset(scope) or set(scope) - keys - {"reference"} or
                any(not isinstance(scope[key], str) or not scope[key] for key in ("documentId", "designId", "moduleName", "rootModuleName")) or
                type(scope["sourceRevision"]) is not int or not 1 <= scope["sourceRevision"] <= 9007199254740991 or
                scope["sourceRevision"] != event["documentRevision"] or scope["occurrencePath"] != event["occurrencePath"] or
                ref is not None and (ref.get("documentId") != scope["documentId"] or ref.get("unitId") != scope["moduleName"] or
                                     ref.get("occurrencePath", []) != scope["occurrencePath"])):
            raise CommandError("INVALID_ARGUMENT", "Invalid workbench event source scope")
        if "reference" in scope and scope["reference"] is not None:
            source_ref = scope["reference"]
            required = {"canonicalId", "displayName", "escaped", "kind", "moduleName", "occurrencePath", "signalSpan"}
            ui_kind = "pin" if ref and ref.get("kind") == "cell" and ref.get("terminalId") else "port" if ref and ref.get("kind") in ("input", "output") else (ref or {}).get("kind")
            if (not isinstance(source_ref, dict) or not required.issubset(source_ref) or set(source_ref) - required - {"terminalId"} or
                    any(not isinstance(source_ref[key], str) or not source_ref[key] for key in ("canonicalId", "displayName")) or
                    type(source_ref["escaped"]) is not bool or source_ref["kind"] not in ("cell", "port", "net", "pin") or
                    source_ref["kind"] != ui_kind or source_ref["moduleName"] != scope["moduleName"] or
                    source_ref["occurrencePath"] != scope["occurrencePath"] or
                    (not isinstance(source_ref.get("terminalId"), str) or not source_ref["terminalId"] if source_ref["kind"] == "pin" else "terminalId" in source_ref)):
                raise CommandError("INVALID_ARGUMENT", "Invalid workbench event source reference")
            span = source_ref["signalSpan"]
            if span is not None and (not isinstance(span, dict) or set(span) != {"signalId", "left", "right"} or
                    source_ref["kind"] not in ("net", "port") or span["signalId"] != source_ref["canonicalId"] or
                    any(type(span[key]) is not int or abs(span[key]) > 9007199254740991 for key in ("left", "right")) or
                    abs(span["left"] - span["right"]) >= 65536):
                raise CommandError("INVALID_ARGUMENT", "Invalid workbench event source interval")
    if len(json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode("utf8")) > 16 * 1024:
        raise CommandError("REQUEST_LIMIT", "Event data is too large")
    return dict(event, side=event.get("side"))


class WorkbenchEvents:
    def __init__(self, secret, log, on_change):
        self.secret, self.log, self.on_change = secret, log, on_change
        self.session_id = token()
        self.changed = threading.Condition()
        self.ring = deque(maxlen=128)
        self.serial = 0
        self.clients = {}
        self.retain_control = False
        self.closed = False
        self.generation = 0
        self.last_disconnected = float("-inf")

    def subscribed(self):
        with self.changed:
            return any(topics & {"selection", "revision"} for topics in self.clients.values())

    def snapshot(self):
        with self.changed:
            return self.generation, self.subscribed()

    def control(self, topic, action, page_id, **fields):
        # Host-only summaries. Never copy a receipt result or an error message.
        with self.changed:
            if not self.retain_control or self.closed or self.serial >= 9007199254740991:
                return
            self.serial += 1
            event = dict(topic=topic, type=topic + "." + action, pageId=page_id,
                         eventId=self.serial, sessionId=self.session_id)
            for key, value in fields.items():
                if key == "error" and value is not None:
                    code = value.get("code") if isinstance(value, dict) else None
                    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", code):
                        code = "COMMAND_FAILED"
                    event[key] = {"code":code}
                elif (value is None and key in ("side", "activeSide") or
                      type(value) is int and 0 <= value <= 9007199254740991 or
                      isinstance(value, str) and len(value.encode("utf8", "replace")) <= 1024):
                    event[key] = value
            self.ring.append(event)
            self.changed.notify_all()

    def publish(self, value, page_id):
        data = normalize_workbench_event(value)
        with self.changed:
            if not self.subscribed():
                return {"eventsSubscribed":False}
            if self.closed or self.serial >= 9007199254740991:
                raise CommandError("SERVER_STOPPING", "Event stream is unavailable")
            self.serial += 1
            event = dict(data, eventId=self.serial, type=data["topic"] + ".changed",
                         sessionId=self.session_id, pageId=page_id)
            self.ring.append(event)
            self.changed.notify_all()
            return {"eventId":self.serial, "eventsSubscribed":True}

    @staticmethod
    def frame(event):
        return ("id: %d\nevent: %s\ndata: %s\n\n" %
                (event["eventId"], event["type"], json.dumps(event, ensure_ascii=False, separators=(",", ":")))).encode("utf8")

    def disconnected(self, error):
        with self.changed:
            if time.monotonic() - self.last_disconnected < 10:
                return
            self.last_disconnected = time.monotonic()
        try:
            self.log.write("warning", "events.disconnected", "Event subscriber disconnected", error=error,
                           operation="workbench.events", code="events.disconnected", sessionId=self.session_id)
        except Exception:
            pass  # Diagnostics cannot change delivery or cleanup.

    def route(self, handler):
        parsed = urlsplit(handler.path)
        if parsed.path != "/api/workbench/events":
            return False
        client = None
        try:
            host = urlsplit("http://" + handler.headers.get("Host", ""))
            origin = handler.headers.get("Origin")
            if (handler.client_address[0] not in ("127.0.0.1", "::1", "::ffff:127.0.0.1") or
                    host.hostname not in ("127.0.0.1", "::1") or
                    origin and origin != "http://" + host.netloc):
                error = CommandError("ACCESS_DENIED", "Event stream requires a loopback same-origin request")
                error.status = 403
                raise error
            if not hmac.compare_digest(handler.headers.get("Authorization", "").encode("utf8"), ("Bearer " + self.secret).encode("utf8")):
                error = CommandError("UNAUTHORIZED", "Event stream requires a session token")
                error.status = 401
                raise error
            if handler.command != "GET":
                error = CommandError("INVALID_ARGUMENT", "Event stream requires GET")
                error.status = 405
                raise error
            query = parse_qs(parsed.query, keep_blank_values=True)
            requested = query.get("topics", ["selection"])
            if (len(requested) != 1 or any(key != "topics" for key in query) or
                    any(topic not in ("selection", "revision", "page", "job") for topic in requested[0].split(","))):
                raise CommandError("INVALID_ARGUMENT", "Invalid event topics")
            requested = set(requested[0].split(","))
            needs_publisher = bool(requested & {"selection", "revision"})
            raw_last = handler.headers.get("Last-Event-ID")
            if raw_last is not None and (not raw_last or any(char not in "0123456789" for char in raw_last) or len(raw_last) > 16):
                raise CommandError("INVALID_ARGUMENT", "Invalid Last-Event-ID")
            with self.changed:
                cursor = self.serial if raw_last is None else int(raw_last)
                if cursor < 0 or cursor > self.serial or cursor > 9007199254740991:
                    raise CommandError("INVALID_ARGUMENT", "Invalid Last-Event-ID")
                if self.closed:
                    error = CommandError("SERVER_STOPPING", "Event stream is closed")
                    error.status = 503
                    raise error
                if len(self.clients) >= 8:
                    error = CommandError("EVENT_LIMIT", "Too many event subscribers")
                    error.status = 429
                    raise error
                client = object()
                self.clients[client] = requested
                if requested & {"page", "job"}:
                    self.retain_control = True
                if needs_publisher:
                    self.generation += 1
            if needs_publisher:
                self.on_change()
            handler.close_connection = True
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
            handler.send_header("Cache-Control", "no-cache, no-transform")
            handler.send_header("Connection", "close")
            handler.send_header("X-Content-Type-Options", "nosniff")
            handler.end_headers()
            handler.wfile.write(b": connected\n\n")
            handler.wfile.flush()
            while True:
                with self.changed:
                    if self.closed:
                        break
                    pending = [event for event in self.ring if event["eventId"] > cursor]
                    if not pending:
                        self.changed.wait(1)
                        if self.closed:
                            break
                        pending = [event for event in self.ring if event["eventId"] > cursor]
                if peer_closed(handler.connection):
                    break
                for event in pending:
                    cursor = event["eventId"]
                    if event["topic"] in requested:
                        handler.wfile.write(self.frame(event))
                if not pending:
                    handler.wfile.write(b": heartbeat\n\n")
                handler.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError) as error:
            self.disconnected(error)
        except Exception as error:
            try:
                self.log.write("error", "workbench.events_failed", "Event request failed", error=error,
                               operation="workbench.events", code=getattr(error, "code", "EVENT_FAILED"),
                               sessionId=self.session_id)
            except Exception:
                pass
            if client is None:
                body = json.dumps({"error":{"code":getattr(error, "code", "INVALID_ARGUMENT"),
                                             "message":str(error)}}).encode("utf8")
                handler.close_connection = True
                handler.send_response(getattr(error, "status", 400))
                handler.send_header("Content-Type", "application/json")
                handler.send_header("Cache-Control", "no-store")
                handler.send_header("Content-Length", str(len(body)))
                handler.send_header("Connection", "close")
                handler.end_headers()
                handler.wfile.write(body)
        finally:
            if client is not None:
                with self.changed:
                    self.clients.pop(client, None)
                    if needs_publisher:
                        self.generation += 1
                if needs_publisher:
                    self.on_change()
        return True

    def close(self):
        with self.changed:
            self.closed = True
            self.changed.notify_all()
