import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { netlistPathIndex, netPathKey } from "../../src/domains/netlist/show_path.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";

const pin = (cell, name) => JSON.stringify(["pin", "cell:" + cell, name]);
const query = (starts, ends) => ({ enabled: true, starts, ends });
const sorted = (values) => [...values].sort();
const document = (text) => netlistFeature.importSource({ text });
const mapped = (name) => document(readFileSync(new URL("../fixtures/mapped/sop/" + name, import.meta.url), "utf8"));
const library = (cells) => buildLibertyModel(parseLiberty("library(test){" + cells + "}"));

function view(doc, starts, ends, options = {}, selection = {}) {
  return netlistFeature.queryView(doc, {
    unitId: doc.model.modules[0].name, mode: "whole", showPath: query(starts, ends), ...selection
  }, { transforms: { useFanoutHubs: false }, ...options });
}

function pathSnapshot(fullGraph, path) {
  return {
    nodes: sorted(path.nodeIds),
    wires: fullGraph.edges.filter((edge) => path.edgeIds.has(edge.id)).map((edge) =>
      JSON.stringify([edge.source, edge.sourcePin, edge.target, edge.targetPin, edge.net])).sort(),
    starts: path.starts.map((row) => [row.id, row.boundary, row.toTarget]).sort(([a], [b]) => a.localeCompare(b)),
    levels: [...path.levels].map(([id, row]) => [id, row.min, row.max, row.toTarget]).sort(([a], [b]) => a.localeCompare(b)),
    status: path.status, reasons: path.reasons
  };
}

function freeze(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const item of Object.values(value)) freeze(item, seen);
  return Object.freeze(value);
}

test("SOP001 without Liberty traces its OAI output through OR to all five primary inputs", () => {
  const result = view(mapped("sop_001_mapped.v"), [], [netPathKey("sop_0")], { builtinCellRecognition: false });
  assert.equal(result.path.status, "complete");
  assert.equal(result.path.nodeIds.size, 11);
  assert.equal(result.path.edgeIds.size, 13);
  assert.deepEqual(Object.fromEntries(result.path.starts.map((row) => [row.label, row.toTarget])), {
    a_in: { min: 2, max: 2 }, b_in: { min: 2, max: 2 }, c_in: { min: 1, max: 2 },
    d1_in: { min: 2, max: 2 }, d2_in: { min: 2, max: 2 }
  });
  assert.ok(result.path.starts.every((row) => row.boundary === "input"));
  assert.deepEqual(result.path.boundaryDiagnostics, []);
  // The shared fallback supplies the shape; path analysis does not rewrite it.
  for (const [id, kind] of [["cell:_09_", "or"], ["cell:_11_", "blackbox"]]) {
    const node = result.fullGraph.nodes.find((item) => item.id === id);
    assert.equal(node.gateKind, kind);
    assert.equal(node.pinDirections.ZN.direction, "output");
  }
});

test("SOP002 cell, output pin and output net ends retain the same full combinational cone", () => {
  const doc = mapped("sop_002_mapped.v");
  const results = ["cell:_203_", pin("_203_", "ZN"), netPathKey("fanout_comb[0]")]
    .map((end) => view(doc, [], [end]));
  const expected = pathSnapshot(results[0].fullGraph, results[0].path);
  assert.equal(expected.status, "complete");
  for (const result of results) {
    assert.deepEqual(pathSnapshot(result.fullGraph, result.path), expected);
    assert.ok(result.path.nodeIds.size > 7);
    for (const id of ["cell:_162_", "cell:_201_", "cell:_202_", "cell:_200_", "cell:_144_", "cell:_145_"]) {
      assert.ok(result.path.nodeIds.has(id), "missing upstream cell " + id);
    }
    assert.ok(result.path.starts.every((row) => ["input", "dff"].includes(row.boundary)));
    assert.equal(result.path.ends.length, 1);
    assert.equal(result.path.ends[0].id, pin("_203_", "ZN"));
    assert.ok(result.path.ends[0].max > 1);
    assert.deepEqual(result.path.boundaryDiagnostics, []);
  }
});

test("newly recognized cells count once in forward and reverse queries and retain side inputs", () => {
  const doc = document(`module top(input a,input b,input c,output z);
    wire n,m; AND2_X1 first(.A1(a),.A2(b),.ZN(n));
    OAI21_X1 middle(.A(n),.B1(b),.B2(c),.ZN(m)); BUF last(.A(m),.Y(z)); endmodule`);
  const result = view(doc, ["input:a"], ["output:z"]);
  assert.deepEqual(sorted(result.path.nodeIds), ["cell:first", "cell:last", "cell:middle", "input:a", "output:z"]);
  assert.deepEqual(result.path.starts[0].toTarget, { min: 3, max: 3 });
  assert.deepEqual([result.path.ends[0].min, result.path.ends[0].max], [3, 3]);
  assert.deepEqual(sorted(result.visibleGraph.nodes.filter((node) => node.kind === "focus-input").map((node) => node.label)), ["b", "c"]);
  const forward = view(doc, ["input:a"], []);
  assert.deepEqual(pathSnapshot(forward.fullGraph, forward.path), pathSnapshot(result.fullGraph, result.path));
  const fromMiddle = view(doc, ["cell:middle"], ["output:z"]);
  assert.deepEqual(fromMiddle.path.starts[0].toTarget, { min: 1, max: 1 });
  assert.deepEqual([fromMiddle.path.ends[0].min, fromMiddle.path.ends[0].max], [1, 1]);
});

test("folded aliases preserve the output dependency and canonical endpoint identity", () => {
  const doc = document(`module top(input a,input b,output z); wire aa,n,t;
    assign aa=a; AND2_X1 G(.A1(aa),.A2(b),.ZN(n)); assign t=n; assign z=t; endmodule`);
  const results = ["n", "t", "z"].map((name) => view(doc, [], [netPathKey(name)]));
  for (const result of results) {
    assert.equal(result.path.status, "complete");
    assert.deepEqual(sorted(result.path.nodeIds), ["cell:G", "input:a", "input:b"]);
    assert.deepEqual(result.path.starts.map((row) => row.toTarget), [{ min: 1, max: 1 }, { min: 1, max: 1 }]);
    assert.equal(result.path.ends[0].id, pin("G", "ZN"));
    assert.ok(result.path.searchKeys.has(netPathKey("aa")));
  }
});

const unknownSource = `module top(input a,input other,output z); wire t;
  MYSTERY U(.A(a),.Y(t)); BUF V(.A(t),.Y(z)); endmodule`;

test("unknown automatic boundaries explain incomplete coverage without inventing internal wires", () => {
  const doc = document(unknownSource);
  const backward = view(doc, [], ["output:z"]).path;
  assert.equal(backward.status, "partial");
  assert.ok(backward.reasons.includes("unknown-cell-function"));
  assert.deepEqual(sorted(backward.nodeIds), ["cell:U", "cell:V", "output:z"]);
  assert.equal(backward.edgeIds.size, 2);
  assert.equal(backward.boundaryDiagnosticCount, 1);
  assert.equal(backward.boundaryDiagnosticsTruncated, false);
  assert.equal(backward.boundaryDiagnostics.length, 1);
  const diagnostic = backward.boundaryDiagnostics[0];
  assert.equal(diagnostic.code, "unknown-cell-function");
  assert.equal(diagnostic.nodeId, "cell:U");
  assert.equal(diagnostic.cellType, "MYSTERY");
  assert.equal(diagnostic.pin, "Y");
  assert.match(diagnostic.label, /U/);
  assert.ok(diagnostic.reason);
  assert.ok(diagnostic.source);
  const forward = view(doc, ["input:a"], []).path;
  assert.equal(forward.status, "partial");
  assert.deepEqual(sorted(forward.nodeIds), ["cell:U", "input:a"]);
  assert.ok(forward.reasons.includes("unknown-cell-function"));
  const crossing = view(doc, ["input:a"], ["output:z"]).path;
  assert.equal(crossing.status, "partial");
  assert.equal(crossing.nodeIds.size, 0);
  assert.equal(crossing.edgeIds.size, 0);
  assert.ok(crossing.reasons.includes("unknown-cell-function"));
  assert.equal(view(doc, ["input:other"], ["output:z"]).path.status, "no-path");
});

test("explicit unknown input and output endpoints are valid boundaries, not automatic truncation", () => {
  const doc = document(unknownSource);
  for (const start of ["cell:U", pin("U", "Y"), netPathKey("t")]) {
    const result = view(doc, [start], ["output:z"]).path;
    assert.equal(result.status, "complete", start);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.boundaryDiagnostics, []);
    assert.deepEqual(result.starts[0].toTarget, { min: 1, max: 1 });
  }
  for (const end of ["cell:U", pin("U", "A")]) {
    const result = view(doc, [], [end]).path;
    assert.equal(result.status, "complete", end);
    assert.deepEqual(sorted(result.nodeIds), ["cell:U", "input:a"]);
    assert.deepEqual(result.boundaryDiagnostics, []);
  }
});

test("registers and real module definitions remain intentional combinational boundaries", () => {
  const doc = document(`module top(input a,input ck,output q,output z);
    DFFR_X1 F(.D(a),.CK(ck),.Q(q)); AND2_X1 H(.A1(a),.A2(a),.ZN(z)); endmodule
    module AND2_X1(input A1,input A2,output ZN); BUF G(.A(A1),.Y(ZN)); endmodule`);
  for (const [output, cell, boundary] of [["q", "F", "dff"], ["z", "H", "module"]]) {
    const result = view(doc, [], ["output:" + output]).path;
    assert.equal(result.status, "complete");
    assert.deepEqual(sorted(result.nodeIds), ["cell:" + cell, "output:" + output]);
    assert.equal(result.starts[0].boundary, boundary);
    assert.deepEqual(result.boundaryDiagnostics, []);
    assert.equal(view(doc, ["input:a"], ["output:" + output]).path.status, "no-path");
  }
  assert.equal(view(doc, ["input:ck"], ["output:q"]).path.status, "no-path");
});

test("explicit user boundaries and pin direction overrides outrank naming dependencies", () => {
  const doc = document("module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule");
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1,
    cells: { AND2_X1: { gateKind: "BLACKBOX", pins: { A1: "input", A2: "input", ZN: "output" } } } });
  const cellLibrary = library('cell(AND2_X1){pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;function:"A1&A2";}}');
  for (const options of [{ cellConfig }, { cellConfig, cellLibrary }, {
    cellLibrary, graphOverrides: { nodeProperties: { "cell:G": { gateKind: "blackbox" } } }
  }]) {
    const result = view(doc, [], ["output:z"], options).path;
    assert.equal(result.status, "complete");
    assert.deepEqual(sorted(result.nodeIds), ["cell:G", "output:z"]);
    assert.deepEqual(result.boundaryDiagnostics, []);
    assert.equal(view(doc, ["input:a"], ["output:z"], options).path.status, "no-path");
  }
  const invalid = view(doc, [], ["output:z"], {
    graphOverrides: { cellPinDirections: { G: { A1: "unknown" } } }
  }).path;
  assert.equal(invalid.status, "partial");
  assert.ok(!invalid.nodeIds.has("input:a"));
  assert.ok(invalid.reasons.includes("unverified-cell-pins"));
  assert.equal(view(doc, [], ["output:z"]).path.nodeIds.size, 4, "a changed override must not poison a later full-graph index");
});

test("attached Liberty missing functions never fall back to a naming-based proof", () => {
  const doc = document("module top(input a,input b,output z); AND2_X1 G(.A1(a),.A2(b),.ZN(z)); endmodule");
  const cellLibrary = library('cell(AND2_X1){pin(A1){direction:input;}pin(A2){direction:input;}pin(ZN){direction:output;}}');
  const result = view(doc, [], ["output:z"], { cellLibrary }).path;
  assert.equal(result.status, "partial");
  assert.ok(result.reasons.includes("unknown-output-function"));
  assert.deepEqual(sorted(result.nodeIds), ["cell:G", "output:z"]);
  assert.equal(result.boundaryDiagnostics[0].pin, "ZN");
});

test("query construction preserves frozen source data, ordering and Focused-independent levels", () => {
  const cells = ["AND2_X1 L(.A1(a),.A2(b),.ZN(n));", "OAI21_X1 R(.A(n),.B1(b),.B2(c),.ZN(z));"];
  const make = (ordered) => document("module top(input a,input b,input c,output z); wire n;" + ordered.join("\n") + "endmodule");
  const doc = make(cells), original = JSON.stringify(doc);
  const full = freeze(netlistFeature.queryView(doc, { unitId: "top" }).fullGraph), saved = JSON.stringify(full);
  const whole = queryNetlistView(full, { mode: "whole", showPath: query([], ["output:z"]) });
  const focus = queryNetlistView(full, { mode: "focused", rootNodeIds: ["cell:R"], faninDepth: 0, fanoutDepth: 0,
    showPath: query([], ["output:z"]) });
  assert.equal(focus.path, whole.path);
  assert.ok(!focus.visibleGraph.nodes.some((node) => node.id === "input:a"));
  assert.deepEqual(whole.path.starts.find((row) => row.label === "a").toTarget, { min: 2, max: 2 });
  const reversedGraph = { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() };
  assert.deepEqual(pathSnapshot(reversedGraph, netlistPathIndex(reversedGraph).query(query([], ["output:z"]))),
    pathSnapshot(full, whole.path));
  const permuted = view(make(cells.toReversed()), [], ["output:z"]);
  assert.deepEqual(pathSnapshot(permuted.fullGraph, permuted.path), pathSnapshot(full, whole.path));
  assert.equal(JSON.stringify(full), saved);
  assert.equal(JSON.stringify(doc), original);
});

test("unknown boundary diagnostics are deterministic, deduplicated and bounded", () => {
  const count = SHOW_PATH_POLICY.maximumBoundaryDiagnostics + 5;
  const names = Array.from({ length: count }, (_, i) => "n" + i);
  const cells = names.map((name, i) => `MYSTERY U${String(i).padStart(3, "0")}(.A(a),.Y(${name}));`);
  const inputs = names.map((name, i) => `.A${i}(${name})`).join(",");
  const doc = document(`module top(input a,output z); wire ${names.join(",")};
    ${cells.join("\n")} NAND${count} G(${inputs},.Y(z)); endmodule`);
  const full = netlistFeature.queryView(doc, { unitId: "top" }).fullGraph;
  const result = netlistPathIndex(full).query(query([], ["output:z"]));
  assert.equal(result.status, "partial");
  assert.equal(result.boundaryDiagnosticCount, count);
  assert.equal(result.boundaryDiagnostics.length, SHOW_PATH_POLICY.maximumBoundaryDiagnostics);
  assert.equal(result.boundaryDiagnosticsTruncated, true);
  assert.equal(new Set(result.boundaryDiagnostics.map((row) => row.nodeId + "." + row.pin)).size, result.boundaryDiagnostics.length);
  const reversed = { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() };
  assert.deepEqual(netlistPathIndex(reversed).query(query([], ["output:z"])).boundaryDiagnostics, result.boundaryDiagnostics);
});
