import { inferCellKind } from "../../infer/defaultCellRules.js";
import { compareValues } from "./hierarchy_detail_plan.js";
import {
  buildModuleConnectivityTemplates, normalizeOccurrencePath, refreshTemplateRegistry
} from "./hierarchy_template_registry.js";
import { traverseHierarchyCone } from "./hierarchy_cone_traversal.js";

export { createModuleConnectivityTemplate, getHierarchyTemplatePathFacts } from "./hierarchy_template_builder.js";
export { buildModuleConnectivityTemplates };
export { getOccurrenceConnectivityTemplate, createHierarchyOccurrenceReader } from "./hierarchy_template_registry.js";

export const DEFAULT_HIERARCHY_CONE_LIMITS = Object.freeze({
  faninDepth: 3,
  fanoutDepth: 3,
  maximumVisibleNodes: 512,
  maximumFrontier: 1024
});

/**
 * Traverses a cell/net/port without flattening the design. Crossing a module
 * port and its hinst terminal costs zero logical depth; visiting a real logic
 * cell costs one. The result is suitable for a later graph projection and is
 * deliberately independent from parser array order.
 */
export function analyzeHierarchicalCone(design, root, options = {}) {
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  refreshTemplateRegistry(templates, options);
  const limits = normalizeLimits(options);
  const rootModuleName = root?.rootModuleName || root?.moduleName;
  const rootPath = normalizeOccurrencePath(root?.occurrencePath);
  const result = createResult(root, rootModuleName, rootPath, limits);
  traverseHierarchyCone(result, templates, root, normalizeDirections(options.direction));
  return finalizeResult(result);
}

/** Analyze multiple occurrence-aware roots as one bounded hierarchical cone. */
export function analyzeHierarchicalCones(design, roots, options = {}) {
  const normalizedRoots = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  if (normalizedRoots.length <= 1) return analyzeHierarchicalCone(design, normalizedRoots[0] || null, options);
  const maximumVisibleNodes = normalizeLimit(
    options.maximumVisibleNodes ?? options.maxNodes,
    DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes,
    1
  );
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  const results = normalizedRoots.map((root) => analyzeHierarchicalCone(design, root, {
    ...options,
    templates,
    maximumVisibleNodes
  }));
  return finalizeMergedResult(results, normalizedRoots, maximumVisibleNodes);
}

/** Project a bounded hierarchical query while retaining occurrence identity. */
export function projectHierarchicalCone(result, options = {}) {
  const documentId = options.documentId || "hierarchy:projection";
  const nodes = (result?.nodes || []).map((node) => ({
    id: node.id,
    kind: node.kind,
    label: node.label || node.localId,
    moduleName: node.moduleName,
    localId: node.localId,
    direction: node.direction || null,
    type: node.type || null,
    semantics: node.semantics || null,
    ...(node.operatorInfo ? { operatorInfo: node.operatorInfo, cellClass: node.operatorInfo.cellClass } : {}),
    occurrencePath: [...(node.occurrencePath || [])],
    ref: {
      documentId,
      unitId: node.moduleName,
      kind: node.kind === "cell" ? "cell" : node.kind,
      localId: node.localId,
      ...(node.occurrencePath?.length ? { occurrencePath: [...node.occurrencePath] } : {})
    }
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = (result?.links || []).filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target)).map((link) => ({
    id: JSON.stringify([link.source, link.target, link.relation]),
    source: link.source,
    target: link.target,
    relation: link.relation,
    depth: link.depth
  }));
  return {
    view: { mode: "hierarchical-cone", root: result?.root || null },
    nodes,
    edges,
    diagnostics: [...(result?.diagnostics || [])],
    truncated: Boolean(result?.truncated),
    partial: Boolean(result?.partial),
    hiddenNodeCount: Number(result?.hiddenNodeCount) || 0
  };
}

/**
 * Adapt a hierarchical projection to the renderer-neutral graph contract used
 * by the regular measure/layout/Scene pipeline. Net nodes become explicit hubs;
 * this keeps occurrence identity visible without flattening the source design.
 */
export function projectHierarchicalRenderGraph(result, options = {}) {
  const projection = projectHierarchicalCone(result, options);
  const renderId = (node) => {
    const path = (node.occurrencePath || []).map(encodeURIComponent);
    const id = [...path, encodeURIComponent(node.localId)].join("/");
    return (node.kind === "net" ? "hub" : node.kind) + ":" + id;
  };
  const idMap = new Map(projection.nodes.map((node) => [node.id, renderId(node)]));
  const nodes = projection.nodes.map((node) => {
    const id = idMap.get(node.id);
    if (node.kind === "net") {
      return {
        ...node,
        id,
        kind: "hub",
        label: node.label,
        title: "NET",
        subtitle: node.moduleName,
        ref: { ...node.ref, kind: "net" }
      };
    }
    if (node.kind === "port") {
      const kind = node.direction === "output" ? "output" : "input";
      return { ...node, id, kind, title: kind.toUpperCase(), ref: { ...node.ref, kind } };
    }
    if (node.kind === "cell") {
      const inferred = node.semantics || inferCellKind(node.type || node.label);
      return {
        ...node,
        id,
        gateKind: inferred.kind,
        inferenceSource: inferred.source,
        ...(inferred.naming ? { namingInference: inferred.naming } : {}),
        title: inferred.title || (inferred.kind === "operator" && node.operatorInfo?.family) || inferred.kind.toUpperCase(),
        subtitle: node.type || node.moduleName,
        pinDirections: { IN: { direction: "input", role: "data" }, OUT: { direction: "output", role: "data" } },
        portDescriptors: [
          { pin: "IN", rawPin: "IN", direction: "input", role: "data", side: "left" },
          { pin: "OUT", rawPin: "OUT", direction: "output", role: "data", side: "right" }
        ]
      };
    }
    return { ...node, id };
  });
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = projection.edges.map((edge) => {
    const source = nodeById.get(idMap.get(edge.source));
    const target = nodeById.get(idMap.get(edge.target));
    const net = source?.kind === "hub" ? source.label : target.label;
    return {
      id: edge.id,
      source: idMap.get(edge.source),
      target: idMap.get(edge.target),
      net,
      sourcePin: "OUT",
      targetPin: "IN",
      sourceRole: "source",
      targetRole: "target",
      relation: edge.relation,
      depth: edge.depth
    };
  });
  return {
    ...projection,
    nodes,
    edges,
    stats: {
      ports: nodes.filter((node) => node.kind === "input" || node.kind === "output").length,
      nets: nodes.filter((node) => node.kind === "hub").length,
      cells: nodes.filter((node) => node.kind === "cell").length,
      assigns: nodes.filter((node) => node.kind === "assign").length
    }
  };
}

function createResult(root, rootModuleName, rootPath, limits) {
  return {
    root: root ? { ...root, occurrencePath: [...rootPath] } : null,
    rootModuleName,
    rootOccurrencePath: [...rootPath],
    limits,
    nodes: [],
    nodeById: new Map(),
    links: [],
    linkKeys: new Set(),
    diagnostics: [],
    boundaryKeys: new Set(),
    templateDiagnosticKeys: new Set(),
    hiddenNodeCount: 0,
    truncated: false,
    partial: false
  };
}

function finalizeResult(result) {
  return Object.freeze({
    root: result.root ? Object.freeze(result.root) : null,
    rootModuleName: result.rootModuleName,
    rootOccurrencePath: Object.freeze([...result.rootOccurrencePath]),
    nodes: Object.freeze(result.nodes.toSorted(compareNode)),
    links: Object.freeze(result.links.toSorted(compareLink)),
    diagnostics: Object.freeze(result.diagnostics.toSorted(compareDiagnostic)),
    hiddenNodeCount: result.hiddenNodeCount,
    truncated: result.truncated,
    partial: result.partial
  });
}

function finalizeMergedResult(results, roots, maximumVisibleNodes) {
  const nodes = [];
  const nodeById = new Map();
  let hiddenNodeCount = 0;
  let truncated = false;
  const links = new Map();
  const diagnostics = new Map();
  for (const result of results) {
    hiddenNodeCount += result.hiddenNodeCount || 0;
    truncated ||= result.truncated;
    for (const node of result.nodes || []) {
      if (nodeById.has(node.id)) continue;
      if (nodes.length >= maximumVisibleNodes) {
        hiddenNodeCount += 1;
        truncated = true;
        continue;
      }
      nodeById.set(node.id, node);
      nodes.push(node);
    }
    for (const link of result.links || []) {
      const key = `${link.source}|${link.target}|${link.relation || ""}`;
      if (!links.has(key) && nodeById.has(link.source) && nodeById.has(link.target)) links.set(key, link);
    }
    for (const item of result.diagnostics || []) {
      const key = `${item.code || ""}|${item.message || ""}`;
      diagnostics.set(key, item);
    }
  }
  const first = results[0] || null;
  return Object.freeze({
    root: roots.length === 1 ? first?.root || null : Object.freeze({ roots: roots.map((root) => ({ ...root })) }),
    rootModuleName: first?.rootModuleName || null,
    rootOccurrencePath: Object.freeze([...(first?.rootOccurrencePath || [])]),
    nodes: Object.freeze(nodes.toSorted(compareNode)),
    links: Object.freeze([...links.values()].toSorted(compareLink)),
    diagnostics: Object.freeze([...diagnostics.values()].toSorted(compareDiagnostic)),
    hiddenNodeCount,
    truncated,
    partial: results.some(result => result.partial)
  });
}

function normalizeLimits(options) {
  return {
    faninDepth: normalizeLimit(options.faninDepth, DEFAULT_HIERARCHY_CONE_LIMITS.faninDepth, 0),
    fanoutDepth: normalizeLimit(options.fanoutDepth, DEFAULT_HIERARCHY_CONE_LIMITS.fanoutDepth, 0),
    maximumVisibleNodes: normalizeLimit(options.maximumVisibleNodes ?? options.maxNodes, DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes, 1),
    maximumFrontier: normalizeLimit(options.maximumFrontier, DEFAULT_HIERARCHY_CONE_LIMITS.maximumFrontier, 1),
    maximumDepth: normalizeLimit(options.maximumDepth, 64, 0)
  };
}

function normalizeDirections(value) {
  if (value === "fanin" || value === "fanout") return [value];
  return ["fanin", "fanout"];
}

function compareNode(left, right) {
  return compareValues(left.id, right.id);
}

function compareLink(left, right) {
  return compareValues(`${left.source}|${left.target}|${left.relation}`, `${right.source}|${right.target}|${right.relation}`);
}

function compareDiagnostic(left, right) {
  return compareValues(`${left.code}:${left.message}`, `${right.code}:${right.message}`);
}

function normalizeLimit(value, fallback, minimum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(minimum, Math.floor(number)) : fallback;
}
