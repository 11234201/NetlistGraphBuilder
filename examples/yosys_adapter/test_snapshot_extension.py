"""Optional focused tests: python3 -B examples/yosys_adapter/test_snapshot_extension.py."""
import copy
import threading
import unittest

from snapshot_extension import catalogue, prepare_mapping, revision_mapping
from yosys_dto import MappingBudgetError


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
