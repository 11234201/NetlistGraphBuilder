import { netlistPathIndex } from "./show_path.js";
import { buildWorkspaceGraph } from "./netlist_graph_projection.js";
import { queryNetlistView } from "./netlist_view_query.js";
import { projectNetlistBuses, projectNetlistPath } from "./netlist_bus_projection.js";
import { graphNodeToObjectRef } from "./graph_object_refs.js";
import { createDocumentEnvelope, normalizeSourceInput } from "../../contracts/document.js";
import { defineDomainFeature } from "../../contracts/domain_feature.js";
import { createObjectRef } from "../../contracts/object_ref.js";
import { createViewQuery } from "../../contracts/view_query.js";
import { createStructureWorkerRuntime } from "../../analysis/structure_worker_runtime.js";
import { parseVerilog } from "../../parser/verilogParser.js";
import { buildDesignSearchIndex, searchDesignIndex } from "../../search/designSearch.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates, projectHierarchicalCone } from "./hierarchy_connectivity.js";
import { CELL_NAMING_VERSION } from "../../infer/defaultCellRules.js";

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

  importSource(input, context = {}) {
    const source = normalizeSourceInput(input);
    if (source.kind !== "text") throw new Error("Structural Verilog input must be text");
    const model = parseVerilog(source.text);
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
    return analyzeHierarchicalCone(document.model, root, {
      ...options,
      templates: options.templates || getConnectivityTemplates(document, options)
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
      cellConfig: options.cellConfig,
      connectionMode: options.presentationPolicy?.connectionMode,
      cellLibrary: options.cellLibrary,
      builtinCellRecognition: options.builtinCellRecognition,
      preserveLegacyProjection: options.preserveLegacyProjection,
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

function getConnectivityTemplates(document, options = {}) {
  const builtinCellRecognition = options.builtinCellRecognition !== false && options.preserveLegacyProjection !== true;
  const cached = connectivityTemplateCache.get(document);
  if (cached && cached.cellLibrary === options.cellLibrary && cached.cellConfig === options.cellConfig &&
      cached.graphOverrides === options.graphOverrides && cached.builtinCellRecognition === builtinCellRecognition &&
      cached.cellNamingVersion === CELL_NAMING_VERSION) return cached.templates;
  const templates = buildModuleConnectivityTemplates(document.model, { ...options, builtinCellRecognition });
  connectivityTemplateCache.set(document, { templates, cellLibrary: options.cellLibrary,
    cellConfig: options.cellConfig, graphOverrides: options.graphOverrides, builtinCellRecognition, cellNamingVersion: CELL_NAMING_VERSION });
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
