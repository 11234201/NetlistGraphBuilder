"""Optional focused tests: python3 -B examples/yosys_adapter/test_snapshot_extension.py."""
import copy
import http.client
import http.server
import json
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock, patch

from snapshot_extension import catalogue, prepare_mapping, revision_mapping
from yosys_dto import MappingBudgetError, module_dto, resolve_occurrence
from yosys_provider import Handler, MAX_CONCURRENT_READS, Provider, ProviderError


class Fault(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def make_scope(revision, module="top", root="top", path=None):
    return dict(designId="chip", sourceRevision=revision, moduleName=module, rootModuleName=root, occurrencePath=path or [])


def cell(bit):
    return dict(type="BUF", parameters={}, port_directions={"Y": "output"}, connections={"Y": [bit]})


def snapshot(revision, names, bit=2):
    module = dict(cells={name: cell(bit) for name in names}, ports={"y": dict(bits=[bit], direction="output")}, netnames={})
    return dict(designId="chip", revision=revision, raw=dict(modules={"top": module}),
                updatedAt="2026-12-11T00:00:0%dZ" % revision, rawProcessCount=3 - revision, **{"pass": "read" if revision == 1 else "opt"})


class SnapshotReadTests(unittest.TestCase):
    def setUp(self):
        with patch("yosys_provider.YosysSession") as session:
            session.return_value.snapshot.side_effect = [(snapshot(i, [name])["raw"], {})
                                                        for i, name in enumerate(("old", "new", "latest"), 1)]
            self.provider = Provider("yosys", "fixture.v", "top")
        self.addCleanup(self.provider.close)
        self.provider.run_pass("opt")

    def graph(self, revision):
        return self.provider.rpc("design.getModuleGraph", dict(designId=self.provider.design_id,
                                 revision=revision, moduleName="top", rootModuleName="top", occurrencePath=[]))

    def test_compare_reads_overlap_and_finish_while_a_later_writer_holds_the_lock(self):
        self.check_read_overlap(module_dto)

    def test_selection_allows_snapshot_reads_but_a_synthesis_pass_still_reports_busy(self):
        entered, resume = threading.Event(), threading.Event()

        def pause(*args, **kwargs):
            entered.set()
            self.assertTrue(resume.wait(10))
            return {"selected": "top/new"}

        params = dict(designId=self.provider.design_id, revision=2, moduleName="top", occurrencePath=[],
                      queryKind="cone", requestId="focus", maxNodes=10, faninDepth=1, fanoutDepth=1,
                      roots=[dict(kind="cell", canonicalId="new", moduleName="top", occurrencePath=[])])
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.provider.session.select.side_effect = pause
            selection = pool.submit(self.provider.select, "top", "new")
            try:
                self.assertTrue(entered.wait(5))
                trace = pool.submit(self.provider.rpc, "design.traceSubgraph", params).result(timeout=5)
                self.assertEqual(trace["sourceRevision"], 2)
                self.assertEqual(self.graph(2)["cells"][0]["canonicalId"], "new")
            finally:
                resume.set()
            self.assertEqual(selection.result(timeout=5)["selected"], "top/new")
            entered.clear()
            resume.clear()
            self.provider.session.run.side_effect = pause
            write = pool.submit(self.provider.run_pass, "opt")
            try:
                self.assertTrue(entered.wait(5))
                with self.assertRaises(ProviderError) as busy:
                    self.provider.rpc("design.traceSubgraph", params)
                self.assertEqual(busy.exception.code, "PROVIDER_BUSY")
            finally:
                resume.set()
            self.assertEqual(write.result(timeout=5)["sourceRevision"], 3)
            self.assertEqual(self.graph(2)["sourceRevision"], 2)

    def test_occurrence_validation_does_not_block_another_read_or_publication(self):
        self.check_read_overlap(resolve_occurrence)

    def check_read_overlap(self, operation):
        entered, resume = threading.Event(), threading.Event()

        def pause(value, *args):
            if value["revision"] == 1:
                entered.set()
                self.assertTrue(resume.wait(15))
            return operation(value, *args)

        with patch("yosys_provider." + operation.__name__, pause), ThreadPoolExecutor(max_workers=2) as pool:
            left = pool.submit(self.graph, 1)
            try:
                self.assertTrue(entered.wait(5))
                right = pool.submit(self.graph, 2).result(timeout=5)
                self.assertEqual((right["sourceRevision"], right["cells"][0]["canonicalId"]), (2, "new"))
                # Eviction must not invalidate the admitted request. A new read
                # during a write must still fail immediately with PROVIDER_BUSY.
                with patch("yosys_provider.MAX_SNAPSHOTS", 2):
                    pool.submit(self.provider.run_pass, "opt").result(timeout=5)
                self.assertNotIn(1, self.provider.snapshots)
                with self.provider.lock:
                    with self.assertRaises(ProviderError) as busy:
                        pool.submit(self.graph, 3).result(timeout=5)
                    self.assertEqual(busy.exception.code, "PROVIDER_BUSY")
                    resume.set()
                    result = left.result(timeout=5)
                    self.assertEqual((result["sourceRevision"], result["cells"][0]["canonicalId"]), (1, "old"))
            finally:
                resume.set()
        with self.assertRaises(ProviderError) as stale:
            self.graph(1)
        self.assertEqual(stale.exception.code, "STALE_REVISION")

    def test_close_cancels_trace_paused_before_registration(self):
        entered, resume = threading.Event(), threading.Event()
        trace = self.provider.trace

        def pause(*args):
            entered.set()
            self.assertTrue(resume.wait(10))
            return trace(*args)

        params = dict(designId=self.provider.design_id, revision=2, moduleName="top", occurrencePath=[],
                      queryKind="cone", requestId="late", maxNodes=10, faninDepth=1, fanoutDepth=1,
                      roots=[dict(kind="cell", canonicalId="new", moduleName="top", occurrencePath=[])])
        with patch.object(self.provider, "trace", pause), ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(self.provider.rpc, "design.traceSubgraph", params)
            try:
                self.assertTrue(entered.wait(5))
                self.assertEqual(self.provider.requests, {})
                pool.submit(self.provider.close).result(timeout=5)
            finally:
                resume.set()
            with self.assertRaises(ProviderError) as caught:
                pending.result(timeout=5)
            self.assertEqual(caught.exception.code, "CANCELLED")
            self.assertEqual(self.provider.requests, {})

    def test_compatibility_responses_do_not_hold_the_live_lock(self):
        for path in ("/snapshots", "/mapping?from=1&to=2"):
            with self.subTest(path=path), ThreadPoolExecutor(max_workers=1) as pool:
                handler = Mock(path=path)
                handler.server.provider = self.provider
                handler.authorized.return_value = True
                # Issue another read while the GET response is still in flight.
                handler.respond.side_effect = lambda *_: pool.submit(self.graph, 2).result(timeout=5)
                Handler.do_GET(handler)
                handler.respond.assert_called_once()
                self.assertEqual(handler.respond.call_args.args[0], 200)

    def test_projection_and_mapping_failures_preserve_errors_and_release_resources(self):
        failure = RuntimeError("projection failed")
        with patch("yosys_provider.module_dto", side_effect=failure), self.assertRaises(RuntimeError) as caught:
            self.graph(2)
        self.assertIs(caught.exception, failure)
        scopes = {key: dict(make_scope(i), designId=self.provider.design_id) for i, key in enumerate(("from", "to"), 1)}
        with patch("yosys_provider.revision_mapping", side_effect=failure), self.assertRaises(RuntimeError) as caught:
            self.provider.rpc("design.getRevisionMapping", scopes, "mapping")
        self.assertIs(caught.exception, failure)
        self.assertEqual(self.provider.requests, {})

        def cancel_at_return(*args):
            result = revision_mapping(*args)
            self.assertTrue(self.provider.rpc("design.cancelRequest", {"requestId": "mapping"})["cancelled"])
            return result

        with patch("yosys_provider.revision_mapping", cancel_at_return), self.assertRaises(ProviderError) as caught:
            self.provider.rpc("design.getRevisionMapping", scopes, "mapping")
        self.assertEqual(caught.exception.code, "CANCELLED")
        self.assertEqual(self.provider.requests, {})
        self.assertFalse(self.provider.rpc("design.cancelRequest", {"requestId": "mapping"})["cancelled"])
        self.assertEqual(self.graph(2)["sourceRevision"], 2)

    def test_http_graph_capacity_covers_response_and_recovers_after_failure(self):
        writing, resume, finished = threading.Event(), threading.Event(), threading.Event()

        class PausedWriter(Handler):
            def respond(self, status, value):
                self.holding = value.get("id") == "hold"
                if value.get("id") == "disconnect" and "result" in value:
                    self.close_connection = True
                    raise BrokenPipeError()
                if self.holding:
                    writing.set()
                    resume.wait(10)
                super().respond(status, value)

            def do_POST(self):
                super().do_POST()
                if self.holding:
                    finished.set()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), PausedWriter)
        server.provider, server.token = self.provider, "test"
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def post(method, ticket, revision=2):
            params = dict(designId=self.provider.design_id, revision=revision, moduleName="top")
            request = urllib.request.Request("http://127.0.0.1:%d/rpc" % server.server_port,
                data=json.dumps(dict(jsonrpc="2.0", id=ticket, method=method, params=params)).encode(),
                headers={"Authorization": "Bearer test", "Content-Type": "application/json"})
            with urllib.request.urlopen(request, timeout=5) as response:
                return json.load(response)

        mapping_request = urllib.request.Request("http://127.0.0.1:%d/mapping?from=1&to=2" % server.server_port,
                                                  headers={"Authorization": "Bearer test"})
        # Reserve all but one permit to hit the real capacity without spawning
        # eight threads just to wait on the same response barrier.
        self.assertEqual(MAX_CONCURRENT_READS, 8)
        for _ in range(MAX_CONCURRENT_READS - 1):
            self.assertTrue(self.provider.graph_reads.acquire(blocking=False))
            self.addCleanup(self.provider.graph_reads.release)
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(post, "design.getModuleGraph", "hold")
            try:
                self.assertTrue(writing.wait(5))
                for method in ("design.getHierarchy", "design.getModuleGraph"):
                    self.assertEqual(post(method, "busy")["error"]["data"], dict(code="PROVIDER_BUSY", retryAfterMs=100))
                with self.assertRaises(urllib.error.HTTPError) as busy:
                    urllib.request.urlopen(mapping_request, timeout=5)
                with busy.exception as response:
                    self.assertEqual(response.code, 503)
                    self.assertEqual(json.load(response)["code"], "PROVIDER_BUSY")
                self.assertEqual(post("design.getInfo", "info")["result"]["sourceRevision"], 2)
            finally:
                resume.set()
            self.assertEqual(first.result()["result"]["sourceRevision"], 2)
            self.assertTrue(finished.wait(5))
        self.assertEqual(post("design.getHierarchy", "stale", 0)["error"]["data"]["code"], "STALE_REVISION")
        with self.assertRaises(http.client.RemoteDisconnected):
            post("design.getModuleGraph", "disconnect")
        with urllib.request.urlopen(mapping_request, timeout=5) as response:
            self.assertIn("records", json.load(response))
        # A client can receive the final bytes before the server's finally runs.
        self.assertTrue(self.provider.graph_reads.acquire(timeout=5))
        self.provider.graph_reads.release()
        self.assertEqual(post("design.getHierarchy", "retry")["result"]["sourceRevision"], 2)


class SnapshotExtensionTests(unittest.TestCase):
    def test_historical_metadata_and_paging(self):
        values = {1: snapshot(1, ["old"]), 2: snapshot(2, ["new"])}
        values[2]["raw"]["modules"]["another"] = {}
        first = catalogue(dict(designId="chip", limit=1, cursor=None), "chip", "top", 2, values, Fault)
        second = catalogue(dict(designId="chip", limit=1, cursor=first["nextCursor"]), "chip", "top", 2, values, Fault)
        self.assertEqual(first["snapshots"][0]["info"]["sourceRevision"], 1)
        self.assertEqual(first["snapshots"][0]["info"]["moduleCount"], 1)
        self.assertEqual(second["snapshots"][0]["info"]["moduleCount"], 2)
        self.assertNotEqual(first["snapshots"][0]["info"]["updatedAt"], second["snapshots"][0]["info"]["updatedAt"])
        self.assertEqual(first["snapshots"][0]["rawProcessCount"], 2)
        self.assertEqual(first["snapshots"][0]["sourcePass"], "read")
        self.assertFalse(second["truncated"])

    def test_cursor_validation_is_bounded_and_does_not_echo_input(self):
        values = {1: snapshot(1, []), 2: snapshot(2, [])}
        for cursor in ("PRIVATE_NETLIST_SENTINEL", "2.999999", "2.-1", "2.１", "2." + "1" * 1000):
            with self.assertRaises(ValueError) as caught:
                catalogue(dict(designId="chip", limit=1, cursor=cursor), "chip", "top", 2, values, Fault)
            self.assertNotIn(cursor, str(caught.exception))
        with self.assertRaises(Fault) as caught:
            catalogue(dict(designId="chip", limit=1, cursor="1.1"), "chip", "top", 2, values, Fault)
        self.assertEqual(caught.exception.code, "STALE_REVISION")

    def test_overlapping_evidence_coalesces_to_one_many_to_many_group(self):
        values = [snapshot(1, ["old0", "old1"], 2), snapshot(2, ["new0", "new1"], 77)]
        before = copy.deepcopy(values)
        result = revision_mapping([make_scope(1), make_scope(2)], values, threading.Event(), Fault)
        self.assertEqual(len(result["mapping"]["groups"]), 1)
        group = result["mapping"]["groups"][0]
        self.assertEqual([ref["canonicalId"] for ref in group["from"]], ["old0", "old1"])
        self.assertEqual([ref["canonicalId"] for ref in group["to"]], ["new0", "new1"])
        self.assertTrue(all(ref["moduleName"] == "top" and ref["occurrencePath"] == [] for ref in group["from"] + group["to"]))
        self.assertEqual(values, before)

    def test_mapping_is_deterministic_for_permuted_cell_order(self):
        values = [snapshot(1, ["old0", "old1"]), snapshot(2, ["new0", "new1"])]
        first = revision_mapping([make_scope(1), make_scope(2)], values, threading.Event(), Fault)
        for value in values:
            module = value["raw"]["modules"]["top"]
            module["cells"] = dict(reversed(list(module["cells"].items())))
        self.assertEqual(first, revision_mapping([make_scope(1), make_scope(2)], values, threading.Event(), Fault))

    def test_real_scope_validation_precedes_mapping(self):
        values = {1: snapshot(1, []), 2: snapshot(2, [])}
        def get(revision):
            if revision not in values:
                raise Fault("STALE_REVISION", "Snapshot is unavailable")
            return values[revision]
        scopes, retained = prepare_mapping({"from": make_scope(1), "to": make_scope(2)}, "chip", get, Fault)
        self.assertEqual(scopes[0]["sourceRevision"], 1); self.assertIs(retained[0], values[1])
        for invalid in (make_scope(1, root="other"), make_scope(1, path=["missing"]), make_scope(1, module="other")):
            with self.assertRaises(Fault):
                prepare_mapping({"from": invalid, "to": make_scope(2)}, "chip", get, Fault)

    def test_mapping_checks_cancel_during_structural_work(self):
        class CancelDuringWork:
            reads = 0
            def is_set(self):
                self.reads += 1
                return self.reads > 10
        cancelled = CancelDuringWork()
        with self.assertRaises(Fault) as caught:
            revision_mapping([make_scope(1), make_scope(2)], [snapshot(1, ["a", "b"]), snapshot(2, ["c", "d"])], cancelled, Fault)
        self.assertEqual(caught.exception.code, "CANCELLED")

    def test_fanout_evidence_cannot_expand_quadratically_without_a_budget(self):
        values = [snapshot(1, ["old%d" % n for n in range(1100)]), snapshot(2, ["new%d" % n for n in range(1100)])]
        with self.assertRaises(MappingBudgetError):
            revision_mapping([make_scope(1), make_scope(2)], values, threading.Event(), Fault)


if __name__ == "__main__":
    unittest.main()
