import { DEFAULT_FOCUSED_VIEW_POLICY } from "../foundation/view_policy.js";
import { findGraphNetEdges, findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { findSearchTargetNode, resolveSearchDeclaration } from "./searchLocatePolicy.js";

// Resolve against the destination graph so escaped names and colliding display
// IDs follow the same rules as a search in an already open module.
export function resolveModuleNavigationQuery(graph, options) {
  const { replace, add } = options.navigationFocus;
  const target = resolveSearchDeclaration(options.navigationFocus.target, graph);
  const { viewMode, showPath, focusedRootNodeIds = [] } = options;
  if (!target || target.kind === "module" ||
      (!add && !replace && (showPath?.enabled || viewMode === "whole"))) return null;
  let id;
  if (target.kind === "net") {
    if (replace || findGraphNetEdges(graph, target.signalRange || target.name).length) id = "net:" + target.name;
  } else {
    const node = target.kind === "node" ? findGraphNodeById(graph, target.id) : findSearchTargetNode(target, graph);
    id = node?.id;
  }
  if (!id) return null;
  const roots = replace || !add && viewMode !== "focused" ? [] : [...(focusedRootNodeIds || [])];
  if (!roots.includes(id)) {
    if (roots.length >= DEFAULT_FOCUSED_VIEW_POLICY.maximumRoots) return null;
    roots.push(id);
  }
  return { viewMode: "focused", showPath: null, focusedRootNodeIds: roots,
    coneRootNodeId: roots[0], activeFocusedRootNodeId: id };
}
