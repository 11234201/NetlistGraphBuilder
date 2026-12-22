"""Job-scoped file parser process for Python and Windows hosts."""
import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from workbench_protocol import CommandError, error_info

# Match src/foundation/file_ir_frames.js. Only a single outstanding frame and
# the most recently delivered frame (for an idempotent retry) are retained.
FRAME_BYTES = 256 * 1024
TOTAL_BYTES = 256 * 1024 * 1024
FRAMES = 8192
MAX_FILE_BYTES = 16 * 1024 * 1024
MAX_BATCH_BYTES = 24 * 1024 * 1024
MAX_WORKERS = 4
POLL_SECONDS = 0.5
IDLE_SECONDS = 45
WINDOW_FLAGS = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW on Python 3.6 too.


def resolve_runtime(root, packaged=False):
    default = os.path.dirname(root) if packaged else root
    binary = "ngb-file-ir.exe" if os.name == "nt" else "ngb-file-ir"
    path = os.path.join(default, "runtime", binary)
    if not packaged:
        path = os.environ.get("NGB_FILE_IR_RUNTIME", path)
    requirement = "the bundled " + binary if packaged else "runtime/" + binary + " or an absolute NGB_FILE_IR_RUNTIME"
    if not os.path.isabs(path) or not os.path.isfile(path) or not os.access(path, os.X_OK):
        raise ValueError("Server file imports require " + requirement)
    try:
        result = subprocess.run([path, "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=5, creationflags=WINDOW_FLAGS)
    except (OSError, subprocess.SubprocessError):
        raise ValueError("Could not start ngb-file-ir. Check " + requirement) from None
    if result.returncode or result.stdout.rstrip(b"\r\n") != b"ngb-file-ir/2":
        raise ValueError("Expected the ngb-file-ir/2 parser")
    return path


def input_error(error, name):
    """Keep OS paths in the host process and relay only a bounded diagnostic."""
    if isinstance(error, CommandError) and "inputDiagnostic" in error.details:
        return error
    code = error_info(error)["code"]
    message = str(error) if isinstance(error, CommandError) else "Could not read or parse " + name
    diagnostic = {"name": type(error).__name__, "message": message, "code": code}
    return CommandError(code, message, inputDiagnostic=diagnostic)


def parser_error(value):
    def clean(item, depth=0, location=False):
        fields = {}
        keys = ("file", "severity", "message", "code", "objectId") if location else ("name", "message", "code", "stack")
        for key in keys:
            text = item.get(key)
            if isinstance(text, str):
                text = re.sub(r"file:///.*?/(src|tools)/", r"ngb:/\1/", text[:8192])
                fields[key] = text.replace("file:///", "ngb:/")
        for key in ("line", "column"):
            if type(item.get(key)) is int:
                fields[key] = item[key]
        if location:
            if "/" in fields.get("file", "") or "\\" in fields.get("file", ""):
                fields.pop("file")
            for key in ("inputCount", "work", "limit", "nodes"):
                if type(item.get(key)) is int and item[key] >= 0:
                    fields[key] = item[key]
            if "objectId" in item and item["objectId"] is None:
                fields["objectId"] = None
            return fields
        if isinstance(item.get("diagnostic"), dict):
            fields["diagnostic"] = clean(item["diagnostic"], depth, True)
        if depth < 3 and isinstance(item.get("cause"), dict):
            fields["cause"] = clean(item["cause"], depth + 1)
        return fields
    diagnostic = clean(value)
    return CommandError(diagnostic.get("code") or "INPUT_WORKER_EXIT",
                        diagnostic.get("message") or "File parser failed", inputDiagnostic=diagnostic)


class InlineInput:
    reference = None

    def __init__(self, name, text):
        self.name = name
        self.data = text.encode("utf8")
        self.size = len(self.data)

    def read_bytes(self, offset):
        return self.data[offset:offset + 1024 * 1024]

    def verify_unchanged(self):
        pass  # No external file can replace inline text.

    def close(self):
        self.data = b""


class FileIrPool:
    def __init__(self, executable):
        self.executable = executable
        self.slots = threading.BoundedSemaphore(MAX_WORKERS)
        self.workers = ThreadPoolExecutor(max_workers=MAX_WORKERS)

    def start(self, job):
        if not self.slots.acquire(False):
            raise CommandError("QUEUE_FULL", "All file parsers are busy")
        try:
            self.workers.submit(job.run, self.executable).add_done_callback(lambda _: self.slots.release())
        except Exception:
            self.slots.release()
            raise

    def close(self):
        self.workers.shutdown(wait=True)


def check(valid):
    if not valid:
        raise CommandError("INVALID_IR", "Invalid file parser output")


class FileIrJob:
    def __init__(self, pool, source, input_id, kind, compressed=False, target=None):
        self.pool, self.source, self.name = pool, source, source.name
        self.metadata = dict(version=1, kind=kind, id=input_id, size=source.size, compressed=compressed)
        self.target = target
        self.changed = threading.Condition()
        self.stop = threading.Event()
        self.started = self.closed = self.waiting = False
        self.problem = self.ready = self.previous = self.final = None
        self.deadline = None
        self.index = 0
        self.progress = {"phase": "read", "bytes": 0}

    def close(self):
        # Called under the registry lock. Never wait here for a pipe, a parser
        # exit, or the writer to finish an in-flight pinned file read.
        with self.changed:
            self.closed = True
            self.previous = self.ready = None
            self.stop.set()
            self.changed.notify_all()
        if not self.started:
            self.source.close()

    def expire(self, now):
        # Start at first demand, not batch grant. A page heartbeat or replay
        # cannot keep a blocked parser, file or buffered frame alive.
        with self.changed:
            if self.deadline is not None and now >= self.deadline:
                self.fail(CommandError("INPUT_EXPIRED", "File transfer expired"))
            return getattr(self.problem, "code", None) == "INPUT_EXPIRED"

    def check_active(self):
        if self.closed:
            raise CommandError("CANCELLED", "File import cancelled")
        if self.problem:
            raise self.problem

    def read_frame(self, index):
        if type(index) is not int or index < 0:
            raise CommandError("INVALID_ARGUMENT", "Invalid result frame index")
        with self.changed:
            if self.closed:
                raise CommandError("INVALID_STATE", "File result unavailable")
            self.check_active()
            if self.previous and self.previous["index"] == index:
                return {"frame": self.previous}
            if self.waiting:
                raise CommandError("INVALID_STATE", "File result unavailable")
            if index != self.index or self.previous and self.previous["done"]:
                raise CommandError("INVALID_ARGUMENT", "Unexpected result frame index")
            if not self.started:
                self.pool.start(self)
                self.started = True
            self.deadline = time.monotonic() + IDLE_SECONDS
            self.waiting = True
            try:
                self.changed.wait_for(lambda: self.stop.is_set() or self.ready, POLL_SECONDS)
                self.check_active()
                if not self.ready:
                    return {"pending": True, "progress": self.progress}
                if not index or self.ready["done"]:
                    self.changed.release()
                    try:
                        self.source.verify_unchanged()
                    finally:
                        self.changed.acquire()
                    self.check_active()
                self.previous, self.ready = self.ready, None
                self.index += 1
                self.changed.notify_all()
                return {"frame": self.previous}
            finally:
                self.waiting = False

    def fail(self, error):
        with self.changed:
            if not self.stop.is_set():
                self.problem = error
                self.previous = self.ready = None
                self.deadline = None
                self.stop.set()
                self.changed.notify_all()

    def publish(self, frame):
        with self.changed:
            self.changed.wait_for(lambda: self.stop.is_set() or self.ready is None)
            if not self.stop.is_set():
                self.ready = frame
                self.changed.notify_all()

    def feed(self, pipe):
        try:
            with pipe:
                pipe.write(self.header)
                offset = 0
                while not self.stop.is_set():
                    data = self.source.read_bytes(offset)
                    pipe.write(data)
                    offset += len(data)
                    if offset == self.source.size:
                        break
                    check(data and offset < self.source.size)
        except BrokenPipeError:
            # An early syntax error can close stdin before stdout is drained.
            self.broken_pipe = True
        except Exception as error:
            self.fail(error)

    def receive(self, pipe):
        try:
            with pipe:
                index = total = 0
                while not self.stop.is_set():
                    line = pipe.readline(FRAME_BYTES + 32)
                    if not line:
                        break
                    check(line.endswith(b"\n") and self.final is None)
                    packet = json.loads(line.decode("utf8"))
                    check(isinstance(packet, dict) and len(packet) == 1)
                    if "error" in packet:
                        check(isinstance(packet["error"], dict))
                        raise parser_error(packet["error"])
                    if "progress" in packet:
                        update = packet["progress"]
                        check(isinstance(update, dict) and update.get("phase") in ("read", "parse"))
                        safe = {"phase": update["phase"]}
                        for field, limit in (("bytes", 16 * 1024 ** 3), ("retainedBytes", 64 * 1024 ** 2)):
                            if field in update:
                                check(type(update[field]) is int and 0 <= update[field] <= limit)
                                safe[field] = update[field]
                        with self.changed:
                            self.progress = safe
                        continue
                    frame = packet.get("frame")
                    check(isinstance(frame, dict) and set(frame) == {
                        "id", "version", "kind", "index", "done", "byteLength", "tokens", "checksum"})
                    check(frame["id"] == self.metadata["id"] and frame["kind"] == self.metadata["kind"])
                    check(type(frame["version"]) is int and frame["version"] == 1)
                    check(type(frame["index"]) is int and frame["index"] == index and index < FRAMES)
                    check(type(frame["byteLength"]) is int and 0 < frame["byteLength"] <= FRAME_BYTES)
                    check(type(frame["checksum"]) is int and 0 <= frame["checksum"] <= 0xffffffff)
                    check(type(frame["done"]) is bool and isinstance(frame["tokens"], list)
                          and 0 < len(frame["tokens"]) <= 16384)
                    size = len(line) - len(b'{"frame":}\n')
                    total += size
                    check(size <= FRAME_BYTES and total <= TOTAL_BYTES)
                    index += 1
                    if frame["done"]:
                        self.final = frame
                    else:
                        self.publish(frame)
        except Exception as error:
            self.fail(error if isinstance(error, CommandError) else
                      CommandError("INVALID_IR", "Invalid file parser output"))

    def run(self, executable):
        try:
            if self.stop.is_set():
                return
            header = dict(self.metadata, name=self.name)
            if self.target is not None:
                header["target"] = self.target
            self.header = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf8") + b"\n"
            if len(self.header) > 65535:
                raise CommandError("FILE_LIMIT", "File parser header exceeds 65535 bytes")
            self.broken_pipe = False
            # Drain both pipes concurrently. Neither blocked I/O thread owns a
            # service lock or the cancellation path. Reap before final publish.
            with subprocess.Popen([executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, creationflags=WINDOW_FLAGS) as child:
                threads = []
                try:
                    for target, stream in ((self.feed, child.stdin), (self.receive, child.stdout)):
                        thread = threading.Thread(target=target, args=(stream,))
                        thread.start()
                        threads.append(thread)
                    while child.poll() is None and not self.stop.wait(0.05):
                        self.expire(time.monotonic())
                finally:
                    if child.poll() is None:
                        child.kill()
                    child.wait()
                    for thread in threads:
                        thread.join()
            if not self.stop.is_set():
                if child.returncode or self.broken_pipe or self.final is None:
                    raise CommandError("INPUT_WORKER_EXIT", "File parser did not complete")
                self.publish(self.final)
        except Exception as error:
            self.fail(error)
        finally:
            self.final = None
            self.source.close()
