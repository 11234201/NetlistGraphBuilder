import { netlistPathIndex } from "./show_path.js";
import { buildWorkspaceGraph, netlistRecognitionOptions } from "./netlist_graph_projection.js";
import { queryNetlistView } from "./netlist_view_query.js";
import { projectNetlistBuses, projectNetlistPath } from "./netlist_bus_projection.js";
import { graphNodeToObjectRef } from "./graph_object_refs.js";
import { createDocumentEnvelope, normalizeSourceInput } from "../../contracts/document.js";
import { defineDomainFeature } from "../../contracts/domain_feature.js";
import { createObjectRef } from "../../contracts/object_ref.js";
import { createViewQuery } from "../../contracts/view_query.js";
import { createStructureWorkerRuntime } from "../../analysis/structure_worker_runtime.js";
import { summarizeStructureWork } from "../../analysis/structure_diagnostics.js";
import { parseVerilog } from "../../parser/verilogParser.js";
import { buildDesignSearchIndex, searchDesignIndex } from "../../search/designSearch.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates, projectHierarchicalCone } from "./hierarchy_connectivity.js";
import { CELL_NAMING_VERSION } from "../../infer/defaultCellRules.js";
import { OPERATOR_PROFILE_VERSION } from "../../infer/operator_profiles.js";

export const NETLIST_DOMAIN_ID = "netlist";
export const NETLIST_LEGACY_DIAGRAM_CONTRACT = "netlist-schematic-graph.v1";

const connectivityTemplateCache = new WeakMap();
const importedIndexes = new WeakMap();

// A Compare pane can reuse the index prepared during import. Its identity
// includes the exact immutable document, even across equal module names.
export function retainNetlistSearchIndex(document, index) {
  if (Object.isFrozen(document) && Object.isFrozen(index)) importedIndexes.set(document, index);
  return index;
}

export const netlistFeature = defineDomainFeature({
  id: NETLIST_DOMAIN_ID,
  pathIndex: netlistPathIndex,
  analysisActivity: Object.freeze({
    title: "Reconvergence",
    stages: Object.freeze({ reconvergence: "Checking reconvergence" }),
    partialSummary: result => summarizeStructureWork(result, result.reconvergence)
  }),
  createAnalysisService(_document, workspace) {
    return createStructureWorkerRuntime(workspace.analysisModel, {
      workerFactory: () => new Worker(new URL("./reconvergence_worker.js", import.meta.url), { type: "module" })
    });
  },
  inputFormats: [
    Object.freeze({ id: "structural-verilog", extensions: Object.freeze([".v", ".sv"]), sourceKinds: Object.freeze(["text"]) })
  ],
  capabilities: {
    focused: true,
    hierarchicalFocused: true,
    compare: true,
    timing: true,
    cellConfig: true,
    diagramContract: NETLIST_LEGACY_DIAGRAM_CONTRACT
  },

  importSource(input, context = {}, parse = parseVerilog) {
    const source = normalizeSourceInput(input);
    if (source.kind !== "text") throw new Error("Structural Verilog input must be text");
    const model = parse(source.text);
    if (model.modules.length === 0) throw new Error("No module declarations found");
    disambiguateSingleSourceModules(model.modules);
    const documentId = context.documentId || `netlist:${encodeURIComponent(source.name)}`;
    return createDocumentEnvelope({
      documentId,
      domainId: NETLIST_DOMAIN_ID,
      sourceRevision: context.sourceRevision || 1,
      source: { ...source, size: source.text.length },
      model,
      diagnostics: model.diagnostics
    });
  },

  listUnits(document) {
    assertNetlistDocument(document);
    return document.model.modules.map((module) => Object.freeze({
      id: module.name,
      label: module.displayName || module.name,
      objectRef: createObjectRef({
        documentId: document.documentId,
        unitId: module.name,
        kind: "module",
        localId: module.name
      })
    }));
  },

  buildSearchIndex(document) {
    assertNetlistDocument(document);
    if (importedIndexes.has(document)) return importedIndexes.get(document);
    return buildDesignSearchIndex(document.model).map((entry) => Object.freeze({
      ...entry,
      objectRef: searchEntryObjectRef(document.documentId, entry)
    }));
  },

  search(index, query, limit) {
    return searchDesignIndex(index, query, limit);
  },

  queryHierarchy(document, root, options = {}) {
    assertNetlistDocument(document);
    if (options.templates) return analyzeHierarchicalCone(document.model, root, options);
    // Registry refresh must see the same effective policy as the cache lookup.
    const recognition = netlistRecognitionOptions(options);
    return analyzeHierarchicalCone(document.model, root, {
      ...options, ...recognition,
      templates: getConnectivityTemplates(document, options, recognition)
    });
  },

  projectHierarchy(document, root, options = {}) {
    const result = this.queryHierarchy(document, root, options);
    return projectHierarchicalCone(result, { documentId: document.documentId });
  },

  queryView(document, query = {}, options = {}) {
    assertNetlistDocument(document);
    const normalizedQuery = createViewQuery(query);
    const module = document.model.modules.find((item) => item.name === normalizedQuery.unitId);
    if (!module) throw new Error(`Unknown netlist module: ${normalizedQuery.unitId}`);
    const fullGraph = buildWorkspaceGraph(module, {
      moduleLibrary: document.model.modules,
      graphOverrides: options.graphOverrides,
      ...netlistRecognitionOptions(options),
      connectionMode: options.presentationPolicy?.connectionMode,
      timing: options.timing,
      timingDisplayPolicy: options.timingDisplayPolicy,
      timingBadgeChoices: options.timingBadgeChoices,
      timingBadgePositions: options.timingBadgePositions,
      showAliases: options.showAliases,
      occurrenceRootModuleName: options.occurrenceRootModuleName || null,
      occurrencePath: options.occurrencePath
    });
    const result = queryNetlistView(fullGraph, {
      ...normalizedQuery,
      moduleLibrary: document.model.modules,
      signal: options.signal ?? normalizedQuery.signal,
      hierarchyOverviewLimits: options.hierarchyOverviewLimits ?? normalizedQuery.hierarchyOverviewLimits,
      preserveLegacyProjection: options.preserveLegacyProjection === true
    }, {
      ...options.transforms,
      unroutedNets: options.graphOverrides?.unroutedNets
    });
    const visibleGraph = normalizedQuery.mode !== "hierarchy-overview" &&
      options.presentationPolicy?.connectionMode === "bus" && !options.preserveLegacyProjection
      ? projectNetlistBuses(result.visibleGraph, fullGraph) : result.visibleGraph;
    const path = projectNetlistPath(visibleGraph, result.path);
    return {
      fullGraph,
      visibleGraph: path ? { ...visibleGraph, path, pathEdgeIds: path.edgeIds } : visibleGraph, path,
      projectionMap: createProjectionMap(document.documentId, module.name, fullGraph, visibleGraph)
    };
  },

  projectDiagram(queryResult) {
    if (!queryResult?.visibleGraph) throw new Error("Netlist query result requires visibleGraph");
    return {
      contract: NETLIST_LEGACY_DIAGRAM_CONTRACT,
      graph: queryResult.visibleGraph,
      projectionMap: queryResult.projectionMap
    };
  }
});

function searchEntryObjectRef(documentId, entry) {
  const target = entry.target || {};
  return createObjectRef({
    documentId,
    unitId: entry.moduleName,
    kind: target.kind || entry.kind,
    localId: target.name || entry.moduleName
  });
}

function createProjectionMap(documentId, unitId, sourceGraph, visibleGraph) {
  const sourceRefById = new Map(sourceGraph.nodes.map((node) => [node.id,
    graphNodeToObjectRef(node, { documentId, unitId })]));
  const projectionMap = new Map();
  for (const node of visibleGraph.nodes) {
    const sourceRef = sourceRefById.get(node.id);
    if (sourceRef) {
      projectionMap.set(node.id, sourceRef);
      continue;
    }
    if (node.kind === "constant" && node.logicalNodeIds?.length) {
      projectionMap.set(node.id, sourceRefById.get(node.logicalNodeIds[0]));
      continue;
    }
    if (node.logicalNodeIds?.length && node.ref?.name && ["input", "output"].includes(node.kind)) {
      projectionMap.set(node.id, createObjectRef({ documentId, unitId, kind: "port", localId: node.ref.name }));
      continue;
    }
    if (["focus-input", "focus-output", "hub"].includes(node.kind) && node.ref?.name) {
      projectionMap.set(node.id, createObjectRef({ documentId, unitId, kind: "net", localId: node.ref.name }));
      continue;
    }

  }
  for (const edge of visibleGraph.edges) {
    if (!edge.net) continue;
    projectionMap.set(edge.id, createObjectRef({ documentId, unitId, kind: "net", localId: edge.net }));
  }
  return projectionMap;
}

function assertNetlistDocument(document) {
  if (document?.domainId !== NETLIST_DOMAIN_ID || !Array.isArray(document?.model?.modules)) {
    throw new Error("A netlist document is required");
  }
}

export function readNetlistConnectivityTemplates(document, options) {
  assertNetlistDocument(document);
  return getConnectivityTemplates(document, options);
}

function getConnectivityTemplates(document, options = {}, recognition = netlistRecognitionOptions(options)) {
  const identity = { ...recognition, graphOverrides: options.graphOverrides, forceDetailedSignals: options.forceDetailedSignals,
    cellNamingVersion: CELL_NAMING_VERSION, operatorProfileVersion: OPERATOR_PROFILE_VERSION };
  const cached = connectivityTemplateCache.get(document);
  if (cached && Object.keys(identity).every(key => Object.is(cached[key], identity[key]))) return cached.templates;
  const templates = buildModuleConnectivityTemplates(document.model, { ...options, ...recognition });
  connectivityTemplateCache.set(document, { ...identity, templates });
  return templates;
}

function disambiguateSingleSourceModules(modules) {
  if (!Array.isArray(modules) || modules.length < 2) return;
  const counts = new Map();
  for (const module of modules) {
    counts.set(module.name, (counts.get(module.name) || 0) + 1);
  }
  const hasDuplicates = [...counts.values()].some((count) => count > 1);
  if (!hasDuplicates) return;
  const usedNames = new Set(modules.filter((module) => counts.get(module.name) === 1).map((module) => module.name));
  const nextIndexByName = new Map();
  for (const module of modules) {
    const rawName = module.name;
    if ((counts.get(rawName) || 0) <= 1) continue;
    const rawDisplayName = module.displayName || rawName;
    module.originalName = rawName;
    let suffix = (nextIndexByName.get(rawName) || 0) + 1;
    while (usedNames.has(`${rawName} #${suffix}`)) suffix += 1;
    nextIndexByName.set(rawName, suffix);
    module.name = `${rawName} #${suffix}`;
    module.displayName = `${rawDisplayName} #${suffix}`;
    usedNames.add(module.name);
  }
}
