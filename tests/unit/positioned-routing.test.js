import assert from "node:assert/strict";
import test from "node:test";
import { applyPositionedOverrides, canReusePositionedValidation } from "../../src/layout/positionedRouting.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { placeWireLabels } from "../../src/layout/wireLabelPlacement.js";

test("moving an output restores a label hidden by the automatic layout's short wire", () => {
  for (const layoutProvider of ["native-layered", "elk-layered"]) {
    const nodes = [
      { id: "a", kind: "input", x: 0, y: 40, width: 92, height: 28 },
      { id: "y", kind: "output", x: 140, y: 40, width: 92, height: 28 }
    ];
    const edges = placeWireLabels([{
      id: "ay", source: "a", target: "y", sourcePin: "a", targetPin: "y", net: "result", label: "result[7:0]",
      points: [{ x: 92, y: 54 }, { x: 140, y: 54 }]
    }], nodes);
    const graph = { layoutProvider, layoutStatus: "routed", nodes, edges,
      wireRoutes: buildWireRoutes(edges, { measuredRoutes: true }) };
    assert.equal(graph.edges[0].showLabel, false);
    const before = structuredClone(graph);
    const adjusted = applyPositionedOverrides(graph, { nodePositions: new Map([["y", { x: 500, y: 40 }]]) });
    assert.equal(adjusted.edges[0].showLabel, true, layoutProvider);
    assert.equal(adjusted.wireRoutes[0].showLabel, true, layoutProvider);
    assert.deepEqual(graph, before);
  }
});

test("only identified measured layouts opt into measured wire reconstruction after moving a node", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", x: 0, y: 40, width: 92, height: 28 },
      { id: "y", kind: "output", x: 500, y: 20, width: 92, height: 36 }
    ],
    edges: [{ id: "ay", source: "a", target: "y", net: "a", label: "a" }]
  };
  const nodePositions = new Map([["y", { x: 480, y: 120 }]]);
  const rebuild = (layoutProvider) => applyPositionedOverrides({ ...graph, layoutProvider }, { nodePositions });
  const unmarked = applyPositionedOverrides(graph, { nodePositions });
  assert.equal(Object.hasOwn(unmarked.wireRoutes[0], "segmentHitMembership"), false);
  for (const provider of ["simple-layered", "custom-provider"]) {
    const result = rebuild(provider);
    assert.deepEqual(result.wireRoutes, unmarked.wireRoutes);
    assert.deepEqual(result.layoutDiagnostics, unmarked.layoutDiagnostics);
    assert.deepEqual(result.validationMetrics, unmarked.validationMetrics);
  }
  for (const provider of ["native-layered", "elk-layered"]) {
    assert.equal(rebuild(provider).wireRoutes[0].segmentHitMembership, true);
  }
});

test("cached override validation is reused only when every rerouted edge succeeded", () => {
  const rerouted = new Set(["changed"]);
  assert.equal(canReusePositionedValidation({ validate: false }, [
    { id: "changed", routeStatus: "routed" },
    { id: "old", routeStatus: "unroutable" }
  ], rerouted), true);
  assert.equal(canReusePositionedValidation({ validate: false }, [
    { id: "changed", routeStatus: "unroutable" }
  ], rerouted), false);
  assert.equal(canReusePositionedValidation({}, [{ id: "changed", routeStatus: "routed" }], rerouted), false);
});

test("positioned overrides preserve untouched ELK nodes and reroute moved edges", () => {
  const graph = {
    layoutProvider: "elk-layered",
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28, ports: [] },
      { id: "b", kind: "cell", label: "b", x: 220, y: 20, width: 128, height: 72, ports: [], ref: { pins: [] } },
      { id: "y", kind: "output", label: "y", x: 480, y: 20, width: 92, height: 36, ports: [] },
      { id: "c", kind: "input", label: "c", x: 0, y: 320, width: 92, height: 28, ports: [] },
      { id: "z", kind: "output", label: "z", x: 480, y: 320, width: 92, height: 36, ports: [] }
    ],
    edges: [
      { id: "ab", source: "a", target: "b", net: "a" },
      { id: "by", source: "b", target: "y", net: "y" },
      {
        id: "cz",
        source: "c",
        target: "z",
        net: "z",
        routeKind: "elk-orthogonal",
        points: [{ x: 92, y: 334 }, { x: 480, y: 338 }]
      }
    ],
    width: 620,
    height: 180
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["b", { x: 260, y: 180 }]])
  });

  assert.deepEqual(
    { x: adjusted.nodes.find((node) => node.id === "a").x, y: adjusted.nodes.find((node) => node.id === "a").y },
    { x: 0, y: 20 }
  );
  assert.deepEqual(
    { x: adjusted.nodes.find((node) => node.id === "b").x, y: adjusted.nodes.find((node) => node.id === "b").y },
    { x: 260, y: 180 }
  );
  assert.ok(adjusted.edges.filter((edge) => edge.id !== "cz")
    .every((edge) => edge.routeKind === "positioned-override"));
  assert.ok(adjusted.edges.filter((edge) => edge.id !== "cz")
    .every((edge) => typeof edge.routeStrategy === "string"));
  assert.equal(adjusted.edges.find((edge) => edge.id === "cz").routeKind, "elk-orthogonal");
  assert.deepEqual(adjusted.edges.find((edge) => edge.id === "cz").points, graph.edges[2].points);
  assert.ok(adjusted.height > graph.height);
});

test("positioned routing returns the original graph when no overrides exist", () => {
  const graph = { nodes: [], edges: [] };
  assert.equal(applyPositionedOverrides(graph), graph);
});

test("signed positioned overrides preserve the provider and untouched component world geometry", () => {
  const nodes = [
    { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 40, height: 20 },
    { id: "y", kind: "output", label: "y", x: 180, y: 20, width: 40, height: 20 },
    { id: "b", kind: "input", label: "b", x: 0, y: 220, width: 40, height: 20 },
    { id: "z", kind: "output", label: "z", x: 180, y: 220, width: 40, height: 20 }
  ];
  const edge = (source, target, y) => ({
    id: source + target, source, target, sourcePin: source, targetPin: target, net: source, label: source,
    points: [{ x: 40, y }, { x: 180, y }], labelPoint: { x: 110, y: y - 6 }
  });
  const edges = [edge("a", "y", 30), edge("b", "z", 230)];
  const wireRoutes = buildWireRoutes(edges, { measuredRoutes: true });
  const graph = { nodes, edges, wireRoutes, layoutProvider: "native-layered", width: 220, height: 240 };
  const before = structuredClone(graph);
  const nodePositions = new Map([["a", { x: -24, y: 20 }]]);
  assert.equal(applyPositionedOverrides(graph, { nodePositions, maximumRerouteEdges: 0 }), null);
  assert.deepEqual(graph, before);
  // Only the affected route counts. The untouched component is still present.
  const candidate = applyPositionedOverrides(graph, { nodePositions, maximumRerouteEdges: 1 });
  assert.equal(candidate.layoutStatus, "routed");
  assert.deepEqual(graph, before);
  assert.equal(candidate.nodes.find(item => item.id === "a").x, -24);
  const labelState = edge => ({ ...edge, labelAnchor: edge.labelAnchor,
    showLabel: edge.showLabel, labelPlacementHidden: edge.labelPlacementHidden });
  assert.deepEqual(labelState(candidate.edges.find(item => item.id === "bz")), labelState(graph.edges.find(item => item.id === "bz")));
  assert.equal(candidate.nodes.find(item => item.id === "b").x, 0);
  const tree = candidate.wireRoutes.find(item => item.logicalEdgeIds.includes("bz"));
  assert.deepEqual(tree, graph.wireRoutes.find(item => item.logicalEdgeIds.includes("bz")));
  assert.deepEqual(tree.segments[0].start, { x: 40, y: 230 });
});

test("positioned overrides refresh the shared final routing status", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 40, height: 20 },
      { id: "y", kind: "output", label: "y", x: 180, y: 20, width: 40, height: 20 }
    ],
    edges: [{
      id: "ay",
      source: "a",
      target: "y",
      sourcePin: "a",
      targetPin: "y",
      net: "a",
      points: [{ x: 40, y: 30 }, { x: 180, y: 30 }]
    }],
    width: 220,
    height: 60
  };

  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["y", { x: 220, y: 20 }]])
  });
  assert.equal(adjusted.layoutStatus, "routed");
  assert.equal(adjusted.validationMetrics.total, 0);
  assert.equal(adjusted.hasPositionOverrides, true);
});

test("adjust reroutes every branch in an affected driver/net group", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 40, width: 92, height: 28 },
      { id: "y1", kind: "output", label: "y1", x: 500, y: 20, width: 92, height: 36 },
      { id: "y2", kind: "output", label: "y2", x: 500, y: 120, width: 92, height: 36 }
    ],
    edges: [
      { id: "ay1", source: "a", target: "y1", net: "shared", points: [{ x: 92, y: 54 }, { x: 500, y: 38 }] },
      { id: "ay2", source: "a", target: "y2", net: "shared", points: [{ x: 92, y: 54 }, { x: 500, y: 138 }] }
    ]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["y1", { x: 520, y: 180 }]])
  });
  assert.ok(adjusted.edges.every((edge) => edge.routeKind === "positioned-override"));
  assert.deepEqual(adjusted.wireRoutes[0].logicalEdgeIds, ["ay1", "ay2"]);
});

test("cached routed overrides can reroute only the invalidated branch", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 40, width: 92, height: 28 },
      { id: "y1", kind: "output", label: "y1", x: 500, y: 20, width: 92, height: 36 },
      { id: "y2", kind: "output", label: "y2", x: 500, y: 120, width: 92, height: 36 }
    ],
    edges: [
      {
        id: "ay1", source: "a", target: "y1", net: "shared", routeKind: "simple",
        points: [{ x: 92, y: 54 }, { x: 500, y: 38 }]
      },
      {
        id: "ay2", source: "a", target: "y2", net: "shared", routeKind: "simple",
        points: [{ x: 92, y: 54 }, { x: 500, y: 138 }]
      }
    ],
    layoutStatus: "routed"
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["y1", { x: 520, y: 180 }]]),
    expandNetGroups: false,
    validate: false
  });
  assert.equal(adjusted.edges.find((edge) => edge.id === "ay1").routeKind, "positioned-override");
  assert.equal(adjusted.edges.find((edge) => edge.id === "ay2").routeKind, "simple");
  assert.deepEqual(adjusted.wireRoutes[0].logicalEdgeIds, ["ay1", "ay2"]);
});

test("adjust rerouting is invariant to edge array order", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      { id: "b", kind: "input", label: "b", x: 0, y: 180, width: 92, height: 28 },
      { id: "y", kind: "output", label: "y", x: 500, y: 176, width: 92, height: 36 },
      { id: "z", kind: "output", label: "z", x: 500, y: 16, width: 92, height: 36 }
    ],
    edges: [
      { id: "ay", source: "a", target: "y", net: "a", label: "a" },
      { id: "bz", source: "b", target: "z", net: "b", label: "b" }
    ]
  };
  const options = { nodePositions: new Map([["y", { x: 520, y: 176 }], ["z", { x: 520, y: 16 }]]) };

  const forward = applyPositionedOverrides(graph, options);
  const reversed = applyPositionedOverrides({ ...graph, edges: graph.edges.toReversed() }, options);

  assert.deepEqual(normalizeEdges(reversed.edges), normalizeEdges(forward.edges));
});

test("adjust reroutes a net when an unrelated moved cell blocks its old path", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      { id: "y", kind: "output", label: "y", x: 500, y: 16, width: 92, height: 36 },
      { id: "blocker", kind: "cell", label: "blocker", x: 240, y: 180, width: 128, height: 72, ref: { pins: [] } }
    ],
    edges: [{
      id: "ay",
      source: "a",
      target: "y",
      net: "a",
      points: [{ x: 92, y: 34 }, { x: 500, y: 34 }]
    }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["blocker", { x: 240, y: 0 }]])
  });
  const edge = adjusted.edges[0];
  const blocker = adjusted.nodes.find((node) => node.id === "blocker");

  assert.equal(edge.routeKind, "positioned-override");
  assert.equal(edge.routeStrategy, "local-detour");
  assert.equal(polylineIntersectsNode(edge.points, blocker), false);
  assert.ok(Math.min(...edge.points.map((point) => point.y)) >= blocker.y - 8);
});

test("adjust uses a nearby obstacle boundary before considering the graph outer lane", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 20, y: 72, width: 92, height: 28 },
      { id: "y", kind: "output", label: "y", x: 600, y: 68, width: 92, height: 36 },
      { id: "blocker", kind: "cell", label: "blocker", x: 260, y: 180, width: 128, height: 72, ref: { pins: [] } }
    ],
    edges: [{
      id: "ay", source: "a", target: "y", net: "a", label: "a",
      points: [{ x: 112, y: 86 }, { x: 600, y: 86 }]
    }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["blocker", { x: 260, y: 50 }]])
  });
  const edge = adjusted.edges[0];

  assert.equal(Math.min(...edge.points.map((point) => point.y)), 42);
  assert.equal(polylineIntersectsNode(edge.points, adjusted.nodes[2]), false);
});

test("adjust routes an input moved right of a cell around to its left input pin", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      {
        id: "u0", kind: "cell", label: "u0", gateKind: "buffer",
        x: 220, y: 20, width: 128, height: 72,
        pinDirections: { A: { direction: "input" }, Z: { direction: "output" } },
        ref: { pins: [{ pin: "A" }, { pin: "Z" }] }
      }
    ],
    edges: [{ id: "au0", source: "a", target: "u0", sourcePin: "a", targetPin: "A", net: "a" }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["a", { x: 500, y: 42 }]])
  });
  const edge = adjusted.edges[0];
  const target = adjusted.nodes.find((node) => node.id === "u0");
  const targetPoint = edge.points.at(-1);
  const approachPoint = edge.points.at(-2);

  assert.equal(targetPoint.x, target.x);
  assert.ok(approachPoint.x < targetPoint.x);
  assert.equal(polylineCrossesNodeInterior(edge.points, target), false);
});

test("adjust keeps a short connection local instead of sending it around the graph top", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      {
        id: "u0", kind: "cell", label: "u0", gateKind: "buffer",
        x: 220, y: 100, width: 128, height: 72,
        pinDirections: { A: { direction: "input" }, Z: { direction: "output" } },
        ref: { pins: [{ pin: "A" }, { pin: "Z" }] }
      }
    ],
    edges: [{
      id: "au0", source: "a", target: "u0", sourcePin: "a", targetPin: "A",
      net: "a", label: "a"
    }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["u0", { x: 112, y: 100 }]])
  });
  const edge = adjusted.edges[0];
  const endpointYs = [edge.points[0].y, edge.points.at(-1).y];

  assert.ok(edge.points.slice(1, -1).every((point) =>
    point.y >= Math.min(...endpointYs) && point.y <= Math.max(...endpointYs)
  ));
  assert.ok(edge.points.slice(1, -1).every((point) => point.x > 92 && point.x < 112));
});

test("adjust routes an explicit top-side input vertically into its pin", () => {
  const graph = {
    nodes: [
      { id: "c", kind: "input", label: "c", x: 80, y: 20, width: 92, height: 28 },
      {
        id: "custom", kind: "cell", label: "custom", gateKind: "blackbox",
        x: 260, y: 120, width: 128, height: 108,
        pinDirections: {
          A: { direction: "input", side: "left" },
          B: { direction: "input", side: "left" },
          S: { direction: "input", side: "top", role: "select" },
          Y: { direction: "output", side: "right" }
        },
        portDescriptors: [
          { pin: "A", rawPin: "A", direction: "input", side: "left" },
          { pin: "B", rawPin: "B", direction: "input", side: "left" },
          { pin: "S", rawPin: "S", direction: "input", side: "top", role: "select" },
          { pin: "Y", rawPin: "Y", direction: "output", side: "right" }
        ],
        ref: { pins: [{ pin: "A" }, { pin: "B" }, { pin: "S" }, { pin: "Y" }] }
      }
    ],
    edges: [{
      id: "c-custom-s", source: "c", target: "custom", sourcePin: "c", targetPin: "S", net: "c"
    }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["c", { x: 360, y: 44 }]])
  });
  const edge = adjusted.edges[0];
  const custom = adjusted.nodes.find((node) => node.id === "custom");
  const endpoint = edge.points.at(-1);
  const approach = edge.points.at(-2);
  const corner = edge.points.at(-3);

  assert.equal(endpoint.y, custom.y);
  assert.equal(approach.x, endpoint.x);
  assert.ok(approach.y < endpoint.y);
  assert.notEqual(approach.y, endpoint.y);
  assert.ok(Math.abs(corner.x - approach.x) >= 16);
});

test("adjust places a net label away from a nearby net", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      { id: "y", kind: "output", label: "y", x: 500, y: 16, width: 92, height: 36 }
    ],
    edges: [
      {
        id: "ay", source: "a", target: "y", net: "data", label: "data",
        points: [{ x: 92, y: 34 }, { x: 500, y: 34 }]
      },
      {
        id: "nearby", source: "missing-a", target: "missing-y", net: "nearby", label: "nearby",
        points: [{ x: 180, y: 16 }, { x: 420, y: 16 }]
      }
    ]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["y", { x: 520, y: 16 }]])
  });
  const edge = adjusted.edges.find((candidate) => candidate.id === "ay");
  const supportingY = edge.points.find((point, index) =>
    index < edge.points.length - 1 && point.y === edge.points[index + 1].y
  ).y;

  assert.equal(edge.showLabel, true);
  assert.equal(edge.labelAnchor, "middle");
  assert.ok(edge.labelPoint.y > supportingY);
});

test("adjust hides a net label when no segment can hold it safely", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "input", label: "a", x: 0, y: 20, width: 92, height: 28 },
      { id: "y", kind: "output", label: "y", x: 120, y: 16, width: 92, height: 36 }
    ],
    edges: [{
      id: "ay", source: "a", target: "y", net: "long", label: "a_very_long_net_name",
      points: [{ x: 92, y: 34 }, { x: 120, y: 34 }]
    }]
  };
  const adjusted = applyPositionedOverrides(graph, {
    nodePositions: new Map([["y", { x: 122, y: 16 }]])
  });

  assert.equal(adjusted.edges[0].showLabel, false);
});

function polylineIntersectsNode(points, node) {
  const padding = 8;
  return points.some((point, index) => index < points.length - 1 &&
    segmentIntersectsBox(point, points[index + 1], {
      left: node.x - padding,
      right: node.x + node.width + padding,
      top: node.y - padding,
      bottom: node.y + node.height + padding
    }));
}

function polylineCrossesNodeInterior(points, node) {
  return points.slice(0, -2).some((point, index) =>
    segmentIntersectsBox(point, points[index + 1], {
      left: node.x,
      right: node.x + node.width,
      top: node.y,
      bottom: node.y + node.height
    }));
}

function segmentIntersectsBox(start, end, box) {
  if (start.y === end.y) {
    return start.y > box.top && start.y < box.bottom &&
      Math.max(start.x, end.x) > box.left && Math.min(start.x, end.x) < box.right;
  }
  if (start.x === end.x) {
    return start.x > box.left && start.x < box.right &&
      Math.max(start.y, end.y) > box.top && Math.min(start.y, end.y) < box.bottom;
  }
  return false;
}

function normalizeEdges(edges) {
  return edges.map((edge) => ({
    id: edge.id,
    points: edge.points,
    labelPoint: edge.labelPoint,
    labelAnchor: edge.labelAnchor,
    showLabel: edge.showLabel
  })).toSorted((left, right) => left.id.localeCompare(right.id));
}
