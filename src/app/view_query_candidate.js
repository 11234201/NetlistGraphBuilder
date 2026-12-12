import { previewQueryCommands } from "../application/view_transition.js";
import { projectNavigation } from "./view_navigation_import.js";
import { normalizeViewQuery } from "../contracts/view_query.js";

export const fitViewport = Object.freeze({
  transform: Object.freeze({ x: 0, y: 0, scale: 1 }), viewportFrame: null
});

export function createSingleQueryCandidate(bridge, fullGraph, commands) {
  const { results, result, session } = previewQueryCommands(bridge.readState(), commands);
  const { focusedRootNodeIds, activeFocusedRootNodeId, coneRootNodeId } = projectNavigation(session, fullGraph);
  return {
    result, results, single: { ...normalizeViewQuery(session), focusedRootNodeIds, activeFocusedRootNodeId, coneRootNodeId },
    commit() {
      if (!result.rejected) for (const command of commands) bridge.dispatch(command);
    }
  };
}
