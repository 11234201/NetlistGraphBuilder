"""Focused handoff gate checks. Run with python3 -B tests/e2e/ngb_handoff_test.py."""
import hashlib
import io
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import build_ngb_handoff as builder
import verify_ngb_handoff as verifier


class HandoffTest(unittest.TestCase):
    def test_partial_or_ambiguous_test_summaries_fail(self):
        clean = "# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
        verifier.check_counts(clean, "node", 2)
        for text in ("", clean + clean, clean.replace("skipped 0", "skipped 1"), clean.replace("pass 2", "pass 1")):
            with self.assertRaises(RuntimeError):
                verifier.check_counts(text, "node", 2)
        with self.assertRaises(RuntimeError):
            verifier.check_counts("Ran 4 tests in 0s\n\nOK (skipped=1)\n", "python", 4)
        with self.assertRaises(RuntimeError):
            verifier.check_counts("100% tests passed, 0 tests failed out of 8\n", "ctest", 10)

    def test_indirect_and_out_of_scope_sources_fail(self):
        for name, kind in (("src/a", tarfile.SYMTYPE), ("src/../other", tarfile.REGTYPE),
                           ("src/.env", tarfile.REGTYPE), ("src/dc_runs/sample", tarfile.REGTYPE)):
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w") as archive:
                item = tarfile.TarInfo(name)
                item.type = kind
                archive.addfile(item)
            stream.seek(0)
            with self.assertRaisesRegex(ValueError, "Unsafe handoff entry"):
                builder.contents(stream)

    def test_corruption_and_missing_manifest_fail_before_build(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(verifier, "ROOT", Path(tmp).resolve()):
            previous = Path.cwd()
            try:
                os.chdir(tmp)
                with self.assertRaisesRegex(RuntimeError, "Missing handoff manifest"):
                    verifier.check_package()
                Path("AI_TASK.txt").write_text("changed")
                Path("SHA256SUMS").write_text(hashlib.sha256(b"original").hexdigest() + "  AI_TASK.txt\n")
                with self.assertRaisesRegex(RuntimeError, "Hash mismatch"):
                    verifier.check_package()
            finally:
                os.chdir(previous)

    def test_shortcut_environment_cannot_skip_scenarios(self):
        exe = str(Path(sys.executable).resolve())
        with tempfile.TemporaryDirectory() as tmp:
            sdk = Path(tmp).resolve()
            (sdk / "kernel").mkdir()
            (sdk / "kernel/yosys.h").touch()
            with patch.dict(os.environ, NGB_YOSYS_BINARY=exe, YOSYS_CONFIG=exe, YOSYS_INCLUDE_DIR=str(sdk),
                            NGB_CHROME=exe, NGB_PLAYWRIGHT_MODULE=exe, NGB_QA_ONLY_CAPTION="1",
                            NGB_YOSYS_WORKFLOW_LANE="timing", NGB_YOSYS_CORE_ONLY="1", NGB_YOSYS_BROWSER="0"):
                env = verifier.environment()
                self.assertEqual(env["NGB_YOSYS_WORKFLOW_LANE"], "all")
                self.assertEqual(env["NGB_YOSYS_BROWSER"], "1")
                self.assertNotIn("NGB_QA_ONLY_CAPTION", env)
                self.assertNotIn("NGB_YOSYS_CORE_ONLY", env)


if __name__ == "__main__":
    unittest.main()
