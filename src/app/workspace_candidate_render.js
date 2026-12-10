import { cancelSchematicRender, renderSvgSceneIntoMount } from "../render/progressiveSvgRenderer.js";

export function renderSearchFirstPlaceholder(mount, graph) {
  const count = Number(graph.view.submoduleCount) || 0;
  const overviewAction = count > 0
    ? `<button type="button" data-open-hierarchy-overview>Open Hierarchy Overview (${count} ${count === 1 ? "submodule" : "submodules"})</button>` : "";
  mount.innerHTML = `<div class="search-first-empty"><strong>Search-first mode</strong><span>${Number(graph.view.totalNodes) || 0} nodes are indexed. Search for a cell or net to open its Focused neighborhood. Add more roots to trace nearby logic, or choose Whole for an explicit overview.</span>${overviewAction}</div>`;
}

// Keep the original DOM nodes (and their listeners) until every side has
// transferred successfully. An interrupted Compare never exposes a mixed pair.
export async function prepareWorkspaceCandidate(sides, isCurrent, onMountError = () => {}, { prepare = prepareSvgWorkspace } = {}) {
  const results = await Promise.allSettled(sides.map(async (side, index) => {
    try {
      const presentation = await prepare(side, isCurrent);
      return presentation && { target: side.target, presentation, index };
    } catch (error) {
      onMountError(error, index);
      throw error;
    }
  }));
  const mounts = results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  const discard = () => { for (const { presentation } of mounts) presentation.discard?.(); };
  const failed = results.find(result => result.status === "rejected");
  if (failed || !isCurrent() || mounts.length < sides.length) {
    discard();
    if (failed) throw failed.reason;
    return null;
  }
  return { discard, install() {
    if (!isCurrent()) { discard(); return false; }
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
      onMountError(error, activeIndex);
      throw error;
    }
  } };
}

export async function prepareSvgWorkspace({ target, workspace }, isCurrent) {
  const prepared = target.ownerDocument.createElement("div");
  if (workspace.graph?.view?.mode === "search-first") renderSearchFirstPlaceholder(prepared, workspace.graph);
  else {
    const result = await renderSvgSceneIntoMount(prepared, workspace.scene, { isCurrent });
    if (result.cancelled) return null;
  }
  return { nodes: [...prepared.childNodes] };
}
