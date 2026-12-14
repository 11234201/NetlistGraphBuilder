import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { buildModuleFullGraph, buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { prepareCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { buildCrossHierarchyPathQuery } from "../../src/app/cross_hierarchy_path_workspace.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { netlistFeature, readNetlistConnectivityTemplates } from "../../src/domains/netlist/netlist_feature.js";
import { getOccurrenceConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";

const mux = { aliases: [{ type: "PICK", family: "MUX" }] };
const pmux = { aliases: [{ type: "PICK", family: "PMUX" }] };
const cell = graph => graph.nodes.find(node => node.ref?.instance === "u");
const source = `module top(input [3:0] a,b, input s, output [3:0] y);
  PICK u(.A({a[3:2],a[1:0]}),.B(b),.S(s),.Y(y)); endmodule`;

function fixture(text = source) {
  const document = netlistFeature.importSource({ name: "selectors.v", text }, { documentId: "selectors" });
  const moduleLibrary = document.model.modules;
  return { document, moduleLibrary, module: moduleLibrary[0], layoutProvider: getLayoutProvider(),
    artifactIdentity: { documentId: document.documentId, sourceRevision: document.sourceRevision, sessionId: "single" },
    artifactCache: createWorkspaceArtifactCache(), presentationPolicy: { connectionMode: "bits" } };
}

test("the full graph and automatic layout cache follow the effective alias across config changes", async () => {
  const options = fixture();
  const original = structuredClone(options.document.model);
  const config = operatorProfiles => parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {}, operatorProfiles });
  const configured = await buildModuleWorkspace({ ...options, cellConfig: config(mux) });
  const replaced = await buildModuleWorkspace({ ...options, cellConfig: config(pmux), operatorProfiles: mux });
  assert.equal(cell(configured.fullGraph).gateKind, "mux");
  assert.equal(replaced.fullGraph, configured.fullGraph);
  assert.equal(replaced.autoGraph, configured.autoGraph);
  const changed = await buildModuleWorkspace({ ...options, cellConfig: config(pmux) });
  assert.equal(cell(changed.fullGraph).gateKind, "pmux");
  assert.notEqual(changed.autoGraph, configured.autoGraph);
  const direct = await buildModuleWorkspace({ ...options, operatorProfiles: mux });
  assert.deepEqual(direct.fullGraph, configured.fullGraph);
  assert.equal(cell((await buildModuleWorkspace(options)).fullGraph).gateKind, "blackbox");
  const warm = await buildModuleWorkspace({ ...options, operatorProfiles: structuredClone(mux) });
  assert.equal(warm.autoGraph, direct.autoGraph);
  const cold = await buildModuleWorkspace({ ...options, operatorProfiles: mux, artifactCache: null });
  assert.deepEqual(warm.graph, cold.graph);
  assert.deepEqual(options.document.model, original);
});

test("view, full graph and cached hierarchy use the same profile and bit budget", () => {
  const options = fixture();
  const { document } = options;
  const selected = { operatorProfiles: mux };
  const initial = readNetlistConnectivityTemplates(document);
  const enabled = readNetlistConnectivityTemplates(document, selected);
  assert.notEqual(enabled, initial);
  assert.equal(readNetlistConnectivityTemplates(document, selected), enabled);
  assert.equal(initial.get("top").cellByInstance.get("u").semantics.kind, "blackbox");
  const configured = readNetlistConnectivityTemplates(document, {
    operatorProfiles: null, cellConfig: { cells: {}, operatorProfiles: mux }
  });
  assert.deepEqual(configured.get("top").cellByInstance.get("u"), enabled.get("top").cellByInstance.get("u"));
  const limited = value => value.diagnostics.some(item => item.code === "vector-width-limit" &&
    item.reason === "bit-detail-budget" && item.maximumMaterializedBits === 0);
  for (const maximumMaterializedBits of [undefined, 0, undefined]) {
    const request = { ...selected, maximumMaterializedBits, presentationPolicy: options.presentationPolicy };
    const graph = buildModuleFullGraph({ ...options, ...request, connectionMode: "bits" });
    const view = netlistFeature.queryView(document, { unitId: "top" }, request);
    const template = readNetlistConnectivityTemplates(document, request).get("top");
    const leaf = template.cellByInstance.get("u");
    assert.equal(cell(graph).gateKind, "mux");
    assert.deepEqual(cell(graph).operatorInfo, leaf.operatorInfo);
    assert.deepEqual(view.fullGraph, graph);
    for (const result of [graph, template]) assert.equal(limited(result), maximumMaterializedBits === 0);
  }
  assert.equal(readNetlistConnectivityTemplates(document).get("top").cellByInstance.get("u").semantics.kind, "blackbox");
  assert.equal(enabled.get("top").cellByInstance.get("u").semantics.kind, "mux");
});

test("Compare keeps each parameterized occurrence and pin override isolated", () => {
  const options = fixture(`module leaf #(parameter W=4)(input [W-1:0] a,b,input s,output [W-1:0] y);
    PICK u(.A(a),.B(b),.S(s),.Y(y)); endmodule
    module top(input [7:0] a,b,input s,output [1:0] l,output [7:0] r);
    leaf #(.W(2)) small_leaf(.a(a[1:0]),.b(b[1:0]),.s(s),.y(l));
    leaf #(.W(8)) large_leaf(.a(a),.b(b),.s(s),.y(r)); endmodule`);
  const compare = { ...options, leftModule: options.module, rightModule: options.module, operatorProfiles: mux,
    occurrenceContexts: { left: { rootModuleName: "top", occurrencePath: ["small_leaf"] },
      right: { rootModuleName: "top", occurrencePath: ["large_leaf"] } } };
  const first = prepareCompareWorkspace(compare).fullGraphs;
  const templates = readNetlistConnectivityTemplates(options.document, { operatorProfiles: mux });
  for (const [side, width] of [["left", 2], ["right", 8]]) {
    const info = cell(first[side]).operatorInfo;
    const { occurrencePath } = compare.occurrenceContexts[side];
    const leaf = getOccurrenceConnectivityTemplate(templates, "top", occurrencePath).cellByInstance.get("u");
    assert.equal(info.ports.find(pin => pin.name === "A").actualWidth, width);
    assert.deepEqual(leaf.operatorInfo, info);
  }
  const changed = prepareCompareWorkspace({ ...compare, graphOverrides: {
    left: { cellPinDirections: { u: { S: "output" } } }
  } }).fullGraphs;
  assert.equal(changed.right, first.right);
  assert.equal(cell(changed.left).operatorInfo.interfaceStatus, "mismatch");
  assert.equal(cell(first.left).pinDirections.S.role, "select");
  assert.equal(prepareCompareWorkspace(compare).fullGraphs.left, first.left);
});

test("cross-hierarchy requests use the workspace alias with and without a document cache", async () => {
  const options = fixture("module top(input a,b,s,output y); PICK u(.A(a),.B(b),.S(s),.Y(y)); endmodule");
  const showPath = { starts: ["input:a"], ends: ["output:y"] };
  for (const document of [options.document, undefined]) {
    for (const operatorProfiles of [undefined, mux, undefined]) {
      const request = { ...options, document, operatorProfiles, showPath };
      const result = await buildCrossHierarchyPathQuery(buildModuleFullGraph(request), request);
      assert.equal(result.path.status, operatorProfiles ? "complete" : "partial");
    }
  }
});

test("legacy hierarchy refresh cannot re-enable recognition or contaminate the active policy", () => {
  const { document } = fixture("module top(input a,output y); sg13g2_buf_1 u(.A(a),.X(y)); endmodule");
  const root = { rootModuleName: "top", kind: "net", localId: "y" };
  for (const preserveLegacyProjection of [false, true, false]) {
    const options = { preserveLegacyProjection, builtinCellRecognition: true, direction: "fanin" };
    const hierarchy = netlistFeature.queryHierarchy(document, root, options);
    const expected = preserveLegacyProjection ? "blackbox" : "buf";
    assert.equal(hierarchy.nodes.find(node => node.localId === "u").semantics.kind, expected);
    assert.equal(readNetlistConnectivityTemplates(document, options).get("top").cellByInstance.get("u").semantics.kind, expected);
  }
});

test("a resident Worker refreshes the alias and diagnostics without retransmitting the IR", async t => {
  const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
  const messages = [];
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry, messages));
  t.after(() => compute.dispose());
  const options = { ...fixture(), viewMode: "search-first" };
  const invalid = { aliases: [...mux.aliases, ...pmux.aliases] };
  for (const operatorProfiles of [mux, invalid, undefined, mux]) {
    const request = { ...options, operatorProfiles };
    const { fullGraph } = await compute.build(request);
    const cold = await buildModuleWorkspace({ ...request, artifactCache: null });
    assert.deepEqual(fullGraph, cold.fullGraph);
    assert.equal(cell(fullGraph).gateKind, operatorProfiles === mux ? "mux" : "blackbox");
    const conflicts = fullGraph.diagnostics.filter(item => item.code === "operator-profile-invalid");
    assert.equal(conflicts.length, operatorProfiles === invalid ? 1 : 0);
    if (conflicts.length) assert.equal(conflicts[0].instance, "u");
  }
  assert.deepEqual(messages.map(message => Boolean(message.sources)), [true, false, false, false]);
});
