"""Standard-library shortcuts for the Linux ngb workbench launcher."""

import copy
import getpass
import http.client
import io
import json
import os
from pathlib import Path
import re
import select
import selectors
import shutil
import subprocess
import sys
import time
import socket
import threading

_PENDING = ("queued", "reading", "delivered", "executing", "writing")


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return fields


def _receipt(text, operation, *, expected=None, http_status=None, require_id=False):
    data = json.loads(text, object_pairs_hook=_unique_fields)
    if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1:
        raise ValueError("Invalid response version")
    status, request_id = data.get("status"), data.get("requestId")
    # Check correlation before surfacing even a cancellation or failure. A
    # transport rejection may predate job assignment and have no ID.
    if expected is not None and (request_id is not None or http_status == 200) and request_id != expected:
        raise ValueError("Mismatched job receipt")
    if "error" in data:
        error = data["error"]
        if (status not in ("failed", "cancelled", "unknown") or not isinstance(error, dict) or
                not isinstance(error.get("code"), str) or not error["code"] or not isinstance(error.get("message"), str)):
            raise ValueError("Invalid error receipt")
        raise ShellError(operation, error["code"], error["message"], data)
    if http_status is not None and http_status != 200 or status not in _PENDING + ("committed", "partial", "waiting"):
        raise ValueError("Invalid receipt status")
    if (require_id or status in _PENDING) and (not isinstance(request_id, str) or not request_id or status == "waiting"):
        raise ValueError("Missing request identifier")
    return data


class _EventReader(io.RawIOBase):
    """Wait for a readable socket without blocking shutdown on Winsock."""

    def __init__(self, sock, stop):
        self.stream = sock.makefile("rb", buffering=0)
        self.sock, self.stop = sock, stop

    def readable(self):
        return True

    def readinto(self, buffer):
        deadline = time.monotonic() + self.sock.gettimeout()
        while not self.stop.is_set():
            if select.select([self.sock], [], [], 0.1)[0]:
                return self.stream.readinto(buffer)
            if time.monotonic() >= deadline:
                raise TimeoutError("Event stream idle")
        return 0

    def close(self):
        self.stream.close()
        super().close()


def _event_response(sock, stop, **options):
    # Keep http.client's header and chunk parsing. Replace only the reader,
    # before begin() consumes the first response byte.
    response = http.client.HTTPResponse(sock, **options)
    reader = io.BufferedReader(_EventReader(sock, stop))
    response.fp.close()
    response.fp = reader
    return response


class ShellError(RuntimeError):
    def __init__(self, operation, code, message, receipt=None):
        super().__init__(message)
        self.operation = operation
        self.code = code
        self.receipt = receipt


def _argument(value):
    value = os.fspath(value)
    if re.match(r"^(2?>|[<|&])", value):
        raise ValueError("Unsafe pipeline argument")
    return value


def _literal(value):
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False)
    if not isinstance(value, str) or not value or re.match(r"^(2?>|[<|&])", value):
        raise ShellError("shell.fast-cmd", "UNSAFE_ARGUMENT", "Expected a literal identifier")
    return value


def _headless(mode):
    if mode in (0, 1):
        return bool(mode)
    if mode != "auto":
        raise ValueError("headless expects auto, 0, or 1")
    return ("SSH_CONNECTION" in os.environ or bool(os.environ.get("SSH_TTY")) or
            (sys.platform.startswith("linux") and not os.environ.get("DISPLAY")))


def _default_state():
    user = re.sub(r"[^a-zA-Z0-9._-]", "_", os.environ.get("USER") or getpass.getuser())
    return Path(os.environ.get("TMPDIR") or "/tmp") / ("ngb-%s-%s.state" % (user, os.getpid()))


def _ready_url(child):
    deadline = time.monotonic() + 10
    pending = diagnostic = b""
    with selectors.DefaultSelector() as selector:
        selector.register(child.stdout, selectors.EVENT_READ)
        while selector.select(max(0, deadline - time.monotonic())):
            data = os.read(child.stdout.fileno(), 4096)
            if not data:
                status = child.wait(timeout=max(0.1, deadline - time.monotonic()))
                message = (diagnostic + pending)[-4096:].decode("utf-8", "replace").strip()
                error = subprocess.CalledProcessError(status, "ngb start", stderr=message)
                raise ShellError("shell.start", "START_FAILED",
                                 "ngb exited before ready (%s): %s" % (status, message)) from error
            pending += data
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                try:
                    ready = json.loads(line.decode("utf-8"))
                except (UnicodeError, ValueError):
                    ready = None
                if isinstance(ready, dict) and ready.get("event") == "ready":
                    url = ready.get("pairUrl")
                    if isinstance(url, str) and re.fullmatch(r"http://127\.0\.0\.1:[0-9]+/[^#\s]*#ngb=[0-9a-f-]+", url):
                        if diagnostic:
                            print(diagnostic.decode("utf-8", "replace").strip(), file=sys.stderr)
                        return url
                else:
                    diagnostic = (diagnostic + line + b"\n")[-4096:]
            if len(pending) > 32768 or time.monotonic() >= deadline:
                break
    raise ShellError("shell.start", "START_TIMEOUT", "Timed out waiting for ngb ready")


class Shell:
    """Own one native launcher in the calling Linux process."""

    def __init__(self, binary=None, state=None):
        binary = shutil.which("ngb") if binary is None else _argument(binary)
        if not binary:
            raise ValueError("ngb not found on PATH; pass the path to Shell(binary=...)")
        self.binary = str(Path(binary).resolve())
        self.state = Path(_argument(state) if state is not None else _default_state()).resolve()
        self._external = state is not None
        self._child = None
        self._url = None
        self._callbacks = {}
        self._reader = self._event_socket = self._cached = self.event_error = None

    def _invoke(self, operation, *args):
        # Native command arguments require argv boundaries even when they contain
        # command options, spaces or backslashes.
        command = [self.binary, operation, "--state-file", str(self.state)]
        encoded = None
        if operation == "cmd":
            command.append("--argv-stdin")
            encoded = " ".join("x" + part.encode("utf-8").hex() for part in args)
        try:
            return subprocess.run(command, input=encoded, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, encoding="utf-8", errors="replace",
                                  timeout=None if operation == "cmd" else 10)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise ShellError("shell." + operation, "LAUNCHER_ERROR", str(error)) from error

    def _checked_reply(self, operation, result):
        if result.returncode:
            message = result.stderr[-4096:].strip() or ("ngb exited with status %s" % result.returncode)
            error = subprocess.CalledProcessError(result.returncode, "ngb " + operation, stderr=message)
            raise ShellError("shell." + operation, "LAUNCHER_ERROR", message) from error
        return result.stdout

    def _status(self):
        output = self._checked_reply("status", self._invoke("status")).splitlines()
        if output[-1] != "status=running":
            return None
        return json.loads(output[0])["pid"]

    def _cleanup_failed_start(self, child):
        if child.poll() is not None:
            return
        try:
            if self._status() == child.pid:
                self._checked_reply("stop", self._invoke("stop"))
            else:
                child.terminate()
            child.wait(timeout=3)
        except (OSError, ShellError, subprocess.TimeoutExpired):
            child.kill()
            child.wait()

    def start_gui(self, *, netlist=None, timing=None, module=None, provider=None, replace=False, headless="auto"):
        if replace not in (0, 1):
            raise ValueError("replace expects 0 or 1")
        no_open = _headless(headless)
        command = [self.binary, "start", "--state-file", str(self.state), "--port", "0",
                   "--parent-death", "--no-interactive"]
        if replace:
            command.append("--replace")
        if no_open:
            command.append("--no-open")
        if provider is not None:
            if not re.fullmatch(r"http://(?:127\.0\.0\.1|\[::1\]):[0-9]+/?", provider):
                raise ShellError("shell.start", "UNSAFE_ARGUMENT", "Expected a loopback provider without credentials")
            command.extend(("--provider", provider))
        for flag, value in (("--netlist", netlist), ("--timing", timing), ("--module", module)):
            if value is not None:
                value = _argument(value)
                command.extend((flag, value if flag == "--module" else str(Path(value).resolve())))
        previous = self._child
        if not replace and previous is not None and previous.poll() is None and self._status() == previous.pid:
            opener = None if no_open else shutil.which("xdg-open")
            if opener:
                subprocess.Popen([opener, self._url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            try:
                self.state.parent.mkdir(parents=True, exist_ok=True)
                child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            except OSError as error:
                raise ShellError("shell.start", "START_FAILED", str(error)) from error
            with child.stdout:
                try:
                    url = _ready_url(child)
                except BaseException as error:
                    try:
                        self._cleanup_failed_start(child)
                    except (OSError, ShellError, subprocess.SubprocessError, ValueError) as cleanup_error:
                        error.cleanup_error = cleanup_error
                    raise
            self.close_events()
            self._external = False
            self._child, self._url = child, url
            if previous is not None:
                previous.poll()
        print("Open workbench: " + self._url, flush=True)
        return self._url

    gui_start = start_gui

    def gui_stop(self):
        if self._child is None:
            raise ShellError("shell.stop", "NO_CONNECTION", "Start a GUI session with gui_start first")
        self.close_events()
        self._checked_reply("stop", self._invoke("stop"))
        if self._child is not None:
            self._child.wait(timeout=3)
        self._child = self._url = None

    def _cmd(self, *args):
        if self._child is None and not self._external:
            raise ShellError("shell.cmd", "NO_CONNECTION", "Start a GUI session with gui_start first")
        reply = self._invoke("cmd", *args)
        try:
            receipt = _receipt(reply.stdout, "shell.cmd", require_id="--async" in args or "--deferred" in args)
        except (ValueError, RecursionError) as error:
            self._checked_reply("cmd", reply)
            raise ShellError("shell.cmd", "INVALID_RECEIPT", "Invalid workbench receipt") from error
        self._checked_reply("cmd", reply)
        return receipt

    def _connection(self, timeout=5):
        match = re.fullmatch(r"http://127\.0\.0\.1:([0-9]+)/[^#]*#ngb=([a-zA-Z0-9-]+)(?:&\S*)?", self._url or "")
        if not match or not 1 <= int(match.group(1)) <= 65535:
            raise ShellError("shell.fast-cmd", "UNSAFE_ARGUMENT", "Expected a managed loopback session")
        return (http.client.HTTPConnection("127.0.0.1", int(match.group(1)), timeout=timeout),
                {"Authorization": "Bearer " + match.group(2), "Connection": "close"})

    def _request(self, payload, timeout=5):
        connection, headers = self._connection(timeout)
        headers["Content-Type"] = "application/json"
        encoded = json.dumps(dict(payload, version=1), ensure_ascii=False).encode("utf-8")
        if len(encoded) > 131072:
            raise ShellError("shell.fast-cmd", "REQUEST_LIMIT", "Command exceeds 128 KiB")
        try:
            connection.request("POST", "/api/workbench/command", encoded, headers)
            with connection.getresponse() as response:
                if (response.status not in (200, 400, 403) or response.getheader("Location") or
                        response.getheader("Transfer-Encoding") or response.headers.get_content_type() != "application/json" or
                        not 0 < int(response.getheader("Content-Length", "0")) <= 1048576):
                    raise ValueError("Invalid response headers")
                return _receipt(response.read().decode("utf-8"), "shell.fast-cmd", expected=payload.get("id"),
                                http_status=response.status, require_id=True)
        except (ValueError, RecursionError, http.client.HTTPException) as error:
            raise ShellError("shell.fast-cmd", "INVALID_RECEIPT", "Invalid workbench reply") from error
        except socket.timeout as error:
            raise ShellError("shell.fast-cmd", "WAIT_TIMEOUT", "Workbench reply timed out") from error
        except OSError as error:
            raise ShellError("shell.fast-cmd", "TRANSPORT_ERROR", "Could not reach workbench") from error
        finally:
            connection.close()

    def wait_job(self, request_id, timeout_ms=60000):
        if type(timeout_ms) is not int or timeout_ms <= 0:
            raise ValueError("Expected positive timeout_ms")
        if not getattr(self, "_url", None):
            return self._cmd("--timeout", str(timeout_ms), "job", "wait", request_id)
        deadline = time.monotonic() + timeout_ms / 1000
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ShellError("shell.fast-cmd", "WAIT_TIMEOUT", "Job did not finish in time")
            receipt = self._request({"op": "status", "id": request_id}, min(5, remaining))
            if receipt["status"] not in _PENDING:
                return receipt
            time.sleep(max(0, min(deadline - time.monotonic(), 0.025)))

    def fast_cmd(self, *args):
        if not getattr(self, "_url", None):
            return self._cmd(*args)
        receipt = self._request({"op": "command", "argv": args})
        if "--async" in args or "--deferred" in args or receipt["status"] not in _PENDING:
            return receipt
        return self.wait_job(receipt["requestId"])

    def _navigate(self, args, async_mode, supersede, deferred):
        if async_mode is None:
            async_mode = os.environ.get("NGB_SHELL_WAIT") != "1"
        if async_mode:
            args.append("--async")
        if supersede is True or (supersede is None and async_mode):
            args.append("--supersede")
        if deferred:
            args.append("--deferred")
        receipt = self.fast_cmd(*args)
        if async_mode:
            return receipt["requestId"]
        # A state-file launcher can already have waited for a deferred job.
        if deferred and receipt["status"] in _PENDING:
            return self.wait_job(receipt["requestId"])
        return receipt

    def gui_open_module(self, name, *, async_mode=None, supersede=None, deferred=False):
        return self._navigate(["module", "open", _literal(name)], async_mode, supersede, deferred)

    def gui_focus(self, name, *, fanin=None, fanout=None, occurrence=None, async_mode=None, supersede=None, deferred=False):
        args = ["focus", "replace", _literal(name)]
        for flag, value in (("--fanin", fanin), ("--fanout", fanout)):
            if value is not None:
                if not re.fullmatch(r"[0-9]+", str(value)):
                    raise ValueError("Use non-negative integer focus depths")
                args.extend((flag, str(value)))
        if occurrence is not None:
            if not isinstance(occurrence, (list, tuple)) or not all(isinstance(k, str) and k for k in occurrence):
                raise ValueError("Expected occurrence segments")
            args.extend(("--occurrence", json.dumps(occurrence, ensure_ascii=False)))
        return self._navigate(args, async_mode, supersede, deferred)

    def gui_show_path(self, *, starts, ends, through=(), cross_hier=False, async_mode=None, supersede=None, deferred=False):
        args = ["path", "apply"]
        for flag, values in (("--from", starts), ("--to", ends), ("--through", through)):
            if not isinstance(values, (tuple, list)) or len(values) > 32 or (not values and flag != "--through"):
                raise ValueError("Specify 1 to 32 endpoints per side")
            if values:
                args.extend((flag, json.dumps([_literal(value) for value in values], ensure_ascii=False)))
        args.append("--cross-hierarchy" if cross_hier or through else "--local")
        return self._navigate(args, async_mode, supersede, deferred)

    def _subscribe(self, topic, callback):
        if not self._url or not callable(callback):
            raise ShellError("workbench.events", "EVENT_SESSION_REQUIRED", "Expected a managed session and callback")
        self._callbacks[topic] = callback
        if not self._reader or not self._reader.is_alive():
            self.event_error = None
            self._stop = threading.Event()
            self._reader = threading.Thread(target=self._events, args=(self._stop,), daemon=True)
            self._reader.start()

    def on_selection(self, callback):
        self._subscribe("selection", callback)

    def on_job(self, callback):
        self._subscribe("job", callback)

    def on_page(self, callback):
        self._subscribe("page", callback)

    def close_events(self):
        if self._reader:
            self._stop.set()
            sock = self._event_socket
            if sock:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            if self._reader is not threading.current_thread():
                self._reader.join(timeout=1)
        self._reader = self._cached = self._event_socket = None
        self._callbacks.clear()

    def _events(self, stop):
        last = 0
        while not stop.is_set():
            connection = None
            try:
                connection, headers = self._connection()
                if os.name == "nt":
                    connection.response_class = lambda sock, **kw: _event_response(sock, stop, **kw)
                headers["Accept"] = "text/event-stream"
                if last:
                    headers["Last-Event-ID"] = str(last)
                connection.request("GET", "/api/workbench/events?topics=selection,revision,page,job", headers=headers)
                if stop.is_set():
                    return
                self._event_socket = connection.sock
                with connection.getresponse() as response:
                    if (response.status != 200 or response.getheader("Location") or
                            response.headers.get_content_type() != "text/event-stream"):
                        raise ValueError("Rejected event stream")
                    kind, frame_id, body = "", None, b""
                    while not stop.is_set():
                        line = response.readline(32769)
                        if not line or len(line) > 32768:
                            raise ValueError("Invalid event line")
                        line = line.rstrip(b"\r\n")
                        if line.startswith(b"id:"):
                            frame_id = line[3:].strip().decode("ascii")
                        elif line.startswith(b"event:"):
                            kind = line[6:].strip().decode("ascii")
                        elif line.startswith(b"data:"):
                            body += line[5:].lstrip()
                            if len(body) > 32768:
                                raise ValueError("Oversized event")
                        elif not line:
                            if not body:
                                kind, frame_id = "", None
                                continue
                            event = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_fields)
                            body = b""
                            if (not isinstance(event, dict) or type(event.get("eventId")) is not int or
                                    frame_id is not None and frame_id != str(event["eventId"]) or
                                    not 1 <= event["eventId"] <= 2**53-1 or kind != event.get("type") or
                                    event.get("topic") != kind.partition(".")[0] or
                                    event.get("topic") not in ("selection", "revision", "job", "page")):
                                raise ValueError("Invalid event identity")
                            frame, kind, frame_id = kind, "", None
                            if stop.is_set() or event["eventId"] <= last:
                                continue
                            if event["topic"] == "selection":
                                if frame != "selection.changed" or not event.get("pageId") or "objectRef" not in event:
                                    raise ValueError("Invalid selection frame")
                                ref = event["objectRef"]
                                if ref is not None and (not isinstance(ref, dict) or
                                                        not isinstance(ref.get("kind"), str) or
                                                        not isinstance(ref.get("localId"), str)):
                                    raise ValueError("Invalid selection reference")
                                scope = event.get("sourceScope")
                                if scope is not None and not isinstance(scope, dict):
                                    raise ValueError("Invalid selection scope")
                                source = (scope or {}).get("reference")
                                if source is not None and (not isinstance(source, dict) or
                                                           not isinstance(source.get("canonicalId"), str)):
                                    raise ValueError("Invalid source reference")
                                self._cached = copy.deepcopy(event)
                            elif (event["topic"] in ("page", "revision") and self._cached and
                                  event.get("pageId") == self._cached.get("pageId")):
                                self._cached = None
                            last = event["eventId"]
                            topic = event["topic"]
                            callback = self._callbacks.get(topic)
                            if callback:
                                try:
                                    callback(event)
                                except Exception as error:
                                    # A callback may close and replace the reader or its own subscription.
                                    if stop.is_set():
                                        return
                                    if self._callbacks.get(topic) is not callback:
                                        continue
                                    self.event_error = ShellError("workbench.events", "events.callback-failed",
                                                                  "Event callback failed")
                                    self.event_error.__cause__ = error
            except (OSError, ValueError, RecursionError, http.client.HTTPException, ShellError) as error:
                if stop.is_set():
                    return
                self._cached = None
                self.event_error = ShellError("workbench.events", "events.disconnected", "Event stream disconnected")
                self.event_error.__cause__ = error
                stop.wait(1)
            finally:
                if connection:
                    connection.close()

    def gui_load_timing(self, path):
        return self._cmd("timing", "open", str(Path(_argument(path)).resolve()))

    def gui_get_selection(self, *, type=None, raw=False, cached=False):
        kinds = {"instance": ("cell", "instance"), "net": ("net",), "port": ("input", "output", "port")}
        if type is not None and type not in kinds:
            raise ValueError("type expects instance, net, or port")
        if cached:
            event = copy.deepcopy(self._cached)
            if raw:
                return event
            ref = (event or {}).get("objectRef")
            if not ref or (type and ref["kind"] not in kinds[type]):
                return []
            source = (event.get("sourceScope") or {}).get("reference") or {}
            return [source.get("canonicalId", ref.get("localId"))]
        receipt = self.fast_cmd("selection", "get", "--json")
        try:
            selection = receipt["result"]["selection"]
            if selection is not None and (not isinstance(selection, dict) or
                                          not all(isinstance(selection.get(key), str) for key in ("kind", "name"))):
                raise ValueError("Malformed selection")
        except (KeyError, TypeError, ValueError) as error:
            operation = "shell.fast-cmd" if getattr(self, "_url", None) else "shell.cmd"
            raise ShellError(operation, "INVALID_RECEIPT", "Invalid selection receipt") from error
        if raw:
            return receipt
        if not selection or (type is not None and selection["kind"] not in kinds[type]):
            return []
        return [selection["name"]]
