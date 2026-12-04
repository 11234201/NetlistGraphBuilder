import assert from "node:assert/strict";
import test from "node:test";
import { SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";

const pin = (cell, name) => JSON.stringify(["pin", "cell:" + cell, name]);
const sorted = (values) => [...values].sort();
const source = `module top(input a,input b,input c,output z,output clean);
  AND2_X1 G(.A1(user_func(a,c)),.A2(b),.ZN(z)); BUF V(.A(c),.Y(clean)); endmodule`;

function freeze(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  return Object.freeze(value);
}

function fixture(text, options = {}) {
  const document = netlistFeature.importSource({ text });
  const graph = freeze(netlistFeature.queryView(document, { unitId: "top" }, options).fullGraph);
  const before = structuredClone(graph), index = netlistPathIndex(graph);
  return { graph, index, verify: () => assert.deepEqual(graph, before),
    query: (starts, ends) => index.query({ enabled: true, starts, ends }) };
}

function assertIssue(path, cell, name, reason) {
  assert.equal(path.status, "partial");
  assert.deepEqual(path.reasons, ["unverified-cell-pins"]);
  assert.equal(path.boundaryDiagnosticCount, 1);
  assert.equal(path.boundaryDiagnostics[0].nodeId, "cell:" + cell);
  assert.equal(path.boundaryDiagnostics[0].pin, name);
  assert.match(path.boundaryDiagnostics[0].reason, reason);
}

function assertUnknown(row) {
  assert.equal(row.reachable, false);
  assert.equal(row.reachabilityUnknown, true);
  assert.equal(row.min, null);
  assert.equal(row.max, null);
}

test("unsupported input expressions qualify negative answers without manufacturing structural edges", () => {
  for (const options of [{}, { builtinCellRecognition: false }, { preserveLegacyProjection: true }]) {
    const f = fixture(source, options);
    const missing = f.query(["input:a"], ["output:z"]);
    assertIssue(missing, "G", "A1", /input connection uses an unsupported expression/);
    assert.equal(missing.nodeIds.size, 0);
    assert.equal(missing.edgeIds.size, 0);
    assert.equal(missing.levels.size, 0);
    assertUnknown(missing.starts[0]);
    assertUnknown(missing.ends[0]);
    assert.equal(missing.starts[0].distanceUnknown, true);
    assert.equal(missing.fromStart("input:a").size, 0);
    const proven = f.query(["input:b"], ["output:z"]);
    assert.equal(proven.status, "complete");
    assert.deepEqual(proven.boundaryDiagnostics, []);
    assert.deepEqual(sorted(proven.nodeIds), ["cell:G", "input:b", "output:z"]);
    assert.deepEqual(proven.starts[0].toTarget, { min: 1, max: 1 });
    assert.equal(proven.ends[0].max, 1);
    const unrelated = f.query(["input:a"], ["output:clean"]);
    assert.equal(unrelated.status, "no-path");
    assert.deepEqual(unrelated.reasons, []);
    assert.deepEqual(unrelated.boundaryDiagnostics, []);
    assert.equal(unrelated.starts[0].reachabilityUnknown, false);
    assert.equal(unrelated.ends[0].reachabilityUnknown, false);
    const explicitOutput = f.query([pin("G", "ZN")], ["output:z"]);
    assert.equal(explicitOutput.status, "complete");
    assert.deepEqual(explicitOutput.boundaryDiagnostics, []);
    f.verify();
  }
});

test("mixed starts preserve proved levels while only unproved connections are marked unknown", () => {
  const f = fixture(source), result = f.query(["input:a", "input:b"], ["output:z"]);
  assertIssue(result, "G", "A1", /unsupported expression/);
  const starts = new Map(result.starts.map((row) => [row.id, row]));
  assertUnknown(starts.get("input:a"));
  assert.equal(starts.get("input:b").reachable, true);
  assert.equal(starts.get("input:b").reachabilityUnknown, false);
  assert.deepEqual(starts.get("input:b").toTarget, { min: 1, max: 1 });
  assert.deepEqual(sorted(result.nodeIds), ["cell:G", "input:b", "output:z"]);
  assert.equal(result.ends[0].max, 1);
  assert.equal(result.ends[0].reachabilityUnknown, false);
  assert.deepEqual(result.fromStart("input:b").get("output:z"), { min: 1, max: 1 });
  f.verify();
});

test("mixed ends distinguish a proven branch, an unsupported input branch and an unrelated unreachable branch", () => {
  const f = fixture(source), affected = f.query(["input:c"], ["output:z", "output:clean"]);
  assertIssue(affected, "G", "A1", /unsupported expression/);
  const ends = new Map(affected.ends.map((row) => [row.id, row]));
  assertUnknown(ends.get("output:z"));
  assert.equal(ends.get("output:clean").reachable, true);
  assert.equal(ends.get("output:clean").max, 1);
  assert.equal(affected.starts[0].distanceUnknown, true, "the range to all selected ends includes an unproved branch");
  assert.deepEqual(sorted(affected.nodeIds), ["cell:V", "input:c", "output:clean"]);
  const unaffected = f.query(["input:b"], ["output:z", "output:clean"]);
  assert.equal(unaffected.status, "complete");
  assert.deepEqual(unaffected.boundaryDiagnostics, []);
  const clean = unaffected.ends.find((row) => row.id === "output:clean");
  assert.equal(clean.reachable, false);
  assert.equal(clean.reachabilityUnknown, false, "an expression in the z cone does not contaminate the clean cone");
  f.verify();
});

test("unsupported output expressions are partial while empty output connections are legitimate terminals", () => {
  for (const options of [{}, { builtinCellRecognition: false }]) {
    const f = fixture(`module top(input a,input b,output z,output clean);
      BUF G(.A(a),.Y(z & b)); BUF V(.A(b),.Y(clean)); endmodule`, options);
    const automatic = f.query(["input:a"], []);
    assertIssue(automatic, "G", "Y", /output connection uses an unsupported expression/);
    assert.deepEqual(sorted(automatic.nodeIds), ["cell:G", "input:a"]);
    assert.equal(automatic.ends[0].max, 1, "the proven path still reaches the physical output pin");
    const unresolved = f.query(["input:a"], ["output:z"]);
    assertIssue(unresolved, "G", "Y", /output connection uses an unsupported expression/);
    assertUnknown(unresolved.starts[0]);
    assertUnknown(unresolved.ends[0]);
    assert.equal(unresolved.edgeIds.size, 0);
    const stop = f.query(["input:a"], [pin("G", "Y")]);
    assert.equal(stop.status, "complete", "stopping at the pin excludes its unresolved outgoing connection");
    assert.deepEqual(stop.boundaryDiagnostics, []);
    assert.equal(stop.ends[0].max, 1);
    const mixed = f.query(["input:a", "input:b"], ["output:z", "output:clean"]);
    assertIssue(mixed, "G", "Y", /unsupported expression/);
    assert.deepEqual(sorted(mixed.nodeIds), ["cell:V", "input:b", "output:clean"]);
    assertUnknown(mixed.starts.find((row) => row.id === "input:a"));
    assertUnknown(mixed.ends.find((row) => row.id === "output:z"));
    assert.deepEqual(mixed.starts.find((row) => row.id === "input:b").toTarget, { min: 1, max: 1 });
    assert.equal(f.query(["input:b"], ["output:clean"]).status, "complete");
    const unrelated = f.query(["input:b"], ["output:z"]);
    assert.equal(unrelated.status, "no-path");
    assert.equal(unrelated.ends[0].reachabilityUnknown, false);
    f.verify();
    const empty = fixture("module top(input a); BUF G(.A(a),.Y()); endmodule", options);
    const end = empty.query(["input:a"], []);
    assert.equal(end.status, "complete");
    assert.deepEqual(end.boundaryDiagnostics, []);
    assert.equal(end.ends[0].id, pin("G", "Y"));
    assert.equal(end.ends[0].max, 1);
    empty.verify();
  }
});

test("an explicitly empty input is a real disconnection, not an opaque expression", () => {
  const f = fixture("module top(input a,input b,output z); AND2_X1 G(.A1(),.A2(b),.ZN(z)); endmodule");
  const explicit = f.query(["input:a"], ["output:z"]);
  assert.equal(explicit.status, "no-path");
  assert.equal(explicit.starts[0].reachabilityUnknown, false);
  assert.deepEqual(explicit.boundaryDiagnostics, []);
  assertIssue(f.query([], ["output:z"]), "G", "A1", /unconnected/);
  assert.equal(f.query(["input:b"], ["output:z"]).status, "complete");
  f.verify();
});

test("unknown-direction diagnostics name only the actual pins and remain bounded and deterministic", () => {
  const count = SHOW_PATH_POLICY.maximumBoundaryDiagnostics + 5;
  const names = Array.from({ length: count }, (_, i) => "n" + i);
  const cells = names.map((name, i) => `AND2 G${i}(.A(a),.B(b),.Y(${name}));`);
  const overrides = Object.fromEntries(names.map((_, i) => ["G" + i, { B: "unknown" }]));
  const f = fixture(`module top(input a,input b,output z); wire ${names.join(",")};
    ${cells.join("\n")} NAND${count} M(${names.map((name, i) => `.A${i}(${name})`).join(",")},.Y(z)); endmodule`,
  { graphOverrides: { cellPinDirections: overrides } });
  const result = f.query(["input:a"], ["output:z"]);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.reasons, ["ambiguous-pin-direction"]);
  assert.equal(result.boundaryDiagnosticCount, count, "effective Y outputs must not be reported as direction-unknown");
  assert.equal(result.boundaryDiagnostics.length, SHOW_PATH_POLICY.maximumBoundaryDiagnostics);
  assert.equal(result.boundaryDiagnosticsTruncated, true);
  assert.ok(result.boundaryDiagnostics.every((row) => row.pin === "B" && row.code === "ambiguous-pin-direction"));
  assert.equal(new Set(result.boundaryDiagnostics.map((row) => row.nodeId)).size, result.boundaryDiagnostics.length);
  const reversed = freeze({ ...f.graph, nodes: [...f.graph.nodes].reverse(), edges: [...f.graph.edges].reverse() });
  assert.deepEqual(netlistPathIndex(reversed).query({ enabled: true, starts: ["input:a"], ends: ["output:z"] }).boundaryDiagnostics,
    result.boundaryDiagnostics);
  assert.ok(result.work.reachableArcs < count * 30, "coverage checks use shared junctions and bounded passes");
  f.verify();
});
