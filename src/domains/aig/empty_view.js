// Presentation and capture must agree on the committed drawing. The source
// model may contain thousands of nodes while this projection contains none.
export function aigEmptyView(workspace) {
  if (workspace.searchFirst) return { reason: "indexed", title: "Search-first",
    message: "Search for a signal to open its Focused neighborhood, or use Show Path to choose endpoints. Choose Whole to lay out the full graph." };
  if ((workspace.geometry?.nodes.length ?? workspace.positionedNodes?.size) !== 0) return null;
  if (workspace.path && !workspace.path.nodeIds.size) return { reason: "disconnected", title: "No path",
    message: "No directed connection between the chosen endpoints. Edit the query to try another signal." };
  if (workspace.truncated) return { reason: "budget", title: "Focused budget reached",
    message: "Reduce the number of roots or their depth to draw this view." };
  if (workspace.path) return { reason: "outside", title: "Path outside Focused roots",
    message: "The path exists, but none of the current roots are on it. Show the path without Focused limits or search for another root." };
  return { reason: "empty", title: "No visible AIG nodes", message: "Search for a node or choose another graph." };
}
