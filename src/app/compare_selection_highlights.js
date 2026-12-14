import { gateKind } from "../analysis/moduleCompare.js";
import { findGraphNetEdges, findGraphNodesByName, findGraphPinSelection } from "../domains/netlist/graph_object_refs.js";
import { getCompareNetCounterpartName, getCompareNodeName } from "../domains/netlist/compare_objects.js";
import { getViewportHost } from "../ui/viewport_host.js";
import { CELL_MAPPING_CHANGES } from "../contracts/provider_snapshot.js";
import { readonlyCollection } from "../foundation/readonly_collection.js";

const mappingRoles = new WeakMap(), mappingChanges = new Set(CELL_MAPPING_CHANGES);
function readMappingRoles(mapping) {
  if (!mapping) return null;
  let roles = mappingRoles.get(mapping);
  if (!roles) {
    const left = new Map(), right = new Map();
    for (const group of mapping.groups || []) if (mappingChanges.has(group.change)) {
      for (const id of group.leftNodeIds || []) left.set(id, group.change);
      for (const id of group.rightNodeIds || []) right.set(id, group.change);
    }
    roles = { left: readonlyCollection(left), right: readonlyCollection(right) }; mappingRoles.set(mapping, roles);
  }
  return roles;
}

// A counterpart highlight is a visual match. Only the explicitly selected
// object belongs to that side's ViewSession.
export function renderCompareSelectionHighlights({ compare, elements, readSelection }) {
  const active = compare.selectedSide ? readSelection(compare.selectedSide) : null;
  const activeGraph = compare.graphs[compare.selectedSide];
  for (const side of ["left", "right"]) {
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    const host = getViewportHost(mount);
    if (!host) continue;
    const graph = compare.graphs[side];
    host.setSelection(projectHighlight(graph, readSelection(side), true));
    let counterpart = null;
    if (side !== compare.selectedSide) {
      if (active?.kind === "net") {
        const localId = getCompareNetCounterpartName(activeGraph, graph, active.localId);
        if (localId) counterpart = projectHighlight(graph, { ...active, localId }, false);
      } else counterpart = projectHighlight(graph, active, false);
    }
    host.setHighlights({ counterpart });
  }
}

function projectHighlight(graph, ref, includePins) {
  if (!ref) return undefined;
  if (ref.kind === "net") return { netName: ref.localId, edgeIds: findGraphNetEdges(graph, ref.localId).map(edge => edge.id) };
  const nodes = findGraphNodesByName(graph, ref.kind, ref.localId, ref.occurrencePath);
  const nodeIds = nodes.map(node => node.id);
  if (!includePins || !ref.terminalId) return { nodeIds };
  const edgeIds = new Set(), pinIds = new Set();
  for (const node of nodes) {
    const pins = findGraphPinSelection(graph, node.id, ref.terminalId);
    for (const edgeId of pins.edgeIds || []) edgeIds.add(edgeId);
    for (const pinId of pins.pinIds || []) pinIds.add(pinId);
  }
  return { nodeIds, edgeIds: [...edgeIds], pinIds: [...pinIds] };
}

export function renderCompareDiffHighlights({ compare, elements }) {
  const analysis = compare.analysis;
  if (!analysis) {
    for (const mount of [elements.leftMount, elements.rightMount]) getViewportHost(mount)?.setHighlights({ compare: null });
    return;
  }
  const mapping = readMappingRoles(analysis.mapping);
  const matchedPorts = new Set(analysis.matchedPorts);
  const unmatchedPorts = new Set(analysis.unmatchedPorts);
  const commonGateKinds = new Set(analysis.commonGateKinds);
  const matchedNetNames = new Set(analysis.commonNets);
  for (const side of ["left", "right"]) {
    const matchedNodeIds = new Set(), unmatchedNodeIds = new Set();
    for (const node of compare.graphs[side]?.nodes || []) {
      const name = getCompareNodeName(node);
      const cell = node.kind === "cell", commonGate = cell && commonGateKinds.has(gateKind(node));
      if (matchedPorts.has(name) || commonGate) matchedNodeIds.add(node.id);
      if (unmatchedPorts.has(name) || (cell && !commonGate)) unmatchedNodeIds.add(node.id);
    }
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    getViewportHost(mount)?.setHighlights({ compare: { matchedNodeIds, unmatchedNodeIds, matchedNetNames,
      mappingKinds: mapping?.[side] || new Map() } });
  }
}
