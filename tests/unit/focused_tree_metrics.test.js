import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { buildFocusedFaninHierarchy, summarizeFocusedFaninTreeBlocks } from "../../tools/layout_diagnostics/focused_tree_metrics.mjs";
import { runCompareEq012Layouts } from "../../tools/compare_eq012_layouts.mjs";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import acorn from "../../tools/vendor/acorn/acorn.cjs";

test("existing offline diagnostic consumers link to exported Focused helpers", async () => {
  for (const name of ["compare_complete_layouts.mjs", "probe_focused_order_groups.mjs"]) {
    const url = new URL(`../../tools/research/elk_phase_oracle/${name}`, import.meta.url);
    const source = await readFile(url, "utf8");
    const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const imports = ast.body.filter(node => node.type === "ImportDeclaration" &&
      /focusedTreeBlocks\.js$|layout_diagnostics\//.test(node.source.value));
    assert.ok(imports.length > 0);
    for (const declaration of imports) {
      const exports = await import(new URL(declaration.source.value, url));
      for (const specifier of declaration.specifiers) {
        assert.ok(Object.hasOwn(exports, specifier.imported.name), `${name}: missing ${specifier.imported.name}`);
      }
    }
  }
});

function fixture() {
  const nodes = [
    { id: "root", kind: "cell", isFocusedRoot: true, level: 3, y: 100 },
    { id: "a", kind: "cell", level: 2, y: 0 },
    { id: "b", kind: "cell", level: 2, y: 200 },
    { id: "a-leaf", kind: "cell", level: 1, y: 0 },
    { id: "shared", kind: "cell", level: 1, y: 100 },
    { id: "b-leaf", kind: "cell", level: 1, y: 200 }
  ].map(node => Object.freeze({ ...node, height: 20, x: node.level * 100 }));
  const edges = [
    { id: "ar", source: "a", target: "root" },
    { id: "br", source: "b", target: "root" },
    { id: "aa", source: "a-leaf", target: "a" },
    { id: "sa", source: "shared", target: "a" },
    { id: "sb", source: "shared", target: "b" },
    { id: "bb", source: "b-leaf", target: "b" }
  ].map(Object.freeze);
  return Object.freeze({ nodes: Object.freeze(nodes), edges: Object.freeze(edges) });
}

test("developer fanin diagnostics retain hierarchy, visual ranks and alignment statistics", () => {
  const { nodes, edges } = fixture();
  const summary = summarizeFocusedFaninTreeBlocks(nodes, edges);
  assert.deepEqual(summary, {
    rootId: "root", branchRootIds: ["a", "b"], branchCount: 2,
    assignedNodeCount: 5, exclusiveNodeCount: 4, sharedNodeCount: 1,
    membershipGroupCount: 3, fragmentedGroupCount: 0, intervalCount: 5,
    alternationCount: 3, visualRankCount: 2, providerLevelsPresent: true,
    meanParentChildCenterError: 50, crossMembershipEdgeCount: 2,
    hierarchy: {
      branches: [
        { rootId: "a", nodeCount: 2, leafCount: 1, maximumDepth: 1 },
        { rootId: "b", nodeCount: 2, leafCount: 1, maximumDepth: 1 }
      ],
      sharedGroups: [{ ownerIds: ["a", "b"], nodeCount: 1, nodeIds: ["shared"] }],
      childrenByParent: new Map([["a", ["a-leaf"]], ["b", ["b-leaf"]]])
    },
    groups: [
      { ownerIds: ["a"], nodeCount: 2 },
      { ownerIds: ["a", "b"], nodeCount: 1 },
      { ownerIds: ["b"], nodeCount: 2 }
    ],
    levels: [
      { level: 0, nodeCount: 3, groupCount: 3, fragmentedGroupCount: 0, intervalCount: 3 },
      { level: 1, nodeCount: 2, groupCount: 2, fragmentedGroupCount: 0, intervalCount: 2 }
    ]
  });
  assert.deepEqual(buildFocusedFaninHierarchy(nodes, edges), summary.hierarchy);
});

test("developer fanin diagnostics remain immutable and invariant to graph permutation", () => {
  const graph = fixture();
  const before = structuredClone(graph);
  const summary = summarizeFocusedFaninTreeBlocks(graph.nodes, graph.edges);
  assert.deepEqual(summarizeFocusedFaninTreeBlocks(graph.nodes.toReversed(), graph.edges.toReversed()), summary);
  assert.deepEqual(graph, before);
  assert.equal(Object.isFrozen(summary), true);
  assert.equal(Object.isFrozen(summary.groups), true);
  assert.equal(Object.isFrozen(summary.hierarchy.branches), true);
});

test("developer fanin diagnostics infer visual ranks without provider levels and allow empty graphs", () => {
  const graph = fixture();
  const nodes = graph.nodes.map(({ level, ...node }) => node);
  const summary = summarizeFocusedFaninTreeBlocks(nodes, graph.edges);
  assert.equal(summary.providerLevelsPresent, false);
  assert.equal(summary.visualRankCount, 2);
  assert.deepEqual(summary.levels.map(level => level.nodeCount), [3, 2]);
  const empty = summarizeFocusedFaninTreeBlocks([], []);
  assert.equal(empty.rootId, null);
  assert.equal(empty.assignedNodeCount, 0);
  assert.deepEqual(empty.hierarchy.branches, []);
  assert.deepEqual(empty.levels, []);
});

test("layout comparison invokes developer diagnostics on actual active-provider graphs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ngb-layout-diagnostics-"));
  try {
    const file = join(directory, "focused.v");
    await writeFile(file, `module top(input a,b,output y);
      wire n0,n1; BUF first(.A(a),.Y(n0)); BUF second(.A(b),.Y(n1));
      AND2 root(.A(n0),.B(n1),.Y(y)); endmodule`);
    const entries = [];
    const options = { logProcess: (...entry) => entries.push(entry) };
    const argv = [`--fixture=${file}`, "--focus-cell=root", "--cell-spacing=28"];
    const treeReport = await runCompareEq012Layouts([...argv, "--tree-blocks"], options);
    assert.equal(treeReport.exitCode, 0, JSON.stringify(treeReport.output));
    assert.deepEqual(treeReport.output.providers.map(provider => provider.providerId), [DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"]);
    for (const provider of treeReport.output.providers) {
      assert.equal(provider.branchCount, 2);
      assert.ok(provider.assignedNodeCount >= 2);
      assert.equal(provider.hierarchy.branches.length, 2);
    }
    const branchReport = await runCompareEq012Layouts([...argv, "--branch-metrics-only"], options);
    assert.equal(branchReport.exitCode, 0, JSON.stringify(branchReport.output));
    assert.ok(branchReport.output.providers.every(provider => provider.controlledSinkSpacing.sinkCount === 0));
    assert.deepEqual(entries, [], "successful/empty diagnostics must not report errors");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
