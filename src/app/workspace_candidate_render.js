import { cancelSchematicRender, renderSvgSceneIntoMount } from "../render/progressiveSvgRenderer.js";

export function renderSearchFirstPlaceholder(mount, graph) {
  const count = Number(graph.view.submoduleCount) || 0;
  const overviewAction = count > 0
    ? `<div class="empty-view-actions"><button class="mini-button primary-action" type="button" data-open-hierarchy-overview>Open Hierarchy Overview <span>(${count} ${count === 1 ? "submodule" : "submodules"})</span></button></div>` : "";
  const hint = graph.view.providerDirectory ? "Browse the live hierarchy or search for a cell or net to open its Focused neighborhood."
    : `${Number(graph.view.totalNodes) || 0} nodes are indexed. Search for a cell or net to explore nearby logic in Focused, or choose Whole to see the full module.`;
  mount.innerHTML = `<div class="search-first-empty"><strong>Search-first mode</strong><span>${hint}</span>${overviewAction}</div>`;
}

// Keep the original DOM nodes (and their listeners) until every side has
// transferred successfully. An interrupted Compare never exposes a mixed pair.
export async function prepareWorkspaceCandidate(sides, isCurrent, onMountError = () => {},
  { prepare = prepareSvgWorkspace, signal, renderSignal, onProgress } = {}) {
  // Stop the other pane immediately if either detached render fails. It may
  // be waiting for a frame in a background tab with no running animation clock.
  const pending = new AbortController();
  const inputs = new Set([signal, renderSignal].filter(Boolean));
  const current = () => !pending.signal.aborted && !signal?.aborted && !renderSignal?.aborted && isCurrent();
  const abort = () => pending.abort();
  if (!current()) return null;
  for (const input of inputs) input.addEventListener("abort", abort, { once: true });
  let results;
  try {
    results = await Promise.allSettled(sides.map(async (side, index) => {
      if (!current()) return null;
      const sideId = side.side || side.context?.side || (sides.length === 2 ? ["left", "right"][index] : undefined);
      const report = progress => {
        if (!onProgress || !current()) return;
        try { onProgress(sideId ? { ...progress, side: sideId } : progress); } catch { /* Advisory only. */ }
      };
      try {
        const presentation = await prepare(side, current, { signal: pending.signal, onProgress: report });
        if (!presentation) abort();
        return presentation && { target: side.target, presentation, index };
      } catch (error) {
        if (!current()) return null;
        abort();
        try { onMountError(error, index); } catch { /* Preserve the original render failure. */ }
        throw error;
      }
    }));
  } finally {
    for (const input of inputs) input.removeEventListener("abort", abort);
  }
  const mounts = results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  const discard = () => { for (const { presentation } of mounts) presentation.discard?.(); };
  const failed = results.find(result => result.status === "rejected");
  if (failed || !current() || mounts.length < sides.length) {
    discard();
    if (failed) throw failed.reason;
    return null;
  }
  return { discard, install() {
    if (!current()) { discard(); return false; }
    const installed = [];
    let activeIndex;
    try {
      for (const { presentation, index } of mounts) { activeIndex = index; presentation.preflight?.(); }
      for (const { target, presentation, index } of mounts) {
        activeIndex = index;
        const previous = [...target.childNodes];
        cancelSchematicRender(target);
        target.replaceChildren(...presentation.nodes);
        installed.push({ target, previous });
      }
      for (const { presentation, index } of mounts) { activeIndex = index; presentation.activate?.(); }
      for (const { presentation, index } of mounts) { activeIndex = index; presentation.commit?.(); }
      for (const { presentation, index } of mounts) { activeIndex = index; presentation.finalize?.(); }
      return true;
    } catch (error) {
      for (const { presentation } of [...mounts].reverse()) {
        try { presentation.rollback?.(); } catch { /* Preserve the original mount failure. */ }
      }
      for (const { target, previous } of installed.reverse()) target.replaceChildren(...previous);
      discard();
      try { onMountError(error, activeIndex); } catch { /* Preserve the original mount failure. */ }
      throw error;
    }
  } };
}

export async function prepareSvgWorkspace({ target, workspace }, isCurrent, { signal, onProgress } = {}) {
  const prepared = target.ownerDocument.createElement("div");
  if (workspace.graph?.view?.mode === "search-first") renderSearchFirstPlaceholder(prepared, workspace.graph);
  else {
    const result = await renderSvgSceneIntoMount(prepared, workspace.scene, { isCurrent, signal,
      onProgress: ({ rendered, total }) => onProgress?.({ phase: "render.svg", detail: "Rendering SVG", completed: rendered, total })
    });
    if (result.cancelled) return null;
  }
  return { nodes: [...prepared.childNodes] };
}
