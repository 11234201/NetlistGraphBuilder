#!/usr/bin/env python3
"""Optional Linux Yosys reference Provider; standard library only, read-only RPC."""
import argparse
import collections
import datetime
import hmac
import http.server
import itertools
import json
import os
import queue
import re
from pathlib import Path
import signal
import sys
import threading
import time
import traceback
from urllib.parse import parse_qs, urlsplit

from yosys_dto import identity, mapping, module_dto, object_ref, packed_range, parameters, resolve_occurrence
from yosys_session import Quote, YosysSession, YosysSessionError
from yosys_trace_projection import project_trace_module
from snapshot_extension import catalogue, historical_info, prepare_mapping, revision_mapping

PROTOCOL = "ngb-provider/1.0"
MAX_BYTES = 32 * 1024 * 1024
MAX_SNAPSHOTS = 16
MAX_CONCURRENT_READS = 8
MAX_NODES = 50000
MAX_TRACE_VISITS = 1000000
ERRORS = dict(PROVIDER_UNREACHABLE=-32001, PROVIDER_TIMEOUT=-32002, PROVIDER_BUSY=-32003,
              PROVIDER_UNAUTHORIZED=-32004, STALE_REVISION=-32005, OBJECT_NOT_FOUND=-32006,
              BUDGET_EXCEEDED=-32007, CANCELLED=-32008)
PASSES = {"hierarchy", "proc", "opt", "techmap", "abc", "abc_clean"}
_log_secret = ""


class ProviderError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def diagnostic(operation, error, level="error", **context):
    # Do not log Yosys stdout, design snapshots, input RTL, HTTP bodies or tokens.
    def safe(value, limit):
        return value.replace(_log_secret, "[redacted]")[:limit] if _log_secret else value[:limit]
    original = dict(name=type(error).__name__, message=safe(str(error), 2048), code=getattr(error, "code", "adapter.failed"),
                    stack=safe("".join(traceback.format_exception(type(error), error, error.__traceback__)), 4096))
    if error.__cause__:
        original["cause"] = dict(name=type(error.__cause__).__name__, message=safe(str(error.__cause__), 2048))
    rollback_error = getattr(error, "rollback_error", None)
    if rollback_error is not None:
        original["rollbackError"] = dict(name=type(rollback_error).__name__,
                                        message=safe(str(rollback_error), 1024))
    details = dict(operation=operation, code=original["code"], error=original, **context)
    try:
        print(json.dumps(dict(time=datetime.datetime.now(datetime.timezone.utc).isoformat(), level=level,
              runtime="yosys-adapter", pid=os.getpid(), event=original["code"], message="Yosys adapter diagnostic", details=details)), file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass  # A log sink failure cannot mask the owned operation failure.


class Provider:
    def __init__(self, binary, rtl, top):
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*", top):
            raise ValueError("The reference adapter requires a plain top-module identifier")
        self.session, self.top = YosysSession(binary), top
        self.design_id = "yosys-reference"
        # Serialize live session operations. Selection does not change published
        # snapshots, so only a pass needs to block new snapshot readers.
        self.owner_lock = threading.Lock()
        self.lock = threading.Lock()
        self.snapshots = collections.OrderedDict()
        self.revision = 0
        self.events = collections.deque(maxlen=128)
        self.changed = threading.Condition()
        self.requests = {}
        self.request_lock = threading.Lock()
        self.graph_reads = threading.BoundedSemaphore(MAX_CONCURRENT_READS)
        self.trace_delay_ms = 0
        self.closed = False
        try:
            self.session.run("read_verilog " + Quote(str(Path(rtl).resolve())))
            self._snapshot("read_verilog")
        except Exception:
            self.session.close()
            raise

    def _snapshot(self, pass_name):
        raw, stats = self.session.snapshot(self.top)
        if self.top not in raw.get("modules", {}):
            raise ProviderError("OBJECT_NOT_FOUND", "Top module was not present in the Yosys snapshot")
        process_count = sum(module.get("num_processes", 0) for module in stats.get("modules", {}).values())
        revision = self.revision + 1
        snapshot = dict(raw=raw, rawStats=stats, rawProcessCount=process_count, revision=revision, pass_name=pass_name,
                        designId=self.design_id, updatedAt=datetime.datetime.now(datetime.timezone.utc).isoformat())
        snapshot["pass"] = pass_name
        with self.changed:
            self.snapshots[revision] = snapshot
            while len(self.snapshots) > MAX_SNAPSHOTS:
                self.snapshots.popitem(last=False)
            self.revision = revision
            self.events.append(dict(type="revision.changed", eventId=revision, designId=self.design_id,
                                    newRevision=revision, changeSummary="Yosys pass " + pass_name, cellMappingAvailable=revision > 1))
            self.changed.notify_all()

    def run_pass(self, name, hold_ms=0):
        if name not in PASSES or type(hold_ms) is not int or not 0 <= hold_ms <= 2000:
            raise ValueError("Unsupported owner pass or hold budget")
        with self.owner_lock, self.lock:
            if hold_ms:
                time.sleep(hold_ms / 1000)
            command = {"hierarchy": "hierarchy -top " + self.top, "abc_clean": "abc; clean"}.get(name, name)
            self.session.run("select -clear; " + command)
            self._snapshot(name)
            return self.snapshot_summary(self.snapshots[self.revision])

    def snapshot_summary(self, snapshot):
        return dict(designId=self.design_id, sourceRevision=snapshot["revision"], sourcePass=snapshot["pass"],
                    rawProcessCount=snapshot["rawProcessCount"], derivation=["hierarchy", "proc"],
                    moduleNames=sorted(snapshot["raw"]["modules"]), updatedAt=snapshot["updatedAt"])

    def get_snapshot(self, revision, retained=None):
        snapshots = self.snapshots if retained is None else retained
        if type(revision) is not int or revision not in snapshots:
            raise ProviderError("STALE_REVISION", "Requested Yosys snapshot is unavailable")
        return snapshots[revision]

    def rpc(self, method, params, request_id=None):
        if not isinstance(params, dict):
            raise ValueError("Provider params must be an object")
        if method == "provider.getCapabilities":
            return dict(protocol=PROTOCOL, protocolVersion="1.0", providerName="Yosys reference adapter",
                        capabilities=["hierarchy", "moduleGraph", "traceCone", "tracePath", "revisionEvents", "revisionSnapshots", "cellMapping"],
                        readOnly=True, limits=dict(maxNodes=MAX_NODES, maxDepth=64, maxResponseBytes=MAX_BYTES))
        if method == "design.cancelRequest":
            with self.request_lock:
                event = self.requests.get(str(params.get("requestId")))
                if event:
                    event.set()
            return dict(cancelled=event is not None)
        # Admission and publication share a short critical section. A reader
        # never takes the live Yosys lock. A later write cannot publish before
        # we pin the revision and the matching (bounded) catalogue of references.
        with self.changed:
            if self.closed:
                raise ProviderError("CANCELLED", "Provider is shutting down")
            if self.lock.locked():
                raise ProviderError("PROVIDER_BUSY", "Yosys is executing a pass; retry the read-only request")
            current, retained = self.revision, self.snapshots.copy()
        if method == "design.getInfo":
            return historical_info(retained[current], self.top)
        if method == "design.listRevisions":
            return catalogue(params, self.design_id, self.top, current, retained, ProviderError)
        if method == "design.getRevisionMapping":
            key, cancelled = str(request_id), threading.Event()
            with self.request_lock:
                if self.closed:
                    raise ProviderError("CANCELLED", "Provider is shutting down")
                if key in self.requests or len(self.requests) >= MAX_CONCURRENT_READS:
                    raise ProviderError("PROVIDER_BUSY", "Snapshot mapping request capacity reached")
                self.requests[key] = cancelled
            try:
                scopes, snapshots = prepare_mapping(params, self.design_id,
                    lambda rev: self.get_snapshot(rev, retained), ProviderError)
                del retained
                result = revision_mapping(scopes, snapshots, cancelled, ProviderError)
            finally:
                with self.request_lock:
                    self.requests.pop(key, None)
            # Honor a cancellation accepted while assembling the final group.
            if cancelled.is_set():
                raise ProviderError("CANCELLED", "Snapshot mapping request cancelled")
            return result
        if params.get("designId") != self.design_id:
            raise ProviderError("OBJECT_NOT_FOUND", "Unknown design identity")
        if method == "events.subscribe":
            return dict(subscribed=True, designId=self.design_id, sourceRevision=current)
        snapshot = self.get_snapshot(params.get("revision"), retained)
        del retained
        if method == "design.getHierarchy":
            return self.hierarchy(snapshot, params)
        name, occurrence = params.get("moduleName"), params.get("occurrencePath", [])
        root = params.get("rootModuleName", self.top)
        if root not in snapshot["raw"]["modules"]:
            raise ProviderError("OBJECT_NOT_FOUND", "Unknown hierarchy root")
        if name not in snapshot["raw"]["modules"] or not isinstance(occurrence, list) or len(occurrence) > 64:
            raise ProviderError("OBJECT_NOT_FOUND", "Unknown module or occurrence")
        if (occurrence or "rootModuleName" in params) and resolve_occurrence(snapshot, root, occurrence)[0] != name:
            raise ProviderError("OBJECT_NOT_FOUND", "Module does not match the requested occurrence")
        if method == "design.getModuleGraph":
            dto = module_dto(snapshot, name, occurrence)
            if "rootModuleName" in params:
                dto["rootModuleName"] = root
            if params.get("includeLeafCells") is False:
                keep = {cell["canonicalId"] for cell in dto["cells"] if cell["isHinst"]}
                dto["cells"] = [cell for cell in dto["cells"] if cell["canonicalId"] in keep]
                dto["connections"] = [item for item in dto["connections"] if item["cellId"] in keep]
            return dto
        if method == "design.traceSubgraph":
            return self.trace(snapshot, params)
        if method == "timing.getOverlay":
            # Yosys performs no STA. Report an empty, versioned overlay and
            # never invent Slack values for a real synthesized design.
            result = dict(designId=self.design_id, sourceRevision=snapshot["revision"], moduleName=name, occurrencePath=occurrence,
                          staRunId="yosys-no-sta-rev-" + str(snapshot["revision"]), corner=params["corner"], mode=params["mode"],
                          unit="ns", records=[], paths=[])
            if "rootModuleName" in params:
                result["rootModuleName"] = root
            return result
        raise ValueError("Unknown provider method")

    def hierarchy(self, snapshot, params):
        parent = params.get("parentOccurrencePath", [])
        if not isinstance(parent, list) or len(parent) > 64:
            raise ValueError("Invalid hierarchy occurrence budget")
        depth, limit = params.get("depth", 1), params.get("limit", 100)
        if type(depth) is not int or not 1 <= depth <= 64 or type(limit) is not int or not 1 <= limit <= 100000:
            raise ValueError("Invalid hierarchy query budget")
        root = params.get("rootModuleName", self.top)
        if root not in snapshot["raw"]["modules"]:
            raise ProviderError("OBJECT_NOT_FOUND", "Unknown hierarchy root")
        module, ancestors = resolve_occurrence(snapshot, root, parent)
        queue = collections.deque([(module, parent, ancestors, 0)])
        nodes, modules, traversal_limited = [], snapshot["raw"]["modules"], False
        while queue and len(nodes) < 100000:
            name, path, chain, level = queue.popleft()
            for key, cell in sorted(modules[name].get("cells", {}).items()):
                target = modules.get(cell["type"])
                if target is None:
                    continue
                if len(nodes) >= 100000:
                    traversal_limited = True
                    break
                child_count = sum(item["type"] in modules for item in target.get("cells", {}).values())
                cycle = cell["type"] in chain
                nodes.append(dict(identity(key), moduleName=cell["type"], canonicalPath=path + [key], childCount=child_count,
                                  leafCount=len(target.get("cells", {})) - child_count, isCycle=cycle,
                                  parameterBinding=parameters(cell.get("parameters", {}))))
                if level + 1 < depth and not cycle:
                    queue.append((cell["type"], path + [key], chain + [cell["type"]], level + 1))
        cursor = params.get("cursor")
        if cursor is not None and (not isinstance(cursor, str) or not re.fullmatch(r"[0-9]{1,6}", cursor)):
            raise ValueError("Invalid hierarchy cursor")
        offset = 0 if cursor is None else int(cursor)
        if offset < 0 or offset > len(nodes):
            raise ValueError("Invalid hierarchy cursor")
        page = nodes[offset:offset + limit]
        has_page = offset + len(page) < len(nodes)
        more = has_page or bool(queue) or traversal_limited
        result = dict(designId=self.design_id, sourceRevision=snapshot["revision"], nodes=page, truncated=more,
                      nextCursor=str(offset + len(page)) if has_page else None)
        if "rootModuleName" in params:
            result["rootModuleName"] = root
        return result

    def trace(self, snapshot, params):
        if "through" in params and (not isinstance(params["through"], list) or params["through"]):
            raise ValueError("Ordered path checkpoints are not supported by this adapter")
        request_id = str(params["requestId"])
        cancelled = threading.Event()
        with self.request_lock:
            if self.closed:
                raise ProviderError("CANCELLED", "Provider is shutting down")
            if request_id in self.requests:
                raise ValueError("Trace request identity is already active")
            if len(self.requests) >= MAX_CONCURRENT_READS:
                raise ProviderError("PROVIDER_BUSY", "Trace request capacity reached")
            self.requests[request_id] = cancelled
        try:
            if cancelled.wait(self.trace_delay_ms / 1000):
                raise ProviderError("CANCELLED", "Trace request cancelled")
            budget = params.get("maxNodes")
            if type(budget) is not int or not 1 <= budget <= MAX_NODES:
                raise ValueError("Invalid trace node budget")
            module_name, occurrence = params["moduleName"], params["occurrencePath"]
            raw = snapshot["raw"]["modules"][module_name]
            cells = raw.get("cells", {})
            drivers, loads = {}, {}
            for key, cell in cells.items():
                for pin, bits in cell.get("connections", {}).items():
                    direction = cell.get("port_directions", {}).get(pin, "unknown")
                    for bit in bits:
                        if type(bit) is int:
                            if direction in ("output", "inout"):
                                drivers.setdefault(bit, set()).add(key)
                            if direction in ("input", "inout"):
                                loads.setdefault(bit, set()).add(key)
            visits = [0]
            def projection_checkpoint(cost=1):
                if cancelled.is_set():
                    raise ProviderError("CANCELLED", "Trace request cancelled")
                visits[0] += cost
                if visits[0] > MAX_TRACE_VISITS:
                    raise ProviderError("BUDGET_EXCEEDED", "Trace connectivity work budget exceeded")

            def neighbors(key, downstream):
                result = set()
                for pin, bits in cells[key].get("connections", {}).items():
                    direction = cells[key].get("port_directions", {}).get(pin, "unknown")
                    if direction not in (("output", "inout") if downstream else ("input", "inout")):
                        continue
                    for bit in bits:
                        candidates = (loads if downstream else drivers).get(bit, ())
                        projection_checkpoint(len(candidates))
                        result.update(candidates)
                return result

            def signal_lanes(ref):
                key = ref["canonicalId"]
                wire = raw.get("ports", {}).get(key) if ref["kind"] == "port" else raw.get("netnames", {}).get(key) or raw.get("ports", {}).get(key)
                if not wire:
                    raise ProviderError("OBJECT_NOT_FOUND", "Trace root was not found")
                bits = wire["bits"]
                bounds = packed_range(wire)
                start, stop = 0, len(bits)
                chosen = ref.get("signalSpan")
                if chosen:
                    left, right = chosen.get("left"), chosen.get("right")
                    if (not bounds or chosen.get("signalId") != key or type(left) is not int or type(right) is not int or
                        min(left, right) < min(bounds.values()) or max(left, right) > max(bounds.values())):
                        raise ProviderError("OBJECT_NOT_FOUND", "Trace signal span is not present")
                    start, last = sorted((abs(left - bounds["lsb"]), abs(right - bounds["lsb"])))
                    stop = last + 1
                step = -1 if bounds and bounds["msb"] < bounds["lsb"] else 1
                for position in range(start, stop):
                    projection_checkpoint()
                    yield bits[position], bounds["lsb"] + step * position if bounds else None

            def roots(refs, role="both"):
                result = set()
                for ref in refs:
                    key = ref["canonicalId"]
                    if ref.get("moduleName") != module_name or ref.get("occurrencePath") != occurrence:
                        raise ProviderError("OBJECT_NOT_FOUND", "Trace root belongs to another module occurrence")
                    if ref["kind"] in ("cell", "pin"):
                        if key not in cells:
                            raise ProviderError("OBJECT_NOT_FOUND", "Trace cell identity was not found")
                        if ref["kind"] == "pin":
                            cell = cells[key]
                            formal = set(cell.get("connections", {})) | set(cell.get("port_directions", {})) | set(snapshot["raw"]["modules"].get(cell["type"], {}).get("ports", {}))
                            if ref.get("terminalId") not in formal:
                                raise ProviderError("OBJECT_NOT_FOUND", "Trace pin identity was not found")
                        result.add(key)
                    else:
                        if ref["kind"] not in ("net", "port"):
                            raise ProviderError("OBJECT_NOT_FOUND", "Unsupported trace root kind")
                        for bit, _ in signal_lanes(ref):
                            if role in ("both", "end"):
                                projection_checkpoint(len(drivers.get(bit, ())))
                                result.update(drivers.get(bit, ()))
                            if role in ("both", "start"):
                                projection_checkpoint(len(loads.get(bit, ())))
                                result.update(loads.get(bit, ()))
                return result

            cell_budget = budget - len(raw.get("ports", {}))
            if cell_budget < 0:
                raise ProviderError("BUDGET_EXCEEDED", "Trace budget cannot include the module interface")
            selected, truncated = set(), False
            if params["queryKind"] == "path":
                starts, ends = roots(params["starts"], "start"), roots(params["ends"], "end")
                queue, previous, found = collections.deque(sorted(starts)), {key: None for key in starts}, None
                while queue and len(previous) <= budget:
                    if cancelled.is_set():
                        raise ProviderError("CANCELLED", "Trace request cancelled")
                    current = queue.popleft()
                    if current in ends:
                        found = current
                        break
                    for next_key in sorted(neighbors(current, True)):
                        if next_key not in previous:
                            if len(previous) >= budget:
                                truncated = True
                                break
                            previous[next_key] = current
                            queue.append(next_key)
                path_end = found
                while found is not None:
                    path_start = found
                    selected.add(found)
                    found = previous[found]
                truncated |= bool(queue and not selected)
            else:
                role = "end" if params["faninDepth"] > 0 and not params["fanoutDepth"] else "start" if params["fanoutDepth"] > 0 and not params["faninDepth"] else "both"
                seeds = roots(params["roots"], role)
                # Ports count toward the response limit. Reserve space for
                # roots before admitting neighbors in either direction.
                selected = set(sorted(seeds)[:cell_budget])
                truncated = len(selected) < len(seeds)
                origin = set(selected)
                for downstream, depth in ((False, params["faninDepth"]), (True, params["fanoutDepth"])):
                    if type(depth) is not int or not 0 <= depth <= 64:
                        raise ValueError("Invalid trace depth budget")
                    frontier = set(origin)
                    visited = set(origin)
                    for _ in range(depth):
                        if cancelled.is_set():
                            raise ProviderError("CANCELLED", "Trace request cancelled")
                        candidates = {item for key in frontier for item in neighbors(key, downstream)} - visited
                        fresh = candidates - selected
                        accepted = set(sorted(fresh)[:cell_budget - len(selected)])
                        truncated |= len(accepted) < len(fresh)
                        selected.update(accepted)
                        # A cell reached in both directions occupies one slot.
                        frontier = candidates & selected
                        visited.update(frontier)
                        if not frontier:
                            break
            dto = module_dto(snapshot, module_name, occurrence)
            if "rootModuleName" in params:
                dto["rootModuleName"] = params["rootModuleName"]
            if len(selected) > cell_budget:
                selected = set(sorted(selected)[:cell_budget]); truncated = True

            def matched_roots(refs, matches):
                # Emit only connected runs, in the declaration's original
                # direction. A scalar retains its exact unqualified identity.
                for ref in refs:
                    if ref["kind"] not in ("port", "net"):
                        continue
                    right = None
                    for bit, index in itertools.chain(signal_lanes(ref), [(None, None)]):
                        if type(bit) is int and matches(bit):
                            if index is None:
                                yield ref
                                break
                            if right is None:
                                right = index
                            left = index
                        elif right is not None:
                            yield dict(ref, signalSpan=dict(signalId=ref["canonicalId"], left=left, right=right))
                            right = None

            def path_roots():
                if selected:
                    yield from matched_roots(params["starts"], lambda bit: path_start in loads.get(bit, ()))
                    yield from matched_roots(params["ends"], lambda bit: path_end in drivers.get(bit, ()))
                    return
                # Zero-cell paths need a shared physical bit. Equal constants
                # and unrelated alternative endpoints cannot prove a path.
                def wires(refs, direction):
                    return [ref for ref in refs if ref["kind"] == "net" or (
                        ref["kind"] == "port" and raw["ports"][ref["canonicalId"]]["direction"] == direction)]
                starts, ends = wires(params["starts"], "input"), wires(params["ends"], "output")
                shared = {bit for ref in starts for bit, _ in signal_lanes(ref) if type(bit) is int}
                shared.intersection_update(bit for ref in ends for bit, _ in signal_lanes(ref))
                if shared:
                    yield from matched_roots(starts + ends, shared.__contains__)

            signal_roots = params["roots"] if params["queryKind"] == "cone" else path_roots()
            dto = project_trace_module(dto, selected, signal_roots, projection_checkpoint)
            boundaries = [dict(objectRef=object_ref(item["canonicalId"], "cell", module_name, occurrence),
                               reason="blackbox" if item.get("blackbox") else "unsupported")
                          for item in dto["cells"] if item["isHinst"] and params.get("crossHierarchy")]
            if boundaries:
                dto["diagnostics"].append(dict(severity="warning", code="yosys.trace-hierarchy-boundary",
                    message="This reference adapter returns module-local traces with explicit hierarchy boundaries"))
            result = dict(designId=self.design_id, sourceRevision=snapshot["revision"], module=dto,
                          boundaries=boundaries, truncated=truncated)
            if "rootModuleName" in params:
                result["rootModuleName"] = params["rootModuleName"]
        finally:
            with self.request_lock:
                self.requests.pop(request_id, None)
        # Close the cancellation window before publishing a successful DTO.
        # An original failure still propagates unchanged through the finally.
        if cancelled.is_set():
            raise ProviderError("CANCELLED", "Trace request cancelled")
        return result

    def select(self, module, key, provenance=None, gui=False):
        with self.owner_lock:
            valid_id = lambda value: isinstance(value, str) and 0 < len(value) <= 65536 and not any(char in value for char in "\r\n\0")
            if not valid_id(module) or not valid_id(key):
                raise ValueError("Invalid Yosys selection identity")
            if gui or provenance is not None:
                required = {"designId", "documentRevision", "rootModuleName", "occurrencePath", "moduleName", "kind",
                            "documentId", "referenceDocumentId", "side", "pageId"}
                if not isinstance(provenance, dict) or not required.issubset(provenance) or set(provenance) - required - {"terminalId", "signalSpan", "uiLocalId", "uiKind"}:
                    raise ValueError("GUI selection requires complete source provenance")
                if any(not valid_id(provenance[field]) for field in ("designId", "rootModuleName", "moduleName", "kind", "documentId", "referenceDocumentId", "pageId")) or \
                        provenance["side"] not in (None, "A", "B") or not re.fullmatch(r"p[1-9][0-9]*", provenance["pageId"]):
                    raise ValueError("Invalid GUI selection source provenance")
                revision = provenance["documentRevision"]
                if type(revision) is not int or not 1 <= revision <= 9007199254740991:
                    raise ValueError("GUI selection requires a valid source revision")
                if provenance["designId"] != self.design_id or provenance["documentId"] != provenance["referenceDocumentId"]:
                    raise ProviderError("OBJECT_NOT_FOUND", "Selected object belongs to another design document")
                if revision != self.revision:
                    raise ProviderError("STALE_REVISION", "GUI selection does not belong to the live Yosys revision")
                occurrence = provenance["occurrencePath"]
                if not isinstance(occurrence, list) or len(occurrence) > 64 or not all(valid_id(part) for part in occurrence):
                    raise ValueError("Invalid GUI selection occurrence")
                if module != provenance["moduleName"]:
                    raise ProviderError("OBJECT_NOT_FOUND", "Selected object belongs to another module")
                try:
                    resolved = resolve_occurrence(self.snapshots[self.revision], provenance["rootModuleName"], occurrence)[0]
                except KeyError as error:
                    raise ProviderError("OBJECT_NOT_FOUND", "Selected occurrence is not present") from error
                if resolved != module:
                    raise ProviderError("OBJECT_NOT_FOUND", "Selected module does not match its occurrence")
            raw = self.snapshots[self.revision]["raw"]["modules"].get(module)
            if raw is None:
                raise ProviderError("OBJECT_NOT_FOUND", "Selected module is not present")
            names = set(raw.get("cells", {})) | set(raw.get("netnames", {})) | set(raw.get("ports", {}))
            if key not in names:
                for prefix in ("cell:", "hinst:", "port:", "net:"):
                    if key.startswith(prefix) and key[len(prefix):] in names:
                        key = key[len(prefix):]
                        break
            if key not in names:
                raise ProviderError("OBJECT_NOT_FOUND", "Selected object is not present")
            if provenance is not None:
                kind = provenance["kind"]
                if any(not valid_id(provenance[field]) for field in ("uiLocalId", "uiKind") if field in provenance):
                    raise ValueError("Invalid UI selection identity")
                if kind in ("cell", "pin"):
                    cell = raw.get("cells", {}).get(key)
                    if cell is None:
                        raise ProviderError("OBJECT_NOT_FOUND", "Selected cell is not present")
                    terminal = provenance.get("terminalId")
                    if kind == "pin" and terminal is None or terminal is not None and (not valid_id(terminal) or terminal not in cell.get("connections", {})):
                        raise ProviderError("OBJECT_NOT_FOUND", "Selected cell terminal is not present")
                elif kind == "net":
                    if key not in raw.get("netnames", {}) or "terminalId" in provenance:
                        raise ProviderError("OBJECT_NOT_FOUND", "Selected net is not present")
                elif kind in ("port", "input", "output"):
                    port = raw.get("ports", {}).get(key)
                    if port is None or kind != "port" and port.get("direction") != kind or "terminalId" in provenance:
                        raise ProviderError("OBJECT_NOT_FOUND", "Selected port is not present")
                else:
                    raise ProviderError("OBJECT_NOT_FOUND", "Selection is a display object without a Yosys source object")
                selected_span = provenance.get("signalSpan")
                if selected_span is not None:
                    wire = raw.get("netnames", {}).get(key) or raw.get("ports", {}).get(key)
                    bounds = packed_range(wire) if wire is not None else None
                    if kind not in ("net", "port", "input", "output") or not isinstance(selected_span, dict) or set(selected_span) != {"signalId", "left", "right"} or \
                            selected_span["signalId"] != key or bounds is None or any(type(selected_span[index]) is not int or
                            not min(bounds.values()) <= selected_span[index] <= max(bounds.values()) for index in ("left", "right")):
                        raise ProviderError("OBJECT_NOT_FOUND", "Selected signal interval is not present")
            def validate(result):
                if not sum(item.get("num_cells", 0) + item.get("num_wires", 0) + item.get("num_processes", 0) for item in result["modules"].values()):
                    raise ProviderError("OBJECT_NOT_FOUND", "Object exists only in the derived snapshot, not the live source stage")
            result = self.session.select(module, key, validate=validate)
            if provenance is not None and provenance.get("signalSpan") is not None:
                result["requestedSignalSpan"] = dict(provenance["signalSpan"])
            return result

    def close(self):
        self.closed = True
        with self.request_lock:
            for event in self.requests.values():
                event.set()
        with self.changed:
            self.changed.notify_all()
        with self.owner_lock, self.lock:
            self.session.close()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *_):
        pass

    def authorized(self):
        if (self.client_address[0] != "127.0.0.1" or self.headers.get("Host") != "127.0.0.1:" + str(self.server.server_port) or
            (self.headers.get("Origin") and self.headers.get("Origin") != "http://127.0.0.1:" + str(self.server.server_port))):
            self.respond(403, dict(error="Loopback same-origin access required"))
            return False
        value = self.headers.get("Authorization", "")
        if not hmac.compare_digest(value.encode(), ("Bearer " + self.server.token).encode()):
            self.respond(401, dict(error="Provider authorization required"))
            return False
        return True

    def respond(self, status, value):
        body = json.dumps(value, separators=(",", ":")).encode("utf8")
        if len(body) > MAX_BYTES:
            status, body = 413, b'{"error":"Provider response budget exceeded"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def do_POST(self):
        if not self.authorized():
            return
        request = {}
        try:
            if self.path != "/rpc" or self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
                raise ValueError("Invalid provider RPC request")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BYTES:
                raise ValueError("Invalid provider RPC byte budget")
            self.connection.settimeout(15)
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or type(request.get("id")) not in (str, int):
                raise ValueError("Invalid JSON-RPC envelope")
            provider = self.server.provider
            # Keep each large DTO and its serialized response under one permit.
            # Leave metadata and cancellation available when the pool is full.
            slots = provider.graph_reads if request["method"] in ("design.getModuleGraph", "design.getHierarchy") else None
            if slots and not slots.acquire(blocking=False):
                raise ProviderError("PROVIDER_BUSY", "Snapshot read capacity reached")
            try:
                result = provider.rpc(request["method"], request.get("params", {}), request["id"])
                self.respond(200, dict(jsonrpc="2.0", id=request["id"], result=result))
            finally:
                if slots:
                    slots.release()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            code = getattr(error, "code", None)
            if code in ERRORS:
                failure = dict(code=ERRORS[code], message=str(error), data=dict(code=code))
                if code == "PROVIDER_BUSY":
                    failure["data"]["retryAfterMs"] = 100
            else:
                failure = dict(code=-32602 if isinstance(error, (KeyError, ValueError)) else -32603, message="Provider request could not be completed")
            if code not in ("CANCELLED", "PROVIDER_BUSY", "OBJECT_NOT_FOUND", "STALE_REVISION"):
                context = {}
                params = request.get("params") if isinstance(request, dict) else None
                if isinstance(params, dict) and request.get("method") == "design.traceSubgraph":
                    def bounded(value, limit):
                        return value.replace(_log_secret, "[redacted]")[:limit] if _log_secret else value[:limit]
                    context["method"] = "design.traceSubgraph"
                    for field in ("requestId", "designId", "moduleName", "rootModuleName"):
                        value = params.get(field)
                        if type(value) in (str, int):
                            context[field] = bounded(str(value), 256 if field.endswith("Name") else 128)
                    if type(params.get("revision")) is int and 0 < params["revision"] <= 9007199254740991:
                        context["documentRevision"] = params["revision"]
                    path = params.get("occurrencePath")
                    if isinstance(path, list):
                        context["occurrencePath"] = [bounded(value, 128) for value in path[:16] if isinstance(value, str)]
                        context["occurrenceDepth"] = min(len(path), 64)
                diagnostic("provider.request", error, **context)
            self.respond(200, dict(jsonrpc="2.0", id=request.get("id") if isinstance(request, dict) else None, error=failure))

    def do_GET(self):
        if not self.authorized():
            return
        provider = self.server.provider
        parsed = urlsplit(self.path)
        if parsed.path == "/snapshots":
            with provider.changed:
                snapshots = tuple(provider.snapshots.values())
            self.respond(200, dict(designId=provider.design_id, snapshots=[provider.snapshot_summary(item) for item in snapshots]))
        elif parsed.path == "/mapping":
            try:
                query = parse_qs(parsed.query)
                if set(query) != {"from", "to"} or any(len(query[key]) != 1 or not re.fullmatch(r"[1-9][0-9]{0,15}", query[key][0]) for key in query):
                    raise ValueError("Invalid mapping revision range")
                if not provider.graph_reads.acquire(blocking=False):
                    self.respond(503, dict(code="PROVIDER_BUSY", error="Snapshot read capacity reached"))
                    return
                try:
                    with provider.changed:
                        left, right = (provider.get_snapshot(int(query[side][0])) for side in ("from", "to"))
                    self.respond(200, mapping(left, right))
                finally:
                    provider.graph_reads.release()
            except (KeyError, ValueError, ProviderError):
                self.respond(400, dict(error="Invalid mapping revision range"))
        elif parsed.path == "/events":
            raw_id = self.headers.get("Last-Event-ID", "0")
            if not raw_id.isascii() or not raw_id.isdecimal() or len(raw_id) > 16 or int(raw_id) > provider.revision:
                self.respond(400, dict(error="Invalid event cursor")); return
            last_id = int(raw_id)
            if not self.server.event_slots.acquire(False):
                self.respond(503, dict(error="Provider event capacity reached")); return
            self.close_connection = True
            sent_bytes = 0
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Connection", "close")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                while not provider.closed:
                    with provider.changed:
                        events = [event for event in provider.events if event["eventId"] > last_id]
                        if not events:
                            provider.changed.wait(timeout=1)
                    if events:
                        for event in events:
                            frame = ("id: %d\nevent: revision.changed\ndata: %s\n\n" %
                                     (event["eventId"], json.dumps(event, separators=(",", ":")))).encode()
                            if sent_bytes + len(frame) > MAX_BYTES:
                                diagnostic("provider.events", ProviderError("BUDGET_EXCEEDED", "Provider event response budget reached"),
                                           level="warning", documentRevision=provider.revision)
                                return
                            self.wfile.write(frame)
                            sent_bytes += len(frame)
                            last_id = event["eventId"]
                    else:
                        frame = b": keepalive\n\n"
                        if sent_bytes + len(frame) > MAX_BYTES:
                            diagnostic("provider.events", ProviderError("BUDGET_EXCEEDED", "Provider event response budget reached"),
                                       level="warning", documentRevision=provider.revision)
                            return
                        self.wfile.write(frame)
                        sent_bytes += len(frame)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            except OSError as error:
                diagnostic("provider.events", error, level="warning", documentRevision=provider.revision)
            finally:
                self.server.event_slots.release()
        else:
            self.respond(404, dict(error="Unknown provider endpoint"))


def main():
    global _log_secret
    if any(argument.startswith("--provider-token") for argument in sys.argv[1:]):
        raise ValueError("Plaintext token arguments are forbidden; set NGB_PROVIDER_TOKEN")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yosys", default="yosys")
    parser.add_argument("--rtl", default=str(Path(__file__).with_name("edge_cases.v")))
    parser.add_argument("--top", default="adapter_top")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    token = os.environ.pop("NGB_PROVIDER_TOKEN", "")
    _log_secret = token
    if not 1 <= len(token) <= 4096 or any(ord(char) < 33 or ord(char) > 126 for char in token):
        raise ValueError("Set a bounded NGB_PROVIDER_TOKEN; plaintext token flags are unsupported")
    provider = Provider(args.yosys, args.rtl, args.top)
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except Exception:
        provider.close()
        raise
    server.daemon_threads = True
    server.provider, server.token = provider, token
    server.event_slots = threading.BoundedSemaphore(8)
    output_lock = threading.Lock()
    stopping = threading.Event()
    owner_commands = queue.Queue(maxsize=8)
    def emit(value):
        with output_lock:
            try:
                print(json.dumps(value, separators=(",", ":")), flush=True)
            except (BrokenPipeError, OSError):
                stop()
    def original(error):
        def safe(value, limit):
            return value.replace(token, "[redacted]")[:limit]
        result = dict(name=type(error).__name__, message=safe(str(error), 2048),
                      stack=safe("".join(traceback.format_exception(type(error), error, error.__traceback__)), 4096))
        if error.__cause__:
            result["cause"] = dict(name=type(error.__cause__).__name__, message=safe(str(error.__cause__), 2048))
        return result
    def failed(ticket, error, command=None):
        code = getattr(error, "code", "adapter.control-failed")
        if not stopping.is_set() and code != "CANCELLED":
            context = dict(requestId=str(ticket).replace(token, "[redacted]")[:128] if ticket is not None else None,
                           documentRevision=provider.revision)
            provenance = command.get("provenance") if isinstance(command, dict) else None
            if isinstance(provenance, dict):
                context["liveRevision"] = provider.revision
                if type(provenance.get("documentRevision")) is int:
                    context["documentRevision"] = provenance["documentRevision"]
                for field in ("moduleName", "rootModuleName", "side", "pageId", "documentId"):
                    if isinstance(provenance.get(field), str):
                        context[field] = provenance[field].replace(token, "[redacted]")[:256]
                if "moduleName" not in context and isinstance(command.get("moduleHex"), str):
                    try:
                        context["moduleName"] = bytes.fromhex(command["moduleHex"]).decode("utf8").replace(token, "[redacted]")[:256]
                    except (ValueError, UnicodeDecodeError):
                        pass
                path = provenance.get("occurrencePath")
                if isinstance(path, list) and all(isinstance(part, str) for part in path):
                    context["occurrencePath"] = [part.replace(token, "[redacted]")[:256] for part in path[:64]]
            recoverable_selection = isinstance(command, dict) and command.get("source") == "gui" and code in {"STALE_REVISION", "OBJECT_NOT_FOUND"}
            warning = (code == "PROVIDER_BUSY" or recoverable_selection) and not getattr(error, "rollback_error", None)
            diagnostic("adapter.control", error, level="warning" if warning else "error", **context)
        emit(dict(event="control.failed", id=ticket, code=code, error=original(error)))
    def stop(*_):
        if stopping.is_set():
            return
        stopping.set()
        provider.closed = True
        with provider.request_lock:
            for cancelled in provider.requests.values():
                cancelled.set()
        with provider.changed:
            provider.changed.notify_all()
        # Interrupt an owned Yosys command before close waits for its lock. This
        # also bounds shutdown when EOF arrives during a synthesis operation.
        if provider.session.process.poll() is None:
            try:
                provider.session.process.terminate()
            except ProcessLookupError:
                pass
        threading.Thread(target=server.shutdown, daemon=True).start()
    def work():
        while not stopping.is_set():
            try:
                command = owner_commands.get(timeout=0.1)
            except queue.Empty:
                continue
            ticket = command.get("id")
            try:
                if command["op"] == "pass":
                    emit(dict(event="control.started", id=ticket))
                    result = provider.run_pass(command["name"], command.get("holdMs", 0))
                elif command["op"] == "select":
                    module = bytes.fromhex(command["moduleHex"]).decode("utf8")
                    key = bytes.fromhex(command["objectHex"]).decode("utf8")
                    result = provider.select(module, key, command.get("provenance"), gui=command.get("source") == "gui")
                elif command["op"] == "trace-delay":
                    delay = command["milliseconds"]
                    if type(delay) is not int or not 0 <= delay <= 3000:
                        raise ValueError("Invalid trace delay budget")
                    provider.trace_delay_ms = delay
                    result = dict(delayMs=delay)
                elif command["op"] == "module-stats":
                    module = bytes.fromhex(command["moduleHex"]).decode("utf8")
                    with provider.changed:
                        snapshot = provider.get_snapshot(command["revision"])
                    raw = snapshot["raw"]["modules"].get(module)
                    if raw is None:
                        raise ProviderError("OBJECT_NOT_FOUND", "Unknown statistics module")
                    result = dict(sourceRevision=snapshot["revision"], moduleName=module, cellCount=len(raw.get("cells", {})))
                elif command["op"] == "port-info":
                    module = bytes.fromhex(command["moduleHex"]).decode("utf8")
                    port_name = bytes.fromhex(command["portHex"]).decode("utf8")
                    with provider.changed:
                        snapshot = provider.get_snapshot(command["revision"])
                    raw = snapshot["raw"]["modules"].get(module)
                    port = raw.get("ports", {}).get(port_name) if raw else None
                    if port is None:
                        raise ProviderError("OBJECT_NOT_FOUND", "Unknown source port")
                    result = dict(sourceRevision=snapshot["revision"], moduleName=module, canonicalId=port_name,
                                  direction=port["direction"], range=packed_range(port), bitCount=len(port["bits"]))
                else:
                    raise ValueError("Unknown owner control operation")
                if stopping.is_set():
                    raise ProviderError("CANCELLED", "Owner operation cancelled by shutdown")
                emit(dict(event="control.completed", id=ticket, result=result))
            except Exception as error:
                if stopping.is_set():
                    error = ProviderError("CANCELLED", "Owner operation cancelled by shutdown")
                failed(ticket, error, command)
    def control():
        line_budget = 16 * 1024  # UTF-8 bytes including the terminating LF
        discarding = False
        stream = None
        try:
            # A SIGTERM can end the interpreter during a blocking read on this
            # daemon thread. Do not retain the standard stream's buffer lock.
            stream = os.fdopen(sys.stdin.fileno(), "rb", closefd=False)
            while not stopping.is_set():
                line = stream.readline(line_budget + 1)
                if not line:
                    break
                complete = line.endswith(b"\n")
                if discarding:
                    # The remainder of a rejected record is never another command.
                    discarding = not complete
                    continue
                ticket = None
                try:
                    if len(line) > line_budget or not complete:
                        discarding = not complete
                        raise ValueError("Owner control message exceeds budget or is incomplete")
                    command = json.loads(line.decode("utf8"))
                    if not isinstance(command, dict):
                        raise ValueError("Owner control message must be an object")
                    ticket = command.get("id")
                    if not isinstance(ticket, (str, int)) or isinstance(ticket, bool) or len(str(ticket)) > 128:
                        raise ValueError("Owner control identity is required and bounded")
                    if command.get("op") == "shutdown":
                        emit(dict(event="control.completed", id=ticket, result=dict(stopping=True)))
                        break
                    try:
                        owner_commands.put_nowait(command)
                    except queue.Full as error:
                        raise ProviderError("PROVIDER_BUSY", "Owner control capacity reached") from error
                except Exception as error:
                    failed(ticket, error)
        except OSError as error:
            failed(None, error)
        finally:
            stop()
            if stream is not None:
                stream.close()
    threading.Thread(target=work, daemon=True).start()
    threading.Thread(target=control, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    emit(dict(event="ready", host="127.0.0.1", port=server.server_port, designId=provider.design_id, sourceRevision=provider.revision))
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        provider.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as failure:
        diagnostic("adapter.start", failure)
        sys.exit(1)
