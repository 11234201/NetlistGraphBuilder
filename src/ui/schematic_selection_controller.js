import { getViewportHost } from "./viewport_host.js";
import { readSvgHit } from "./svg_viewport_host.js";
export { matchesSchematicNet } from "./svg_viewport_selection.js";

export function createSchematicSelectionController({ container, onNodeSelection, onNetSelection }) {
  if (!container || typeof onNodeSelection !== "function" || typeof onNetSelection !== "function") {
    throw new Error("Schematic selection controller requires a container and selection ports");
  }

  function clearDomSelection() {
    getViewportHost(container).setSelection();
  }

  function selectNode(nodeId, { displayNodeId = nodeId, displayNodeIds = [displayNodeId], selection, pin } = {}) {
    paintSchematicSelection(container, displayNodeId, null, { nodeIds: displayNodeIds, ...pin });
    onNodeSelection(nodeId || null, selection);
  }

  function selectNet(netName, options = {}) {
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
  getViewportHost(container)?.setSelection({ nodeIds, netName, edgeIds, pinIds });
}

export function readSchematicConnectionHit(target) {
  return readSvgHit(target)?.netName ?? null;
}
