import assert from "node:assert/strict";
import test from "node:test";
import { assembleCompareWorkspace } from "../../src/app/compareWorkspace.js";

// Keep the large graphs out of the default unit suite. Search-first installs
// empty display graphs but must compare the full topology on each side.
test("Search-first Compare handles many distinct sources and high fanout", () => {
  const size = 150_000;
  const nodes = Array.from({ length: size + 1 }, (_, i) => ({ id: String(i), kind: "cell" }));
  function side(sourceAt) {
    const edges = Array.from({ length: size }, (_, i) => {
      const source = nodes[sourceAt(i)].id;
      return { source, target: nodes[i + 1].id, net: source };
    });
    return { nodes, edges };
  }
  const fullGraphs = { left: side(i => i), right: side(() => 0) };
  const empty = { nodes: [], edges: [], view: { mode: "search-first" } };
  const module = { ports: [], portOrder: [], nets: [] };
  const { analysis } = assembleCompareWorkspace({
    prepared: { fullGraphs }, leftModule: module, rightModule: module,
    results: ["left", "right"].map(() => ({ artifact: { value: { graph: empty } } }))
  });
  assert.equal(analysis.left.maxFanout, 1);
  assert.equal(analysis.left.logicDepth, size + 1);
  assert.equal(analysis.right.maxFanout, size);
  assert.equal(analysis.right.logicDepth, 2);
  assert.equal(analysis.delta.maxFanout, size - 1);
});
