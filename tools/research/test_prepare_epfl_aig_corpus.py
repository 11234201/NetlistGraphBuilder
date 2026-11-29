"""Failure-path checks for the pinned EPFL corpus preparation boundary."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import prepare_epfl_aig_corpus as corpus


class EpflCorpusTests(unittest.TestCase):
    def test_existing_source_hash_mismatch_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "LICENSE").write_bytes(b"corrupted existing content")
            with self.assertRaisesRegex(ValueError, "Pinned Git blob mismatch"):
                corpus.fetch_pinned(root, "LICENSE", corpus.LICENSE_BLOB)
            self.assertEqual((root / "LICENSE").read_bytes(), b"corrupted existing content")

    def test_identity_copy_preserves_blif_and_protects_existing_output(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "copy.blif"
            data = b".model x\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n"
            copied, stats, operation = corpus.convert_if_needed(Path("unused"), data, target, None)
            self.assertEqual(copied, data)
            self.assertEqual(stats["maxFanin"], 2)
            self.assertTrue(operation.startswith("identity:"))
            with self.assertRaisesRegex(ValueError, "Existing file differs"):
                corpus.save_once(target, b"replacement")
            self.assertEqual(target.read_bytes(), data)

    def test_continuations_cannot_hide_multi_input_or_sequential_data(self):
        data = b".model x\n.inputs a b c\n.outputs y\n.names a b \\\n c y\n111 1\n.end\n"
        self.assertEqual(corpus.inspect_blif(data)["maxFanin"], 3)
        with self.assertRaisesRegex(ValueError, "ABC is required"):
            corpus.convert_if_needed(Path("unused"), data, Path("not_written.blif"), None)
        with self.assertRaisesRegex(ValueError, "Unsupported source directive .latch"):
            corpus.inspect_blif(b".model x\n.latch a b\n.end\n")

    def test_cli_failure_exports_original_error_and_scope_once(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source"
            output = root / "derived"
            source.mkdir()
            (source / "LICENSE").write_bytes(b"wrong hash")
            process = subprocess.run([sys.executable, str(Path(corpus.__file__).resolve()),
                                      "--source-dir", str(source), "--output", str(output)],
                                     capture_output=True, text=True, timeout=10)
            self.assertEqual(process.returncode, 1)
            self.assertFalse((output / "manifest.json").exists())
            errors = []
            for path in (output / "logs").glob("*.error.jsonl"):
                errors.extend(json.loads(line) for line in path.read_text().splitlines())
            self.assertEqual(len(errors), 1)
            details = errors[0]["details"]
            self.assertEqual(details["operation"], "prepare-epfl-corpus")
            self.assertEqual(details["code"], "AIG_CORPUS_PREPARE_FAILED")
            self.assertEqual(details["commit"], corpus.COMMIT)
            self.assertEqual(details["error"]["name"], "ValueError")
            self.assertIn("fetch_pinned", details["error"]["stack"])
            self.assertIn("Pinned Git blob mismatch", details["error"]["message"])
            self.assertNotIn("wrong hash", json.dumps(errors))


if __name__ == "__main__":
    unittest.main()
