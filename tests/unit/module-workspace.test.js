import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { ElkLayoutProvider } from "../../src/layout/elkLayoutProvider.js";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";

const source = `module top (a, b, y); input a, b; output y; wire n;
AND2X1 u0 (.A(a), .B(b), .Y(n)); BUF u1 (.A(n), .Y(y)); endmodule`;
const hierarchySource = `module child (i, o); input i; output o; BUF u_buf (.A(i), .Y(o)); endmodule
module top_h (a, y); input a; output y; child u_child (.i(a), .o(y)); endmodule`;
const repeatedHierarchySource = `module child_r (i, o); input i; output o; BUF u_buf (.A(i), .Y(o)); endmodule
module top_r (a, y); input a; output y; wire n; child_r u_left (.i(a), .o(n)); child_r u_right (.i(n), .o(y)); endmodule`;

async function build(overrides = {}) {
  const module = parseVerilog(source).modules[0];
  return (await buildModuleWorkspace({
    module,
    moduleLibrary: [module],
    layoutProvider: getLayoutProvider(),
    useFanoutHubs: false,
    collapseLargeGroups: false,
    ...overrides
  }));
}

test("module workspace composes graph, view, layout and manual overrides", async () => {
  const workspace = (await build({
    viewMode: "focused",
    coneRootNodeId: "output:y",
    coneDepth: 3,
    nodePositions: new Map([["cell:u0", { x: 333, y: 222 }]])
  }));

  assert.ok(workspace.fullGraph.nodes.length >= workspace.graph.nodes.length);
  assert.notEqual(workspace.autoGraph.nodes.find((node) => node.id === "cell:u0").x, 333);
  assert.deepEqual(
    workspace.graph.nodes
      .filter((node) => node.id === "cell:u0")
      .map((node) => ({ x: node.x, y: node.y })),
    [{ x: 333, y: 222 }]
  );
});

test("cached positioned graphs reuse their scene only for matching geometry and presentation", async () => {
  const module = parseVerilog(source).modules[0];
  const common = {
    module, moduleLibrary: [module], layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
    artifactCache: createWorkspaceArtifactCache(), artifactIdentity: { documentId: "scene-cache", sourceRevision: 1 }
  };
  const first = await buildModuleWorkspace({ ...common, presentationPolicy: { gateSymbolMode: "rectangle" } });
  const warm = await buildModuleWorkspace({ ...common, presentationPolicy: { gateSymbolMode: "rectangle" } });
  assert.equal(warm.scene, first.scene);
  const policy = { gateSymbolMode: "conventional" };
  const conventional = await buildModuleWorkspace({ ...common, presentationPolicy: policy });
  assert.notEqual(conventional.scene, warm.scene);
  assert.notDeepEqual(conventional.scene.readNodes(0, conventional.scene.nodeCount), warm.scene.readNodes(0, warm.scene.nodeCount));
  const moved = await buildModuleWorkspace({ ...common, presentationPolicy: policy, nodePositions: new Map([["cell:u0", { x: 350, y: 100 }]]) });
  assert.notEqual(moved.scene, conventional.scene);
  assert.notDeepEqual(moved.scene.readNodes(0, moved.scene.nodeCount), conventional.scene.readNodes(0, conventional.scene.nodeCount));
  assert.equal((await buildModuleWorkspace({ ...common, presentationPolicy: policy })).scene, conventional.scene);
});

test("live full-graph reuse follows document, session, revision and graph options for the active provider", async () => {
  const module = parseVerilog(source).modules[0];
  const cache = createWorkspaceArtifactCache({ capacity: 8, maximumWeight: 1 });
  const identity = { documentId: "doc-a", sessionId: "left", sourceRevision: 1 };
  const common = { module, moduleLibrary: [module], artifactCache: cache, artifactIdentity: identity,
    layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID) };
  const full = (await buildModuleWorkspace(common)).fullGraph;
  assert.equal(cache.stats().weight, 0);
  assert.equal((await buildModuleWorkspace({ ...common, viewMode: "focused", focusedRootNodeIds: ["cell:u0"],
    presentationPolicy: { gateSymbolMode: "conventional" } })).fullGraph, full);
  for (const changed of [{ documentId: "doc-b" }, { sessionId: "right" }]) {
    const result = await buildModuleWorkspace({ ...common, artifactIdentity: { ...identity, ...changed } });
    assert.notEqual(result.fullGraph, full);
  }
  assert.notEqual((await buildModuleWorkspace({ ...common, showAliases: true })).fullGraph, full);
  const edited = parseVerilog(source.replace("BUF u1", "BUF edited")).modules[0];
  const revised = await buildModuleWorkspace({ ...common, module: edited, moduleLibrary: [edited],
    artifactIdentity: { ...identity, sourceRevision: 2 } });
  assert.ok(revised.fullGraph.nodes.some((node) => node.id === "cell:edited"));
  assert.ok(full.nodes.some((node) => node.id === "cell:u1"));
  const other = parseVerilog(source.replace("module top", "module other")).modules[0];
  assert.notEqual((await buildModuleWorkspace({ ...common, module: other, moduleLibrary: [other] })).fullGraph, full);
  assert.deepEqual((await buildModuleWorkspace({ ...common, layoutProvider: new ElkLayoutProvider({ elkFactory: () => new Elk() }) })).fullGraph, full);
  cache.clearDocument("doc-a");
  assert.notEqual((await buildModuleWorkspace(common)).fullGraph, full);
});

test("module workspace preserves asynchronous provider boundaries", async () => {
  const provider = getLayoutProvider();
  const asyncProvider = {
    id: provider.id,
    layout: (...args) => Promise.resolve(provider.layout(...args))
  };
  const workspacePromise = (build({ layoutProvider: asyncProvider }));

  assert.equal(typeof workspacePromise.then, "function");
  const workspace = await workspacePromise;
  assert.ok(workspace.graph.nodes.length > 0);
  assert.equal(workspace.graph, workspace.autoGraph);
});

test("module workspace forwards cancellation and job identity across its layout stage", async () => {
  const controller = new AbortController();
  let received;
  const pending = (build({signal: controller.signal, jobId: "h08-cancel", layoutProvider: {
    id: "test-async-provider",
    async layout(graph, options) {
      received = options;
      await Promise.resolve();
      if (options.signal?.aborted) throw new DOMException("Layout cancelled", "AbortError");
      return getLayoutProvider().layout(graph, options);
    }
  }}));
  controller.abort();
  await assert.rejects(pending, {name: "AbortError"});
  assert.equal(received.signal, controller.signal);
  assert.equal(received.jobId, "h08-cancel");
});

test("module workspace applies independent Focused depths", async () => {
  const rootOnly = (await build({
    viewMode: "focused",
    coneRootNodeId: "cell:u0",
    faninDepth: 0,
    fanoutDepth: 0
  }));
  const withFanin = (await build({
    viewMode: "focused",
    coneRootNodeId: "cell:u0",
    faninDepth: 1,
    fanoutDepth: 0
  }));

  assert.deepEqual(rootOnly.graph.view, {
    mode: "focused",
    rootNodeId: "cell:u0",
    faninDepth: 0,
    fanoutDepth: 0
  });
  assert.deepEqual(rootOnly.graph.nodes.map((node) => node.id), ["cell:u0"]);
  assert.ok(withFanin.graph.nodes.length > rootOnly.graph.nodes.length);
  assert.equal(withFanin.graph.nodes.some((node) => node.id === "cell:u1"), false);
});

test("module workspace expands an encoded net Focused root without changing the full graph", async () => {
  const workspace = (await build({
    viewMode: "focused",
    focusedRootNodeIds: ["net:n"],
    faninDepth: 1,
    fanoutDepth: 1
  }));

  assert.deepEqual(workspace.graph.view.rootNetIds, ["n"]);
  assert.equal(workspace.fullGraph.nodes.length, 5);
  assert.ok(workspace.graph.nodes.some((node) => node.isFocusedNetEndpoint));
  assert.ok(workspace.graph.edges.some((edge) => edge.net === "n"));
});

test("module workspace keeps Focused traversal inside the selected module boundary", async () => {
  const design = parseVerilog(hierarchySource);
  const top = design.modules.find((module) => module.name === "top_h");
  const workspace = (await buildModuleWorkspace({
    module: top,
    moduleLibrary: design.modules,
    viewMode: "focused",
    hierarchyRoot: {
      rootModuleName: "top_h",
      moduleName: "top_h",
      occurrencePath: [],
      kind: "cell",
      localId: "u_child"
    },
    focusedRootNodeIds: ["cell:u_child"],
    faninDepth: 1,
    fanoutDepth: 1,
    layoutProvider: getLayoutProvider(),
    useFanoutHubs: false,
    collapseLargeGroups: false
  }));
  assert.ok(workspace.graph.nodes.some((node) => node.id === "cell:u_child"));
  assert.equal(workspace.graph.nodes.some((node) => node.ref?.occurrencePath?.join("/") === "u_child"), false);
  assert.ok(workspace.graph.edges.every((edge) => edge.net));
  assert.ok(workspace.fullGraph.nodes.some((node) => node.id === "output:y"));
  assert.equal(workspace.fullGraph.nodes.some((node) => node.ref?.localId === "u_buf"), false);
});

test("module workspace does not project multiple hierarchy roots onto the canvas", async () => {
  const design = parseVerilog(repeatedHierarchySource);
  const top = design.modules.find((module) => module.name === "top_r");
  const workspace = (await buildModuleWorkspace({
    module: top,
    moduleLibrary: design.modules,
    viewMode: "focused",
    hierarchyRoots: [
      { rootModuleName: "top_r", moduleName: "top_r", occurrencePath: [], kind: "cell", localId: "u_left" },
      { rootModuleName: "top_r", moduleName: "top_r", occurrencePath: [], kind: "cell", localId: "u_right" }
    ],
    focusedRootNodeIds: ["cell:u_left", "cell:u_right"],
    faninDepth: 1,
    fanoutDepth: 1,
    layoutProvider: getLayoutProvider(),
    useFanoutHubs: false,
    collapseLargeGroups: false
  }));
  const paths = workspace.graph.nodes
    .filter((node) => node.kind === "cell" && node.ref?.localId === "u_buf")
    .map((node) => node.ref.occurrencePath.join("/"))
    .sort();
  assert.deepEqual(paths, []);
  assert.ok(workspace.graph.nodes.some((node) => node.id === "cell:u_left"));
  assert.ok(workspace.graph.nodes.some((node) => node.id === "cell:u_right"));
});

test("module hierarchy demo top builds a non-empty whole workspace", async () => {
  const fixture = await readFile(new URL("../../examples/module_hierarchy_demo.v", import.meta.url), "utf8");
  const design = parseVerilog(fixture);
  const top = design.modules.find((module) => module.name === "hierarchy_demo_top");
  const workspace = (await buildModuleWorkspace({
    module: top,
    moduleLibrary: design.modules,
    viewMode: "whole",
    layoutProvider: getLayoutProvider(),
    useFanoutHubs: false,
    collapseLargeGroups: false
  }));

  assert.equal(workspace.graph.nodes.length, 6);
  assert.equal(workspace.graph.edges.length, 5);
  assert.deepEqual(
    workspace.graph.nodes.filter((node) => node.kind === "cell").map((node) => node.id).sort(),
    ["cell:u_compute_left", "cell:u_compute_right", "cell:u_diagnostic", "cell:u_io"]
  );
});
