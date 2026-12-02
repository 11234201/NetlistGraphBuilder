"""Bounded Liberty input delivery and failure ownership in the Python host."""
import base64
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from workbench_protocol import CommandError, Grammar
from workbench_server_files import WorkbenchFiles
from workbench_service import WorkbenchService


class InputStreamTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="ngb-input-stream-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "private").mkdir()
        self.log = Mock()
        self.log.contains.return_value = False
        self.files = WorkbenchFiles([str(self.root)],str(self.root / "state.lib"),str(self.root / "private"),self.log)
        self.service = WorkbenchService(Grammar(str(ROOT)),self.files,self.log)
        self.addCleanup(self.service.close)
        self.page = self.service.handle({"version":1,"op":"join","token":self.service.pair},False)
        self.send("poll",context={"documentVersion":1,"documentId":"library-test"})

    def send(self, operation, **fields):
        return self.service.handle(dict(self.page,version=1,op=operation,**fields),False)

    def load(self, name, action=("liberty","load")):
        result = self.service.handle(dict(version=1,op="command",page=self.page["page"],cwd=str(self.root),argv=[*action,name]),True)
        if result["status"] != "queued":
            return result
        rid = result["requestId"]
        self.send("poll")
        return rid,self.send("inputs",id=rid)["files"][0]

    def fails(self, code, operation):
        with self.assertRaises(CommandError) as error:
            operation()
        self.assertEqual(error.exception.code,code)

    def test_large_source_is_bounded_retryable_and_job_scoped(self):
        size = 17 * 1024 * 1024 + 3
        with (self.root / "large.lib").open("wb") as stream:
            stream.truncate(size)
        rid,item = self.load("large.lib")
        self.assertEqual(set(item),{"name","source"})
        source = item["source"]
        chunk = lambda offset: self.send("input-chunk",id=rid,inputId=source["id"],offset=offset)
        self.fails("INVALID_STATE",lambda:chunk(0))
        self.send("grant",id=rid)
        for offset in (-1,0.5,"0",True,size+1):
            self.fails("INVALID_ARGUMENT",lambda:chunk(offset))
        self.fails("ACCESS_DENIED",lambda:self.send("input-chunk",id=rid,inputId="invalid",offset=0))
        result = chunk(0)
        self.assertEqual(len(base64.b64decode(result["data"])),source["chunkBytes"])
        self.assertEqual(chunk(0),result)
        self.assertEqual(chunk(size),dict(offset=size,data="",eof=True))
        other = self.service.handle({"version":1,"op":"join","token":self.service.pair},False)
        self.fails("ACCESS_DENIED",lambda:self.service.handle(dict(other,version=1,op="input-chunk",id=rid,inputId=source["id"],offset=0),False))
        sources = list(self.service.jobs[rid].sources.values())
        self.send("ack",id=rid,result={})
        self.assertTrue(all(source.closed for source in sources))
        self.fails("INVALID_STATE",lambda:chunk(0))
        self.assertEqual(self.load("large.lib",("design","open"))["error"]["code"],"FILE_LIMIT")

    def test_compressed_bytes_are_not_decoded_by_the_host_and_disconnect_closes_them(self):
        data = bytes([31,139,8,0,255])
        (self.root / "small.LIB.GZ").write_bytes(data)
        rid,item = self.load("small.LIB.GZ",("files","import"))
        self.send("grant",id=rid)
        result = self.send("input-chunk",id=rid,inputId=item["source"]["id"],offset=0)
        self.assertEqual(base64.b64decode(result["data"]),data)
        sources = list(self.service.jobs[rid].sources.values())
        self.send("leave")
        self.assertTrue(all(source.closed for source in sources))
        self.log.write.assert_not_called()

    def test_failed_source_is_revoked_once_and_browser_ack_owns_the_mixed_batch(self):
        path = self.root / "cell.lib"
        path.write_text("library(a) {}",encoding="utf8")
        (self.root / "next.v").write_text("module next; endmodule",encoding="utf8")
        queued = self.service.handle(dict(version=1,op="command",page=self.page["page"],cwd=str(self.root),argv=["files","import","cell.lib","next.v"]),True)
        rid = queued["requestId"]
        self.send("poll")
        items = self.send("inputs",id=rid)["files"]
        item = items[0]
        self.send("grant",id=rid)
        sources = list(self.service.jobs[rid].sources.values())
        path.write_text("library(changed) {}",encoding="utf8")
        self.fails("FILE_CHANGED",lambda:self.send("input-chunk",id=rid,inputId=item["source"]["id"],offset=0))
        receipt = self.send("status",id=rid)
        self.assertEqual(receipt["status"],"executing")
        self.assertEqual(items[1]["text"],"module next; endmodule")
        self.assertTrue(all(source.closed for source in sources))
        self.assertEqual(self.log.write.call_count,1)
        details = self.log.write.call_args.kwargs
        self.assertIsInstance(details["error"],CommandError)
        self.assertEqual(details["operation"],"input-chunk")
        self.assertEqual(details["requestId"],rid)
        self.assertEqual(details["documentId"],"library-test")
        self.assertEqual(details["fileName"],"cell.lib")
        self.fails("ACCESS_DENIED",lambda:self.send("input-chunk",id=rid,inputId=item["source"]["id"],offset=0))
        result = {"partial":True,"files":[{"name":"cell.lib","status":"failed"},{"name":"next.v","status":"committed"}]}
        final = self.send("ack",id=rid,result=result)
        self.assertEqual(final["status"],"partial")
        self.assertEqual(final["result"],result)
        self.assertEqual(self.send("ack",id=rid,result=result),final)
        self.assertEqual(self.log.write.call_count,1)

    def test_disconnect_does_not_wait_for_pending_read_or_log_its_late_failure(self):
        (self.root / "cell.lib").write_text("library(a) {}",encoding="utf8")
        rid,item = self.load("cell.lib")
        self.send("grant",id=rid)
        source = next(iter(self.service.jobs[rid].sources.values()))
        entered, release = threading.Event(),threading.Event()
        failures = []
        def delayed(offset):
            entered.set()
            if not release.wait(5):
                raise RuntimeError("Read was not released")
            raise OSError("late I/O failure")
        def read():
            try:
                self.send("input-chunk",id=rid,inputId=item["source"]["id"],offset=0)
            except Exception as error:
                failures.append(error)
        with patch.object(source,"read_chunk",side_effect=delayed):
            worker = threading.Thread(target=read)
            worker.start()
            try:
                self.assertTrue(entered.wait(5))
                self.send("leave")
            finally:
                release.set()
                worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(failures),1)
        self.assertEqual(failures[0].code,"CANCELLED")
        self.assertTrue(source.closed)
        self.log.write.assert_not_called()

    def test_close_at_read_unlock_releases_the_pinned_descriptor(self):
        path = self.root / "cell.lib"
        path.write_text("library(a) {}",encoding="utf8")
        source = self.files.open_source(str(path),True,self.service.grammar.catalogue["inputTransfer"])
        self.addCleanup(source.close)
        original_lock = source.lock

        class CloseBeforeUnlock:
            armed = True

            def acquire(self, blocking=True):
                return original_lock.acquire(blocking)

            def release(self):
                # A concurrent close can arrive after the reader checked its
                # closed flag but before the held read lock is released.
                if self.armed:
                    self.armed = False
                    source.close()
                original_lock.release()

        source.lock = CloseBeforeUnlock()
        source.read_chunk(0)
        self.assertTrue(source.closed)
        self.assertIsNone(source.owner)
        self.assertTrue(source.stream.closed)

    def test_picker_retry_and_preparation_failure_release_all_sources(self):
        (self.root / "cell.lib").write_text("library(a) {}",encoding="utf8")
        with (self.root / "large.v").open("wb") as stream:
            stream.truncate(17 * 1024 * 1024)
        queued = self.service.handle(dict(version=1,op="command",page=self.page["page"],argv=["files","submit"]),True)
        rid = queued["requestId"]
        self.send("poll"); self.send("grant",id=rid)
        selected = self.send("picker-files",id=rid,argv=["files","import","cell.lib"])
        previous = list(self.service.jobs[rid].sources.values())
        self.fails("FILE_LIMIT",lambda:self.send("picker-files",id=rid,argv=["files","import","cell.lib","large.v"]))
        self.assertTrue(all(source.closed for source in previous))
        self.assertFalse(self.service.jobs[rid].sources)
        self.fails("ACCESS_DENIED",lambda:self.send("input-chunk",id=rid,inputId=selected["files"][0]["source"]["id"],offset=0))


if __name__ == "__main__":
    unittest.main()
