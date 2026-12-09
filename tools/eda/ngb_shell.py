"""Standard-library shortcuts for the Linux ngb workbench launcher."""

import getpass
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import sys
import time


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
                    if isinstance(url, str) and re.fullmatch(r"http://127\.0\.0\.1:[0-9]+/\S*#ngb=[0-9a-f]+", url):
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
        self._child = None
        self._url = None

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

    def start_gui(self, *, netlist=None, timing=None, module=None, replace=False, headless="auto"):
        if replace not in (0, 1):
            raise ValueError("replace expects 0 or 1")
        no_open = _headless(headless)
        command = [self.binary, "start", "--state-file", str(self.state), "--port", "0",
                   "--parent-death", "--no-interactive"]
        if replace:
            command.append("--replace")
        if no_open:
            command.append("--no-open")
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
            self._child, self._url = child, url
            if previous is not None:
                previous.poll()
        print("Open workbench: " + self._url, flush=True)
        return self._url

    gui_start = start_gui

    def gui_stop(self):
        if self._child is None:
            raise ShellError("shell.stop", "NO_CONNECTION", "Start a GUI session with gui_start first")
        self._checked_reply("stop", self._invoke("stop"))
        if self._child is not None:
            self._child.wait(timeout=3)
        self._child = self._url = None

    def _cmd(self, *args):
        if self._child is None:
            raise ShellError("shell.cmd", "NO_CONNECTION", "Start a GUI session with gui_start first")
        reply = self._invoke("cmd", *args)
        try:
            receipt = json.loads(reply.stdout)
        except ValueError as error:
            self._checked_reply("cmd", reply)
            raise ShellError("shell.cmd", "INVALID_RECEIPT", "Invalid workbench receipt") from error
        if "error" in receipt:
            detail = receipt["error"]
            raise ShellError("shell.cmd", detail["code"], detail["message"], receipt)
        self._checked_reply("cmd", reply)
        return receipt

    def gui_open_module(self, name):
        return self._cmd("module", "open", name)

    def gui_focus(self, name, *, fanin=None, fanout=None):
        depths = []
        for flag, value in (("--fanin", fanin), ("--fanout", fanout)):
            if value is not None:
                if not re.fullmatch(r"[0-9]+", str(value)):
                    raise ValueError("Use non-negative integer focus depths")
                depths.extend((flag, str(value)))
        result = self._cmd("focus", "replace", name)
        return self._cmd("--page", result["page"], "focus", "depth", *depths) if depths else result

    def _set_path_draft(self, target, old, starts, ends):
        for field, role, values in (("starts", "start", starts), ("ends", "end", ends)):
            if old[field]:
                self._cmd(*target, "path", "remove", role, *old[field])
            if values:
                self._cmd(*target, "path", "add", role, *values)

    def gui_show_path(self, *, starts, ends, cross_hier=False):
        if isinstance(starts, str) or isinstance(ends, str) or not (1 <= len(starts) <= 63 and 1 <= len(ends) <= 63):
            raise ValueError("Specify 1 to 63 endpoints for starts and ends")
        if cross_hier:
            raise ShellError("shell.path", "CAPABILITY_UNAVAILABLE", "Cross-Hierarchy Path View is unavailable")
        draft = self._cmd("path", "draft")
        old = draft["result"]
        target = ["--page", draft["page"]]
        side = {"left": "A", "right": "B"}.get(old.get("side"))
        if side:
            target.extend(("--side", side))
        try:
            self._set_path_draft(target, old, starts, ends)
        except ShellError as error:
            if error.code not in ("WAIT_TIMEOUT", "CANCELLED", "STALE_DOCUMENT", "PAGE_UNAVAILABLE"):
                try:
                    current = self._cmd(*target, "path", "draft")["result"]
                    self._set_path_draft(target, current, old["starts"], old["ends"])
                except ShellError as rollback_error:
                    error.rollback_error = rollback_error
            raise
        return self._cmd(*target, "path", "apply")

    def gui_load_timing(self, path):
        return self._cmd("timing", "open", str(Path(_argument(path)).resolve()))

    def gui_get_selection(self, *, type=None, raw=False):
        kinds = {"instance": ("cell", "instance"), "net": ("net",), "port": ("input", "output", "port")}
        if type is not None and type not in kinds:
            raise ValueError("type expects instance, net, or port")
        receipt = self._cmd("selection", "get", "--json")
        if raw:
            return receipt
        selection = receipt["result"]["selection"]
        if not selection or (type is not None and selection["kind"] not in kinds[type]):
            return []
        return [selection["name"]]
