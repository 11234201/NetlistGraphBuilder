"""Persistent Yosys process; snapshots travel through stdout, never mapped .v files."""
import json
import os
import queue
import re
import subprocess
import threading
import time
import uuid

MAX_OUTPUT_BYTES = 32 * 1024 * 1024
COMMAND_TIMEOUT_SECONDS = 30


class YosysSessionError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class YosysSession:
    def __init__(self, binary):
        self.selection_fd = os.memfd_create("ngb-yosys-selection", os.MFD_CLOEXEC)
        try:
            self.process = subprocess.Popen([binary, "-Q", "-T", "-q"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=subprocess.STDOUT, pass_fds=(self.selection_fd,))
        except Exception:
            os.close(self.selection_fd)
            raise
        self.lines = queue.Queue(maxsize=32)
        self.stopped = threading.Event()
        self.lock = threading.Lock()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        try:
            while not self.stopped.is_set():
                line = self.process.stdout.readline(MAX_OUTPUT_BYTES + 1)
                if not line:
                    line = None
                while not self.stopped.is_set():
                    try:
                        self.lines.put(line, timeout=0.1)
                        break
                    except queue.Full:
                        pass
                if line is None:
                    return
        except (OSError, ValueError):
            if not self.stopped.is_set():
                try:
                    self.lines.put(None, timeout=0.1)
                except queue.Full:
                    pass

    def _run(self, command):
        if self.process.poll() is not None:
            raise YosysSessionError("adapter.yosys-exited", "The Yosys process is unavailable")
        marker = "NGB_DONE_" + uuid.uuid4().hex
        self.process.stdin.write((command + "\nlog -stdout -nolog " + marker + "\n").encode("utf8"))
        self.process.stdin.flush()
        deadline = time.monotonic() + COMMAND_TIMEOUT_SECONDS
        chunks, size, failed = [], 0, False
        while time.monotonic() < deadline:
            try:
                line = self.lines.get(timeout=min(0.1, max(0.001, deadline - time.monotonic())))
            except queue.Empty:
                continue
            if line is None:
                raise YosysSessionError("adapter.yosys-failed", "Yosys terminated before completing the operation")
            size += len(line)
            if size > MAX_OUTPUT_BYTES:
                self.process.kill()
                raise YosysSessionError("BUDGET_EXCEEDED", "Yosys snapshot exceeds its output budget")
            if line.strip() == marker.encode("ascii"):
                if failed:
                    raise YosysSessionError("adapter.yosys-failed", "Yosys rejected the requested operation")
                return b"".join(chunks).decode("utf8")
            failed |= line.startswith(b"ERROR:") or b"Syntax error in command `" in line
            chunks.append(line)
        self.process.kill()
        raise YosysSessionError("PROVIDER_TIMEOUT", "Yosys operation exceeded its time budget")

    def run(self, command):
        with self.lock:
            return self._run(command)

    def _json(self, command):
        text = self._run(command)
        begin = text.find("{")
        if begin < 0:
            raise YosysSessionError("adapter.invalid-json", "Yosys did not produce the requested JSON snapshot")
        try:
            value, _ = json.JSONDecoder().raw_decode(text[begin:])
        except (ValueError, RecursionError) as error:
            raise YosysSessionError("adapter.invalid-json", "Yosys produced invalid snapshot JSON") from error
        if not isinstance(value, dict):
            raise YosysSessionError("adapter.invalid-json", "Yosys snapshot must be an object")
        return value

    def snapshot(self, top):
        # Older Yosys JSON backends cannot serialize RTLIL processes. Lower only
        # a copied design, and record this derivation separately from live passes.
        with self.lock:
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*", top):
                raise ValueError("The reference adapter requires a plain top-module identifier")
            self._run("design -push-copy")
            try:
                self._run("select -clear")
                stats = self._stats()
                self._run("hierarchy -top " + top + "; proc")
                design = self._json("write_json /dev/stdout")
                return design, stats
            finally:
                if self.process.poll() is None:
                    self._run("design -pop")

    def _stats(self):
        # stat -json was added after the oldest supported Yosys reference build.
        # Its text counters are read as statistics only, never as graph structure.
        text = self._run("tee -q -o /dev/stdout stat")
        modules, current = {}, None
        fields = {"wires":"num_wires", "wire bits":"num_wire_bits", "cells":"num_cells", "processes":"num_processes"}
        for line in text.splitlines():
            header = re.fullmatch(r"=== (.+) ===", line.strip())
            if header:
                name = header.group(1).lstrip("\\").removesuffix(" (partially selected)")
                current = None if name == "design hierarchy" else modules.setdefault(name, {})
            counter = re.fullmatch(r"\s*Number of ([a-z ]+):\s*([0-9]+)\s*", line)
            if current is not None and counter and counter.group(1) in fields:
                current[fields[counter.group(1)]] = int(counter.group(2))
        return dict(modules=modules, design={field:sum(module.get(field,0) for module in modules.values()) for field in fields.values()})

    def close(self):
        if self.process.poll() is None:
            try:
                self.process.stdin.write(b"exit\n")
                self.process.stdin.flush()
                self.process.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait(timeout=2)
        self.stopped.set()
        self.process.stdin.close()
        self.process.stdout.close()
        self.reader.join(timeout=1)
        os.close(self.selection_fd)

    def select(self, module, name, validate=None):
        # -read consumes resolved identifiers, not a selection wildcard or Tcl.
        if any(character in module + name for character in "\r\n\0"):
            raise ValueError("Invalid Yosys selection identity")
        with self.lock:
            saved = "ngb_selection_" + uuid.uuid4().hex
            self._run("select -set " + saved + " %")
            try:
                os.ftruncate(self.selection_fd, 0)
                os.lseek(self.selection_fd, 0, os.SEEK_SET)
                os.write(self.selection_fd, (module + "/" + name + "\n").encode("utf8"))
                # -read replaces the selection without changing active-module
                # scope. Both an empty derived object and a failed stat must
                # restore the previous selection before releasing this lock.
                self._run("select -read /dev/fd/" + str(self.selection_fd))
                result = self._stats()
                if validate is not None:
                    validate(result)
                self._run("select -unset " + saved)
            except Exception as error:
                try:
                    self._run("select @" + saved)
                except Exception as rollback_error:
                    error.rollback_error = rollback_error
                try:
                    self._run("select -unset " + saved)
                except Exception as cleanup_error:
                    if not hasattr(error, "rollback_error"):
                        error.rollback_error = cleanup_error
                raise
            return result


def Quote(value):
    if not isinstance(value, str) or any(character in value for character in "\r\n\0"):
        raise ValueError("Invalid Yosys command argument")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'
