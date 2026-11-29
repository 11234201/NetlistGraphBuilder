"""Mutable-source snapshots, cache budgets and stream capacity without network mocks."""
import io
from email.message import Message
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from http_responses import HttpResponses
import workbench_transport


class Response:
    command = "GET"
    headers = {"Accept-Encoding":"identity"}

    def __init__(self, change=lambda: None):
        self.change = change
        self.fields = {}
        self.wfile = io.BytesIO()

    def send_response(self, code):
        self.status = code
        self.change()

    def send_header(self, name, value):
        self.fields[name.lower()] = value

    def end_headers(self):
        pass


with tempfile.TemporaryDirectory(prefix="http-stream-", dir=str(ROOT / "dc_runs")) as directory:
    path = Path(directory) / "asset.js"
    original = b"// original stable open descriptor\n" * 100
    for mode in ("replace", "truncate"):
        path.write_bytes(original)
        def change():
            if mode == "replace":
                path.rename(path.with_suffix(".old"))
            path.write_bytes(b"changed")
        output = Response(change)
        responses = HttpResponses(maximum_file_bytes=1)
        with path.open("rb") as source:
            responses.send_file(output, source, str(path), "text/javascript")
        assert output.status == 200 and output.fields["cache-control"] == "no-store"
        assert not {"etag", "last-modified", "content-length"}.intersection(output.fields)
        assert output.wfile.getvalue() == (original if mode == "replace" else b"changed")
    # A pair of blocked streams cannot occupy the small-file preparation pool.
    responses = HttpResponses(maximum_file_bytes=1)
    responses.stream_slots.acquire(); responses.stream_slots.acquire()
    with path.open("rb") as source:
        try:
            responses.send_file(Response(), source, str(path), "text/javascript")
            raise AssertionError("stream admission must be bounded")
        except OSError as error:
            assert error.code == "HTTP_CAPACITY" and error.status == 503
    responses.maximum_file_bytes = 1024
    with path.open("rb") as source:
        small = Response()
        small.date_time_string = lambda value: "date"
        responses.send_file(small, source, str(path), "text/javascript")
        assert small.status == 200 and small.wfile.getvalue() == b"changed"
    responses.stream_slots.release(); responses.stream_slots.release()
print("Python mutable stream replacement/truncation, no-store metadata and separate capacity passed")

# Delay admission at the real workbench response boundary. Source data must not
# be serialized while waiting, including the uncompressed identity response.
original_responses, original_encode = workbench_transport.RESPONSES, workbench_transport.encode
try:
    for encoding in ("gzip", "identity"):
        entered, release = threading.Event(), threading.Event()
        class AdmissionGate:
            def __enter__(self):
                entered.set()
                assert release.wait(5), "test failed to release JSON admission"
            def __exit__(self, *args):
                pass
        responses = HttpResponses()
        responses.slots = AdmissionGate()
        workbench_transport.RESPONSES = responses
        encoded, failures, records = [], [], []
        def encode(data):
            encoded.append(data)
            return original_encode(data)
        workbench_transport.encode = encode
        body = b'{"version":1,"op":"list","id":"json-admission","page":"test-page"}'
        headers = Message()
        headers["Content-Length"], headers["Accept-Encoding"] = str(len(body)), encoding
        def handler():
            output = Response()
            output.command, output.headers, output.rfile = "POST", headers, io.BytesIO(body)
            output.server = SimpleNamespace(dispatch=lambda *_: {"text":"x" * 4096},
                log=SimpleNamespace(write=lambda *args, **details: records.append((args, details))))
            return output
        output = handler()
        def respond():
            try:
                workbench_transport.handle_post(output, True)
            except BaseException as error:
                failures.append(error)
        thread = threading.Thread(target=respond)
        thread.start()
        try:
            assert entered.wait(5), "request never entered preparation"
            assert not encoded, "waiting JSON must not allocate serialized bytes"
        finally:
            release.set()
            thread.join(5)
        assert not thread.is_alive() and not failures and not records
        assert len(encoded) == 1 and output.status == 200 and output.fields["cache-control"] == "no-store"

    # JSON encoding is owned by the same boundary as compression. It must return
    # one private 500 response, preserve the exception/context, then recover.
    workbench_transport.RESPONSES = HttpResponses()
    original = ValueError("injected JSON serialization failure")
    def fail_encode(data):
        raise original
    workbench_transport.encode = fail_encode
    failed = handler()
    workbench_transport.handle_post(failed, True)
    assert failed.status == 500 and failed.fields["cache-control"] == "no-store"
    assert len(records) == 1 and records[0][0][1] == "http.response_failed"
    details = records[0][1]
    assert details["error"] is original and original.__traceback__ is not None
    assert details["operation"] == "list" and details["requestId"] == "json-admission" and details["page"] == "test-page"
    workbench_transport.encode = original_encode
    recovered = handler()
    workbench_transport.handle_post(recovered, True)
    assert recovered.status == 200 and len(records) == 1
finally:
    workbench_transport.RESPONSES, workbench_transport.encode = original_responses, original_encode
print("Python JSON admission before serialization, original failure ownership and recovery passed")
