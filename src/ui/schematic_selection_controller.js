export function createSchematicSelectionController({ container, onNodeSelection, onNetSelection }) {
  if (!container || typeof onNodeSelection !== "function" || typeof onNetSelection !== "function") {
    throw new Error("Schematic selection controller requires a container and selection ports");
  }

  function clearDomSelection() {
    for (const element of container.querySelectorAll(".node.is-selected, .edge.is-selected, [data-pin-name].is-selected")) {
      element.classList.remove("is-selected");
    }
  }

  function selectNode(nodeId, { displayNodeId = nodeId, displayNodeIds = [displayNodeId], selection, pin } = {}) {
    clearDomSelection();
    paintSchematicSelection(container, displayNodeId, null, { nodeIds: displayNodeIds, ...pin });
    onNodeSelection(nodeId || null, selection);
  }

  function selectNet(netName, options = {}) {
    clearDomSelection();
    paintSchematicSelection(container, null, netName, options);
    onNetSelection(netName || null);
  }

  return Object.freeze({ selectNode, selectNet, clearDomSelection });
}

// A committed re-render replaces the SVG subtree. Reapply the visual state
// without dispatching another selection command or recording history.
export function paintSchematicSelection(container, nodeId, netName, {
  edgeIds = [], nodeIds = nodeId ? [nodeId] : [], pinIds = []
} = {}) {
  for (const id of nodeIds) {
    const node = container.querySelector(`[data-node-id="${cssEscape(id)}"]`);
    node?.classList.add("is-selected");
    for (const pin of pinIds) {
      for (const marker of node?.querySelectorAll(`[data-pin-terminal="${cssEscape(pin)}"]`) || []) {
        marker.classList.add("is-selected");
      }
    }
  }
  if (netName || edgeIds.length) {
    const ids = new Set(edgeIds);
    for (const edge of container.querySelectorAll(".edge")) {
      if (matchesSchematicNet(edge, netName, ids)) edge.classList.add("is-selected");
    }
  }
}

export function matchesSchematicNet(edge, netName, edgeIds) {
  const { net, edgeId, sharedEdgeIds } = edge.dataset;
  return (netName !== null && net === netName) || edgeIds.has(edgeId) ||
    Boolean(sharedEdgeIds && JSON.parse(sharedEdgeIds).some(id => edgeIds.has(id)));
}

export function readSchematicConnectionHit(target) {
  return target.closest("[data-bus-tap-net]")?.dataset.busTapNet ??
    target.closest("[data-bus-common-net]")?.dataset.busCommonNet ??
    target.closest("[data-wire-hit-net]")?.dataset.wireHitNet ?? target.closest("[data-edge-id]")?.dataset.net ?? null;
}

function cssEscape(value) {
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
}
