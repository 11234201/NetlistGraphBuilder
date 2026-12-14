import assert from "node:assert/strict";
import test from "node:test";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";

function single(source, target = {}) {
  return { nodes: [{ id: "s", kind: "cell" }, { id: "t", kind: "cell" }]
    .map((node, i) => Object.defineProperties(node, Object.getOwnPropertyDescriptors(i ? target : source))),
    edges: [{ id: "e", source: "s", sourcePin: "Y", target: "t", targetPin: "A", net: "x",
      signalSpan: { width: 1, left: 0, right: 0, signalId: "x" } }] };
}

test("computed terminal widths are read once per original group, in Split then Join order", () => {
  const reads = [];
  const input = single({ get busWidth() { reads.push("s"); return 2; } },
    { get busWidth() { reads.push("t"); return 1; } });
  const result = projectNetlistBuses(input);
  assert.deepEqual(reads, ["s", "t"]);
  assert.deepEqual(result.nodes.filter(n => n.gateKind).map(n => n.gateKind), ["split"]);
});

test("carrier references and malformed descriptor collections still fail before adapter insertion", () => {
  const failure = new Error("carrier reference");
  let reads = 0;
  const input = single({ get ref() { if (++reads === 2) throw failure; return {}; } });
  assert.throws(() => projectNetlistBuses(input), error => error === failure);
  for (const portDescriptors of [new Set(), new Array(1)]) {
    assert.throws(() => projectNetlistBuses(single({ portDescriptors })), TypeError);
  }
});

function fanin(descriptors, busWidth) {
  const target = { id: 'target:"x"', kind: "cell", portDescriptors: descriptors };
  if (busWidth !== undefined) target.busWidth = busWidth;
  const nodes = [target], edges = [];
  for (const i of [1, 0, 2]) {
    const id = "bit" + i;
    nodes.push({ id, kind: "input", label: id, ref: {
      name: "original", range: { msb: 2, lsb: 0, width: 3 }, bitIndex: i, sequenceIndex: 2 - i
    } });
    edges.push({ id: "edge" + i, source: id, sourcePin: id, target: target.id,
      targetPin: i === 1 ? undefined : null, net: "n" + i, logicalEdgeIds: ["shared", "shared", "e" + i],
      signalSpan: { signalId: "n" + i, width: 1, left: i, right: i } });
  }
  return { nodes, edges, signalConnections: { signalIds: { original: "root" } } };
}

test("adapter indexes respect last pin width, scalar overrides, normalized keys and repeated IDs", () => {
  const one = { pin: null, busWidth: 1 }, wide = { pin: null, actualWidth: 3 };
  for (const [descriptors, width, joins] of [
    [[one, wide], undefined, 1], [[wide, one], undefined, 0],
    [[one], 3, 0], [[], 3, 1], [[{ pin: null, formalWidth: 3 }], 1, 1]
  ]) {
    for (const reversed of [false, true]) {
      const input = fanin(descriptors, width);
      if (reversed) input.edges.reverse();
      const original = structuredClone(input);
      const result = projectNetlistBuses(input);
      assert.deepEqual(input, original);
      const adapters = result.nodes.filter(n => n.gateKind === "join");
      assert.equal(adapters.length, joins);
      assert.equal(result.edges.length, 3 + joins);
      assert.deepEqual(result.busProjection.displayEdgeIds.shared,
        result.edges.flatMap(edge => edge.logicalEdgeIds.filter(id => id === "shared").map(() => edge.id)));
      for (const edge of input.edges) {
        const out = result.edges.find(e => e.id === edge.id);
        assert.equal(out.target, joins ? adapters[0].id : edge.target);
        assert.equal(out.sourceSignalSpan.signalId, "root");
        assert.equal(out.sourceSignalSpan.left, edge.signalSpan.left);
      }
    }
  }
});

test("a wide singleton target does not create a Join or consume a newly appended Split trunk", () => {
  const input = fanin([{ pin: null, busWidth: 3 }]);
  input.edges.length = 1;
  const edge = input.edges[0];
  input.nodes[1] = { id: edge.source, kind: "cell",
    portDescriptors: [{ pin: edge.sourcePin, busWidth: 3 }] };
  const copy = structuredClone(input);
  const result = projectNetlistBuses(input);
  assert.deepEqual(input, copy);
  assert.deepEqual(result.nodes.filter(n => n.gateKind).map(n => n.gateKind), ["split"]);
  const split = result.nodes.at(-1);
  assert.equal(result.edges.length, 2);
  assert.equal(result.edges[0].source, split.id);
  assert.equal(result.edges[0].target, edge.target);
  assert.equal(result.edges[1].source, edge.source);
  assert.equal(result.edges[1].target, split.id);
});
