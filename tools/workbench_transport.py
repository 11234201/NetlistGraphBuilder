"""Bounded browser HTTP and an independent current-user control endpoint."""
import http.client
import hmac
import json
import os
import re
import select
import socket
import socketserver
import struct
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

from workbench_protocol import CommandError, InterruptedWorkbenchPoll, error_info, token
from http_responses import RESPONSES

MAX_BODY = 32 * 1024 * 1024


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",",":")).encode("utf8")


class ConcurrentServer(socketserver.ThreadingMixIn):
    daemon_threads = False
    request_queue_size = 32

    def server_activate(self):
        self.slots = threading.BoundedSemaphore(32)
        super().server_activate()

    def process_request(self, request, address):
        if not self.slots.acquire(False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            request.settimeout(15)
            super().process_request_thread(request,address)
        finally:
            self.slots.release()


class BrowserServer(ConcurrentServer, HTTPServer):
    pass


def peer_closed(connection):
    # An orderly FIN is readable with zero bytes. Preserve pending data, and
    # let resets and other socket errors reach the existing failure handler.
    readable, _, _ = select.select([connection], [], [], 0)
    return bool(readable) and connection.recv(1, socket.MSG_PEEK) == b""


def handle_post(handler, admin=False):
    message = {}
    handler._interrupted_poll = False
    shell = not admin and handler.path == "/api/workbench/command"
    try:
        if shell:
            headers = handler.headers
            if (handler.client_address[0] not in ("127.0.0.1", "::1", "::ffff:127.0.0.1") or
                    not re.fullmatch(r"(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}", headers.get("Host", "")) or
                    "Origin" in headers or "Sec-Fetch-Site" in headers or headers.get_content_type() != "application/json" or
                    any(len(headers.get_all(key, [])) != 1 for key in ("Host","Authorization","Content-Length")) or
                    not hmac.compare_digest(headers["Authorization"].encode(), ("Bearer " + handler.server.events.secret).encode())):
                raise CommandError("ACCESS_DENIED", "Shell command requires a local authenticated client")
        elif not admin:
            origin = urlsplit(handler.headers.get("Origin",""))
            if (handler.path != "/__ngb/workbench" or handler.headers.get_content_type() != "application/json"
                    or origin.scheme != "http" or origin.netloc != handler.headers.get("Host")):
                raise CommandError("ACCESS_DENIED","Invalid request origin or method")
        size = int(handler.headers.get("Content-Length","0"))
        if size <= 0 or size > (128 * 1024 if shell else MAX_BODY) or handler.headers.get("Transfer-Encoding"):
            raise CommandError("REQUEST_LIMIT","Expected a bounded JSON request")
        message = json.loads(handler.rfile.read(size).decode("utf8"))
        if not isinstance(message,dict):
            raise CommandError("INVALID_ARGUMENT","Expected a JSON object")
        data = handler.server.shell_command(message) if shell else handler.server.dispatch(message, admin)
        status = 200
    except Exception as exc:
        handler._interrupted_poll = isinstance(exc, InterruptedWorkbenchPoll)
        detail = error_info(exc)
        if isinstance(exc, (ValueError,UnicodeError)) and not isinstance(exc,CommandError):
            detail = {"code":"INVALID_ARGUMENT","message":"Invalid JSON request"}
        data = {"version":1, "status":"failed", "error":detail}
        if isinstance(message,dict):
            data["requestId"] = message.get("id")
            data["page"] = message.get("page")
            invalid_message = detail["code"] == "INVALID_ARGUMENT" and message.get("op") in ("poll","grant","ack")
            if shell or message.get("op") == "context-update" or invalid_message:
                operation = "shell.fast-cmd" if shell else message["op"] if invalid_message else "workbench.context"
                try:
                    handler.server.log.write("error","workbench.request_failed","Workbench request failed",error=exc,
                                             operation=operation,
                                             code=detail["code"],page=message.get("page"),requestId=message.get("id"))
                except Exception:
                    pass  # Keep the original error.
            elif message.get("op") in ("events-publish", "events-status"):
                handler.server.log.write("error", "workbench.events_failed", "Event publication failed",error=exc,
                                         operation="workbench.events",code=detail["code"],page=message.get("page"))
            elif message.get("op") in ("list", "picker-files") and detail["code"] != "CANCELLED":
                handler.server.log.write("error","workbench.files_failed","File request failed",error=exc,
                                         operation=message["op"],code=detail["code"],page=message.get("page"),
                                         requestId=message.get("id"))
            elif detail["code"] == "ACCESS_DENIED":
                handler.server.log.write("error","workbench.access_denied","Workbench request denied",error=exc,
                                         operation=message.get("op","request"),code=detail["code"],
                                         page=message.get("page"),requestId=message.get("id"))
        else:
            handler.server.log.write("error","workbench.request_failed","Invalid workbench request",error=exc,
                                     operation="request",code=detail["code"])
        status = 403 if detail["code"] == "ACCESS_DENIED" else 400
    if not admin and (handler._interrupted_poll or
                      (status == 200 and message.get("op") == "poll" and "job" not in data)):
        if peer_closed(handler.connection):
            handler.close_connection = True
            handler.server.log.write("info", "workbench.poll_cancelled", "Page closed during poll",
                                     operation="poll", page=message.get("page"))
            return
    handler._response_started = False
    try:
        RESPONSES.send_json(handler, lambda: encode(data), status)
    except (BrokenPipeError, ConnectionResetError, TimeoutError):
        raise
    except Exception as error:
        def field(key):
            value = message.get(key) if isinstance(message, dict) else None
            return value[:160] if isinstance(value, str) else None
        handler.server.log.write("error", "http.response_failed", "Could not prepare workbench response", error=error,
                                 operation=field("op") or "workbench.response", code="HTTP_RESPONSE_FAILED",
                                 requestId=field("id"), page=field("page"))
        if not handler._response_started:
            fallback = b'{"error":{"code":"HTTP_RESPONSE_FAILED","message":"Could not prepare response"}}'
            RESPONSES.headers(handler, 500, "application/json; charset=utf-8", None, "no-store", length=len(fallback))
            handler.wfile.write(fallback)
        else:
            handler.close_connection = True


class ControlHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        handle_post(self, True)

    def log_message(self, *args):
        pass


if os.name == "nt":
    from ctypes import WinDLL, byref, c_void_p, create_string_buffer, get_last_error, sizeof, WinError
    from ctypes import wintypes
    from multiprocessing.connection import Client, Listener

    def windows_api(dll, name, result, *arguments):
        function = getattr(WinDLL(dll, use_last_error=True),name)
        function.restype = result
        function.argtypes = arguments
        return function

    def require(ok):
        if not ok:
            raise WinError(get_last_error())

    def client_is_owner(pipe):
        # Query TokenUser while impersonating the pipe client. Revert before doing any file or command work.
        from ctypes import POINTER, cast
        handle, dword, boolean = wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL
        process = windows_api("kernel32","GetCurrentProcess",handle)
        thread = windows_api("kernel32","GetCurrentThread",handle)
        close = windows_api("kernel32","CloseHandle",boolean,handle)
        process_token = windows_api("advapi32","OpenProcessToken",boolean,handle,dword,POINTER(handle))
        thread_token = windows_api("advapi32","OpenThreadToken",boolean,handle,dword,boolean,POINTER(handle))
        info = windows_api("advapi32","GetTokenInformation",boolean,handle,dword,c_void_p,dword,POINTER(dword))
        equal = windows_api("advapi32","EqualSid",boolean,c_void_p,c_void_p)
        impersonate = windows_api("advapi32","ImpersonateNamedPipeClient",boolean,handle)
        revert = windows_api("advapi32","RevertToSelf",boolean)
        def user(token_handle):
            size = dword()
            info(token_handle,1,None,0,byref(size))
            if not size.value:
                raise WinError(get_last_error())
            buffer = create_string_buffer(size.value)
            require(info(token_handle,1,buffer,size.value,byref(size)))
            return buffer
        own, peer = handle(), handle()
        require(process_token(process(),8,byref(own)))
        try:
            require(impersonate(pipe))
            try:
                require(thread_token(thread(),8,True,byref(peer)))
            finally:
                require(revert())
            user1, user2 = user(own), user(peer)
            return bool(equal(cast(user1,POINTER(c_void_p))[0],cast(user2,POINTER(c_void_p))[0]))
        finally:
            close(own)
            if peer.value:
                close(peer)

    def pipe_control_call(state, message):
        from ctypes import POINTER
        with Client(state["control"],family="AF_PIPE") as client:
            pid = wintypes.DWORD()
            getpid = windows_api("kernel32","GetNamedPipeServerProcessId",wintypes.BOOL,wintypes.HANDLE,POINTER(wintypes.DWORD))
            require(getpid(client.fileno(),byref(pid)))
            if pid.value != state["pid"]:
                raise CommandError("NO_CONTROL","Control endpoint ownership changed")
            client.send_bytes(encode(message))
            if not client.poll(20):
                raise CommandError("WAIT_TIMEOUT","Control endpoint timed out")
            return json.loads(client.recv_bytes(MAX_BODY).decode("utf8"))

    class ControlEndpoint:
        def __init__(self, directory, dispatch, log):
            self.path = r"\\.\pipe\ngb-" + token()
            self.listener = Listener(self.path,family="AF_PIPE")
            self.dispatch = dispatch
            self.log = log
            self.closed = False
            self.slots = threading.BoundedSemaphore(16)
            self.thread = threading.Thread(target=self.serve,daemon=True)
            self.thread.start()

        def serve(self):
            while not self.closed:
                try:
                    client = self.listener.accept()
                except OSError:
                    if self.closed:
                        break
                    raise
                if self.closed or not self.slots.acquire(False):
                    client.close()
                else:
                    threading.Thread(target=self.handle,args=(client,),daemon=True).start()

        def handle(self, client):
            with client:
                try:
                    if not client.poll(15):
                        return
                    message = json.loads(client.recv_bytes(MAX_BODY).decode("utf8"))
                    if not client_is_owner(client.fileno()):
                        raise CommandError("ACCESS_DENIED","Current user access required")
                    result = self.dispatch(message, True)
                except Exception as error:
                    result = {"version":1, "status":"failed", "error":error_info(error)}
                finally:
                    self.slots.release()
                try:
                    client.send_bytes(encode(result))
                except OSError:
                    pass

        def close(self):
            self.closed = True
            with Client(self.path,family="AF_PIPE"):
                pass
            self.thread.join(timeout=2)
            self.listener.close()
else:
    class UnixControlServer(ConcurrentServer, socketserver.UnixStreamServer):
        pass

    class ControlEndpoint:
        def __init__(self, directory, dispatch, log):
            self.path = os.path.join(directory,"control")
            self.server = UnixControlServer(self.path,ControlHandler)
            self.server.dispatch = dispatch
            self.server.log = log
            os.chmod(self.path,0o600)
            self.thread = threading.Thread(target=self.server.serve_forever,kwargs={"poll_interval":0.1},daemon=True)
            self.thread.start()

        def close(self):
            self.server.shutdown()
            self.server.server_close()
            self.thread.join()


def control_call(state, message):
    if os.name == "nt":
        return pipe_control_call(state,message)
    connection = http.client.HTTPConnection("localhost",timeout=20)
    sock = socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    connection.sock = sock
    try:
        sock.settimeout(20)
        sock.connect(state["control"])
        if hasattr(socket,"SO_PEERCRED"):
            pid,uid,_ = struct.unpack("3i",sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
            if pid != state["pid"] or uid != os.getuid():
                raise CommandError("NO_CONTROL","Control endpoint ownership changed")
        connection.request("POST","/",body=encode(message),headers={"Content-Type":"application/json"})
        return json.loads(connection.getresponse().read(MAX_BODY + 1).decode("utf8"))
    finally:
        connection.close()
