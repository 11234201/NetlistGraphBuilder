import assert from "node:assert/strict";
import test from "node:test";
import {
  addWorkspaceHeadroom,
  applyWorkspaceOverrides,
  layoutWorkspaceGraph
} from "../../src/app/layoutWorkspace.js";

const graph = {
  nodes: [{ id: "n", kind: "input", x: 0, y: 0, width: 40, height: 20, ports: [] }],
  edges: [],
  width: 40,
  height: 20
};

test("layout workspace keeps automatic and adjusted graphs separate", () => {
  const provider = { layout: (value) => structuredClone(value) };
  const result = layoutWorkspaceGraph(graph, {
    layoutProvider: provider,
    nodePositions: new Map([["n", { x: 120, y: 80 }]])
  });

  assert.deepEqual({ x: result.autoGraph.nodes[0].x, y: result.autoGraph.nodes[0].y }, { x: 0, y: 0 });
  assert.deepEqual({ x: result.graph.nodes[0].x, y: result.graph.nodes[0].y }, { x: 120, y: 80 });
});

test("layout workspace retains legacy top padding with a separate zero-origin camera extent", () => {
  const providerGraph = {
    ...structuredClone(graph),
    edges: [{
      id: "e",
      points: [{ x: 40, y: 10 }, { x: 80, y: 10 }],
      labelPoint: { x: 60, y: 10 }
    }],
    wireRoutes: [{
      id: "wire:e",
      segments: [{ start: { x: 40, y: 10 }, end: { x: 80, y: 10 } }],
      junctions: [{ x: 60, y: 10 }],
      labelPoint: { x: 60, y: 10 }
    }]
  };
  const adjusted = addWorkspaceHeadroom(providerGraph, { spacing: { topPadding: 160 } });

  assert.equal(providerGraph.nodes[0].y, 0);
  assert.equal(providerGraph.edges[0].points[0].y, 10);
  assert.equal(adjusted.nodes[0].y, 160);
  assert.deepEqual(adjusted.edges[0].points.map((point) => point.y), [170, 170]);
  assert.equal(adjusted.edges[0].labelPoint.y, 170);
  assert.deepEqual(adjusted.wireRoutes[0].segments[0], {
    start: { x: 40, y: 170 },
    end: { x: 80, y: 170 }
  });
  assert.deepEqual(adjusted.wireRoutes[0].junctions, [{ x: 60, y: 170 }]);
  assert.deepEqual(adjusted.wireRoutes[0].labelPoint, { x: 60, y: 170 });
  assert.deepEqual(adjusted.bounds, { x: 0, y: 160, width: 80, height: 20 });
  assert.equal(adjusted.height, 20);
  assert.deepEqual(adjusted.legacyViewportBounds, { x: 0, y: 0, width: 40, height: 180 });
});

test("layout workspace preserves asynchronous providers", async () => {
  const provider = { layout: async (value) => structuredClone(value) };
  const result = layoutWorkspaceGraph(graph, { layoutProvider: provider });
  assert.equal(typeof result.then, "function");
  const resolved = await result;
  assert.equal(resolved.graph, resolved.autoGraph);
});

test("cancelled provider completion stops before inspecting uncommitted geometry", async () => {
  const controller = new AbortController();
  let complete;
  const source = { nodes: [{ id: "unpositioned" }], edges: [] };
  const before = structuredClone(source);
  const result = layoutWorkspaceGraph(source, {
    signal: controller.signal, layoutProvider: { layout: () => new Promise(resolve => { complete = resolve; }) }
  });
  controller.abort(); complete(source);
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(source, before);
});

test("layout workspace forwards job cancellation metadata to providers", () => {
  const controller = new AbortController();
  let received;
  const provider = {
    layout(value, options) {
      received = options;
      return structuredClone(value);
    }
  };
  layoutWorkspaceGraph(graph, {
    layoutProvider: provider,
    signal: controller.signal,
    jobId: "job:layout-1"
  });
  assert.equal(received.signal, controller.signal);
  assert.equal(received.jobId, "job:layout-1");
});

test("cached workspace overrides never rerun the layout provider", () => {
  let providerCalls = 0;
  const provider = {
    layout(value) {
      providerCalls += 1;
      return structuredClone(value);
    }
  };
  const result = layoutWorkspaceGraph(graph, { layoutProvider: provider });

  const adjusted = applyWorkspaceOverrides(result.autoGraph, {
    nodePositions: new Map([["n", { x: 160, y: 90 }]])
  });

  assert.equal(providerCalls, 1);
  assert.deepEqual({ x: adjusted.nodes[0].x, y: adjusted.nodes[0].y }, { x: 160, y: 90 });
});
