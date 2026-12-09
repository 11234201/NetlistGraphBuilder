import assert from "node:assert/strict";
import test from "node:test";
import { resolveRenderBackend } from "../../src/render/render_backend_policy.js";

test("auto uses Canvas only for Whole workspaces above the measured size cutoffs", () => {
  const graph = { nodes: Array(2000), edges: [], layoutProvider: "native-layered" };
  assert.equal(resolveRenderBackend(graph), "svg");
  assert.equal(resolveRenderBackend({ ...graph, nodes: Array(2001) }), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, wireRoutes: [{ segments: Array(15000) }] }), "svg");
  assert.equal(resolveRenderBackend({ ...graph, wireRoutes: [{ segments: Array(15001) }] }), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, edges: [{ points: Array(15002) }] }), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, path: {}, nodes: Array(2001) }), "svg");
  assert.equal(resolveRenderBackend({ ...graph, view: { mode: "focused" }, nodes: Array(2001) }), "svg");
});

test("an explicit backend can override size, except for Search-first and legacy Simple scenes", () => {
  const graph = { nodes: [], edges: [], layoutProvider: "elk-layered" };
  assert.equal(resolveRenderBackend(graph, "canvas"), "canvas");
  assert.equal(resolveRenderBackend({ ...graph, nodes: Array(4000) }, "svg"), "svg");
  assert.equal(resolveRenderBackend({ ...graph, layoutProvider: "simple-layered" }, "canvas"), "svg");
  assert.equal(resolveRenderBackend({ ...graph, view: { mode: "search-first" } }, "canvas"), "svg");
  assert.equal(resolveRenderBackend(graph, "canvas", false), "svg");
});
