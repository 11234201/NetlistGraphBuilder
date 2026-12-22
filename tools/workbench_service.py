"""Concurrent workbench mailbox shared by the Python and Windows launchers."""
import hashlib
import json
import os
import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

from workbench_protocol import CommandError, InterruptedWorkbenchPoll, completed, error_info, navigation, token
from workbench_events import WorkbenchEvents
from liberty_ir_job import IDLE_SECONDS, MAX_FILE_BYTES, MAX_BATCH_BYTES, InlineInput, FileIrJob, FileIrPool, input_error


MAX_FILE_REFERENCES = 256
NETLIST_COMMANDS = ("design open", "design add", "compare design")
ATTACHMENT_COMMANDS = {"timing open": "timing", "timing add": "timing", "golden load": "golden",
                       "cell-config import": "cell-config"}


class Page:
    def __init__(self, number, name=""):
        self.id = "p%d" % number
        self.name = name
        self.resume = token()
        self.connection = None
        self.liberty_ir = False
        self.netlist_ir = False
        self.attachment_ir = False
        self.references = OrderedDict()
        self.restore = None
        self.seen = 0
        self.context = {}
        self.handles = OrderedDict()
        self.paths = {}
        self.event_versions = {}

    def describe(self):
        return dict(self.context, id=self.id, name=self.name, online=bool(self.connection))

    def publish_inputs(self, files, sources):
        if self.netlist_ir:
            for file in files:
                descriptor = file.get("source", {})
                ref = descriptor.get("serverRef")
                job = sources.get(descriptor.get("id"))
                if ref and job and job.source.reference and ref not in self.references:
                    self.references[ref] = (self.connection, job.source.reference)
                    if len(self.references) > MAX_FILE_REFERENCES:
                        self.references.popitem(last=False)
        return files

    def handle(self, path):
        if path in self.paths:
            return self.paths[path]
        if len(self.handles) >= 4096:
            _, old_path = self.handles.popitem(last=False)
            del self.paths[old_path]
        handle = "ngb-file:" + token()
        self.paths[path] = handle
        self.handles[handle] = path
        return handle


class Job:
    def __init__(self, rid, page, fingerprint, selector, side):
        self.id = rid
        self.page = page
        self.key = fingerprint
        self.selector = selector
        self.side = side
        self.bind_scope(page)
        self.phase = "reading"
        self.finished = False
        self.at = time.monotonic()
        self.payload = None
        self.result = None
        self.error = None
        self.output = None
        self.preparing = False
        self.interrupt = False
        self.navigation = self.shell = self.internal = False
        self.superseded_by = None
        self.interrupt_id = None
        self.connection = page.connection if page else None
        self.sources = {}

    def bind_scope(self, page):
        context = page.context if page else {}
        self.version = context.get("documentVersion", 0)
        self.scope = {key: context[key] for key in ("documentId", "graphId", "documentVersion")
                      if context.get(key) is not None}

    def receipt(self):
        page = self.page.id if self.page else None
        response = dict(version=1, protocolVersion=1, requestId=self.id, page=page, pageId=page,
                        side=self.side, documentVersion=self.version, status=self.phase)
        response["error" if self.error else "result"] = self.error or self.result
        return response


def command_side(row, args, opts):
    return args[row["sideArgument"]] if "sideArgument" in row else opts.get("side")


class WorkbenchService:
    def __init__(self, grammar, files, log, liberty_runtime=None):
        self.grammar = grammar
        self.files = files
        self.log = log
        self.pair = token()
        self.pages = {}
        self.jobs = OrderedDict()
        self.expired = OrderedDict()
        self.changed = threading.Condition()
        self.polling = set()
        self.readers = ThreadPoolExecutor(max_workers=4)
        self.ir_pool = FileIrPool(liberty_runtime) if liberty_runtime else None
        self.stopping = False
        self.events = WorkbenchEvents(self.pair, log, self.events_changed)
        self.pending_intent = None

    def events_changed(self):
        with self.changed:
            self.changed.notify_all()

    def close_sources(self, job):
        for source in job.sources.values():
            try:
                source.close()
            except Exception:
                pass  # Cleanup cannot replace an operation failure.
        job.sources.clear()

    def close_restore(self, page):
        if page.restore:
            job, page.restore = page.restore, None
            job.finished = True
            self.close_sources(job)

    def emit_page(self, page, action):
        fields = {key:page.context[key] for key in ("mode","moduleName","activeSide") if key in page.context}
        self.events.control("page", action, page.id, documentVersion=page.context.get("documentVersion",0), **fields)

    def emit_job(self, job, action):
        if not job.internal:
            self.events.control("job", action, job.page.id if job.page else None, requestId=job.id,
                                status=job.phase, side=job.side, documentVersion=job.version,
                                error=job.error, supersededBy=job.superseded_by)

    def finish(self, job, phase, result=None, error=None):
        if self.pending_intent is job:
            self.pending_intent = None
        interrupt = self.jobs.get(job.interrupt_id)
        if interrupt and interrupt.internal and interrupt.phase in ("queued", "delivered"):
            self.finish(interrupt, "cancelled", error={"code":"CANCELLED", "message":"Navigation already finished"})
        self.close_sources(job)
        job.phase = phase
        job.result, job.error = result, error
        job.payload = None
        job.finished = True
        job.at = time.monotonic()
        self.emit_job(job, "cancelled" if phase == "cancelled" else "failed" if error else "completed")
        self.changed.notify_all()

    def supersede(self, job, replacement):
        job.superseded_by = replacement.id
        if job.phase != "executing":
            self.finish(job, "cancelled", error={"code":"CANCELLED", "message":"Navigation superseded"})
            return
        interrupt = Job(token(), job.page, None, job.page.id, None)
        job.interrupt_id = interrupt.id
        interrupt.internal = interrupt.interrupt = True
        interrupt.phase = "queued"
        interrupt.payload = self.payload(interrupt, "activity cancel", [job.id], {"supersededBy":replacement.id}, [])
        self.jobs[interrupt.id] = interrupt
        self.changed.notify_all()

    def expire_inactive(self):
        with self.changed:
            now = time.monotonic()
            for page in self.pages.values():
                if page.connection and now - page.seen >= 45:
                    self.disconnect(page)
                elif page.restore:
                    restore = page.restore
                    source = next(iter(restore.sources.values()), None)
                    if source and source.started:
                        if source.expire(now):
                            self.close_restore(page)
                    elif now - restore.at >= IDLE_SECONDS:
                        self.close_restore(page)
            if self.ir_pool:
                for job in self.jobs.values():
                    if job.phase == "executing":
                        for source in job.sources.values():
                            source.expire(now)
            job = self.pending_intent
            if job and (now - job.at) * 1000 >= self.grammar.catalogue["navigation"]["intentTtlMs"]:
                error = CommandError("STALE_DOCUMENT","Deferred navigation expired")
                try:
                    self.log.write("warning","workbench.intent_expired",str(error),error=error,
                                   operation="workbench.intent",code=error.code,requestId=job.id)
                except Exception:
                    pass  # Keep the expiration receipt even when logging fails.
                self.finish(job, "failed", error=error_info(error))

    def disconnect(self, page):
        self.close_restore(page)
        if page.connection:
            self.emit_page(page, "disconnected")
        page.connection = None
        page.handles.clear()
        page.paths.clear()
        for job in self.jobs.values():
            if job.page is page and not job.finished and job.phase != "writing":
                self.finish(job, "unknown" if job.phase == "executing" else "cancelled",
                            error={"code":"PAGE_UNAVAILABLE","message":"Page disconnected"})
        self.changed.notify_all()

    def close(self):
        with self.changed:
            self.stopping = True
            self.events.close()
            for page in self.pages.values():
                self.disconnect(page)
        self.readers.shutdown(wait=True)
        if self.ir_pool:
            self.ir_pool.close()

    def sweep(self):
        self.expire_inactive()
        now = time.monotonic()
        for rid, job in list(self.jobs.items()):
            if job.finished and not job.preparing and now - job.at > 600:
                del self.jobs[rid]
                self.expired[rid] = None
        while len(self.expired) > 4096:
            self.expired.popitem(last=False)

    def page_for(self, selector):
        live = [page for page in self.pages.values() if page.connection]
        if selector:
            for page in live:
                if selector in (page.id, page.name):
                    return page
        elif len(live) == 1:
            return live[0]
        code = "PAGE_UNAVAILABLE" if selector else "PAGE_REQUIRED" if live else "PAGE_NOT_CONNECTED"
        raise CommandError(code, "Choose a connected page", candidates=[p.id for p in live])

    def new_page(self, name=""):
        if len(self.pages) >= 2048:
            raise CommandError("PAGE_LIMIT", "Page limit reached")
        page = Page(len(self.pages) + 1, name)
        self.pages[page.id] = page
        return page

    def lookup(self, rid):
        if rid in self.expired:
            raise CommandError("REQUEST_EXPIRED", "The receipt retention period has ended")
        if rid not in self.jobs:
            raise CommandError("UNKNOWN_REQUEST", "Unknown request")
        return self.jobs[rid]

    def validate_name(self, name, owner=None):
        if not name or re.fullmatch("p[0-9]+", name) or any(p is not owner and p.name == name for p in self.pages.values()):
            raise CommandError("NAME_CONFLICT", "Page name is empty, reserved or already in use")

    def session_change(self, name, args, opts):
        if name == "page rename":
            page = self.page_for(args[0])
            self.validate_name(args[1], page)
            page.name = args[1]
            self.changed.notify_all()
            return completed(page.describe(), page.id)
        if "name" in opts:
            self.validate_name(opts["name"])
        page = self.new_page(opts.get("name",""))
        return completed({"id":page.id, "href":"/#ngb=%s&page=%s&resume=%s" % (self.pair,page.id,page.resume)}, page.id)

    def available(self, selector, opts):
        page = None
        if selector or opts.get("side") or any(p.connection for p in self.pages.values()):
            page = self.page_for(selector)
        mode = page.context.get("mode") if page else None
        if opts.get("side") and mode != "Compare":
            raise CommandError("INVALID_SIDE", "Only a Compare page has sides A and B")
        rows = []
        for row in self.grammar.rows.values():
            if row["capability"] != "v1":
                continue
            if row["target"] != "page":
                if not opts.get("side"):
                    rows.append(row)
                continue
            if not page or ("modes" in row and mode not in row["modes"]):
                continue
            if opts.get("side") and not row.get("compareSide"):
                continue
            if not opts.get("side") and mode == "Compare" and row.get("compareSide") == "required":
                continue
            if "pickerStates" in row and page.context.get("pickerState","closed") not in row["pickerStates"]:
                continue
            rows.append(row)
        return completed(rows, page.id if page else None)

    def filesystem_command(self, name, args, opts, cwd):
        if name == "fs roots":
            return completed(self.files.roots)
        if name == "fs pwd":
            return completed({"path":cwd})
        target = os.path.abspath(os.path.join(cwd, args[0] if args else "."))
        query = opts.get("filter","")
        if name == "fs complete" and args[0] and not args[0].endswith(("/",os.sep)):
            target, query = os.path.split(target)
        # Directory scans on slow mounts must not hold the page/job registry lock.
        self.changed.release()
        try:
            listing = self.files.list(target, query, int(opts.get("page-number",1)), False, name == "fs complete")
        finally:
            self.changed.acquire()
        return completed({"path": listing["path"]} if name == "fs cd" else listing)

    def job_capacity(self, replaced=()):
        reserved = sum(job.phase == "executing" for job in replaced)
        active = sum(j.preparing or not j.finished for j in self.jobs.values())
        if len(self.jobs) + reserved >= 2048 or active - len(replaced) + 2 * reserved >= 64:
            raise CommandError("QUEUE_FULL", "Workbench queue is full")

    def command(self, message, browser=None, shell=False):
        name, args, opts, row = self.grammar.parse(message.get("argv"))
        if shell and not row.get("shell"):
            raise CommandError("ACCESS_DENIED", "Command unavailable over HTTP")
        selector = browser.id if browser else opts.get("page") or message.get("page") or ""
        cwd = self.files.default_path if browser else os.path.abspath(message.get("cwd") or os.getcwd())
        if name == "commands" and opts.get("available"):
            try:
                return self.available(selector, opts)
            except CommandError as error:
                self.log.write("error","workbench.catalogue_failed","Could not get commands",error=error,
                               operation=name,code=error.code,page=selector,side=opts.get("side"),
                               requestId=opts.get("request-id") or message.get("id"))
                error.diagnostic_recorded = True
                raise
        if name in ("help", "commands"):
            prefix = " ".join(args)
            return completed([r for r in self.grammar.rows.values() if r["name"].startswith(prefix)])
        if name in ("start", "stop", "status", "quit", "cmd"):
            raise CommandError("INVALID_ARGUMENT", "Use this command at the launcher or prompt")
        if name == "page list":
            return completed([p.describe() for p in self.pages.values() if p.connection])
        rid = opts.get("request-id") or message.get("id") or token()
        if not isinstance(rid,str) or not rid or len(rid.encode("utf8")) > 1024:
            raise CommandError("INVALID_ARGUMENT","Invalid request ID")
        if name in ("page new","page rename"):
            if "request-id" not in opts:
                return self.session_change(name,args,opts)
            key = digest(["session", name, args, opts.get("name")])
            if rid in self.jobs or rid in self.expired:
                previous = self.lookup(rid)
                if previous.key != key:
                    raise CommandError("REQUEST_CONFLICT","Request ID reused")
                return previous.receipt()
            self.job_capacity()
            job = self.jobs[rid] = Job(rid, None, key, "", None)
            job.internal = True  # Service-only page mutations do not enter the browser job stream.
            try:
                response = self.session_change(name,args,opts)
                job.page = self.pages[response["page"]]
                self.finish(job, "committed", response["result"])
            except Exception as error:
                self.record(job, name, error, "workbench.page_failed")
                self.finish(job, "failed", error=error_info(error))
            return job.receipt()
        if name.startswith("page "):
            if name == "page wait":
                p = self.pages.get(args[0]) or next((page for page in self.pages.values() if page.name == args[0]), None)
                if p and not p.connection:
                    return {"version":1, "protocolVersion":1, "status":"waiting", "page":p.id, "pageId":p.id}
            p = self.page_for(args[0])
            return completed(p.describe(), p.id)
        if name.startswith("job "):
            job = self.lookup(args[0])
            if shell and not job.shell:
                raise CommandError("ACCESS_DENIED", "Receipt unavailable over HTTP")
            if name == "job cancel" and not job.finished:
                if job.phase in ("executing","writing"):
                    raise CommandError("ALREADY_EXECUTING","Page has begun applying this command")
                self.finish(job,"cancelled",error={"code":"CANCELLED","message":"Cancelled before execution"})
            return job.receipt()
        if name.startswith("fs "):
            return self.filesystem_command(name,args,opts,cwd)
        if rid in self.expired:
            self.lookup(rid)
        previous = self.jobs.get(rid)
        untargeted = opts.get("deferred") and not selector and not opts.get("side")
        buffer = untargeted and not any(page.connection for page in self.pages.values())
        if previous:
            p = previous.page
            if (shell and not previous.shell or
                    selector != previous.selector and (not p or selector != p.id and (not selector or selector != p.name))):
                raise CommandError("REQUEST_CONFLICT","Request ID already used for another target")
        else:
            p = None if buffer else browser or self.page_for(selector)
        semantic = {k:v for k,v in opts.items() if k not in ("request-id","page","async","timeout","json")}
        key = digest([None if untargeted or not p else p.id,cwd,name,args,semantic])
        if previous:
            if previous.key != key:
                raise CommandError("REQUEST_CONFLICT","Request ID already used with different arguments")
            return previous.receipt()
        replaced = []
        if buffer:
            if self.pending_intent:
                replaced.append(self.pending_intent)
        elif opts.get("supersede"):
            replaced = [job for job in self.jobs.values() if job.page is p and job.navigation and
                        not job.finished and not job.superseded_by and job.side == opts.get("side")]
        self.job_capacity(replaced)
        job = Job(rid, p, key, selector, command_side(row,args,opts))
        job.interrupt = bool(row.get("interrupt"))
        job.navigation = navigation(row, opts)
        job.shell = bool(row.get("shell"))
        if row.get("output") and not opts.get("download") and (opts.get("out") or args[-1] != "download"):
            if browser:
                raise CommandError("ACCESS_DENIED","Use the terminal for server output")
            job.output = os.path.abspath(os.path.join(cwd,args[-1])), bool(opts.get("overwrite"))
        self.jobs[rid] = job
        for old in replaced:
            self.supersede(old, job)
        if buffer:
            self.pending_intent = job
        self.emit_job(job, "accepted")
        if "inputStart" not in row:
            self.prepare(job, row, name, args, opts, cwd, browser)
        elif opts.get("async"):
            job.preparing = True
            self.readers.submit(self.prepare, job, row, name, args, opts, cwd, browser)
        else:
            self.changed.release()
            try:
                self.prepare(job, row, name, args, opts, cwd, browser)
            finally:
                self.changed.acquire()
        return job.receipt()

    def record(self, job, name, error, event, **details):
        try:
            info = error_info(error)
            if "inputDiagnostic" in info:
                details["inputDiagnostic"] = info["inputDiagnostic"]
            self.log.write("error", event, name + " failed", error=error,
                           code=info["code"], operation=name, requestId=job.id,
                           page=job.page.id if job.page else None, side=job.side, **job.scope, **details)
        except Exception:
            pass  # A failed log sink must not change a receipt or leak its pinned inputs.

    def prepare(self, job, row, name, args, opts, cwd, browser):
        try:
            inputs = self.inputs(job,row,name,args,opts,cwd,browser) if "inputStart" in row else []
            with self.changed:
                if not job.finished:
                    job.payload = self.payload(job,name,args,opts,inputs)
                    job.phase = "queued"
        except Exception as error:
            with self.changed:
                if not job.finished:
                    self.record(job, name, error, "workbench.prepare_failed")
                    self.finish(job,"failed",error=error_info(error))
        finally:
            with self.changed:
                job.preparing = False
                self.changed.notify_all()

    def payload(self,job,name,args,opts,files):
        row = self.grammar.rows[name]
        data = {"id":job.id, "name":name, "args":args, "opts":{k:v for k,v in opts.items() if k != "text"},
                "files":files, "output":bool(row.get("output"))}
        if self.ir_pool and files:
            data["args"] = args[:row["inputStart"]]
            data["opts"].pop("name", None)
        side = command_side(row,args,opts)
        if side:
            data["side"] = side
        if "modes" in row:
            data["modes"] = row["modes"]
        if row.get("currentContext") or navigation(row, opts):
            data["currentContext"] = True
        return data

    def input_kind(self, page, name, path, opts):
        if name == "liberty load" or name == "files import" and re.search(r"\.lib(?:\.gz)?$", path, re.I):
            return "liberty"
        if self.ir_pool:
            implicit = name in NETLIST_COMMANDS and "text" in opts and "name" not in opts
            if page.netlist_ir and (name in NETLIST_COMMANDS or name == "files import") and (
                    implicit or re.search(r"\.s?v$", path, re.I)):
                return "netlist"
            if page.attachment_ir:
                if name in ATTACHMENT_COMMANDS:
                    return ATTACHMENT_COMMANDS[name]
                if name == "files import":
                    if path.lower().endswith((".timing", ".rpt", ".log", ".sta")):
                        return "timing"
                    if path.lower().endswith(".json"):
                        return "attachment-json"
            raise CommandError("UNAVAILABLE", "This page or file type does not support server IR")
        return None

    def input_limits(self, kind):
        limits = self.grammar.catalogue["inputTransfer"]
        return limits if kind == "liberty" else dict(limits, maxBytes=MAX_FILE_BYTES)

    def inputs(self, job, row, name, args, opts, cwd, browser):
        if self.ir_pool and not (job.page.liberty_ir and (
                name in ("liberty load", "files import") or
                job.page.netlist_ir and name in NETLIST_COMMANDS or
                job.page.attachment_ir and name in ATTACHMENT_COMMANDS)):
            raise CommandError("UNAVAILABLE", "This development server requires a compatible page")
        inputs, size = [], 0
        paths = args[row["inputStart"]:]
        for index, arg in enumerate(paths):
            if self.ir_pool and "\x00" in arg:
                raise CommandError("INVALID_ARGUMENT", "Invalid input name")
            with self.changed:
                if job.finished:
                    break
                path = browser.handles.get(arg) if browser and arg.startswith("ngb-file:") else os.path.join(cwd,arg)
                names = [os.path.basename(browser.handles.get(a,a) if browser else a) for a in paths]
            try:
                if not path:
                    raise CommandError("ACCESS_DENIED","File selection expired")
                kind = self.input_kind(job.page, name, path, opts)
                if self.ir_pool or (kind == "liberty" and "text" not in opts):
                    source_file = (InlineInput(names[index], opts["text"]) if "text" in opts else
                                   self.files.open_source(path, bool(browser), self.input_limits(kind)))
                    input_id = token()
                    if self.ir_pool:
                        compressed = kind == "liberty" and "text" not in opts and source_file.name.lower().endswith(".gz")
                        source_file = FileIrJob(self.ir_pool, source_file, input_id, kind, compressed)
                        descriptor = dict(source_file.metadata)
                        if kind == "netlist":
                            descriptor["serverRef"] = token()
                        if kind != "liberty":
                            size += descriptor["size"]
                    else:
                        descriptor = {"id":input_id,"size":source_file.size,
                                      "chunkBytes":self.grammar.catalogue["inputTransfer"]["chunkBytes"]}
                    with self.changed:
                        if job.finished or job.connection != job.page.connection:
                            source_file.close()
                            raise CommandError("CANCELLED","Input job is no longer active")
                        job.sources[input_id] = source_file
                    source = {"name":source_file.name, "source":descriptor}
                else:
                    source = {"name":arg,"text":opts["text"]} if "text" in opts else self.files.read(path,bool(browser))
                size += len(source.get("text","").encode())
                if size > MAX_BATCH_BYTES:
                    raise CommandError("FILE_LIMIT","Input batch too large")
                inputs.append(source)
            except Exception as error:
                with self.changed:
                    if job.finished:
                        break
                    shown = input_error(error,names[index]) if self.ir_pool else error
                    detail = error_info(shown)
                    if name == "files import" and detail["code"] not in ("ACCESS_DENIED","FILE_LIMIT","UNAVAILABLE"):
                        self.record(job, name, error, "workbench.read_failed", fileName=names[index])
                        inputs.append({"name":names[index],"error":detail})
                    elif self.ir_pool:
                        raise shown from error
                    elif name == "aig add" or (name == "design add" and job.page.context.get("mode") == "AIG"):
                        raise CommandError(detail["code"],detail["message"],files=[
                            {"name":basename,"status":"failed" if i == index else "uncommitted"} for i,basename in enumerate(names)]) from error
                    else:
                        raise
        return inputs

    def restore_open(self, page, request):
        ref = request.get("serverRef")
        saved = page.references.get(ref) if isinstance(ref, str) else None
        if not saved or saved[0] == page.connection or any(key in request for key in ("path", "text", "argv")):
            raise CommandError("ACCESS_DENIED", "Select the file again on this page")
        # Restoration runs before the ordinary poll loop. Keep it out of
        # command history and give the new connection just one active read.
        self.close_restore(page)
        restore = page.restore = Job(token(), page, None, page.id, None)
        restore.server_ref = ref
        self.changed.release()
        try:
            try:
                source = self.files.restore_source(saved[1], self.input_limits("netlist"))
                error = None
            except Exception as caught:
                source, error = None, caught
        finally:
            self.changed.acquire()
        if page.restore is not restore or page.connection != restore.connection:
            if source:
                source.close()
            raise CommandError("CANCELLED", "Restore was superseded")
        if page.references.get(ref) is not saved:
            if source:
                source.close()
            self.close_restore(page)
            raise CommandError("ACCESS_DENIED", "Saved file reference expired")
        if error is not None:
            self.close_restore(page)
            # The HTTP transport already records access denials.
            if error_info(error)["code"] != "ACCESS_DENIED":
                self.record(restore, "restore-open", error, "workbench.restore_failed",
                            fileName=os.path.basename(saved[1].selected))
            raise input_error(error, os.path.basename(saved[1].selected))
        input_id = token()
        reader = FileIrJob(self.ir_pool, source, input_id, "netlist")
        restore.sources[input_id] = reader
        restore.phase = "executing"
        restore.at = time.monotonic()
        return {"file": {"name": source.name, "source": dict(reader.metadata, serverRef=ref)}}

    def check_document(self, job, p):
        version = p.context.get("documentVersion")
        if not version or not job.version or job.version == version:
            return True
        name = job.payload["name"]
        if job.payload.get("currentContext"):
            return True
        error = CommandError("STALE_DOCUMENT","Target document changed before execution")
        try:
            self.record(job, name, error, "workbench.stale_document")
        except Exception:
            pass  # A logging failure must not leave the stale job deliverable.
        self.finish(job,"failed",error=error_info(error))
        return False

    def handle(self, b, admin, shell=False):
        if not isinstance(b,dict) or b.get("version") != 1:
            raise CommandError("PROTOCOL_VERSION","Expected protocol version 1")
        with self.changed:
            self.sweep()
            op = b.get("op")
            if self.stopping:
                raise CommandError("SERVER_STOPPING","Service is stopping")
            if admin or shell:
                if op == "command":
                    result = self.command(b, shell=shell)
                    result.setdefault("requestId",b.get("id") or token())
                    return result
                if op == "status":
                    job = self.lookup(b.get("id"))
                    if shell and not job.shell:
                        raise CommandError("ACCESS_DENIED", "Receipt unavailable over HTTP")
                    return job.receipt()
                raise CommandError("INVALID_ARGUMENT","Unknown control operation")
            if op == "join":
                if b.get("token") != self.pair:
                    raise CommandError("ACCESS_DENIED","Pair this browser")
                p = self.pages.get(b.get("page"))
                if not p or p.resume != b.get("resume") or (p.connection and not b.get("reload")):
                    p = self.new_page()
                else:
                    self.disconnect(p)
                p.context = {}  # Document versions start again in the new browser connection.
                p.event_versions.clear()
                p.liberty_ir = bool(self.ir_pool and type(b.get("libertyIr")) is int and b["libertyIr"] == 1)
                p.netlist_ir = p.liberty_ir and type(b.get("netlistIr")) is int and b["netlistIr"] == 1
                p.attachment_ir = p.liberty_ir and type(b.get("attachmentIr")) is int and b["attachmentIr"] == 1
                p.connection = token()
                p.seen = time.monotonic()
                if self.pending_intent:
                    self.pending_intent.page = p
                    self.pending_intent.connection = p.connection
                    self.pending_intent = None
                self.emit_page(p, "connected")
                identity = {"page":p.id, "connection":p.connection, "resume":p.resume, "cancelLane":True,
                            "eventsSubscribed":self.events.subscribed()}
                if type(b.get("libertyIr")) is int and b["libertyIr"] == 1:
                    identity["fileInput"] = "ir-v1" if self.ir_pool else "legacy"
                return identity
            p = self.pages.get(b.get("page"))
            if not p or not p.connection or p.connection != b.get("connection"):
                raise CommandError("PAGE_UNAVAILABLE","Page connection expired")
            p.seen = time.monotonic()
            if op == "leave":
                self.disconnect(p)
                return {}
            if op == "pulse":
                return {}
            if op == "context-update":
                self.update_context(b,p,require_version=True)
                return {}
            if op == "events-status":
                return {"eventsSubscribed":self.events.subscribed()}
            if op == "events-publish":
                return self.events.publish(b.get("event"), p.id)
            if op == "list":
                self.changed.release()
                try:
                    listing = self.files.list(b.get("path"), b.get("filter",""), b.get("number",1))
                finally:
                    self.changed.acquire()
                if p.connection != b.get("connection"):
                    raise CommandError("PAGE_UNAVAILABLE","Page connection expired")
                for entry in listing["entries"]:
                    if not entry["directory"]:
                        entry["handle"] = p.handle(os.path.join(listing["path"],entry["name"]))
                return listing
            if op == "import":
                name, _, opts, row = self.grammar.parse(b.get("argv"))
                if ("inputStart" not in row or (opts.get("page") and opts["page"] != p.id)
                        or (self.ir_pool and "text" in opts)):
                    raise CommandError("ACCESS_DENIED","Invalid picker action")
                return self.command(b,p)
            if op == "poll":
                self.update_context(b,p)
                return self.poll(b,p)
            if op in ("restore-open", "restore-ir", "restore-close"):
                if not p.netlist_ir:
                    raise CommandError("UNAVAILABLE", "Netlist restoration is unavailable")
                if op == "restore-open":
                    return self.restore_open(p, b)
                job = p.restore
                if (not job or job.server_ref != b.get("id") or not isinstance(b.get("inputId"), str)
                        or b["inputId"] not in job.sources):
                    raise CommandError("ACCESS_DENIED", "Restore is unavailable or expired")
                if op == "restore-close":
                    self.close_restore(p)
                    return {}
            else:
                job = self.lookup(b.get("id"))
            if job.page is not p:
                raise CommandError("ACCESS_DENIED","Job belongs to another page")
            if op == "status":
                return job.receipt()
            if op == "inputs" and job.phase in ("delivered","executing"):
                return {"files":p.publish_inputs(job.payload["files"], job.sources)}
            if op in ("input-chunk", "input-ir", "restore-ir"):
                if (op != "input-chunk") != bool(self.ir_pool):
                    raise CommandError("UNAVAILABLE", "Input protocol not enabled")
                if job.phase != "executing" or job.connection != p.connection:
                    raise CommandError("INVALID_STATE","Input delivery no longer active")
                input_id = b.get("inputId")
                source = job.sources.get(input_id) if isinstance(input_id,str) else None
                if source is None:
                    raise CommandError("ACCESS_DENIED","Input belongs to another request or expired")
                offset = b.get("offset")
                if op == "input-chunk" and (type(offset) is not int or offset < 0 or offset > source.size):
                    raise CommandError("INVALID_ARGUMENT","Invalid input byte offset")
                self.changed.release()
                try:
                    try:
                        result = source.read_frame(b.get("index")) if self.ir_pool else source.read_chunk(offset)
                        error = None
                    except Exception as caught:
                        result, error = None, caught
                finally:
                    self.changed.acquire()
                if job.finished or p.connection != b.get("connection") or job.sources.get(input_id) is not source:
                    raise CommandError("CANCELLED","Input job is no longer active")
                if error is not None:
                    info = error_info(error)
                    if "inputDiagnostic" in info or info["code"] not in ("INVALID_STATE", "INVALID_ARGUMENT"):
                        if info["code"] != "ACCESS_DENIED":
                            event = "workbench.restore_failed" if op == "restore-ir" else "workbench.input_failed"
                            self.record(job, op, error, event, fileName=source.name)
                        # The browser acknowledges the complete mixed batch.
                        # A single failed source must not finalize that receipt.
                        job.sources.pop(input_id,None)
                        try:
                            source.close()
                        except Exception:
                            pass
                        if op == "restore-ir":
                            self.close_restore(p)
                        if self.ir_pool:
                            raise input_error(error, source.name)
                    raise error
                return result
            if op == "grant":
                if job.phase != "delivered":
                    return {"granted":job.phase == "executing"}
                self.update_context(b,p)
                if not self.check_document(job,p):
                    return {"granted":False}
                if job.payload.get("currentContext"):
                    job.bind_scope(p)
                job.phase = "executing"
                return {"granted":True}
            if op == "picker-files" and job.phase == "executing" and job.payload["name"] == "files submit":
                if job.preparing:
                    raise CommandError("ACCESS_DENIED","Picker input preparation is already active")
                name,args,opts,row = self.grammar.parse(b.get("argv"))
                if "inputStart" not in row or "text" in opts or opts.get("page",p.id) != p.id:
                    raise CommandError("ACCESS_DENIED","Invalid picker action")
                self.close_sources(job)
                job.preparing = True
                self.changed.release()
                try:
                    files = self.inputs(job,row,name,args,opts,self.files.default_path,p)
                except Exception:
                    with self.changed:
                        self.close_sources(job)
                    raise
                finally:
                    self.changed.acquire()
                    job.preparing = False
                    if job.finished or p.connection != b.get("connection"):
                        raise CommandError("CANCELLED","Picker job is no longer active")
                return self.payload(job,name,args,opts,p.publish_inputs(files, job.sources))
            if op == "ack":
                if job.phase == "writing":
                    self.changed.wait_for(lambda: job.finished)
                if job.finished:
                    return job.receipt()
                if job.phase == "executing":
                    if "error" in b and (not isinstance(b["error"], dict) or
                                         not isinstance(b["error"].get("code"), str) or not b["error"]["code"]):
                        raise CommandError("INVALID_ARGUMENT","Expected a command error code")
                    self.update_context(b,p)
                    return self.ack(job,b,p)
            raise CommandError("INVALID_STATE","Unexpected page operation")

    def update_context(self,body,page,require_version=False):
        if "context" not in body and not require_version:
            return
        context = body.get("context")
        if not isinstance(context,dict) or (require_version and "documentVersion" not in context):
            raise CommandError("INVALID_ARGUMENT","Expected a document context")
        version = context.get("documentVersion",0)
        if type(version) is not int or not 0 <= version <= 9007199254740991:
            raise CommandError("INVALID_ARGUMENT","Expected a document version")
        old = page.context
        if version < old.get("documentVersion",0):
            return
        fields = ("mode", "source", "documentVersion", "moduleName", "occurrence", "pair",
                  "activeSide", "graphId", "documentId")
        page.context = {key:context[key] for key in fields if key in context}
        picker = context.get("pickerState")
        page.context["pickerState"] = picker if picker in ("open", "selected", "busy") else "closed"
        if any(old.get(key) != page.context.get(key) for key in ("documentVersion","mode","moduleName","activeSide")):
            self.emit_page(page, "context")

    def poll(self,b,p):
        lane = b.get("lane")
        if lane not in (None,"cancel","work"):
            raise CommandError("INVALID_ARGUMENT","Invalid poll lane")
        key = (p.id,lane)
        def next_job():
            return next((j for j in self.jobs.values() if j.page is p and not j.finished and
                         (lane is None or j.interrupt == (lane == "cancel"))),None)
        job = next_job()
        events_generation = self.events.snapshot()[0]
        events_changed = p.event_versions.get(lane, 0) != events_generation
        wait = min(8, max(0, int(b.get("waitMs") or 0) / 1000.0))
        if (not job or job.phase == "reading") and not events_changed and wait and key not in self.polling and len(self.polling) < 16:
            self.polling.add(key)
            try:
                def deliverable():
                    queued = next_job()
                    return (p.connection != b["connection"] or (queued and queued.phase != "reading") or
                            self.events.generation != events_generation)
                self.changed.wait_for(deliverable, wait)
            finally:
                self.polling.discard(key)
            if p.connection != b["connection"]:
                raise InterruptedWorkbenchPoll()
            job = next_job()
        generation, subscribed = self.events.snapshot()
        p.event_versions[lane] = generation
        if not job or job.phase not in ("queued","delivered") or not self.check_document(job,p):
            return {"name":p.name, "eventsSubscribed":subscribed}
        job.phase = "delivered"
        return {"name":p.name, "job":dict(job.payload, hasInputs=bool(job.payload["files"]), files=[]),
                "eventsSubscribed":subscribed}

    def ack(self,job,b,p):
        job.version = p.context.get("documentVersion", job.version)
        result = b.get("result")
        error = b.get("error")
        if not error and job.output:
            job.phase = "writing"
            self.changed.release()
            try:
                result = self.files.output(job.output[0],result["text"],job.output[1])
            except Exception as exc:
                self.record(job, job.payload["name"], exc, "workbench.export_failed")
                error = error_info(exc)
            finally:
                self.changed.acquire()
        if error:
            status = "cancelled" if error.get("code") == "CANCELLED" else "failed"
        else:
            status = "partial" if isinstance(result,dict) and result.get("partial") else "committed"
        self.finish(job,status,result,error)
        return job.receipt()


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
