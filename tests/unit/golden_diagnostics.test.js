import assert from "node:assert/strict";
import test from "node:test";
import { compareLayoutGraphs, createLayoutGolden, getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";

function graphs() {
  const nodes = [
    { id: "cell:b", kind: "cell", label: "b", x: 100, y: 30, width: 40, height: 20 },
    { id: "cell:a", kind: "cell", label: "a", x: 10, y: 30, width: 40, height: 20 }
  ];
  const edge = {
    id: "edge:a-b", net: "n", source: "cell:a", target: "cell:b", sourcePin: "Y", targetPin: "A",
    routeKind: "direct", routeStrategy: "straight", points: [{ x: 50, y: 40 }, { x: 100, y: 40 }],
    labelPoint: { x: 75, y: 40 }, labelAnchor: "middle", showLabel: true
  };
  const base = { moduleName: "top", nodes, edges: [edge] };
  const adjusted = {
    ...base, nodes: nodes.map(node => ({ ...node, y: node.y + 10 })),
    edges: [{ ...edge, points: edge.points.map(point => ({ ...point, y: point.y + 10 })), labelPoint: { x: 75, y: 50 } }]
  };
  return { base, adjusted };
}

const options = {
  identity: { domainId: "netlist", documentId: "document:primary", unitId: "top",
    sourceIdentity: { name: "top.v", size: 123, fingerprint: "fingerprint" } },
  layoutOptions: {
    layoutPolicy: DEFAULT_LAYOUT_POLICY,
    graphOverrides: { nodeProperties: { "cell:a": { title: "saved" } }, cellPinDirections: {}, unroutedNets: ["n"] },
    timingBadgeChoices: { a: [{ pin: "Y", metric: "at" }] }, timingBadgePositions: { a: "top-left" },
    display: { viewMode: "focused", focusedRootNodeIds: ["cell:b"], coneDepth: 3,
      presentationPolicy: { connectionMode: "bus" } }
  }
};

test("Golden round trips fractional automatic boxes without inventing a manual edit", () => {
  const { base } = graphs();
  const box = { x: 10.075, y: 30.625, width: 40.625, height: 20.25 };
  Object.assign(base.nodes[1], box);
  for (const diagnostics of [false, true]) {
    const golden = createLayoutGolden(base, { ...options, diagnostics });
    const recovered = getLayoutGoldenState(JSON.stringify(golden));
    assert.deepEqual({ ...recovered.nodePositions.get("cell:a"), ...recovered.nodeSizes.get("cell:a") }, box);
  }
});

test("ordinary Golden saves recovery data without reading route geometry or rendering diagnostics", () => {
  const { adjusted } = graphs();
  const error = new Error("diagnostics must remain lazy");
  const graph = { ...adjusted, get edges() { throw error; } };
  const golden = createLayoutGolden(graph, { ...options, get svgSnapshot() { throw error; } });
  assert.equal(golden.version, 5);
  assert.deepEqual(golden.nodes.map(node => node.id), ["cell:a", "cell:b"]);
  for (const key of ["edges", "quality", "diff", "svgSnapshot"]) assert.equal(Object.hasOwn(golden, key), false, key);
  const restored = getLayoutGoldenState(JSON.stringify(golden));
  assert.deepEqual(restored.nodePositions.get("cell:a"), { x: 10, y: 40 });
  assert.deepEqual(restored.nodeSizes.get("cell:b"), { width: 40, height: 20 });
  assert.deepEqual(restored.layoutPolicy, DEFAULT_LAYOUT_POLICY);
  assert.deepEqual(restored.graphOverrides, options.layoutOptions.graphOverrides);
  assert.deepEqual(restored.timingBadgeChoices, options.layoutOptions.timingBadgeChoices);
  assert.deepEqual(restored.timingBadgePositions, options.layoutOptions.timingBadgePositions);
  assert.deepEqual(restored.display.focusedRootNodeIds, ["cell:b"]);
});

test("Debug Golden exports route evidence and one quality comparison with stable ordering", () => {
  const { base, adjusted } = graphs();
  const frozenBase = immutableSnapshot(base);
  const frozenAdjusted = immutableSnapshot(adjusted);
  const frozenOptions = immutableSnapshot({ ...options, diagnostics: true, baseGraph: frozenBase, svgSnapshot: "<svg/>" });
  const golden = createLayoutGolden(frozenAdjusted, frozenOptions);
  assert.equal(Object.hasOwn(golden, "quality"), false, "candidate quality is stored only inside diff.quality");
  assert.equal(Object.hasOwn(golden.diff, "sameLevelOrderChanges"), false);
  assert.equal(golden.svgSnapshot, "<svg/>");
  assert.deepEqual(golden.edges[0].points, [{ x: 50, y: 50 }, { x: 100, y: 50 }]);
  assert.deepEqual(golden.edges[0].labelPoint, { x: 75, y: 50 });
  assert.deepEqual(golden.diff.movedNodes.map(node => node.id), ["cell:a", "cell:b"]);
  assert.equal(golden.diff.movedNodeCount, 2);
  assert.equal(golden.diff.maxMove, 10);
  assert.equal(golden.diff.changedEdgeCount, 1);
  assert.equal(golden.diff.quality.base.totalLength, 50);
  assert.equal(golden.diff.quality.candidate.totalLength, 50);
  assert.equal(golden.diff.quality.delta.totalLength, 0);
  const permuted = graph => ({ ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() });
  assert.deepEqual(createLayoutGolden(permuted(frozenAdjusted), { ...frozenOptions, baseGraph: permuted(frozenBase) }), golden);
  assert.deepEqual(frozenBase, base);
  assert.deepEqual(frozenAdjusted, adjusted);
});

test("legacy v1-v5 diagnostic fields remain optional and do not affect restored state", () => {
  const { base, adjusted } = graphs();
  const compact = createLayoutGolden(adjusted, options);
  const debug = createLayoutGolden(adjusted, { ...options, diagnostics: true, baseGraph: base, svgSnapshot: "<svg/>" });
  for (const version of [1, 2, 3, 4, 5]) {
    const lean = immutableSnapshot({ ...compact, version });
    const legacy = immutableSnapshot({ ...debug, version, quality: debug.diff.quality.candidate,
      diff: { ...debug.diff, sameLevelOrderChanges: [{ level: 0, before: ["cell:a"], after: ["cell:b"] }] } });
    const { golden: ignoredLean, ...leanState } = getLayoutGoldenState(JSON.stringify(lean));
    const { golden: ignoredLegacy, ...legacyState } = getLayoutGoldenState(JSON.stringify(legacy));
    assert.deepEqual(legacyState, leanState, `Golden v${version}`);
    assert.deepEqual(legacy.diff.sameLevelOrderChanges[0].before, ["cell:a"]);
  }
});

test("diagnostic traversal failures preserve the original error for the export boundary", () => {
  const { adjusted } = graphs();
  const error = Object.assign(new Error("route evidence unavailable", { cause: new Error("underlying route failure") }), { code: "EVIDENCE_FAILED" });
  const graph = { ...adjusted, get edges() { throw error; } };
  assert.throws(() => createLayoutGolden(graph, { diagnostics: true }), caught => caught === error);
  assert.throws(() => compareLayoutGraphs(adjusted, graph), caught => caught === error);
});
