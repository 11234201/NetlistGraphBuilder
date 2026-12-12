import assert from "node:assert/strict";
import test from "node:test";
import { resolveRenderBackend, selectAutoRenderBackend } from "../../src/render/render_backend_policy.js";
import { expectedProductPolicy, policies } from "../e2e/renderer_auto_cases.mjs";

test("Auto uses the approved policy on the committed graph, with or without a view descriptor", () => {
  const { nodeLimit, segmentLimit, includeScopedViews } = policies[expectedProductPolicy];
  const graph = { nodes: Array(nodeLimit), edges: [], layoutProvider: "native-layered" };
  assert.equal(resolveRenderBackend(graph), "svg");
  assert.equal(resolveRenderBackend({ ...graph, nodes: Array(nodeLimit + 1) }), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, wireRoutes: [{ segments: Array(segmentLimit) }] }), "svg");
  assert.equal(resolveRenderBackend({ ...graph, wireRoutes: [{ segments: Array(segmentLimit + 1) }] }), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, edges: [{ points: Array(segmentLimit + 2) }] }), "canvas");
  for (const mode of [undefined, "whole", "focused", "provider-path", "cross-hierarchy-path"]) {
    const sample = { ...graph, view: mode ? { mode } : undefined, path: {}, nodes: Array(nodeLimit + 1) };
    assert.equal(resolveRenderBackend(sample), includeScopedViews ? "canvas" : "svg");
    assert.equal(resolveRenderBackend(sample, "auto", false), "svg");
  }
});

test("an explicit backend can override size, except for Search-first and legacy Simple scenes", () => {
  const graph = { nodes: [], edges: [], layoutProvider: "elk-layered" };
  assert.equal(resolveRenderBackend(graph, "canvas"), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, nodes: Array(4000) }, "svg"), "svg");
  assert.equal(resolveRenderBackend({ ...graph, layoutProvider: "simple-layered" }, "canvas"), "svg");
  assert.equal(resolveRenderBackend({ ...graph, view: { mode: "search-first" } }, "canvas"), "svg");
  assert.equal(resolveRenderBackend(graph, "canvas", false), "svg");
  assert.equal(resolveRenderBackend(null, "canvas"), "svg");
  assert.equal(resolveRenderBackend({ ...graph, view: { mode: "focused" } }, "canvas"), "canvas");
});

for (const [name, policy] of Object.entries(policies)) {
  test(`Auto ${name} uses strict independent size cutoffs on the final workspace`, () => {
    const graph = (n, segments) => ({
      nodes: Array(n), edges: [{ points: Array(20002) }],
      wireRoutes: [{ segments: Array(segments - 3) }, {}, { segments: Array(3) }]
    });
    const { nodeLimit: n, segmentLimit: s } = policy;
    for (const [nodes, segments, expected] of [[n-1,s,"svg"], [n,s-1,"svg"], [n,s,"svg"],
      [n+1,s,"canvas"], [n,s+1,"canvas"], [n+1,s+1,"canvas"]]) {
      const sample = graph(nodes, segments);
      assert.equal(selectAutoRenderBackend(sample, policy), expected);
      sample.wireRoutes.reverse();
      assert.equal(selectAutoRenderBackend(sample, policy), expected);
      sample.wireRoutes = [];
      sample.edges = [{ points: Array(segments) }, {}, { points: [] }, { points: [{}, {}] }];
      assert.equal(selectAutoRenderBackend(sample, policy), expected);
      sample.edges.reverse();
      assert.equal(selectAutoRenderBackend(sample, policy), expected);
    }
    const large = graph(n+1, 10);
    for (const mode of [undefined, "whole", "focused", "provider-path", "cross-hierarchy-path"]) {
      for (const path of [null, { enabled: true }]) {
        const enabled = name !== "A" || (!path && (!mode || mode === "whole"));
        const view = mode ? { mode } : undefined;
        assert.equal(selectAutoRenderBackend({ ...large, view, path }, policy), enabled ? "canvas" : "svg");
        assert.equal(selectAutoRenderBackend({ ...graph(1, 10), view, path }, policy), "svg");
      }
    }
    for (const mode of ["search-first", "hierarchy-overview", "future-view"]) {
      assert.equal(selectAutoRenderBackend({ ...large, view: { mode }, path: {} }, policy), "svg");
    }
  });
}

test("Auto stops at the first sufficient measure without compiling a scene or walking remaining geometry", () => {
  const unexpected = () => assert.fail("excess geometry traversal");
  const graph = { nodes: Array(1001), get edges() { return unexpected(); } };
  assert.equal(selectAutoRenderBackend({ nodes: graph.nodes, get wireRoutes() { return unexpected(); } }, policies.C), "canvas");
  graph.nodes = [];
  graph.wireRoutes = [{ segments: Array(8001) }, { get segments() { return unexpected(); } }];
  assert.equal(selectAutoRenderBackend(graph, policies.C), "canvas");
  assert.equal(selectAutoRenderBackend({ nodes: [], edges: [{ points: Array(8002) }, { get points() { return unexpected(); } }] }, policies.C), "canvas");
});
