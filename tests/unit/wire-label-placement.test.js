import assert from "node:assert/strict";
import test from "node:test";
import { placeWireLabels, placeWireLabelsIncremental } from "../../src/layout/wireLabelPlacement.js";

test("wire label collision priority is invariant to edge array order", () => {
  const edges = [
    createEdge("b", "net_b"),
    createEdge("a", "net_a")
  ];

  const forward = placeWireLabels(edges, []);
  const reversed = placeWireLabels(edges.toReversed(), []);

  assert.deepEqual(normalize(reversed), normalize(forward));
  assert.notDeepEqual(forward[0].labelPoint, forward[1].labelPoint);
});

test("wire label placement preserves the caller's edge order", () => {
  const edges = [createEdge("z", "z"), createEdge("a", "a")];

  assert.deepEqual(placeWireLabels(edges, []).map((edge) => edge.id), ["z", "a"]);
});

test("a crossing at the segment centre leaves a bounded label candidate near the target", () => {
  const wire = createEdge("sum", "sum[7:0]");
  const crossing = { ...createEdge("crossing", "crossing"), label: "", points: [{ x: 80, y: -100 }, { x: 80, y: 200 }] };
  const edges = [wire, crossing], before = structuredClone(edges);
  const placed = placeWireLabels(edges, []);
  assert.equal(placed[0].showLabel, true);
  assert.ok(placed[0].labelPoint.x > 80);
  assert.deepEqual(normalize(placeWireLabels(edges.toReversed(), [])), normalize(placed));
  assert.deepEqual(edges, before);
  const incremental = placeWireLabelsIncremental(edges, [], { previousEdges: placed, affectedEdgeIds: new Set(["sum"]) });
  assert.deepEqual(incremental[0].labelPoint, placed[0].labelPoint);
});

test("endpoint label candidates retain segment length and geometry collision requirements", () => {
  const wire = createEdge("sum", "sum[7:0]");
  assert.equal(placeWireLabels([{ ...wire, points: [{ x: 0, y: 40 }, { x: 40, y: 40 }] }], [])[0].showLabel, false);
  assert.equal(placeWireLabels([wire], [{ id: "obstacle", x: 0, y: -100, width: 160, height: 300 }])[0].showLabel, false);
});

test("incremental label placement retains untouched labels and replans moved edges", () => {
  const previous = placeWireLabels([
    createEdge("untouched", "untouched"),
    createEdge("moved", "moved")
  ], []);
  const nextEdges = previous.map((edge) => edge.id === "moved"
    ? { ...edge, points: [{ x: 0, y: 80 }, { x: 160, y: 80 }], labelPoint: { x: 80, y: 74 } }
    : { ...edge });
  const next = placeWireLabelsIncremental(nextEdges, [], {
    previousEdges: previous,
    affectedEdgeIds: new Set(["moved"])
  });
  assert.deepEqual(
    next.find((edge) => edge.id === "untouched").labelPoint,
    previous.find((edge) => edge.id === "untouched").labelPoint
  );
  assert.notDeepEqual(
    next.find((edge) => edge.id === "moved").labelPoint,
    previous.find((edge) => edge.id === "moved").labelPoint
  );
});

test("rerouted labels retry after automatic placement failure without reviving explicitly hidden labels", () => {
  const wire = createEdge("sum", "sum[7:0]");
  const blocked = placeWireLabels([wire], [{ id: "obstacle", x: 0, y: -100, width: 160, height: 300 }]);
  assert.equal(blocked[0].showLabel, false);
  const before = structuredClone(blocked);
  const rerouted = blocked.map(edge => ({ ...edge, points: [{ x: 0, y: 240 }, { x: 160, y: 240 }] }));
  const restored = placeWireLabelsIncremental(rerouted, [], {
    previousEdges: blocked, affectedEdgeIds: new Set(["sum"])
  });
  assert.equal(restored[0].showLabel, true);
  assert.equal(placeWireLabels(blocked, [])[0].showLabel, true);
  assert.deepEqual(blocked, before);

  const explicit = [{ ...wire, showLabel: false }];
  assert.equal(placeWireLabels(explicit, [])[0].showLabel, false);
  assert.equal(placeWireLabelsIncremental(explicit, [], {
    previousEdges: explicit, affectedEdgeIds: new Set(["sum"])
  })[0].showLabel, false);
});

function createEdge(id, net) {
  return {
    id,
    source: "source",
    target: "target",
    net,
    label: net,
    points: [{ x: 0, y: 40 }, { x: 160, y: 40 }]
  };
}

function normalize(edges) {
  return edges.map((edge) => ({
    id: edge.id,
    labelPoint: edge.labelPoint,
    labelAnchor: edge.labelAnchor,
    showLabel: edge.showLabel
  })).toSorted((left, right) => left.id.localeCompare(right.id));
}
