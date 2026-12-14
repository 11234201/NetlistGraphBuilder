import assert from "node:assert/strict";
import test from "node:test";
import { createMeasuredLayoutGraph } from "../../src/contracts/measured_graph.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";

const box = ports => ({ width: 80, height: 40, ports });
const provider = new MeasuredAnchorLayoutProvider();

function pair() {
  const edge = { id: "ab", source: "a", sourcePin: "out", target: "b", targetPin: "in" };
  const diagram = { nodes: [{ id: "a" }, { id: "b" }], edges: [edge] };
  const nodes = new Map([
    ["a", box([{ id: "out", direction: "output", side: "right", x: 80, y: 20 }])],
    ["b", box([{ id: "in", direction: "input", side: "left", x: 0, y: 20 }])]
  ]);
  return { edge, diagram, nodes };
}

test("late projection follows live edge order for mixed horizontal, vertical and virtual pins", async () => {
  const { diagram, nodes } = pair();
  diagram.nodes.push({ id: "c" }, { id: "d" }, { id: "e" }, { id: "f" });
  diagram.edges.push(
    { id: "cd", source: "c", sourcePin: "unused", target: "d", targetPin: "alias" },
    { id: "ef", source: "e", sourcePin: "shared", target: "f", targetPin: "raw" }
  );
  nodes.set("c", box([]));
  nodes.set("d", box([{ id: "in", pin: "alias", direction: "input", side: "left", x: 0, y: 20 }]));
  nodes.set("e", box([{ id: "shared", direction: "inout", side: "bottom", x: 31, y: 40 }]));
  nodes.set("f", box([{ id: "in", rawPin: "raw", direction: "unknown", side: "top", x: 23, y: 0 }]));
  const measured = createMeasuredLayoutGraph(diagram, { nodes });
  // An external envelope follows the encoded endpoint lookup for comparison.
  const expected = await provider.layoutMeasured({ ...measured }, { nativeLayered: { onPhase() {} } });
  let reordered = false;
  const result = await provider.layoutMeasured(measured, { nativeLayered: {
    onPhase(graph) {
      if (!reordered && graph.phase === "p2") {
        reordered = true;
        diagram.edges.reverse();
      }
    }
  } });
  assert.equal(reordered, true);
  assert.deepEqual(result.edges.map(edge => edge.id), ["ef", "cd", "ab"]);
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual(result.edges.toSorted(byId), expected.edges.toSorted(byId));
  assert.deepEqual(result.layoutMetrics, expected.layoutMetrics);
  assert.equal(result.validationMetrics.total, 0);
});

for (const failingPin of ["sourcePin", "targetPin"]) {
  test("projection preserves the late " + failingPin + " getter, order and original exception", async () => {
    const { edge, diagram, nodes } = pair();
    const measured = createMeasuredLayoutGraph(diagram, { nodes });
    const trace = [], phases = [];
    const failure = new Error("late pin read", { cause: new Error("pin provider") });
    for (const key of ["sourcePin", "targetPin"]) {
      const pin = edge[key];
      let reads = 0;
      Object.defineProperty(edge, key, { enumerable: true, get() {
        trace.push(key);
        if (++reads === 3 && key === failingPin) throw failure;
        return pin;
      } });
    }
    await assert.rejects(provider.layoutMeasured(measured, {
      nativeLayered: { onPhase: graph => phases.push(graph.phase) }
    }), error => error === failure);
    assert.ok(phases.includes("p5"));
    const expected = ["sourcePin", "targetPin", "sourcePin", "targetPin", "sourcePin"];
    if (failingPin === "targetPin") expected.push("targetPin");
    assert.deepEqual(trace, expected);
  });
}

test("foreign live port IDs still fail at the late encoded lookup", async () => {
  const { diagram, nodes } = pair();
  const measured = createMeasuredLayoutGraph(diagram, { nodes });
  const external = { ...measured, measurements: { ...measured.measurements, nodes: new Map(measured.measurements.nodes) } };
  const local = external.measurements.nodes.get("a");
  const port = { ...local.ports[0] };
  external.measurements.nodes.set("a", { ...local, ports: [port] });
  const phases = [];
  await assert.rejects(provider.layoutMeasured(external, { nativeLayered: {
    onPhase(graph) {
      phases.push(graph.phase);
      if (graph.phase === "p2") port.id = "changed";
    }
  } }), error => {
    assert.equal(error.code, "missing-endpoint-port");
    assert.equal(error.diagnostic.phase, "adapter");
    assert.deepEqual(error.diagnostic.entityIds, ["a::changed"]);
    return true;
  });
  assert.ok(phases.includes("p5"));
  assert.equal(measured.measurements.nodes.get("a").ports[0].id, "out");
});

test("custom port mappers cannot opt mutable ports into snapshot-only projection", async () => {
  const { diagram, nodes } = pair();
  const raw = nodes.get("a").ports, port = raw[0];
  let reads = 0;
  Object.defineProperty(raw, "map", { get() {
    reads++;
    return function () { assert.equal(this, raw); return [port]; };
  } });
  const measured = createMeasuredLayoutGraph(diagram, { nodes });
  assert.equal(reads, 1);
  await assert.rejects(provider.layoutMeasured(measured, { nativeLayered: {
    onPhase(graph) { if (graph.phase === "p2") port.id = "changed"; }
  } }), error => {
    assert.equal(error.code, "missing-endpoint-port");
    assert.equal(error.diagnostic.phase, "adapter");
    assert.deepEqual(error.diagnostic.entityIds, ["a::changed"]);
    return true;
  });
});

for (const hook of ["map", "species"]) {
  test("diagram " + hook + " exposing materialized nodes preserves late port validation", async () => {
    const { diagram, nodes } = pair();
    const measured = createMeasuredLayoutGraph(diagram, { nodes });
    const raw = diagram.nodes;
    let captured, reads = 0;
    if (hook === "map") {
      Object.defineProperty(raw, "map", { configurable: true, get() {
        reads++;
        delete raw.map;
        return function (cb) { captured = Array.prototype.map.call(this, cb); return captured; };
      } });
    } else {
      Object.defineProperty(raw, "constructor", { value: { get [Symbol.species]() {
        reads++;
        return class extends Array { constructor(size) { super(size); captured ??= this; } };
      } } });
    }
    await assert.rejects(provider.layoutMeasured(measured, { nativeLayered: {
      onPhase(graph) {
        if (graph.phase === "p2") captured[0].ports = [{ ...captured[0].ports[0], id: "changed" }];
      }
    } }), error => {
      assert.equal(error.code, "missing-endpoint-port");
      assert.equal(error.diagnostic.phase, "adapter");
      assert.deepEqual(error.diagnostic.entityIds, ["a::changed"]);
      return true;
    });
    assert.equal(reads, 1);
    assert.equal(measured.measurements.nodes.get("a").ports[0].id, "out");
  });
}

test("adapter errors still precede cancellation and no late reads follow a cancelled checkpoint", async () => {
  const { edge, diagram, nodes } = pair();
  const measured = createMeasuredLayoutGraph(diagram, { nodes });
  const controller = new AbortController();
  const reads = [];
  Object.defineProperty(edge, "sourcePin", { enumerable: true, get() { reads.push("source"); return "out"; } });
  edge.target = "missing";
  await assert.rejects(provider.layoutMeasured(measured, { signal: AbortSignal.abort() }), error => {
    assert.equal(error.code, "missing-endpoint-node");
    assert.equal(error.diagnostic.phase, "adapter");
    assert.deepEqual(error.diagnostic.entityIds, ["ab"]);
    return true;
  });
  assert.deepEqual(reads, []);
  edge.target = "b";
  const phases = [];
  await assert.rejects(provider.layoutMeasured(measured, {
    signal: controller.signal,
    nativeLayered: { onPhase(graph) { phases.push(graph.phase); controller.abort(); } }
  }), { name: "AbortError" });
  assert.deepEqual(phases, ["p0"]);
  assert.deepEqual(reads, ["source"]);
});
