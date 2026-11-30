import test from "node:test";
import assert from "node:assert/strict";
import { pathBoundaryReportLines, SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { bindShowPath } from "../../src/ui/show_path_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";

const diagnostic = { code: "unknown-cell-function", nodeId: "cell:U<1>", label: "U<1>.Z", cellType: "CUSTOM<2>",
  pin: "Z", source: "unknown", reason: "No verified combinational dependency is available for this cell." };
function result(diagnostics = [diagnostic], count = diagnostics.length) {
  return { status: "partial", reasons: [diagnostic.code], nodeIds: new Set(["cell:U<1>"]), edgeIds: new Set(),
    starts: [], ends: [], startCount: 0, endCount: 1, automaticStarts: true, automaticEnds: false,
    levels: new Map(), boundaryDiagnostics: diagnostics, boundaryDiagnosticCount: count,
    boundaryDiagnosticsTruncated: count > diagnostics.length, endpointsTruncated: false, unknownDistanceCount: 0 };
}

function controller(path, apply) {
  const elements = new Map(), model = createProcessLog();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, { value: "", innerHTML: "", querySelector: get,
      addEventListener() {}, replaceChildren() {}, toggleAttribute() {}, setAttribute() {} });
    return elements.get(id);
  };
  const panel = get("panel");
  panel.ownerDocument = { getElementById: get, addEventListener() {}, dispatchEvent() {},
    defaultView: { MutationObserver: class { observe() {} } } };
  let state = { scope: "document:1:right", side: "right", query: null, graph: null, path: null, boundaries: [],
    diagnostic: { documentId: "document:1", sessionId: "view:right", moduleName: "top", side: "right" },
    index: () => ({ endpoints: new Map([["output:z", { key: "output:z", label: "z", kind: "output" }]]) }),
    visible: () => true, async apply(query, signal) {
      if (apply && !await apply(signal)) return false;
      state = { ...state, query, graph: {}, path };
      return true;
    } };
  const run = bindShowPath(panel, { read: () => state, subscribe() {},
    log: (level, phase, message, details) => model.append({ level, phase, message, details }) });
  return { get, model, run: (name, args = [], opts = {}) => run({ name, args, opts }),
    replaceScope() { state = { ...state, scope: "document:2:right", query: null, path: null, graph: {} }; } };
}

test("unresolved logical boundaries have the same bounded text in the panel and SVG", async () => {
  const path = result(), lines = pathBoundaryReportLines(path), f = controller(path);
  await f.run("path add", ["end", "output:z"]);
  const report = await f.run("path apply");
  const html = f.get("pathReportBody").innerHTML;
  assert.match(html, /Unresolved logic boundaries \(1\)/);
  assert.match(html, /U&lt;1&gt;\.Z.*CUSTOM&lt;2&gt;.*pin Z.*No verified combinational dependency/);
  assert.match(html, /Boundaries \(0\)/, "Focused display boundaries remain a distinct report");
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
