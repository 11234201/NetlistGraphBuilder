import assert from "node:assert/strict";
import test from "node:test";
import { optimizeRanks } from "../../src/layout/anchor_layered/network_simplex.js";
import { orderLayers } from "../../src/layout/anchor_layered/p3_ordering.js";
import { createCanonicalGraph } from "../../src/layout/anchor_layered/ir.js";
import { orientGraph } from "../../src/layout/anchor_layered/p1_orientation.js";
import { assignLayers } from "../../src/layout/anchor_layered/p2_layering.js";
import { buildProperGraph } from "../../src/layout/anchor_layered/proper_graph.js";
import { optimizeRanks as referenceRanks } from "../reference/elk_native/p2_simplex_identity_baseline.js";
import { orderLayers as referenceOrder } from "../reference/elk_native/p3_before_h08_performance.js";

test("tree cuts match the reference at exact exhaustion, with fractional weights and sparse retained IDs", () => {
  // This seed reaches optimality exactly on pivot 28 (including six zero shifts).
  let seed = 65;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 8;
  }
  const ids = Array.from({ length: 63 }, (_, i) => "n" + String(i).padStart(3, "0"));
  const edges = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    if (!i || random() % 100 < 15) edges.push({ id: "e" + edges.length,
      sourceNodeId: ids[i], targetNodeId: ids[j], weight: (random() % 9 + 1) / 10, minimumLength: random() % 3 + 1 });
  }
  const options = { thoroughness: 1, balanceLayers: true };
  const expected = referenceRanks(ids, edges, options);
  assert.equal(expected.evidence.iterationLimit, expected.evidence.pivotCount);
  assert.equal(expected.evidence.optimal, true);
  assert.equal(expected.evidence.zeroShiftCount, 6);
  assert.deepEqual(optimizeRanks(ids.toReversed(), edges.toReversed(), options), expected);

  // The added leaves sort between core nodes but are peeled before the tree DFS.
  const leaves = ids.map(id => id + "/leaf");
  const extended = edges.concat(leaves.map((targetNodeId, i) => ({ id: "leaf" + i,
    sourceNodeId: ids[i], targetNodeId, weight: 0.1, minimumLength: 1 })));
  const all = [...ids, ...leaves];
  const sparse = referenceRanks(all, extended, options);
  assert.ok(sparse.evidence.peeledNodeIds.length >= leaves.length);
  assert.deepEqual(optimizeRanks(all, extended, options), sparse);
});

test("alternating wide and narrow sweeps retain independent order and phase snapshots", () => {
  const widths = [2, 7, 3, 5, 2];
  const layers = widths.map((width, rank) => Array.from({ length: width }, (_, index) =>
    ({ id: rank + "/" + index, ports: [], width: 40, height: 100 })));
  const edges = [];
  for (let i = 1; i < layers.length; i++) {
    for (const left of layers[i - 1]) for (const right of layers[i]) {
      const id = "e" + edges.length;
      const sourcePortId = id + "-s", targetPortId = id + "-t";
      left.ports.push({ id: sourcePortId, side: "EAST", x: 40, y: left.ports.length + 1 });
      right.ports.push({ id: targetPortId, side: "WEST", x: 0, y: right.ports.length + 1 });
      edges.push({ id, physicalNetId: id, sourcePortId, targetPortId });
    }
  }
  const input = buildProperGraph(assignLayers(orientGraph(createCanonicalGraph({ nodes: layers.flat(), edges }))));
  assert.deepEqual(input.layers.map(layer => layer.nodeIds.length), widths);
  const expected = referenceOrder(input);
  const observed = orderLayers(input);
  assert.deepEqual(observed, expected);
  const events = observed.phaseData.events.filter(event => event.event === "candidate");
  assert.ok(events.length > 2);
  assert.notEqual(events[0].layers[1], events[1].layers[1]);
  assert.ok(Object.isFrozen(events[0].layers[1]));
  assert.deepEqual(orderLayers(input, { observe: false }).layers, expected.layers);
});
