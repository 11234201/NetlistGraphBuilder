import test from "node:test";
import assert from "node:assert/strict";
import { pathBoundaryReportLines, SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { bindShowPath } from "../../src/ui/show_path_controller.js";
import { createPathDraftSession } from "../../src/application/path_draft_session.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { mergeTimingDatasets } from "../../src/timing/timingParser.js";

const diagnostic = { code: "unverified-cell-pins", nodeId: "cell:U<1>", label: "U<1>.Z", cellType: "CUSTOM<2>",
  pin: "Z", source: "unknown", reason: "The input pin is unconnected." };
function result(diagnostics = [diagnostic], count = diagnostics.length) {
  return { status: "partial", reasons: [diagnostic.code], nodeIds: new Set(["cell:U<1>"]), edgeIds: new Set(),
    starts: [], ends: [], startCount: 0, endCount: 1, automaticStarts: true, automaticEnds: false,
    levels: new Map(), boundaryDiagnostics: diagnostics, boundaryDiagnosticCount: count,
    boundaryDiagnosticsTruncated: count > diagnostics.length, endpointsTruncated: false, unknownDistanceCount: 0 };
}

function controller(path, apply, services = {}) {
  const elements = new Map(), model = createProcessLog(), emitted = [];
  const get = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { value: "", innerHTML: "", textContent: "", hidden: false, querySelector: get,
        showModal() { if (services.dialogOpenError) throw services.dialogOpenError; this.open = true; },
        close() { this.open = false; }, focus() { this.focused = true; },
        addEventListener(type, handler) { listeners.set(type, handler); },
        dispatch(type, event) { return listeners.get(type)?.(event); },
        replaceChildren() {}, toggleAttribute() {}, setAttribute() {} });
    }
    return elements.get(id);
  };
  const panel = get("panel");
  panel.ownerDocument = { getElementById: get, addEventListener() {}, dispatchEvent() {},
    defaultView: { MutationObserver: class { observe() {} } } };
  let state = { scope: "document:1:right", side: "right", query: null, graph: null, path: null, boundaries: [],
    resolveSelectedKey: services.readSelection, lookup: services.lookup, timingPaths: services.timingPaths,
    timingUnit: services.timingUnit, hierarchy: services.hierarchy,
    locate: services.locate || (() => {}),
    diagnostic: { documentId: "document:1", sessionId: "view:right", moduleName: "top", side: "right" },
    index: () => ({ endpoints: new Map([
      ["output:z", { key: "output:z", label: "z", kind: "output" }],
      ["output:w", { key: "output:w", label: "w", kind: "output" }],
      ["input:a", { key: "input:a", label: "a<0>", kind: "input" }]
    ]) }),
    visible: () => true, async apply(query, signal) {
      if (apply && !await apply(signal)) return false;
      state = { ...state, query, graph: {}, path };
      return true;
    } };
  const run = bindShowPath(panel, { createPathDraftSession, read: () => state, subscribe: services.subscribe || (() => {}), activity: services.activity,
    copyText: services.copyText || (async () => {}),
    exportSvg: services.exportSvg || (async () => {}),
    log(level, phase, message, details) {
      emitted.push({ level, phase, message, details });
      model.append({ level, phase, message, details });
      services.afterLog?.();
    } });
  return { get, model, emitted, run: (name, args = [], opts = {}) => run({ name, args, opts }),
    addSelection(side) { return get("pathSelection").dispatch("click", { target: { closest: () => ({ dataset: { pathSelection: side } }) } }); },
    click(action, index = 0) {
      return panel.dispatch("click", { target: { closest: () => ({ dataset: { pathAction: action, index: String(index) } }) } });
    },
    replaceQuery(query) { state = { ...state, query }; },
    replaceTiming({ paths, unit }) { state = { ...state, timingPaths: paths, timingUnit: unit }; },
    replacePath(nextPath) { state = { ...state, path: nextPath, graph: {}, query: { ...state.query, ends: ["output:z", "output:w"] } }; },
    replaceScope() { state = { ...state, scope: "document:2:right", query: null, path: null, graph: {},
      diagnostic: { ...state.diagnostic, documentId: "document:2" } }; } };
}

test("path sync reuses immutable query keys and fixed controls but detects mutable edits", () => {
  let notify, frame, serializations = 0, lookups = 0;
  const f = controller(null, undefined, { subscribe(fn) { notify = fn; } });
  const doc = f.get("panel").ownerDocument;
  doc.defaultView.requestAnimationFrame = callback => { frame = callback; return 1; };
  doc.getElementById = f.get("pathToolbar").querySelector = id => { lookups++; return f.get(id); };
  const update = () => { notify(); frame(); };
  const query = Object.freeze({ starts: Object.freeze(["input:a"]), ends: Object.freeze([]), enabled: true,
    toJSON() { serializations++; return { starts: this.starts, ends: this.ends, enabled: this.enabled }; } });
  f.replaceQuery(query);
  update();
  assert.equal(serializations, 1);
  assert.match(f.get("pathDraft").innerHTML, /a&lt;0&gt;/);
  assert.match(f.get("pathToolbarSummary").textContent, /B · 1 start/);
  update();
  update();
  assert.equal(serializations, 1);
  assert.equal(lookups, 0);
  const ends = [];
  f.replaceQuery(Object.freeze({ starts: query.starts, ends, enabled: true }));
  update();
  ends.push("output:z");
  update();
  assert.match(f.get("pathToolbarSummary").textContent, /1 end/);
  assert.equal(f.emitted.length, 0);
});

test("selected range resolution failures retain original error and scope without escaping the UI boundary", async () => {
  const error = Object.assign(new Error("range endpoint budget", { cause: new Error("query limit") }), { code: "show-path.budget" });
  let pending = true;
  const f = controller(result(), undefined, { readSelection() {
    if (pending) { pending = false; throw error; }
    return null;
  } });
  await f.run("path open");
  assert.equal(f.emitted.length, 0, "opening the path panel does not resolve a selection");
  await f.addSelection("starts");
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].details.error, error);
  const [entry] = f.model.entries();
  assert.equal(entry.level, "warning");
  assert.equal(entry.details.operation, "show-path.add");
  assert.equal(entry.details.code, "show-path.budget");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.side, "right");
  assert.match(entry.details.error.stack, /range endpoint budget/);
  assert.equal(entry.details.error.cause.message, "query limit");
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
  assert.equal(f.get("pathSelection").hidden, true);
});

test("unresolved connections have the same bounded text in the panel and SVG", async () => {
  const path = result(), lines = pathBoundaryReportLines(path), f = controller(path);
  await f.run("path add", ["end", "output:z"]);
  const report = await f.run("path apply");
  const html = f.get("pathReportBody").innerHTML;
  assert.match(html, /Unresolved logic boundaries \(1\)/);
  assert.match(html, /U&lt;1&gt;\.Z.*CUSTOM&lt;2&gt;.*pin Z.*The input pin is unconnected/);
  assert.match(html, /Display boundaries \(0\)/, "Focused display boundaries remain a distinct report");
  assert.doesNotMatch(html, /U<1>|CUSTOM<2>/);
  assert.match(f.get("pathMessage").textContent, /Partial path.*unresolved logic boundaries/);
  assert.deepEqual(report.boundaryDiagnostics, [diagnostic]);
  assert.equal(report.boundaryDiagnosticCount, 1);
  const xml = createStandaloneSvg('<svg viewBox="0 0 320 200"></svg>', path, "top", { boundaries: [] });
  assert.match(xml, /Display boundaries: 0/);
  assert.match(xml, /Unresolved logic boundaries \(1\)/);
  for (const word of ["U&lt;1&gt;.Z", "CUSTOM&lt;2&gt;", "pin Z", "inference: unknown"]) assert.ok(xml.includes(word));
  assert.equal(lines.length, 2);
  assert.deepEqual(pathBoundaryReportLines({}), []);
});

test("remote commands expose the distance limitation and keep the last valid report", async () => {
  const endpoint = { id: "input:a", label: "a", reachable: true, distancesAvailable: false, toTarget: null };
  const path = { ...result([]), status: "complete", reasons: [], distancesAvailable: false, startCount: 1, starts: [endpoint] };
  const f = controller(path);
  await f.run("path add", ["start", endpoint.id]);
  const report = await f.run("path apply");
  assert.equal(report.distancesAvailable, false);
  assert.equal(report.entries[0].reachable, true);
  assert.match(report.distanceNote, /levels are unavailable/i);
  for (const [command, arg] of [["path distances", "a"], ["path report", "levels"]]) {
    await assert.rejects(f.run(command, [arg]), { code: "DISTANCES_UNAVAILABLE" });
  }
  assert.equal((await f.run("path report")).section, "starts");
  const svg = createStandaloneSvg('<svg viewBox="0 0 320 200"></svg>', path, "top", { visible: new Set() });
  assert.match(svg, /a · reachable · not drawn/);
  assert.doesNotMatch(svg, /unreachable|outside Focused/);
  assert.equal(f.emitted.length, 0);
});

test("clipping only the drawing is separate from an unresolved connection", async () => {
  const clipped = { ...result([{ code: "visible-node-limit", reason: "Visible node limit reached." }]),
    reasons: ["visible-node-limit"], distancesAvailable: false };
  const f = controller(clipped);
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  assert.match(f.get("pathMessage").textContent, /drawing limit/i);
  assert.doesNotMatch(f.get("pathReportBody").innerHTML, /Unresolved logic boundaries/);
  assert.match(pathBoundaryReportLines(clipped)[0], /drawing limit/i);
});

test("one scoped partial warning preserves diagnostic provenance in details and JSONL", async () => {
  const f = controller(result());
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  await f.run("path report");
  await f.run("path report", ["ends"]);
  const entries = f.model.entries();
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.level, "warning");
  assert.equal(entry.details.operation, "show-path.apply");
  assert.equal(entry.details.code, "show-path.partial");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.sessionId, "view:right");
  assert.equal(entry.details.moduleName, "top");
  assert.equal(entry.details.side, "right");
  assert.equal(entry.details.boundaryDiagnosticCount, 1);
  assert.equal(entry.details.boundaryDiagnosticsTruncated, false);
  assert.deepEqual(entry.details.boundaryDiagnostics, [{ ...Object.fromEntries(Object.entries(diagnostic).filter(([key]) => key !== "source")),
    inference: "unknown" }]);
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
});

test("cross-hierarchy endpoint ambiguity keeps a partial warning without claiming budget exhaustion", async () => {
  for (const [code, reason] of [["show-path.partial", "provider-reachability-unknown"],
    ["show-path.partial", "unsupported"], ["show-path.budget-truncated", "budget"]]) {
    const f = controller({ ...result([]), code, reasons: [reason], distancesAvailable: false },
      undefined, { hierarchy: { label() {}, resolve() {} } });
    await f.run("path add", ["end", "output:z"]);
    await f.run("path apply", [], { "cross-hierarchy": true });
    const [row] = f.model.entries();
    assert.equal(row.level, "warning");
    assert.equal(row.details.operation, "show-path.cross-hierarchy");
    assert.equal(row.details.code, code);
    assert.deepEqual(row.details.reasons, [reason]);
    assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, row.details);
  }
});

test("diagnostic samples stay bounded and report the omitted count", async () => {
  const diagnostics = Array.from({ length: 40 }, (_, i) => ({ ...diagnostic, nodeId: `cell:u${i}`, label: `u${i}.Z` }));
  const path = result(diagnostics, 40), lines = pathBoundaryReportLines(path), f = controller(path);
  assert.equal(lines.length, SHOW_PATH_POLICY.maximumBoundaryDiagnostics + 2);
  assert.equal(lines.at(-1), "Showing 32 of 40 unresolved logic boundaries");
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  const entry = f.model.entries()[0];
  assert.equal(entry.details.boundaryDiagnosticCount, 40);
  assert.equal(entry.details.boundaryDiagnosticsTruncated, true);
  assert.ok(entry.details.boundaryDiagnostics.length <= SHOW_PATH_POLICY.maximumBoundaryDiagnostics + 1);
  assert.doesNotMatch(f.model.toJsonLines(), /cell:u39/);
});

test("cancelled and superseded applies do not attach partial warnings to another scope", async () => {
  for (const mode of ["cancel", "supersede"]) {
    let release;
    const f = controller(result(), () => new Promise((resolve) => { release = resolve; }));
    await f.run("path add", ["end", "output:z"]);
    const applying = f.run("path apply");
    if (mode === "cancel") await f.run("path cancel");
    else f.replaceScope();
    release(false);
    await assert.rejects(applying, { name: "AbortError" });
    assert.deepEqual(f.model.entries(), []);
  }
});

test("Show Path shares one foreground signal with panel, remote and activity cancellation", async () => {
  for (const via of ["panel", "activity", "remote"]) {
    const activity = createWorkbenchActivity({ delayMs: 0 });
    let request, rejectTask;
    const f = controller(result(), signal => new Promise((_, reject) => { request = signal; rejectTask = reject; }), { activity });
    await f.run("path add", ["end", "output:z"]);
    const applying = f.run("path apply");
    const task = activity.snapshot().foreground;
    assert.equal(task.operation, "show-path.apply");
    assert.equal(task.activityId, activity.forSignal(request).activityId);
    assert.equal(f.get('[data-path-action="cancel"]').hidden, false);
    if (via === "panel") await f.click("cancel");
    else if (via === "activity") activity.cancel(task.activityId);
    else assert.equal((await f.run("path cancel")).cancelled, true);
    assert.equal(request.aborted, true);
    assert.equal(activity.snapshot().foreground, null);
    assert.equal(f.get('[data-path-action="cancel"]').hidden, true);
    assert.equal(f.get("pathMessage").textContent, "Cancelled");
    rejectTask(new Error("late failure after cancel"));
    await assert.rejects(applying, { name: "AbortError" });
    assert.deepEqual(f.model.entries(), []);
  }
});

test("Show Path preserves a failed Worker's cause, activity ID and phase in JSONL", async () => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  const error = new Error("Trace failed", { cause: new Error("Worker source") });
  const f = controller(result(), signal => {
    activity.forSignal(signal).update({ phase: "query", detail: "Tracing" });
    throw error;
  }, { activity });
  await f.run("path add", ["end", "output:z"]);
  await f.click("apply");
  assert.equal(activity.snapshot().foreground, null);
  assert.equal(f.emitted.length, 1);
  const { details } = JSON.parse(f.model.toJsonLines());
  assert.equal(details.phase, "query");
  assert.ok(details.activityId);
  assert.equal(details.error.cause.message, "Worker source");
  assert.equal(details.side, "right");
});

test("Clear, typing or path cancel invalidates a pending endpoint command without logging a late reply", async () => {
  for (const interrupt of ["clear", "input", "cancel"]) {
    let finish, signal;
    const f = controller(null, null, { lookup(query, options) {
      if (query.kind !== "resolve") return [];
      signal = options?.signal;
      return new Promise(resolve => { finish = resolve; });
    } });
    const pending = f.run("path add", ["end", "output:z"]);
    if (interrupt === "cancel") assert.deepEqual(await f.run("path cancel"), { cancelled:true });
    else if (interrupt === "input") f.get("pathFind").dispatch("input", {});
    else await f.click("clear");
    finish(["output:z"]);
    await assert.rejects(pending, { name:"AbortError" });
    assert.ok(signal.aborted);
    assert.deepEqual((await f.run("path draft")).ends, []);
    assert.deepEqual(f.model.entries(), []);
  }
});

test("STA rows identify each destination and refresh for changed reports and converted units", async () => {
  const long = "nested/".repeat(64) + "y<0>";
  const common = { id: "critical", label: 'Read "D"', starts: ["a"], ends: [long], slack: -30 };
  const dataset = mergeTimingDatasets([
    { records: [], unit: "ns", module: "left", paths: [{ ...common, slack: null }], fileName: "a.json" },
    { records: [], unit: "ps", module: "right", paths: [common], fileName: "b&c.json" }
  ]);
  const f = controller(null, undefined, { timingPaths: dataset.paths, timingUnit: dataset.unit, hierarchy: {} });
  await f.run("path open");
  const list = f.get("pathTimingPaths");
  const labels = [...list.innerHTML.matchAll(/aria-label="([^"]+)"/gu)].map(match => match[1]);
  assert.equal(labels.length, 2);
  assert.match(labels[0], /Read &quot;D&quot;.*left.*a\.json/);
  assert.doesNotMatch(labels[0], /Slack/);
  assert.match(labels[1], /right.*y&lt;0&gt;.*Slack -0\.03 ns.*b&amp;c\.json/);
  assert.ok(labels[1].includes("nested/".repeat(64)));
  assert.ok(labels[1].includes(dataset.paths[1].id));
  f.replaceTiming({ paths: [common], unit: "ps" });
  await f.run("path open");
  assert.match(list.innerHTML, /Slack -30 ps/);
  assert.doesNotMatch(list.innerHTML, /0\.03 ns|a\.json|y<0>/);
  f.replaceTiming({ paths: [], unit: "ps" });
  await f.run("path open");
  assert.equal(list.hidden, true);
  assert.equal(list.innerHTML, "");
});

test("a timing path can be cancelled during hierarchy endpoint lookup before layout starts", async () => {
  const activity = createWorkbenchActivity({ delayMs: 0 });
  let release, signal, applied = 0;
  const f = controller(result(), () => { applied++; return true; }, {
    activity, timingPaths: [{ starts: ["top/a"], ends: ["top/z"] }],
    lookup(query, options) {
      assert.equal(query.kind, "timing");
      signal = options.signal;
      return new Promise(resolve => { release = resolve; });
    }
  });
  const applying = f.click("timing-path");
  assert.equal(activity.snapshot().foreground.operation, "show-path.cross-hierarchy");
  await f.click("cancel");
  assert.ok(signal.aborted);
  release({ starts: ["input:a"], ends: ["output:z"], acrossHierarchy: true });
  await applying;
  assert.equal(applied, 0);
  assert.equal(f.model.entries().length, 0);
  assert.equal(activity.snapshot().foreground, null);
});

function completeResult() {
  const start = { key: "input:a", id: "a", label: "a<0>", displayId: "input:a", reachable: true,
    min: 0, max: 0, toTarget: { min: 2, max: 4 }, distanceLabel: "To selected end", boundary: "input" };
  const end = { key: "output:z", id: "z", label: "z", displayId: "output:z", reachable: true,
    min: 2, max: 4, toTarget: { min: 0, max: 0 }, distanceLabel: "To selected end", boundary: "output" };
  return { ...result([], 0), status: "complete", reasons: [], starts: [start], ends: [end], startCount: 1,
    nodeIds: new Set(["input:a", "output:z"]), levels: new Map([[start.id, start], [end.id, end]]),
    fromStart: () => new Map([[end.id, { min: 2, max: 3 }]]) };
}

test("report explains structural levels and separates names, fields and actions while escaping object text", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  let html = f.get("pathReportBody").innerHTML;
  assert.match(html, /class="path-object-name"[^>]*>a&lt;0&gt;</);
  assert.doesNotMatch(html, /a<0>/);
  assert.match(html, /<dt[^>]*>To selected end<\/dt>\s*<dd[^>]*>2…4 levels<\/dd>/);
  assert.match(html, /<dt[^>]*>From start<\/dt>\s*<dd[^>]*>0 levels<\/dd>/);
  assert.match(html, /class="path-row-actions"/);
  assert.match(html, /From this start/);
  assert.match(html, /Levels count traversed nodes, not time/);
  assert.match(html, /Netlist follows current-level input-to-output connections/);
  assert.match(html, /Each instance adds one level, including BUF\/INV, registers, black boxes and module instances/);
  assert.match(html, /Module contents are not expanded/);
  assert.match(html, /structural connectivity, not a proof of Boolean activation or internal logic depth/);
  assert.match(html, /AIG counts AND nodes; inverted edges add no level/);
  assert.match(html, /Ambiguous directions, multiple drivers or missing connections can make a result partial/);
  assert.match(html, /Cycles can make distances unknown/);
  assert.doesNotMatch(html, /each combinational cell/);
  await f.click("from");
  html = f.get("pathReportBody").innerHTML;
  assert.match(html, /From a&lt;0&gt;/);
  assert.match(html, /<dt[^>]*>From start<\/dt>\s*<dd[^>]*>2…3 levels<\/dd>/);
  assert.deepEqual(f.model.entries(), []);
});

test("unknown logic distances remain distinct from unreachable endpoints and from known zero", async () => {
  const path = completeResult();
  path.status = "partial";
  path.reasons = ["combinational-cycle"];
  path.starts[0] = { ...path.starts[0], partial: true, min: null, max: null, distanceUnknown: true, toTarget: null };
  path.ends.push({ ...path.ends[0], key: "output:w", id: "w", label: "w", displayId: "output:w",
    reachable: false, min: null, max: null, toTarget: null });
  path.endCount = 2;
  path.fromStart = () => new Map([["z", null]]);
  const f = controller(path);
  await f.run("path add", ["end", "output:z", "output:w"]);
  await f.run("path apply");
  assert.match(f.get("pathMessage").textContent, /Partial path: feedback detected/);
  let html = f.get("pathReportBody").innerHTML;
  assert.match(html, /<dt>To selected end<\/dt><dd>unknown<\/dd>/);
  assert.match(html, /<dt>From start<\/dt><dd>unknown<\/dd>/);
  await f.click("from");
  html = f.get("pathReportBody").innerHTML;
  assert.match(html, /class="path-detail-name"[^>]*>z<.*?<dt>To selected end<\/dt><dd>0 levels<\/dd>.*?<dt>From start<\/dt><dd>unknown<\/dd>/);
  assert.match(html, /data-distance-status="unknown".*?class="path-object-name"[^>]*>z<.*?class="path-visibility">visible</);
  const unreachableRow = html.slice(html.indexOf('data-distance-status="unreachable"'));
  assert.match(unreachableRow, /class="path-reachability" data-connected="false">unreachable</);
  assert.match(unreachableRow, /class="path-visibility">visible</, "Reachability and visibility describe different facts");
  await f.click("select-row", 1);
  const detail = f.get(".path-report-detail").innerHTML;
  assert.match(detail, /class="path-detail-name"[^>]*>w<.*?<dt>To selected end<\/dt><dd>unreachable<\/dd>.*?<dt>From start<\/dt><dd>—<\/dd>/);
});

test("pending query status compares endpoint values when edits return to the in-flight query", async () => {
  let release;
  const f = controller(completeResult(), () => new Promise((resolve) => { release = resolve; }));
  await f.run("path add", ["end", "output:z"]);
  const applying = f.run("path apply");
  assert.match(f.get("pathDraftStatus").textContent, /Applying query/);
  await f.run("path remove", ["end", "output:z"]);
  assert.match(f.get("pathDraftStatus").textContent, /Unapplied changes/);
  await f.run("path add", ["end", "output:z"]);
  assert.match(f.get("pathDraftStatus").textContent, /Applying query/);
  assert.doesNotMatch(f.get("pathDraftStatus").textContent, /Unapplied/);
  release(true);
  await applying;
  assert.equal(f.get("pathDraftStatus").hidden, true);
  assert.deepEqual(f.model.entries(), []);
});

test("draft edits and removals mark the old report until reapplied or restored", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]);
  assert.match(f.get("pathDraft").innerHTML, /Automatic starts/i);
  await f.run("path apply");
  const report = f.get("pathReportBody").innerHTML;
  assert.equal(f.get("pathDraftStatus").hidden, true);
  assert.match(f.get("pathToolbarSummary").textContent, /auto starts/i);
  assert.doesNotMatch(f.get("pathToolbarSummary").textContent, /0 start/);
  await f.run("path add", ["end", "output:w"]);
  assert.equal(f.get("pathDraftStatus").hidden, false);
  assert.match(f.get("pathDraftStatus").textContent, /Unapplied changes.*last applied query/s);
  assert.equal(f.get("pathReportBody").innerHTML, report);
  await f.click("remove-ends", 1);
  assert.equal(f.get("pathDraftStatus").hidden, true);
  await f.click("remove-ends", 0);
  assert.equal(f.get("pathDraftStatus").hidden, false);
  assert.equal(f.get("pathReportBody").innerHTML, report);
  assert.notEqual(f.get("pathMessage").textContent, "Query applied.");
  await f.run("path add", ["end", "output:w"]);
  await f.run("path apply");
  assert.equal(f.get("pathDraftStatus").hidden, true);
  assert.deepEqual(f.model.entries(), []);
});

test("report copy failure preserves original error and scope in details and JSONL even when logging throws", async () => {
  const error = Object.assign(new Error("injected path copy", { cause: new Error("clipboard unavailable") }), { code: "clipboard.test" });
  const f = controller(completeResult(), undefined, {
    copyText: async () => { throw error; }, afterLog: () => { throw new Error("log sink failed"); }
  });
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  const report = f.get("pathReportBody").innerHTML;
  await f.click("copy");
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].details.error, error);
  const [entry] = f.model.entries();
  assert.equal(entry.details.operation, "show-path.copy");
  assert.equal(entry.details.code, "clipboard.test");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.sessionId, "view:right");
  assert.equal(entry.details.side, "right");
  assert.equal(entry.details.retainedPreviousView, true);
  assert.match(entry.details.error.stack, /injected path copy/);
  assert.equal(entry.details.error.cause.message, "clipboard unavailable");
  assert.equal(f.get("pathMessage").textContent, "injected path copy");
  assert.equal(f.get("pathReportBody").innerHTML, report);
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
});

test("a delayed report action failure stays with its original document after navigation", async () => {
  let rejectCopy;
  const error = new Error("old report clipboard failure");
  const f = controller(completeResult(), undefined, {
    copyText: () => new Promise((resolve, reject) => { rejectCopy = reject; })
  });
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  const copying = f.click("copy");
  f.replaceScope();
  await f.run("path open");
  rejectCopy(error);
  await copying;
  const [entry] = f.model.entries();
  assert.equal(f.model.entries().length, 1);
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.operation, "show-path.copy");
  assert.equal(entry.details.error.message, error.message);
  assert.equal(f.get("pathMessage").textContent, "", "Old failures must not overwrite the new document status");
  assert.equal(f.get("pathReport").hidden, true);
});

test("a delayed full-list copy failure keeps its original query counts and cannot overwrite a new query", async () => {
  let rejectCopy;
  const error = new Error("old report copy failed");
  const f = controller(completeResult(), undefined, {
    copyText: () => new Promise((resolve, reject) => { rejectCopy = reject; })
  });
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  const copying = f.click("copy-report");
  f.replacePath(completeResult());
  await f.run("path open");
  f.get("pathMessage").textContent = "New query applied";
  rejectCopy(error);
  await copying;
  const [entry] = f.model.entries();
  assert.equal(f.model.entries().length, 1);
  assert.equal(entry.details.operation, "show-path.copy-report");
  assert.equal(entry.details.startCount, 0);
  assert.equal(entry.details.endCount, 1, "Counts belong to the copied query, not the new two-end query");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.error.message, error.message);
  assert.equal(f.get("pathMessage").textContent, "New query applied");
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
});

test("remote report pagination stays bounded while full-list copy and filtering cover every reported object", async () => {
  const path = completeResult(), copied = [];
  path.starts = Array.from({ length: 65 }, (_, i) => ({ ...path.starts[0], id: `s${i}`, key: `s${i}`,
    label: `s${i}`, toTarget: { min: i, max: i } }));
  path.startCount = 65;
  const f = controller(path, undefined, { copyText: async (text) => copied.push(text) });
  await f.run("path add", ["end", "output:z"]);
  const first = await f.run("path apply");
  assert.equal(first.entries.length, 20);
  assert.equal(first.entries[0].id, "s64");
  const fourth = await f.run("path report", ["starts"], { "page-number": 4 });
  assert.deepEqual(fourth.entries.map((row) => row.id), ["s4", "s3", "s2", "s1", "s0"]);
  await assert.rejects(f.run("path report", ["starts"], { "page-number": 5 }), { code: "PAGE_OUT_OF_RANGE" });
  await f.click("copy-report");
  assert.match(copied[0], /Matching objects: 65 of 65/);
  assert.ok(copied[0].indexOf("s64\t") < copied[0].indexOf("s0\t"));
  const input = f.get("[data-path-filter]");
  input.value = "s0";
  input.dispatch("input", { target: input });
  const filtered = await f.run("path report", ["starts"]);
  assert.deepEqual(filtered.entries.map((row) => row.id), ["s0"]);
  assert.equal(filtered.filter, "s0");
  assert.equal(filtered.sort, "longest-desc");
  assert.equal(filtered.reported, 65);
  assert.equal(filtered.matching, 1);
  assert.deepEqual(await f.run("path copy", ["s0"]), { text: "s0" });
  await assert.rejects(f.run("path report", ["starts"], { "page-number": 2 }), { code: "PAGE_OUT_OF_RANGE" });
  const reset = await f.run("path report", ["starts"], { "clear-filter": true, "page-number": 2 });
  assert.equal(reset.matching, 65);
  assert.equal(reset.page, 2);
  assert.equal(input.value, "");
  assert.deepEqual(f.model.entries(), []);
});

test("keyboard locate ignores a retired report before the scheduled panel refresh", async () => {
  const locations = [], f = controller(completeResult(), undefined, { locate: (id) => locations.push(id) });
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  f.replacePath(completeResult());
  await f.get(".path-report-items").dispatch("keydown", { key: "Enter", preventDefault() {} });
  assert.deepEqual(locations, [], "The prior query cannot locate in a replacement graph before sync");
  await f.run("path open");
  await f.get(".path-report-items").dispatch("keydown", { key: "Enter", preventDefault() {} });
  assert.deepEqual(locations, ["input:a"]);
  assert.deepEqual(f.model.entries(), []);
});

test("wide report opens after apply and preserves its filtered query on close and reopen", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  assert.equal(f.get("pathReportDialog").open, true);
  const input = f.get("[data-path-filter]"); input.value = "a"; input.dispatch("input", { target: input });
  await f.click("close-report");
  assert.equal(f.get("pathReportDialog").open, false);
  await f.click("open-report");
  assert.equal(f.get("pathReportDialog").open, true);
  assert.equal(input.value, "a");
  assert.match(f.get("[data-path-count]").textContent, /1 matching/);
  await f.click("edit-query");
  assert.equal(f.get("pathReportDialog").open, false);
  assert.deepEqual(f.model.entries(), []);
});

test("mouse, keyboard and remote locate close the report only after successful current navigation", async () => {
  for (const action of ["mouse", "keyboard", "remote"]) {
    let finish;
    const located = [], f = controller(completeResult(), undefined, {
      locate: (id) => { located.push(id); return new Promise((resolve) => { finish = resolve; }); }
    });
    await f.run("path add", ["end", "output:z"]); await f.run("path apply");
    const pending = action === "mouse" ? f.click("locate")
      : action === "remote" ? f.run("path locate", ["input:a"])
      : f.get(".path-report-items").dispatch("keydown", { key: "Enter", preventDefault() {} });
    assert.equal(f.get("pathReportDialog").open, true, "Keep the report while navigation is pending");
    finish(); await pending;
    assert.deepEqual(located, ["input:a"]);
    assert.equal(f.get("pathReportDialog").open, false);
    assert.deepEqual(f.model.entries(), []);
  }
});

test("locate failure keeps the wide report and original exception visible and exportable", async () => {
  const error = new Error("injected locate failure", { cause: new Error("canvas unavailable") });
  const f = controller(completeResult(), undefined, { locate: async () => { throw error; } });
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  await f.click("locate");
  assert.equal(f.get("pathReportDialog").open, true);
  assert.equal(f.get("pathReportMessage").hidden, false);
  assert.equal(f.get("pathReportMessage").textContent, error.message);
  assert.equal(f.emitted[0].details.error, error);
  const [entry] = f.model.entries();
  assert.equal(entry.details.operation, "show-path.locate");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.side, "right");
  assert.equal(entry.details.error.cause.message, "canvas unavailable");
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
});

test("a delayed locate cannot close a reopened report", async () => {
  let finish;
  const f = controller(completeResult(), undefined, { locate: () => new Promise(resolve => { finish = resolve; }) });
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  const pending = f.click("locate");
  await f.click("close-report"); await f.click("open-report");
  finish(); await pending;
  assert.equal(f.get("pathReportDialog").open, true);
  assert.deepEqual(f.model.entries(), []);
});

test("failures from closed report actions remain logged without replacing reopened report feedback", async () => {
  for (const action of ["locate", "keyboard", "copy-report", "export"]) {
    let reject;
    const operation = () => new Promise((resolve, rejectPromise) => { reject = rejectPromise; });
    const f = controller(completeResult(), undefined, { locate: operation, copyText: operation, exportSvg: operation });
    await f.run("path add", ["end", "output:z"]); await f.run("path apply");
    const pending = action === "keyboard"
      ? f.get(".path-report-items").dispatch("keydown", { key: "Enter", preventDefault() {} }) : f.click(action);
    await f.click("close-report"); await f.click("open-report");
    f.get("pathReportMessage").textContent = "Current report notice";
    f.get("pathReportMessage").hidden = false;
    f.get("pathMessage").textContent = "Current query ready";
    const original = new Error("late closed-report failure", { cause: new Error("underlying action failed") });
    reject(original); await pending;
    assert.equal(f.get("pathReportDialog").open, true);
    assert.equal(f.get("pathReportMessage").textContent, "Current report notice");
    assert.equal(f.get("pathMessage").textContent, "Current query ready");
    assert.equal(f.emitted.length, 1);
    assert.equal(f.emitted[0].details.error, original);
    const [entry] = f.model.entries();
    assert.equal(entry.details.operation, "show-path." + (action === "keyboard" ? "report-keyboard" : action));
    assert.equal(entry.details.documentId, "document:1");
    assert.equal(entry.details.side, "right");
    assert.ok(Number.isInteger(entry.details.reportRevision));
    assert.equal(entry.details.error.cause.message, "underlying action failed");
    assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
  }
});

test("an unrecoverable selection redraw closes the retired dialog and logs only the original failure", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  const detail = f.get(".path-report-detail"), before = detail.innerHTML;
  const original = new Error("detail redraw failed", { cause: new Error("detail sink unavailable") });
  let writes = 0;
  Object.defineProperty(detail, "innerHTML", { configurable: true, get: () => before,
    set() { throw writes++ ? new Error("rollback also failed") : original; } });
  await f.click("select-row");
  assert.equal(f.get("pathReportDialog").open, false);
  assert.equal(f.get("pathReport").hidden, true);
  assert.equal(f.get("pathMessage").textContent, original.message);
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].details.error, original);
  const [entry] = f.model.entries();
  assert.equal(entry.details.operation, "show-path.select-row");
  assert.equal(entry.details.documentId, "document:1");
  assert.equal(entry.details.error.cause.message, "detail sink unavailable");
  assert.deepEqual(JSON.parse(f.model.toJsonLines()).details, entry.details);
  Object.defineProperty(detail, "innerHTML", { configurable: true, writable: true, value: before });
  await f.click("open-report");
  assert.equal(f.get("pathReportDialog").open, true);
  assert.equal(f.get("pathReport").hidden, false);
});

test("Escape closes the report without clearing its search filter", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  const input = f.get("[data-path-filter]"); input.value = "a"; input.dispatch("input", { target: input });
  let prevented = false, stopped = false;
  f.get("pathReportDialog").dispatch("keydown", { key: "Escape",
    preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(f.get("pathReportDialog").open, false);
  await f.click("open-report");
  assert.equal(input.value, "a");
  assert.match(f.get("[data-path-count]").textContent, /1 matching/);
});

test("Escape consumed by text composition or a report control does not close the dialog", async () => {
  const f = controller(completeResult());
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  const input = f.get("[data-path-filter]"); input.value = "a"; input.dispatch("input", { target: input });
  for (const flags of [{ isComposing: true }, { defaultPrevented: true }]) {
    let consumed = false;
    f.get("pathReportDialog").dispatch("keydown", { key: "Escape", ...flags,
      preventDefault() { consumed = true; }, stopPropagation() { consumed = true; } });
    assert.equal(f.get("pathReportDialog").open, true);
    assert.equal(consumed, false);
    assert.equal(input.value, "a");
  }
  assert.deepEqual(f.model.entries(), []);
});

test("native dialog failures retain original error and query scope", async () => {
  const error = new Error("cannot open report dialog");
  const f = controller(completeResult(), undefined, { dialogOpenError: error });
  await f.run("path add", ["end", "output:z"]); await f.run("path apply");
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].details.error, error);
  assert.equal(f.emitted[0].details.operation, "show-path.report-open");
  assert.equal(f.emitted[0].details.documentId, "document:1");
  assert.equal(f.emitted[0].details.endCount, 1);
});

test("File side shortcuts open the existing editor or report, never initiating an export", async () => {
  const error = new Error("cannot open report from File"), options = { exportSvg: () => assert.fail("unexpected export") };
  const f = controller(completeResult(), undefined, options);
  f.get("openRightPathForSvg").dispatch("click");
  assert.ok(f.get("pathFind").focused);
  assert.ok(!f.get("pathReportDialog").open);
  await f.run("path add", ["end", "output:z"]);
  await f.run("path apply");
  await f.click("close-report");
  options.dialogOpenError = error;
  f.get("openLeftPathForSvg").dispatch("click");
  assert.equal(f.emitted.length, 0, "a stale action must not open the other side");
  f.get("openRightPathForSvg").dispatch("click");
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].details.error, error);
  const record = JSON.parse(f.model.toJsonLines());
  assert.equal(record.details.operation, "show-path.report-open");
  assert.equal(record.details.side, "right");
  assert.equal(record.details.error.stack, error.stack);
});
