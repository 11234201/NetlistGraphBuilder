import { normalizeShowPath } from "../../contracts/show_path.js";
import { compareLayoutQuality } from "../../layout/layoutQuality.js";
import { cloneNetRoutingOverrides } from "./net_routing.js";
import { normalizeLayoutPolicy, normalizeLegacyNetlistLayoutPolicy } from "../../layout/layoutPolicy.js";
import { normalizeFocusedRootIds as normalizePolicyRoots } from "../../foundation/view_policy.js";
import { parseJsonAttachmentText } from "../../foundation/json_error_location.js";
import { createObjectRef, isObjectRef } from "../../contracts/object_ref.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "./netlist_bus_projection.js";

const COMPACT_BUS_ADAPTER_PROJECTION_VERSION = 2;
const NODE_PROPERTIES = ["label", "title", "subtitle", "gateKind", "inferenceSource"];
const PRESENTATION_FIELDS = ["gateSymbolMode", "connectionMode"];

export function createLayoutGolden(graph, options = {}) {
  const identity = options.identity || {};
  const display = options.layoutOptions?.display;
  const projection = display?.presentationPolicy?.connectionMode
    ? { connectionMode: display.presentationPolicy.connectionMode, version: NETLIST_BUS_PROJECTION_VERSION } : null;
  const golden = {
    kind: "netlist-layout-golden",
    version: projection ? 5 : display?.showPath || display?.occurrenceContext ? 4 : 3,
    ...(projection ? { projection } : {}),
    domainId: identity.domainId || "netlist",
    documentId: identity.documentId || null,
    unitId: identity.unitId || graph.moduleName,
    sourceIdentity: identity.sourceIdentity || null,
    moduleName: graph.moduleName,
    moduleDisplayName: graph.moduleDisplayName,
    layoutOptions: { ...(options.layoutOptions || {}), layoutPolicy: normalizeLayoutPolicy(options.layoutOptions?.layoutPolicy) },
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      label: node.label,
      // These values are replayed as overrides. Rounding a validated box
      // makes an unchanged layout look like a manual edit on import.
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
      ...(projection && node.operatorInfo?.source?.ambiguousOccurrence ? { stableGeometry: false } : {})
    })).toSorted(compareIds)
  };
  if (options.diagnostics !== true) return golden;

  return {
    ...golden,
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      net: edge.net,
      source: edge.source,
      target: edge.target,
      sourcePin: edge.sourcePin,
      targetPin: edge.targetPin,
      routeKind: edge.routeKind,
      routeStrategy: edge.routeStrategy,
      points: (edge.points || []).map(roundPoint),
      labelPoint: edge.labelPoint ? roundPoint(edge.labelPoint) : null,
      labelAnchor: edge.labelAnchor,
      showLabel: edge.showLabel !== false
    })).toSorted(compareIds),
    diff: compareLayoutGraphs(options.baseGraph || graph, graph),
    svgSnapshot: options.svgSnapshot || null
  };
}

export function parseLayoutGolden(value) {
  let golden = value;
  if (typeof value === "string") {
    try {
      golden = parseJsonAttachmentText(value);
    } catch (error) {
      throw new Error(`Invalid Golden JSON: ${error.message}`, { cause: error });
    }
  }

  if (!isRecord(golden) || golden.kind !== "netlist-layout-golden") {
    throw new Error("Not a Netlist Graph Builder layout Golden");
  }
  const version = Number(golden.version);
  if (!Number.isInteger(version) || version < 1 || version > 5) {
    throw new Error(`Unsupported Golden version: ${golden.version ?? "missing"}`);
  }
  if (typeof golden.moduleName !== "string" || golden.moduleName.length === 0) {
    throw new Error("Golden moduleName is missing");
  }
  const display = golden.layoutOptions?.display;
  // An indexed view has no geometry until the user chooses a focus or Whole.
  const acceptsEmpty = (version >= 4 && display?.showPath?.enabled) ||
    (version === 5 && display?.viewMode === "search-first");
  if (!Array.isArray(golden.nodes) || (!golden.nodes.length && !acceptsEmpty)) {
    throw new Error("Golden does not contain layout nodes");
  }
  return golden;
}

export function getLayoutGoldenState(value) {
  const golden = parseLayoutGolden(value);
  const projection = golden.version >= 5 && isRecord(golden.projection) ? {
    connectionMode: typeof golden.projection.connectionMode === "string" ? golden.projection.connectionMode : undefined,
    version: Number.isInteger(golden.projection.version) ? golden.projection.version : undefined
  } : { connectionMode: "legacy", version: 0 };
  const nodePositions = new Map();
  const nodeSizes = new Map();
  const ambiguousGeometry = new Set();
  const legacyBusAdapters = new Set();
  const hasLegacyBusGeometry = Number.isInteger(projection.version) && projection.version < COMPACT_BUS_ADAPTER_PROJECTION_VERSION &&
    projection.connectionMode !== "bits";

  for (const node of golden.nodes) {
    if (!isRecord(node) || typeof node.id !== "string" || node.id.length === 0) continue;
    if (golden.version >= 5 && node.stableGeometry === false) { ambiguousGeometry.add(node.id); continue; }
    if (hasLegacyBusGeometry && (node.id.startsWith("bus-split:") || node.id.startsWith("bus-join:"))) {
      legacyBusAdapters.add(node.id);
      continue;
    }
    const x = finiteNumber(node.x);
    const y = finiteNumber(node.y);
    if (x !== null && y !== null) nodePositions.set(node.id, { x, y });
    const width = finiteNumber(node.width);
    const height = finiteNumber(node.height);
    if (width !== null && height !== null) nodeSizes.set(node.id, { width, height });
  }
  if (nodePositions.size === 0 && golden.nodes.length && !ambiguousGeometry.size && !legacyBusAdapters.size) {
    throw new Error("Golden does not contain valid node positions");
  }

  const layoutOptions = isRecord(golden.layoutOptions) ? golden.layoutOptions : {};
  const layoutPolicy = normalizeLegacyNetlistLayoutPolicy(layoutOptions.layoutPolicy);
  if (typeof layoutPolicy.name !== "string") layoutPolicy.name = normalizeLayoutPolicy().name;
  if ((golden.domainId && typeof golden.domainId !== "string") || (golden.unitId && typeof golden.unitId !== "string"))
    throw new Error("Invalid Golden identity");
  const settings = copyGoldenSettings(layoutOptions, Number(golden.version));
  for (const nodeId of ambiguousGeometry) delete settings.graphOverrides.nodeProperties[nodeId];

  return {
    golden,
    projection,
    identity: {
      domainId: golden.domainId || "netlist",
      documentId: typeof golden.documentId === "string" ? golden.documentId : null,
      unitId: golden.unitId || golden.moduleName,
      sourceIdentity: isRecord(golden.sourceIdentity) ? {
        name: String(golden.sourceIdentity.name || "source"),
        size: finiteNumber(golden.sourceIdentity.size),
        ...(typeof golden.sourceIdentity.fingerprint === "string" && golden.sourceIdentity.fingerprint
          ? { fingerprint: golden.sourceIdentity.fingerprint }
          : {})
      } : null
    },
    moduleName: golden.moduleName,
    nodePositions,
    nodeSizes,
    ...(ambiguousGeometry.size ? { skippedAmbiguousGeometry: ambiguousGeometry.size } : {}),
    ...(legacyBusAdapters.size ? { skippedBusAdapterGeometry: legacyBusAdapters.size } : {}),
    layoutPolicy,
    ...settings
  };
}

// Both the file reader and the receiver need private, editable override and
// badge tables. Archive migrations and geometry filtering happen only once.
export function copyGoldenSettings(layoutOptions, version = 5) {
  const display = isRecord(layoutOptions.display) ? layoutOptions.display : {};
  const focusedRootNodeIds = normalizeRootIds(display.focusedRootNodeIds, display.coneRootNodeId);
  const graphOverrides = isRecord(layoutOptions.graphOverrides) ? layoutOptions.graphOverrides : {};
  const groups = display.expandedGroupIds;
  return {
    graphOverrides: {
      ...cloneNetRoutingOverrides(graphOverrides),
      nodeProperties: copyTable(graphOverrides.nodeProperties, item => cloneStringRecord(item, NODE_PROPERTIES)),
      cellPinDirections: copyTable(graphOverrides.cellPinDirections, cloneStringRecord)
    },
    timingBadgeChoices: copyTable(layoutOptions.timingBadgeChoices, cloneBadgeChoices),
    timingBadgePositions: cloneStringRecord(layoutOptions.timingBadgePositions),
    display: {
      ...(version >= 5 && isRecord(display.presentationPolicy)
        ? { presentationPolicy: cloneStringRecord(display.presentationPolicy, PRESENTATION_FIELDS) } : {}),
      ...(version >= 4 ? { showPath: normalizeShowPath(display.showPath),
        occurrenceContext: readGoldenOccurrence(display.occurrenceContext) } : {}),
      viewMode: normalizeViewMode(display.viewMode),
      coneRootNodeId: typeof display.coneRootNodeId === "string" ? display.coneRootNodeId : null,
      focusedRootNodeIds,
      focusedRootRefs: normalizeFocusedRootRefs(display.focusedRootRefs),
      activeFocusedRootNodeId: focusedRootNodeIds.includes(display.activeFocusedRootNodeId)
        ? display.activeFocusedRootNodeId
        : focusedRootNodeIds[0] || null,
      coneDepth: positiveInteger(display.coneDepth),
      faninDepth: nonNegativeInteger(display.faninDepth),
      fanoutDepth: nonNegativeInteger(display.fanoutDepth),
      useFanoutHubs: optionalBoolean(display.useFanoutHubs),
      collapseLargeGroups: optionalBoolean(display.collapseLargeGroups),
      expandedGroupIds: Array.isArray(groups) || groups instanceof Set
        ? new Set([...groups].filter((id) => typeof id === "string"))
        : null
    }
  };
}

function readGoldenOccurrence(value) {
  if (value == null) return null;
  const { rootModuleName, occurrencePath } = value;
  if (typeof rootModuleName !== "string" || !rootModuleName || !Array.isArray(occurrencePath) ||
      occurrencePath.some(part => typeof part !== "string" || !part)) {
    throw Object.assign(new Error("Invalid Golden occurrence path"), { code: "INVALID_GOLDEN_OCCURRENCE" });
  }
  return { rootModuleName, occurrencePath: [...occurrencePath] };
}

function normalizeRootIds(value, legacyRootNodeId = null) {
  return normalizePolicyRoots(value, legacyRootNodeId);
}

function normalizeFocusedRootRefs(value) {
  return (Array.isArray(value) ? value : []).filter(isObjectRef).map(createObjectRef);
}

export function compareLayoutGraphs(baseGraph, adjustedGraph) {
  const baseById = new Map((baseGraph?.nodes || []).map((node) => [node.id, node]));
  const movedNodes = [];

  for (const node of adjustedGraph?.nodes || []) {
    const base = baseById.get(node.id);
    if (!base) {
      continue;
    }
    const dx = round(node.x - base.x);
    const dy = round(node.y - base.y);
    const distance = round(Math.hypot(dx, dy));
    if (distance <= 0.5) {
      continue;
    }
    movedNodes.push({
      id: node.id,
      kind: node.kind,
      label: node.label,
      from: { x: round(base.x), y: round(base.y) },
      to: { x: round(node.x), y: round(node.y) },
      dx,
      dy,
      distance
    });
  }

  movedNodes.sort((left, right) => right.distance - left.distance || compareIds(left, right));
  const changedEdges = compareRoutes(baseGraph?.edges || [], adjustedGraph?.edges || []);

  return {
    movedNodeCount: movedNodes.length,
    maxMove: movedNodes[0]?.distance || 0,
    averageMove: round(
      movedNodes.reduce((sum, item) => sum + item.distance, 0) / Math.max(1, movedNodes.length)
    ),
    changedEdgeCount: changedEdges.length,
    changedEdges,
    quality: compareLayoutQuality(baseGraph, adjustedGraph),
    movedNodes
  };
}

function compareRoutes(baseEdges, adjustedEdges) {
  const baseById = new Map(baseEdges.map((edge) => [edge.id, edge]));
  const changes = [];
  for (const edge of adjustedEdges) {
    const base = baseById.get(edge.id);
    if (!base) continue;
    const before = routeSignature(base);
    const after = routeSignature(edge);
    if (before === after) continue;
    changes.push({
      id: edge.id,
      net: edge.net,
      before: routeSummary(base),
      after: routeSummary(edge)
    });
  }
  return changes.toSorted(compareIds);
}

function routeSignature(edge) {
  return JSON.stringify({
    kind: edge.routeKind,
    strategy: edge.routeStrategy,
    points: (edge.points || []).map(roundPoint),
    labelPoint: edge.labelPoint ? roundPoint(edge.labelPoint) : null,
    labelAnchor: edge.labelAnchor,
    showLabel: edge.showLabel !== false
  });
}

function routeSummary(edge) {
  return {
    routeKind: edge.routeKind,
    routeStrategy: edge.routeStrategy,
    bends: Math.max(0, (edge.points?.length || 0) - 2),
    points: (edge.points || []).map(roundPoint),
    showLabel: edge.showLabel !== false
  };
}

function compareIds(left, right) {
  return String(left.id || "").localeCompare(String(right.id || ""));
}

function roundPoint(point) {
  return { x: round(point.x), y: round(point.y) };
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positiveInteger(value) {
  const number = finiteNumber(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function nonNegativeInteger(value) {
  const number = finiteNumber(value);
  return Number.isInteger(number) && number >= 0 ? Math.min(99, number) : null;
}

function optionalBoolean(value) {
  return typeof value === "boolean" ? value : null;
}

function normalizeViewMode(value) {
  return ["whole", "focused", "search-first", "hierarchy-overview", "fanin", "fanout"].includes(value) ? value : null;
}

// Copy only the fields the workspace can apply. A diagnostics archive may
// include arbitrary application data even beneath an otherwise valid table.
function copyTable(value, copy) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
}

function cloneBadgeChoices(value) {
  const valid = choice => typeof choice?.pin === "string" && typeof choice.metric === "string";
  const copy = ({ pin, metric }) => ({ pin, metric });
  if (Array.isArray(value)) return value.filter(valid).map(copy);
  return valid(value) ? copy(value) : [];
}

function cloneStringRecord(value, fields) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([key, item]) => (!fields || fields.includes(key)) && typeof item === "string")
  );
}
