"""Exercise disconnects during picker reads, long polls and event streaming."""
import io
import json
import socket
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))
from workbench_protocol import CommandError, Grammar, InterruptedWorkbenchPoll
from workbench_service import WorkbenchService
from workbench_transport import handle_post, peer_closed


def verify_idle_expiration():
    log = Mock()
    service = WorkbenchService(Grammar(str(ROOT)), Mock(), log, Mock())
    service.events.retain_control = True
    try:
        page = service.handle({"version":1,"op":"join","token":service.pair,"fileIr":1}, False)
        service.pages[page["page"]].seen -= 45
        service.expire_inactive()
        service.expire_inactive()
        assert [row["type"] for row in service.events.ring] == ["page.connected", "page.disconnected"]
        service.handle({"version":1, "op":"command", "argv":["--deferred","module","open","top"]}, True)
        service.pending_intent.at -= 120
        service.expire_inactive()
        assert service.pending_intent is None
        assert service.events.ring[-1]["type"] == "job.failed"
        assert service.events.ring[-1]["error"] == {"code":"STALE_DOCUMENT"}
        log.write.assert_called_once()
        assert log.write.call_args[1]["operation"] == "workbench.intent"
    finally:
        service.close()


def verify_poll_disconnect():
    log = Mock()
    service = WorkbenchService(Grammar(str(ROOT)), Mock(), log, Mock())
    server, client = socket.socketpair()
    try:
        page = service.handle({"version":1,"op":"join","token":service.pair,"fileIr":1}, False)
        request = dict(page, version=1, op="poll", waitMs=1000)
        payload = json.dumps(request).encode()
        headers = Message()
        for key, value in {"Host":"localhost", "Origin":"http://localhost", "Content-Type":"application/json",
                           "Content-Length":str(len(payload))}.items():
            headers[key] = value
        handler = Mock(path="/__ngb/workbench", headers=headers, rfile=io.BytesIO(payload), wfile=io.BytesIO(),
                       connection=server, server=SimpleNamespace(dispatch=service.handle, log=log))
        def leave(*_):
            service.handle(dict(page, version=1, op="leave"), False)
            client.shutdown(socket.SHUT_WR)
        service.changed.wait_for = leave
        assert not peer_closed(server)
        handle_post(handler)
        assert peer_closed(server) and handler.close_connection
        handler.send_response.assert_not_called()
        log.write.assert_called_once()
        assert log.write.call_args[0][:2] == ("info", "workbench.poll_cancelled")
        try:
            service.handle(request, False)
            raise AssertionError("a stale poll was accepted")
        except CommandError as error:
            assert error.code == "PAGE_UNAVAILABLE" and not isinstance(error, InterruptedWorkbenchPoll)
    finally:
        client.close()
        server.close()
        service.close()


def verify_subscription_error():
    log = Mock()
    service = WorkbenchService(Grammar(str(ROOT)), Mock(), log, Mock())
    try:
        error = ConnectionResetError("test subscriber reset")
        handler = Mock(path="/api/workbench/events", command="GET", client_address=("127.0.0.1", 1),
                       headers={"Host":"127.0.0.1", "Authorization":"Bearer " + service.pair})
        handler.wfile.write.side_effect = error
        service.events.route(handler)
        assert not service.events.subscribed()
        log.write.assert_called_once()
        assert log.write.call_args[0][:2] == ("warning", "events.disconnected")
        details = log.write.call_args[1]
        assert details["operation"] == "workbench.events" and details["error"] is error
        assert details["sessionId"] == service.events.session_id
    finally:
        service.close()


def verify(read_fails):
    entered, finish = threading.Event(), threading.Event()
    def read(*_):
        entered.set()
        if not finish.wait(5):
            raise AssertionError("picker read was not released")
        if read_fails:
            raise OSError("late test read failure")
        return SimpleNamespace(name="one.v", size=7, close=Mock())
    log = Mock()
    files = SimpleNamespace(roots=[str(ROOT)], default_path=str(ROOT), open_source=read)
    service = WorkbenchService(Grammar(str(ROOT)), files, log, Mock())
    try:
        page = service.handle({"version":1,"op":"join","token":service.pair,"fileIr":1}, False)
        def browser(op, **fields):
            return service.handle(dict(page, version=1, op=op, **fields), False)
        job = service.handle({"version":1, "op":"command", "argv":["files","submit"], "page":page["page"]}, True)
        browser("poll")
        assert browser("grant", id=job["requestId"])["granted"]
        payload = json.dumps(dict(page, version=1, op="picker-files", id=job["requestId"],
                                  argv=["files","import","one.v","two.v"])).encode()
        headers = Message()
        for key, value in {"Host":"localhost", "Origin":"http://localhost", "Content-Type":"application/json",
                           "Content-Length":str(len(payload))}.items():
            headers[key] = value
        handler = Mock(path="/__ngb/workbench", headers=headers, rfile=io.BytesIO(payload), wfile=io.BytesIO(),
                       server=SimpleNamespace(dispatch=service.handle, log=log))
        with ThreadPoolExecutor(max_workers=1) as executor:
            running = executor.submit(handle_post, handler)
            try:
                assert entered.wait(5), "picker never began the read"
                browser("leave")
            finally:
                finish.set()
            running.result(5)
        response = json.loads(handler.wfile.getvalue().decode())
        assert response["error"]["code"] == "CANCELLED" and response["requestId"] == job["requestId"]
        assert response["page"] == page["page"] and "files" not in response
        handler.send_response.assert_called_once_with(400)
        log.write.assert_not_called()
    finally:
        finish.set()
        service.close()


if __name__ == "__main__":
    verify_idle_expiration()
    verify_poll_disconnect()
    verify_subscription_error()
    for read_fails in (False, True):
        verify(read_fails)
