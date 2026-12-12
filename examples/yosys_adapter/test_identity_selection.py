"""Optional real-Yosys identity/transaction tests (NGB_YOSYS_BINARY selects the binary)."""
import os
import contextlib
import io
import json
from pathlib import Path
import shutil
import threading
import time
import unittest
import subprocess

from yosys_provider import Provider, ProviderError, diagnostic


BINARY = os.environ.get("NGB_YOSYS_BINARY", "yosys")


@unittest.skipUnless(shutil.which("tclsh"), "Tcl is unavailable")
class BridgeTests(unittest.TestCase):
    def run_bridge(self, suffix):
        bridge = Path(__file__).with_name("selection_bridge.tcl").resolve()
        source = "source {%s}\ndict set ::yosys_ngb::channels x stdout\n" % bridge
        source += "set ref [dict create documentId doc unitId $::env(QA_MODULE) localId $::env(QA_LOCAL) kind cell occurrencePath [list {u/escaped[0]}]]\n"
        source += "set reference [dict create canonicalId $::env(QA_LOCAL) displayName $::env(QA_LOCAL) escaped 1 kind cell moduleName $::env(QA_MODULE) occurrencePath [list {u/escaped[0]}] signalSpan {}]\n"
        source += "set scope [dict create documentId doc designId chip sourceRevision 3 rootModuleName top moduleName $::env(QA_MODULE) occurrencePath [list {u/escaped[0]}] reference $reference]\n"
        source += "set event [dict create documentRevision 3 side A pageId p2 objectRef $ref sourceScope $scope]\n"
        return subprocess.run(["tclsh"], input=source + suffix, text=True, capture_output=True, check=True,
                              env={**os.environ, "QA_MODULE": "$paramod\\child\\WIDTH=4", "QA_LOCAL": "escape'\"[3:0]\\;"})

    def test_hex_identity_and_committed_source_survive_tcl_without_evaluation(self):
        reply = self.run_bridge("::yosys_ngb::Forward x $event\n")
        self.assertEqual(reply.stderr, "")
        value = json.loads(reply.stdout)
        self.assertEqual(bytes.fromhex(value["objectHex"]).decode(), "escape'\"[3:0]\\;")
        self.assertEqual(value["source"], "gui")
        self.assertEqual(value["provenance"]["documentRevision"], 3)
        self.assertEqual(value["provenance"]["rootModuleName"], "top")
        self.assertEqual(value["provenance"]["occurrencePath"], ["u/escaped[0]"])
        self.assertEqual(value["provenance"]["side"], "A")
        self.assertEqual(value["provenance"]["pageId"], "p2")

    def test_missing_or_mismatched_event_origin_is_rejected_before_forwarding(self):
        for edit in ["dict unset event sourceScope", "dict set event documentRevision 4", "dict set event sourceScope documentId wrong"]:
            reply = self.run_bridge(edit + "\nset failed [catch {::yosys_ngb::Forward x $event} message options]\nputs [list $failed [dict get $options -errorcode]]\n")
            self.assertEqual(reply.stderr, "")
            self.assertIn("1 {NGB SELECTION_SOURCE_", reply.stdout)

    def test_explicit_ui_only_reference_does_not_select_or_report_failure(self):
        reply = self.run_bridge("dict set event sourceScope reference {}\n::yosys_ngb::Forward x $event\nputs DONE\n")
        self.assertEqual(reply.stderr, "")
        self.assertEqual(reply.stdout, "DONE\n")


@unittest.skipUnless(shutil.which(BINARY), "Yosys is unavailable")
class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.provider = Provider(BINARY, str(Path(__file__).with_name("edge_cases.v")), "adapter_top")

    def tearDown(self):
        self.provider.close()

    def provenance(self, **changes):
        value = dict(designId=self.provider.design_id, documentRevision=self.provider.revision,
                     rootModuleName="adapter_top", occurrencePath=[], moduleName="adapter_top", kind="cell",
                     documentId="managed-doc", referenceDocumentId="managed-doc", side=None, pageId="p1")
        value.update(changes)
        return value

    def selection(self):
        text = self.provider.session.run("tee -q -o /dev/stdout select -list")
        return sorted(line.strip() for line in text.splitlines() if line.strip() and not line.startswith("yosys") and "NGB_DONE_" not in line)

    def test_gui_requires_complete_versioned_provenance(self):
        self.provider.select("adapter_top", "u_left")
        before = self.selection()
        self.assertEqual(before, ["adapter_top/u_left"])
        for provenance in [None, {}, self.provenance(documentRevision=0), self.provenance(documentRevision=True),
                           self.provenance(designId="other"), self.provenance(referenceDocumentId="other"),
                           self.provenance(rootModuleName="missing"), self.provenance(occurrencePath=["u_left"]),
                           self.provenance(kind="net"), self.provenance(side="single")]:
            with self.subTest(provenance=provenance):
                with self.assertRaises((ProviderError, ValueError)):
                    self.provider.select("adapter_top", "u_left", provenance, gui=True)
                self.assertEqual(self.selection(), before)

    def test_historical_same_name_is_rejected_for_all_compare_sides(self):
        self.provider.run_pass("hierarchy")
        self.provider.run_pass("proc")
        old_revision = self.provider.revision
        self.provider.run_pass("opt")
        self.provider.select("adapter_top", "u_repeat")
        before = self.selection()
        for side in ["A", "B", None]:
            with self.assertRaises(ProviderError) as caught:
                self.provider.select("adapter_top", "u_left", self.provenance(documentRevision=old_revision, side=side), gui=True)
            self.assertEqual(caught.exception.code, "STALE_REVISION")
            self.assertEqual(self.selection(), before)

    def test_current_scope_and_typed_occurrence_are_validated(self):
        self.provider.run_pass("hierarchy")
        self.provider.run_pass("proc")
        result = self.provider.select("adapter_top", "u_left", self.provenance(), gui=True)
        self.assertEqual(result["design"]["num_cells"], 1)
        raw = self.provider.snapshots[self.provider.revision]["raw"]["modules"]
        module = raw["adapter_top"]["cells"]["u_left"]["type"]
        name = next(iter(raw[module]["cells"]))
        result = self.provider.select(module, name, self.provenance(moduleName=module, occurrencePath=["u_left"]), gui=True)
        self.assertEqual(result["design"]["num_cells"], 1)
        before = self.selection()
        with self.assertRaises(ProviderError):
            self.provider.select(module, name, self.provenance(moduleName=module, occurrencePath=["u_missing"]), gui=True)
        self.assertEqual(self.selection(), before)

    def test_actual_stat_failure_restores_old_selection_and_original_error(self):
        self.provider.select("adapter_top", "u_left")
        before = self.selection()
        stats = self.provider.session._stats
        original = RuntimeError("selection-stat-injected")
        self.provider.session._stats = lambda: (_ for _ in ()).throw(original)
        try:
            with self.assertRaises(RuntimeError) as caught:
                self.provider.select("adapter_top", "u_repeat", self.provenance(), gui=True)
            self.assertIs(caught.exception, original)
        finally:
            self.provider.session._stats = stats
        self.assertEqual(self.selection(), before)

    def test_exact_scalar_and_bounded_vector_interval_remain_distinct(self):
        scalar = self.provider.select("adapter_top", "sig[3:0]", self.provenance(kind="net", uiLocalId="\\sig[3:0]", uiKind="net"), gui=True)
        self.assertEqual(scalar["design"]["num_wires"], 1)
        span = dict(signalId="a", left=7, right=4)
        vector = self.provider.select("adapter_top", "a", self.provenance(kind="net", signalSpan=span), gui=True)
        self.assertEqual(vector["requestedSignalSpan"], span)
        self.assertEqual(vector["design"]["num_wires"], 1, "Yosys selection selects the owning wire object, not a fictional partial-wire object")
        before = self.selection()
        for invalid in [dict(signalId="a", left=8, right=4), dict(signalId="sig[3:0]", left=3, right=0)]:
            with self.assertRaises(ProviderError):
                self.provider.select("adapter_top", "a", self.provenance(kind="net", signalSpan=invalid), gui=True)
            self.assertEqual(self.selection(), before)

    def test_empty_derived_selection_restores_old_live_selection(self):
        self.provider.select("adapter_top", "u_left")
        before = self.selection()
        modules = self.provider.snapshots[1]["raw"]["modules"]
        module = modules["adapter_top"]["cells"]["u_left"]["type"]
        derived = next(iter(modules[module]["cells"]))
        with self.assertRaises(ProviderError):
            self.provider.select(module, derived, self.provenance(moduleName=module, occurrencePath=["u_left"]), gui=True)
        self.assertEqual(self.selection(), before)

    def test_partial_select_command_failure_restores_selection_and_module_scope(self):
        self.provider.session.run("select -module adapter_top; select u_left")
        before = self.selection()
        run = self.provider.session._run
        original = RuntimeError("selection-command-injected")
        def partial(command):
            value = run(command)
            if command.startswith("select -read "):
                raise original
            return value
        self.provider.session._run = partial
        try:
            with self.assertRaises(RuntimeError) as caught:
                self.provider.select("adapter_top", "u_repeat", self.provenance(), gui=True)
            self.assertIs(caught.exception, original)
        finally:
            self.provider.session._run = run
        self.assertEqual(self.selection(), before)
        self.provider.session.run("select u_repeat")
        self.assertEqual(self.selection(), ["adapter_top/u_repeat"], "active-module scope survives rollback")

    def test_rollback_failure_is_context_on_original_exception_and_diagnostic(self):
        self.provider.select("adapter_top", "u_left")
        run, stats = self.provider.session._run, self.provider.session._stats
        original, rollback = RuntimeError("selection-stat-injected"), RuntimeError("selection-rollback-injected")
        self.provider.session._stats = lambda: (_ for _ in ()).throw(original)
        def fail_restore(command):
            if command.startswith("select @ngb_selection_"):
                raise rollback
            return run(command)
        self.provider.session._run = fail_restore
        try:
            try:
                self.provider.select("adapter_top", "u_repeat", self.provenance(), gui=True)
            except RuntimeError as caught:
                self.assertIs(caught, original)
                self.assertIs(original.rollback_error, rollback)
                stream = io.StringIO()
                with contextlib.redirect_stderr(stream):
                    diagnostic("adapter.control", original, requestId="selection-test", documentRevision=1)
            else:
                self.fail("injected selection failure must propagate")
            details = json.loads(stream.getvalue())["details"]
            self.assertEqual(details["operation"], "adapter.control")
            self.assertEqual(details["requestId"], "selection-test")
            self.assertEqual(details["error"]["message"], str(original))
            self.assertEqual(details["error"]["rollbackError"]["message"], str(rollback))
            self.assertIn("test_rollback_failure", details["error"]["stack"])
        finally:
            self.provider.session._run, self.provider.session._stats = run, stats

    def test_pass_cannot_change_revision_between_validation_and_selection(self):
        self.provider.run_pass("hierarchy")
        self.provider.run_pass("proc")
        selected = threading.Event()
        release = threading.Event()
        actual = self.provider.session.select
        errors = []
        def delayed(*args, **kwargs):
            selected.set()
            if not release.wait(2):
                raise RuntimeError("selection test synchronization failed")
            return actual(*args, **kwargs)
        def invoke():
            try:
                self.provider.select("adapter_top", "u_left", self.provenance(), gui=True)
            except Exception as error:
                errors.append(error)
        self.provider.session.select = delayed
        thread = threading.Thread(target=invoke)
        thread.start()
        try:
            self.assertTrue(selected.wait(2))
            pass_thread = threading.Thread(target=lambda: self.provider.run_pass("opt"))
            pass_thread.start()
            time.sleep(.025)
            self.assertEqual(self.provider.revision, 3)
            release.set()
            thread.join(3)
            pass_thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertFalse(pass_thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(self.provider.revision, 4)
        finally:
            release.set()
            thread.join(3)
            self.provider.session.select = actual


if __name__ == "__main__":
    unittest.main()
