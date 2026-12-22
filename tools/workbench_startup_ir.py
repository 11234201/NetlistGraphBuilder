"""Preflight startup files once. Grant bounded read-only access without joining a workbench page."""
import json
import os
import threading
import time
from contextlib import ExitStack

from liberty_ir_job import FileIrJob, FileIrPool, IDLE_SECONDS, MAX_BATCH_BYTES, MAX_FILE_BYTES, TOTAL_BYTES
from workbench_protocol import CommandError, token


STARTUP_KINDS = (("cellConfig", "cell-config"), ("netlist", "netlist"), ("timing", "timing"))
STARTUP_OPS = ("startup-open", "startup-ir", "startup-close")
STARTUP_SECONDS = 10 * 60
MAX_ACCESSES = 64


class StartupSnapshot:
    def __init__(self, files, paths, target, runtime, transfer):
        self.lock = threading.Lock()
        self.accesses = {}
        self.inputs = {}
        self.target = target
        self.frames = {}
        self.used = 0
        # Check the complete batch before spawning the first parser. Only
        # encoded output frames and the public descriptors survive preflight.
        with ExitStack() as stack:
            sources = {}
            total = 0
            for key, kind in STARTUP_KINDS:
                if paths.get(key):
                    source = files.open_source(os.path.abspath(paths[key]), False,
                                               dict(transfer, maxBytes=MAX_FILE_BYTES))
                    stack.callback(source.close)
                    sources[key] = (kind, source)
                    total += source.size
            if total > MAX_BATCH_BYTES:
                raise CommandError("FILE_LIMIT", "Startup file batch too large")
            pool = FileIrPool(runtime)
            stack.callback(pool.close)
            for key, (kind, source) in sources.items():
                self.prepare(key, kind, source, pool)
            for _, source in sources.values():
                source.verify_unchanged()
        self.secret = token()
        self.deadline = time.monotonic() + STARTUP_SECONDS

    def prepare(self, key, kind, source, pool):
        input_id = token()
        reader = FileIrJob(pool, source, input_id, kind, target=self.target if kind == "netlist" else None)
        frames = []
        try:
            while True:
                packet = reader.read_frame(len(frames))
                if packet.get("pending"):
                    continue
                frame = packet["frame"]
                encoded = json.dumps(frame, ensure_ascii=False, separators=(",", ":")).encode("utf8")
                self.used += len(encoded)
                if self.used > TOTAL_BYTES:
                    raise CommandError("FILE_LIMIT", "Startup IR exceeds the combined result limit")
                frames.append(encoded)
                if frame["done"]:
                    break
        finally:
            reader.close()
        descriptor = dict(reader.metadata)
        if kind == "netlist":
            descriptor["serverRef"] = token()
        self.inputs[key] = {"name": source.name, "source": descriptor}
        self.frames[input_id] = frames

    def _expire(self, now):
        if now >= self.deadline:
            self.secret = None
        for access, deadline in list(self.accesses.items()):
            if now >= deadline:
                del self.accesses[access]
        if self.secret is None and not self.accesses:
            self.frames.clear()

    def expire(self):
        with self.lock:
            self._expire(time.monotonic())

    def handle(self, request):
        if type(request.get("version")) is not int or request["version"] != 1:
            raise CommandError("PROTOCOL_VERSION", "Expected protocol version 1")
        with self.lock:
            now = time.monotonic()
            self._expire(now)
            op = request["op"]
            if op == "startup-open":
                if (not self.secret or request.get("token") != self.secret or
                        type(request.get("startupIr")) is not int or request["startupIr"] != 1):
                    raise CommandError("ACCESS_DENIED", "Startup link invalid or expired")
                if len(self.accesses) >= MAX_ACCESSES:
                    raise CommandError("QUEUE_FULL", "Too many active startup readers")
                access = token()
                self.accesses[access] = now + IDLE_SECONDS
                return dict(version=2, inputs=self.inputs, target=self.target, access=access)
            access = request.get("access")
            if not isinstance(access, str) or access not in self.accesses:
                raise CommandError("ACCESS_DENIED", "Startup access invalid or expired")
            if op == "startup-close":
                del self.accesses[access]
                self._expire(now)
                return {}
            input_id, index = request.get("inputId"), request.get("index")
            if op != "startup-ir" or not isinstance(input_id, str) or input_id not in self.frames:
                raise CommandError("ACCESS_DENIED", "Not a startup input")
            frames = self.frames[input_id]
            if type(index) is not int or not 0 <= index < len(frames):
                raise CommandError("ACCESS_DENIED", "Not a startup frame")
            encoded = frames[index]
            self.accesses[access] = now + IDLE_SECONDS
        return {"frame": json.loads(encoded)}
