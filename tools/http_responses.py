"""Bounded HTTP representations; no runtime dependencies outside the stdlib."""
import collections
import datetime
import gzip
import hashlib
import io
import os
import re
import shutil
import threading

THRESHOLD = 1024


def response_encoding(header, size):
    values = {}
    for part in (header or "").split(","):
        parameters = part.strip().lower().split(";")
        name = parameters.pop(0).strip()
        if not name:
            continue
        quality = 1
        for parameter in parameters:
            match = re.match(r"\s*q\s*=\s*(.*?)\s*$", parameter)
            if match:
                value = match.group(1)
                quality = float(value) if re.match(r"^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$", value) else 0
        values[name] = quality
    zipped = values.get("gzip", values.get("*", 0))
    identity = values.get("identity", 0 if values.get("*") == 0 else 1)
    if zipped > 0 and (size >= THRESHOLD or identity == 0) and ("identity" not in values or zipped >= identity):
        return "gzip"
    return "identity" if identity > 0 else "gzip" if zipped > 0 else None


def matches_etag(header, etag):
    def weak(value):
        return value[2:] if value.startswith("W/") else value
    return any(value.strip() == "*" or weak(value.strip()) == weak(etag)
               for value in (header or "").split(","))


def tag(body):
    return '"' + hashlib.sha256(body).hexdigest() + '"'


def version(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def compress(body):
    # GzipFile supports mtime=0 on every supported Python version (3.6+).
    output = io.BytesIO()
    with gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as stream:
        stream.write(body)
    return output.getvalue()


class HttpResponses:
    def __init__(self, maximum_bytes=16 * 1024 * 1024, maximum_file_bytes=4 * 1024 * 1024,
                 maximum_entries=128, compress_bytes=compress):
        self.maximum_bytes = maximum_bytes
        self.maximum_file_bytes = maximum_file_bytes
        self.maximum_entries = maximum_entries
        self.compress_bytes = compress_bytes
        self.cache = collections.OrderedDict()
        self.bytes = 0
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(4)
        self.stream_slots = threading.BoundedSemaphore(2)

    def retain(self, key, record):
        old = self.cache.pop(key, None)
        if old:
            self.bytes -= old["weight"]
        record["weight"] = len(record["body"]) + len(record.get("gzip", b""))
        if record["weight"] > self.maximum_bytes:
            return
        self.cache[key] = record
        self.bytes += record["weight"]
        while self.bytes > self.maximum_bytes or len(self.cache) > self.maximum_entries:
            self.bytes -= self.cache.popitem(last=False)[1]["weight"]

    def representation(self, source, path, info, encoding):
        # Host request admission bounds waiting callers (32 browser threads).
        with self.slots:
            body = source.read(info.st_size)
            if len(body) != info.st_size or version(os.fstat(source.fileno())) != version(info):
                raise OSError("Static asset changed while reading")
            etag = tag(body)
            key = (path, etag)
            with self.lock:
                record = self.cache.pop(key, None)
                if record:
                    self.cache[key] = record
            if not record:
                record = {"body":body, "etag":etag, "lock":threading.Lock()}
                with self.lock:
                    # Concurrent cold requests reuse the first completed representation.
                    record = self.cache.get(key) or record
                    self.retain(key, record)
            if encoding == "gzip":
                with record["lock"]:
                    if "gzip" not in record:
                        record["gzip"] = self.compress_bytes(record["body"])
                        record["gzip_etag"] = tag(record["gzip"])
                        with self.lock:
                            if self.cache.get(key) is record:
                                self.retain(key, record)
                return record["gzip"], record["gzip_etag"]
            return record["body"], record["etag"]

    @staticmethod
    def headers(handler, status, mime, encoding, cache, etag=None, length=None):
        handler._response_started = True
        handler.send_response(status)
        handler.send_header("Content-Type", mime)
        handler.send_header("Cache-Control", cache)
        handler.send_header("Vary", "Accept-Encoding")
        if encoding == "gzip":
            handler.send_header("Content-Encoding", "gzip")
        if etag:
            handler.send_header("ETag", etag)
        if length is not None:
            handler.send_header("Content-Length", str(length))
        handler.end_headers()

    def send_file(self, handler, source, path, mime):
        info = os.fstat(source.fileno())
        encoding = response_encoding(handler.headers.get("Accept-Encoding"), info.st_size)
        if not encoding:
            self.headers(handler, 406, mime, None, "no-cache", length=0)
            return
        body = None
        if info.st_size <= self.maximum_file_bytes:
            body, etag = self.representation(source, path, info, encoding)
        else:
            # Mutable large files have no stable snapshot. Do not hash/re-read
            # or promise a validator/length for bytes that can change mid-stream.
            if not self.stream_slots.acquire(False):
                error = OSError("HTTP streaming capacity reached")
                error.code, error.status = "HTTP_CAPACITY", 503
                raise error
            try:
                self.headers(handler, 200, mime, encoding, "no-store")
                if handler.command == "HEAD":
                    return
                if encoding == "gzip":
                    with gzip.GzipFile(fileobj=handler.wfile, mode="wb", mtime=0) as zipped:
                        shutil.copyfileobj(source, zipped, length=65536)
                else:
                    shutil.copyfileobj(source, handler.wfile, length=65536)
            finally:
                self.stream_slots.release()
            return
        if matches_etag(handler.headers.get("If-None-Match"), etag):
            self.headers(handler, 304, mime, encoding, "no-cache", etag=etag)
            return
        # Preserve Python's existing Last-Modified conditional requests; ETag wins.
        modified = handler.headers.get("If-Modified-Since")
        if modified and not handler.headers.get("If-None-Match"):
            import email.utils
            try:
                since = email.utils.parsedate_to_datetime(modified)
                if since.tzinfo is None:
                    since = since.replace(tzinfo=datetime.timezone.utc)
                if int(info.st_mtime) <= since.timestamp():
                    self.headers(handler, 304, mime, encoding, "no-cache", etag=etag)
                    return
            except (TypeError, ValueError, OverflowError):
                pass
        handler._response_started = True
        handler.send_response(200)
        handler.send_header("Content-Type", mime)
        handler.send_header("Cache-Control", "no-cache")
        handler.send_header("Vary", "Accept-Encoding")
        handler.send_header("ETag", etag)
        handler.send_header("Last-Modified", handler.date_time_string(info.st_mtime))
        if encoding == "gzip":
            handler.send_header("Content-Encoding", "gzip")
        if body is not None or encoding == "identity":
            handler.send_header("Content-Length", str(len(body) if body is not None else info.st_size))
        handler.end_headers()
        if handler.command == "HEAD":
            return
        if body is not None:
            handler.wfile.write(body)

    def send_json(self, handler, make_body, status=200):
        # Waiting request threads retain source values, not an extra serialized
        # copy. Encoding exceptions stay inside the owning response boundary.
        with self.slots:
            body = make_body()
            encoding = response_encoding(handler.headers.get("Accept-Encoding"), len(body))
            if not encoding:
                self.headers(handler, 406, "application/json; charset=utf-8", None, "no-store", length=0)
                return
            if encoding == "gzip":
                body = self.compress_bytes(body)
        self.headers(handler, status, "application/json; charset=utf-8", encoding, "no-store", length=len(body))
        if handler.command != "HEAD":
            handler.wfile.write(body)


RESPONSES = HttpResponses()
