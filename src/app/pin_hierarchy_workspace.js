import { createObjectRef } from "../contracts/object_ref.js";
import { findGraphNetEdges, findGraphNodesByName } from "../domains/netlist/graph_object_refs.js";
import { resolveModuleNavigationQuery } from "./module_navigation_query.js";
import { shouldUseSearchFirst } from "./graphWorkspace.js";

export function pinHierarchyQuery(graph, module, target, threshold, depths = {}) {
  if (target.kind === "module") {
    return { viewMode: shouldUseSearchFirst(module, threshold) ? "search-first" : "whole",
      showPath: null, coneRootNodeId: null, focusedRootNodeIds: [], activeFocusedRootNodeId: null };
  }
  if (target.kind === "net") {
    const { coneDepth = 3, faninDepth = coneDepth, fanoutDepth = coneDepth } = depths;
    return { ...resolveModuleNavigationQuery(graph, { navigationFocus: { target, replace: true } }),
      coneDepth, faninDepth, fanoutDepth };
  }
  const nodes = findPinHierarchyNodes(graph, target);
  if (!nodes.length) throw missingTarget(target);
  const focused = shouldUseSearchFirst(module, threshold);
  const focusedRootNodeIds = focused ? nodes.map(node => node.id) : [];
  return {
    showPath: null, coneRootNodeId: null,
    viewMode: focused ? "focused" : "whole", focusedRootNodeIds,
    activeFocusedRootNodeId: focusedRootNodeIds[0] || null,
    ...(focused ? { faninDepth: 1, fanoutDepth: 1 } : {})
  };
}

export function findPinHierarchyNodes(graph, target) {
  const kind = target.objectKind || (target.instance ? "cell" : "port");
  const name = target.instance || target.portNet;
  const exact = findGraphNodesByName(graph, kind, name, target.occurrencePath);
  return exact.length || name === target.portName ? exact
    : findGraphNodesByName(graph, kind, target.portName, target.occurrencePath);
}

export function confirmPinHierarchyWorkspace(workspace, target) {
  if (target.kind === "module") {
    if (workspace.graph?.moduleName !== target.moduleName) throw missingTarget(target);
    return workspace;
  }
  if (target.kind === "net") {
    const graph = workspace.graph;
    if (!findGraphNetEdges(graph, target.name).length && !graph.unroutedNets?.includes(target.name)) {
      throw missingTarget(target);
    }
    return workspace;
  }
  if (!findPinHierarchyNodes(workspace.graph, target).length) throw missingTarget(target);
  return workspace;
}

export function selectPinHierarchyTarget(graph, target, documentId) {
  if (target.kind === "net") {
    const objectRef = createObjectRef({ documentId, unitId: target.moduleName, kind: "net",
      localId: target.name, occurrencePath: target.occurrencePath });
    return { objectRef };
  }
  const node = findPinHierarchyNodes(graph, target)[0];
  if (!node) throw missingTarget(target);
  const foundBit = node.ref?.name === target.portNet || node.logicalPorts?.some(port => port.name === target.portNet);
  return {
    node,
    objectRef: createObjectRef({
      documentId, unitId: target.moduleName, kind: target.objectKind || node.kind,
      localId: target.instance || (foundBit ? target.portNet : target.portName), occurrencePath: target.occurrencePath,
      terminalId: target.terminalId || (target.portNet !== target.portName ? target.portNet : undefined)
    })
  };
}

function missingTarget(target) {
  return Object.assign(new Error(`Hierarchy terminal is unavailable in ${target.moduleName}`), {
    code: "hierarchy.terminal-not-visible"
  });
}
