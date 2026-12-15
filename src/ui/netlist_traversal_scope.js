// Object traversal uses the source module except for display-only FANOUT hubs.
// Refresh from the Inspector's existing observer after a selection or page change.
export function updateTraversalScope(container, graph, { kind, visibleNodes } = {}) {
  const table = container.querySelector(".traversal-table");
  const targets = table || container.querySelector('[data-inspection-list^="traversal:"]');
  if (!targets) return;
  const displayed = kind === "hub";
  const caption = table && (table.caption || table.createCaption());
  const text = (displayed ? "Displayed graph" : "Full module") +
    " · Counts exclude starting nodes. Depth is the maximum shortest-path distance in hops.";
  if (caption && caption.textContent !== text) caption.textContent = text;

  const mode = graph?.view?.mode || "whole";
  const clipped = !displayed && (mode !== "whole" || graph?.path);
  const projection = graph?.busProjection?.displayNodeIds;
  let index;
  for (const target of targets.querySelectorAll("[data-selection-target-id]")) {
    const { selectionTargetId: id, selectionTargetModule } = target.dataset;
    // Targets scoped to a Provider source occurrence use that module's local
    // IDs. Comparing them against projected trace IDs would give false misses.
    const check = clipped && id && !selectionTargetModule;
    if (check) index ??= visibleNodes(graph);
    const outside = check && !index.has(id) &&
      !(projection && Object.hasOwn(projection, id) && index.has(projection[id]));
    const next = target.nextElementSibling;
    const marked = next?.dataset.traversalOutside !== undefined;
    if (outside && !marked) {
      const hint = target.ownerDocument.createElement("span");
      hint.dataset.traversalOutside = "";
      hint.className = "connection-scope-label";
      hint.textContent = " (Outside view)";
      target.after(hint);
    } else if (!outside && marked) next.remove();
  }
}
