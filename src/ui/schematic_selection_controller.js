export function createSchematicSelectionController({ container, onNodeSelection, onNetSelection }) {
  if (!container || typeof onNodeSelection !== "function" || typeof onNetSelection !== "function") {
    throw new Error("Schematic selection controller requires a container and selection ports");
  }

  function clearDomSelection() {
    for (const element of container.querySelectorAll(".node.is-selected, .edge.is-selected")) {
      element.classList.remove("is-selected");
    }
  }

  function selectNode(nodeId, { displayNodeId = nodeId, displayNodeIds = [displayNodeId], selection } = {}) {
    clearDomSelection();
    paintSchematicSelection(container, displayNodeId, null, { nodeIds: displayNodeIds });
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
export function paintSchematicSelection(container, nodeId, netName, { edgeIds = [], nodeIds = nodeId ? [nodeId] : [] } = {}) {
  for (const id of nodeIds) container.querySelector(`[data-node-id="${cssEscape(id)}"]`)?.classList.add("is-selected");
  if (netName) {
    const ids = new Set(edgeIds);
    for (const edge of container.querySelectorAll(".edge")) {
      if (edge.dataset.net === netName || edge.dataset.edgeId && ids.has(edge.dataset.edgeId)) edge.classList.add("is-selected");
    }
  }
}

export function readSchematicConnectionHit(target) {
  return target.closest("[data-bus-tap-net]")?.dataset.busTapNet ??
    target.closest("[data-bus-common-net]")?.dataset.busCommonNet ?? target.closest("[data-edge-id]")?.dataset.net ?? null;
}

function cssEscape(value) {
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
}
