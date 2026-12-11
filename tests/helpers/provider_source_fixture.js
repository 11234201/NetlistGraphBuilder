import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { registerProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

export function fixture() {
  const parsed = parseVerilog("module child(input A,output Y);wire mid;BUF_X1 \\buf/0 (.A(A),.Z(mid));BUF_X1 tail(.A(mid),.Z(Y));endmodule " +
    "module top(input a,output y);wire mid;child \\u/0 (.A(a),.Y(mid));child u1(.A(mid),.Y(y));endmodule");
  const names = new Set(parsed.modules.map(module => module.name));
  const modules = immutableSnapshot(parsed.modules.map(module => ({ ...module, providerBinding: { designId: "chip", sourceRevision: 7 },
    cells: module.cells.map(cell => ({ ...cell, isHinst: names.has(cell.type) })) })));
  const controller = new AbortController(), info = { designId: "chip", sourceRevision: 7 }, disposers = [];
  for (const module of modules) disposers.push(registerProviderModuleSource(module, { client: { request() {} }, info,
    documentId: "doc", signal: controller.signal, isCurrent: () => !controller.signal.aborted }));
  const root = modules.find(module => module.name === "top"), child = modules.find(module => module.name === "child");
  const fullGraph = buildWorkspaceGraph(root, { moduleLibrary: modules });
  const childGraph = buildWorkspaceGraph(child, { moduleLibrary: modules });
  const leaf = childGraph.nodes.find(node => node.ref?.instance === "buf/0");
  const nodes = ["u/0", "u1"].map((instance, index) => ({ ...leaf, id: "cell:roi-" + index, label: "Arbitrary leaf display",
    ref: { ...leaf.ref, instance: "flattened-display-" + index, providerObjectRef: { kind: "cell", canonicalId: "buf/0", displayName: "Buffer",
      escaped: true, moduleName: "child", occurrencePath: [instance], signalSpan: null } } }));
  const roi = { ...fullGraph, providerSourceRefs: true, nodes, edges: [], view: { mode: "provider-path", providerTrace: true,
    providerSourceScope: Object.freeze({ designId: "chip", sourceRevision: 7, moduleName: "top", rootModuleName: "top",
      occurrencePath: Object.freeze([]), documentId: "doc" }) } };
  const state = { design: { ...parsed, modules }, currentModule: root, fullGraph, graph: roi,
    focusedRootNodeIds: [], viewMode: "whole", nodePositions: new Map(), nodeSizes: new Map(),
    graphOverrides: { nodeProperties: {}, cellPinDirections: {} },
    compare: { active: true, leftModuleName: "top", rightModuleName: "top", fullGraphs: { left: fullGraph, right: fullGraph },
      graphs: { left: roi, right: roi }, occurrenceContexts: { left: null, right: null } } };
  return { state, root, child, modules, fullGraph, roi, nodes, controller, dispose() { disposers.forEach(dispose => dispose()); } };
}
