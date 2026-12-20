"""Focused DTO projection regressions; no Yosys dependency for ProjectionTests."""
import copy
import contextlib
import http.server
import io
import json
import os
from pathlib import Path
import shutil
import threading
import tempfile
import unittest
from unittest.mock import patch
import urllib.request

from yosys_dto import identity, module_dto, object_ref
from yosys_trace_projection import project_trace_module
import yosys_provider
from yosys_provider import Provider, ProviderError, Handler


def reference(name, left=None, right=None):
    span = None if left is None else dict(signalId=name, left=left, right=left if right is None else right)
    return dict(identity(name), kind="reference", signalSpan=span)


def alias(name, lhs, rhs):
    return dict(identity(name), lhs=lhs, rhs=rhs)


def fixture():
    names = ["a", "z", "tap", "middle", "missing", "irrelevant", "ghost", "literal", "cycle_a", "cycle_b"]
    return dict(identity("top"), designId="test", sourceRevision=3, occurrencePath=[], rootModuleName="top",
                parameterBinding=[], diagnostics=[], ports=[dict(identity(name), direction=direction, range=None, signalSpan=None)
                    for name, direction in [("a", "input"), ("z", "output")]],
                nets=[dict(identity(name), range=None, signalSpan=None, sourceRef=object_ref(name, "net", "top", [])) for name in names],
                cells=[dict(identity(name), sourceRef=object_ref(name, "cell", "top", [])) for name in ["chosen", "outside"]],
                connections=[dict(cellId=name, pinId=pin, signal=reference(net)) for name, pin, net in [
                    ("chosen", "A", "tap"), ("chosen", "Y", "z"), ("outside", "A", "irrelevant")]],
                assigns=[alias("tap_driver", reference("tap"), reference("middle")),
                         alias("middle_driver", reference("middle"), reference("missing")),
                         alias("unused_driver", reference("irrelevant"), reference("ghost")),
                         alias("constant_driver", reference("literal"), dict(kind="constant", bits="1")),
                         alias("cycle_1", reference("cycle_a"), reference("cycle_b")),
                         alias("cycle_2", reference("cycle_b"), reference("cycle_a"))])


class ProjectionTests(unittest.TestCase):
    def test_selected_connections_keep_only_alias_dependencies_and_all_interface_declarations(self):
        value = fixture()
        result = project_trace_module(value, {"chosen"})
        self.assertEqual([cell["canonicalId"] for cell in result["cells"]], ["chosen"])
        self.assertEqual([item["canonicalId"] for item in result["assigns"]], ["middle_driver", "tap_driver"])
        self.assertEqual({net["canonicalId"] for net in result["nets"]}, {"a", "z", "tap", "middle", "missing"})
        self.assertEqual(result["ports"], value["ports"])
        self.assertEqual(result["cells"][0]["sourceRef"], value["cells"][0]["sourceRef"])
        self.assertEqual(result["nets"][-1]["sourceRef"], value["nets"][1]["sourceRef"])

    def test_real_multiple_drivers_constants_repeated_lanes_and_alias_cycles_are_not_hidden(self):
        value = fixture()
        value["assigns"].append(alias("second_driver", reference("tap"), dict(kind="concat", items=[
            reference("literal"), reference("literal"), dict(kind="constant", bits="0x")])) )
        roots = [object_ref("cycle_a", "net", "top", [])]
        result = project_trace_module(value, {"chosen"}, roots)
        self.assertEqual({item["canonicalId"] for item in result["assigns"]},
                         {"tap_driver", "middle_driver", "second_driver", "constant_driver", "cycle_1", "cycle_2"})
        self.assertIn("missing", {net["canonicalId"] for net in result["nets"]})
        self.assertEqual(next(item for item in result["assigns"] if item["canonicalId"] == "second_driver")["rhs"], value["assigns"][-1]["rhs"])

    def test_primary_input_alias_drivers_and_multiple_selected_cell_drivers_remain_attached(self):
        value = fixture()
        value["ports"].append(dict(identity("b"), direction="input", range=None, signalSpan=None))
        value["nets"].append(dict(identity("b"), range=None, signalSpan=None))
        value["assigns"].extend([alias("input_alias", reference("b"), reference("a")),
                                 alias("drive_middle", reference("middle"), reference("a"))])
        value["connections"].append(dict(cellId="outside", pinId="Y", signal=reference("z")))
        result = project_trace_module(value, {"chosen", "outside"})
        self.assertIn("input_alias", {item["canonicalId"] for item in result["assigns"]})
        self.assertEqual(len([item for item in result["connections"] if item["pinId"] == "Y" and item["signal"]["canonicalId"] == "z"]), 2)

    def test_explicit_alias_scalar_and_slice_roots_preserve_canonical_identity_and_signal_facts(self):
        value = fixture()
        escaped = "dbg_sig[3:0]"
        value["nets"].append(dict(identity(escaped), range=None, signalSpan=None))
        value["assigns"].append(alias("escaped_driver", reference(escaped), reference("literal")))
        value["nets"].append(dict(identity("vector"), range=dict(msb=7, lsb=4), signalSpan=dict(signalId="vector", left=7, right=4)))
        value["assigns"].append(alias("vector_driver", reference("vector", 7, 4), dict(kind="constant", bits="1010")))
        roots = [object_ref(escaped, "net", "top", []), dict(object_ref("vector", "net", "top", []), signalSpan=dict(signalId="vector", left=6, right=5))]
        result = project_trace_module(value, set(), roots)
        self.assertEqual({item["canonicalId"] for item in result["assigns"]}, {"escaped_driver", "constant_driver", "vector_driver"})
        self.assertEqual(next(net for net in result["nets"] if net["canonicalId"] == "vector")["range"], dict(msb=7, lsb=4))
        self.assertTrue(next(net for net in result["nets"] if net["canonicalId"] == escaped)["escaped"])

    def test_source_is_immutable_and_projection_is_independent_of_source_array_order(self):
        value = fixture()
        original = copy.deepcopy(value)
        result = project_trace_module(value, {"chosen"})
        permuted = copy.deepcopy(value)
        for field in ["cells", "connections", "ports", "nets", "assigns"]:
            permuted[field].reverse()
        self.assertEqual(project_trace_module(permuted, {"chosen"}), result)
        self.assertEqual(value, original)
        result["ports"][0]["canonicalId"] = "changed"
        result["cells"][0]["sourceRef"]["canonicalId"] = "changed"
        result["assigns"][0]["rhs"]["canonicalId"] = "changed"
        self.assertEqual(value, original)

    def test_sparse_overlapping_lane_bindings_are_order_independent_and_bounded(self):
        value = fixture()
        limit = 10000000
        value["nets"].append(dict(identity("bus"), range=dict(msb=limit, lsb=-limit)))
        value["assigns"] = [alias(name, reference("bus", left, right), reference("a"))
                            for name, left, right in [("low", -limit, -limit), ("negative", -2, -3),
                                                      ("middle", 1, -1), ("high", limit, limit)]]
        roots = [dict(object_ref("bus", "net", "top", []), signalSpan=dict(signalId="bus", left=left, right=right))
                 for left, right in [(-2, -1), (limit, limit)]]
        visits = 0
        def checkpoint():
            nonlocal visits
            visits += 1
            self.assertLess(visits, 100)
        result = project_trace_module(value, set(), roots, checkpoint)
        self.assertEqual([a["canonicalId"] for a in result["assigns"]], ["high", "middle", "negative"])
        value["assigns"].reverse()
        self.assertEqual(project_trace_module(value, set(), roots[::-1], checkpoint), result)

    def test_checkpoint_failure_keeps_original_exception_and_source(self):
        value = fixture()
        original = copy.deepcopy(value)
        cause = ValueError("original cause")
        failure = ProviderError("BUDGET_EXCEEDED", "projection budget exhausted")
        failure.__cause__ = cause
        def checkpoint():
            raise failure
        with self.assertRaises(ProviderError) as caught:
            project_trace_module(value, {"chosen"}, checkpoint=checkpoint)
        self.assertIs(caught.exception, failure)
        self.assertIs(caught.exception.__cause__, cause)
        self.assertEqual(value, original)


class OwnerPassBudgetTests(unittest.TestCase):
    def test_only_integer_hold_within_two_seconds_is_allowed(self):
        provider = Provider.__new__(Provider)
        provider.owner_lock = threading.Lock()
        provider.lock, provider.top = threading.Lock(), "top"
        with patch.object(yosys_provider.time, "sleep") as sleep, patch.object(provider, "session", create=True) as session:
            for value in (-1, 2001, True, 2.0):
                with self.assertRaisesRegex(ValueError, "hold budget"):
                    provider.run_pass("opt", value)
            session.run.assert_not_called()
            sleep.assert_not_called()
            session.run.side_effect = RuntimeError("sentinel")
            with self.assertRaisesRegex(RuntimeError, "sentinel"):
                provider.run_pass("opt", 2000)
            sleep.assert_called_once_with(2)
            session.run.assert_called_once_with("select -clear; opt")
            self.assertFalse(provider.lock.locked())
            self.assertFalse(provider.owner_lock.locked())


BINARY = os.environ.get("NGB_YOSYS_BINARY", "yosys")


@unittest.skipUnless(shutil.which(BINARY), "Yosys is unavailable")
class RealTraceTests(unittest.TestCase):
    def test_sliced_roots_and_direct_path_alternatives_exclude_unrelated_bindings(self):
        with tempfile.TemporaryDirectory(prefix="ngb-trace-interval-") as directory:
            path = Path(directory) / "slices.v"
            path.write_text("module slices(input [4:5] a,input b,output y,z,x,q);"
                            "assign y=a[4];assign z=a[5];assign x=b;assign q=~a[4];endmodule", encoding="utf8")
            provider = Provider(BINARY, str(path), "slices")
            try:
                snapshot = provider.get_snapshot(provider.revision)
                original = copy.deepcopy(snapshot)
                base = dict(designId=provider.design_id, revision=provider.revision, moduleName="slices",
                            rootModuleName="slices", occurrencePath=[], crossHierarchy=False,
                            maxNodes=100, requestId="slices")
                def port(name):
                    return object_ref(name, "port", "slices", [])
                lane = dict(port("a"), signalSpan=dict(signalId="a", left=4, right=4))
                for query in [dict(queryKind="cone", roots=[lane], faninDepth=0, fanoutDepth=0),
                              dict(queryKind="path", starts=[lane], ends=[port("y")]),
                              dict(queryKind="path", starts=[port("a")], ends=[port("y")]),
                              dict(queryKind="path", starts=[lane], ends=[port("x"), port("y")]),
                              dict(queryKind="path", starts=[lane], ends=[port("x"), port("q")]),
                              dict(queryKind="path", starts=[port("b"), lane], ends=[port("q")]),
                              dict(queryKind="path", starts=[port("b"), lane], ends=[port("y")])]:
                    with self.subTest(query=query):
                        roi = provider.trace(snapshot, dict(base, **query))["module"]
                        self.assertEqual({a["lhs"]["canonicalId"] for a in roi["assigns"]}, {"y"})
                        self.assertEqual(len(roi["ports"]), 6)
                        if port("q") in query.get("ends", []):
                            self.assertEqual(len(roi["cells"]), 1)
                both = provider.trace(snapshot, dict(base, queryKind="path", starts=[port("a"), port("b")],
                                                     ends=[port("x"), port("y")]))["module"]
                self.assertEqual({a["lhs"]["canonicalId"] for a in both["assigns"]}, {"x", "y"})
                self.assertEqual(snapshot, original)
            finally:
                provider.close()

    def test_cancellation_during_final_projection_does_not_publish_a_success(self):
        provider = Provider(BINARY, str(Path(__file__).with_name("edge_cases.v")), "adapter_top")
        try:
            snapshot = provider.get_snapshot(provider.revision)
            params = dict(moduleName="adapter_top", occurrencePath=[], queryKind="cone", maxNodes=100,
                          requestId="late-cancel", roots=[object_ref("u_left", "cell", "adapter_top", [])],
                          faninDepth=0, fanoutDepth=0)
            def cancel_projection(*args):
                result = project_trace_module(*args)
                self.assertEqual(provider.rpc("design.cancelRequest", dict(requestId="late-cancel")), dict(cancelled=True))
                return result
            with patch.object(yosys_provider, "project_trace_module", cancel_projection), self.assertRaises(ProviderError) as caught:
                provider.trace(snapshot, params)
            self.assertEqual(caught.exception.code, "CANCELLED")
            self.assertEqual(provider.requests, {})
            self.assertEqual(provider.rpc("design.cancelRequest", dict(requestId="late-cancel")), dict(cancelled=False))
        finally:
            provider.close()

    def test_sliced_roots_visit_requested_lanes_and_charge_the_connectivity_budget(self):
        class IndexedBits(list):
            def __iter__(self):
                raise AssertionError("A single lane request must not scan the whole port")

        with tempfile.TemporaryDirectory(prefix="ngb-trace-wide-") as directory:
            path = Path(directory) / "wide.v"
            path.write_text("module wide(input [8191:0] a);endmodule", encoding="utf8")
            provider = Provider(BINARY, str(path), "wide")
            try:
                snapshot = provider.get_snapshot(provider.revision)
                port = snapshot["raw"]["modules"]["wide"]["ports"]["a"]
                ref = object_ref("a", "port", "wide", [])
                lane = dict(ref, signalSpan=dict(signalId="a", left=2, right=2))
                params = dict(moduleName="wide", occurrencePath=[], queryKind="cone", maxNodes=100,
                              requestId="wide", faninDepth=0, fanoutDepth=0)
                with patch.object(yosys_provider, "MAX_TRACE_VISITS", 64):
                    with patch.dict(port, bits=IndexedBits(port["bits"])):
                        self.assertFalse(provider.trace(snapshot, dict(params, roots=[lane]))["truncated"])
                    with self.assertRaises(ProviderError) as caught:
                        provider.trace(snapshot, dict(params, roots=[ref]))
                    self.assertEqual(caught.exception.code, "BUDGET_EXCEEDED")
                    self.assertEqual(provider.requests, {})
            finally:
                provider.close()

    def test_cone_directions_start_at_roots_and_reserve_the_interface_budget(self):
        with tempfile.TemporaryDirectory(prefix="ngb-trace-cone-") as directory:
            path = Path(directory) / "fork.v"
            path.write_text("module g(input A,output Y);assign Y=~A;endmodule "
                            "module fork_top(input a,output y,z);wire x;"
                            "g a_up(a,x);g b_sibling(x,y);g z_root(x,z);endmodule", encoding="utf8")
            provider = Provider(BINARY, str(path), "fork_top")
            try:
                snapshot = provider.get_snapshot(provider.revision)
                base = dict(designId=provider.design_id, revision=provider.revision, moduleName="fork_top",
                            rootModuleName="fork_top", occurrencePath=[], crossHierarchy=False, queryKind="cone",
                            roots=[object_ref("z_root", "cell", "fork_top", [])], faninDepth=1,
                            fanoutDepth=1, requestId="cone")
                for budget, expected, truncated in [(100, {"z_root", "a_up"}, False),
                                                    (5, {"z_root", "a_up"}, False), (4, {"z_root"}, True)]:
                    with self.subTest(budget=budget):
                        result = provider.trace(snapshot, dict(base, maxNodes=budget))
                        self.assertEqual({c["canonicalId"] for c in result["module"]["cells"]}, expected)
                        self.assertEqual(result["truncated"], truncated)
                        self.assertLessEqual(len(result["module"]["cells"]) + len(result["module"]["ports"]), budget)
            finally:
                provider.close()

    def test_zero_cell_wire_alias_paths_keep_exact_bits_and_port_direction(self):
        with tempfile.TemporaryDirectory(prefix="ngb-trace-zero-") as temporary:
            path = Path(temporary) / "zero.v"
            path.write_text("module zero(input [3:0] a,b,output [3:0] y,z,output c0,c1);wire [3:0] alias_a;"
                            "assign alias_a=a;assign y=alias_a;assign z=b;assign c0=1'b0;assign c1=1'b0;endmodule", encoding="utf8")
            provider = Provider(BINARY, str(path), "zero")
            try:
                snapshot = provider.get_snapshot(provider.revision)
                original = json.dumps(snapshot, sort_keys=True)
                def endpoint(name, kind="port", bit=None):
                    ref = object_ref(name, kind, "zero", [])
                    if bit is not None:
                        ref["signalSpan"] = dict(signalId=name, left=bit, right=bit)
                    return ref
                for cross in [False, True]:
                    def trace(start, end):
                        return provider.trace(snapshot, dict(designId=provider.design_id, revision=provider.revision, moduleName="zero",
                            rootModuleName="zero", occurrencePath=[], queryKind="path", crossHierarchy=cross, maxNodes=100,
                            requestId="zero-wire", starts=[start], ends=[end]))["module"]
                    forward = trace(endpoint("a"), endpoint("y"))
                    self.assertEqual(forward["cells"], [])
                    self.assertTrue(forward["assigns"], "A real zero-cell wire path keeps its alias evidence")
                    self.assertEqual({assign["lhs"]["canonicalId"] for assign in forward["assigns"]}, {"y"})
                    alias_path = trace(endpoint("alias_a", "net"), endpoint("y"))
                    self.assertEqual({assign["lhs"]["canonicalId"] for assign in alias_path["assigns"]}, {"alias_a", "y"})
                    self.assertTrue(trace(endpoint("a", bit=2), endpoint("y", bit=2))["assigns"])
                    for start, end in [(endpoint("y"), endpoint("a")), (endpoint("a"), endpoint("z")),
                                       (endpoint("a", bit=3), endpoint("y", bit=2)),
                                       (endpoint("c0", "net"), endpoint("c1", "net"))]:
                        result = trace(start, end)
                        self.assertEqual(result["cells"], [])
                        self.assertEqual(result["assigns"], [], "Disconnected or reversed endpoints cannot gain alias evidence")
                    self.assertEqual(json.dumps(snapshot, sort_keys=True), original)
            finally:
                provider.close()

    def test_large_selected_cells_do_not_carry_unrelated_aliases(self):
        provider = Provider(BINARY, str(Path(__file__).with_name("qa_scenario") / "soc_opt_demo_large.v"), "soc_opt_demo")
        try:
            for name in ["hierarchy", "proc", "opt", "techmap", "abc"]:
                provider.run_pass(name)
            snapshot = provider.get_snapshot(provider.revision)
            original = json.dumps(snapshot, sort_keys=True)
            module = snapshot["raw"]["modules"]["soc_opt_demo"]["cells"]["u_core"]["type"]
            full = module_dto(snapshot, module, ["u_core"])
            root = full["cells"][0]["canonicalId"]
            trace = provider.trace(snapshot, dict(designId=provider.design_id, revision=provider.revision, moduleName=module,
                occurrencePath=["u_core"], rootModuleName="soc_opt_demo", queryKind="cone", crossHierarchy=False,
                roots=[object_ref(root, "cell", module, ["u_core"])], faninDepth=3, fanoutDepth=3, maxNodes=512, requestId="large-roi"))
            roi = trace["module"]
            self.assertEqual(roi["ports"], full["ports"])
            self.assertTrue(0 < len(roi["cells"]) <= 512 - len(roi["ports"]))
            self.assertLess(len(roi["nets"]), len(full["nets"]) // 10)
            # The actual selected cells use canonical signals directly; old
            # techmap/ABC alias names are not dependencies of these connections.
            self.assertEqual(roi["assigns"], [])
            self.assertFalse(trace["truncated"])
            self.assertEqual(json.dumps(snapshot, sort_keys=True), original)
            print(json.dumps(dict(case="large-roi", cells=len(roi["cells"]), ports=len(roi["ports"]),
                                  nets=len(roi["nets"]), assigns=len(roi["assigns"]), fullNets=len(full["nets"]), fullAssigns=len(full["assigns"]))))
        finally:
            provider.close()

    def test_projection_budget_failure_has_one_original_scoped_http_diagnostic(self):
        provider = Provider(BINARY, str(Path(__file__).with_name("edge_cases.v")), "adapter_top")
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.provider, server.token = provider, "test-trace-token"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        original_limit = yosys_provider.MAX_TRACE_VISITS
        original_secret = yosys_provider._log_secret
        output = io.StringIO()
        try:
            thread.start()
            yosys_provider.MAX_TRACE_VISITS = 0
            yosys_provider._log_secret = server.token
            params = dict(designId=provider.design_id, revision=provider.revision, moduleName="adapter_top",
                          rootModuleName="adapter_top", occurrencePath=[], queryKind="cone", crossHierarchy=False,
                          maxNodes=100, requestId="projection-budget", roots=[object_ref("u_left", "cell", "adapter_top", [])], faninDepth=0, fanoutDepth=0)
            request = urllib.request.Request("http://127.0.0.1:%d/rpc" % server.server_port,
                data=json.dumps(dict(jsonrpc="2.0", id="http-trace-budget", method="design.traceSubgraph", params=params)).encode(),
                headers={"Authorization": "Bearer " + server.token, "Content-Type": "application/json"})
            with contextlib.redirect_stderr(output), urllib.request.urlopen(request) as response:
                result = json.load(response)
            self.assertEqual(result["error"]["data"]["code"], "BUDGET_EXCEEDED")
            records = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(len(records), 1)
            details = records[0]["details"]
            self.assertEqual(details["operation"], "provider.request")
            self.assertEqual(details["method"], "design.traceSubgraph")
            self.assertEqual(details["requestId"], "projection-budget")
            self.assertEqual(details["documentRevision"], provider.revision)
            self.assertEqual(details["moduleName"], "adapter_top")
            self.assertEqual(details["error"]["code"], "BUDGET_EXCEEDED")
            self.assertIn("projection_checkpoint", details["error"]["stack"])
            self.assertEqual(provider.requests, {})
            output.seek(0)
            output.truncate()
            params["requestId"] = server.token + "x" * 500
            request.data = json.dumps(dict(jsonrpc="2.0", id="http-trace-budget-2", method="design.traceSubgraph", params=params)).encode()
            with contextlib.redirect_stderr(output), urllib.request.urlopen(request) as response:
                self.assertEqual(json.load(response)["error"]["data"]["code"], "BUDGET_EXCEEDED")
            self.assertNotIn(server.token, output.getvalue())
            repeated = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(len(repeated), 1)
            self.assertTrue(repeated[0]["details"]["requestId"].startswith("[redacted]"))
            self.assertEqual(len(repeated[0]["details"]["requestId"]), 128)
        finally:
            yosys_provider.MAX_TRACE_VISITS = original_limit
            yosys_provider._log_secret = original_secret
            server.shutdown()
            server.server_close()
            thread.join(2)
            provider.close()

    def test_local_and_cross_scope_forward_path_and_reverse_no_path(self):
        provider = Provider(BINARY, str(Path(__file__).with_name("edge_cases.v")), "adapter_top")
        try:
            snapshot = provider.get_snapshot(provider.revision)
            for cross in [False, True]:
                base = dict(designId=provider.design_id, revision=provider.revision, moduleName="adapter_top",
                            rootModuleName="adapter_top", occurrencePath=[], queryKind="path", crossHierarchy=cross, maxNodes=100)
                ref = lambda name, kind: object_ref(name, kind, "adapter_top", [])
                reverse = provider.trace(snapshot, dict(base, requestId="reverse-" + str(cross), starts=[ref("lo", "net")], ends=[ref("a", "port")]))
                self.assertEqual(reverse["module"]["cells"], [])
                self.assertEqual(reverse["module"]["assigns"], [], "No-path cannot acquire arbitrary alias evidence")
                forward = provider.trace(snapshot, dict(base, requestId="forward-" + str(cross), starts=[ref("a", "port")], ends=[ref("lo", "net")]))
                self.assertIn("u_left", {cell["canonicalId"] for cell in forward["module"]["cells"]})
                if cross:
                    self.assertTrue(forward["boundaries"])
        finally:
            provider.close()


if __name__ == "__main__":
    unittest.main()
