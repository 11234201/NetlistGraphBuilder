import { fixture } from "./provider_source_fixture.js";
import { createDocumentEnvelope } from "../../src/contracts/document.js";
import { registerProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";

export function snapshotFixture() {
  const single = fixture(), releases = [];
  const make = (revision, side) => {
    const info = { designId: "chip", sourceRevision: revision, topModules: ["top"], moduleCount: 2, updatedAt: "2026-12-11T00:00:00Z" };
    const document = createDocumentEnvelope({ documentId: "snapshot:" + side, domainId: "netlist", sourceRevision: revision,
      model: { provider: info, modules: single.modules.map(module => ({ ...module, providerBinding: { designId: "chip", sourceRevision: revision },
        cells: module.cells.map(cell => cell.instance === "tail" ? { ...cell, instance: "tail_" + side } : cell) })) } });
    const modules = document.model.modules, module = modules.find(module => module.name === "top"), child = modules.find(module => module.name === "child");
    for (const module of modules) releases.push(registerProviderModuleSource(module, { client: { request() {} }, info, documentId: document.documentId }));
    const fullGraph = buildWorkspaceGraph(module, { moduleLibrary: modules });
    const graph = { ...fullGraph, providerSourceRefs: true, nodes: single.nodes.map(node => ({ ...node })), edges: [],
      view: { mode: "provider-path", providerTrace: true, providerSourceScope: Object.freeze({ designId: "chip", sourceRevision: revision,
        moduleName: "top", rootModuleName: "top", occurrencePath: Object.freeze([]), documentId: document.documentId }) } };
    const scope = Object.freeze({ designId: "chip", sourceRevision: revision, moduleName: "top", rootModuleName: "top", occurrencePath: Object.freeze([]) });
    return { document, modules, module, child, fullGraph, graph, scope, binding: Object.freeze({ document, scope }) };
  };
  const left = make(1, "left"), right = make(2, "right"), state = single.state;
  Object.assign(state, { document: Object.freeze({ documentId: "doc", domainId: "netlist", sourceRevision: 7,
    model: Object.freeze({ modules: single.modules, provider: Object.freeze({ designId: "chip", sourceRevision: 7 }) }) }), sourceIdentity: "single-source" });
  Object.assign(state.compare, { sourceBindings: Object.freeze({ left: left.binding, right: right.binding }), activeSide: "left",
    fullGraphs: { left: left.fullGraph, right: right.fullGraph }, autoGraphs: { left: left.fullGraph, right: right.fullGraph },
    graphs: { left: left.graph, right: right.graph }, scenes: { left: {}, right: {} }, sideTiming: { left: null, right: null } });
  return { ...single, state, left, right, dispose() { releases.forEach(release => release()); single.dispose(); } };
}
