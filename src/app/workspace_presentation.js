import { getViewportHost } from "../ui/viewport_host.js";
import { createWorkspaceCanvasBackend } from "./workspace_canvas_backend.js";
import { prepareSvgWorkspace, prepareWorkspaceCandidate } from "./workspace_candidate_render.js";

export function createWorkspacePresentation({ createCanvasHost, readPreference, readViewportData, logProcess, onBackendReplacement }) {
  const canvas = createWorkspaceCanvasBackend({ createHost: createCanvasHost, readPreference, logProcess });
  const committed = new WeakMap();

  function markSvg(target, graph) {
    canvas.release(target);
    committed.set(target, { graph, element: target.firstElementChild });
    if (!target.dataset) return;
    if (graph?.view?.mode === "search-first") {
      delete target.dataset.renderBackend;
      delete target.__ngbViewportInspect;
      return;
    }
    target.dataset.renderBackend = "svg";
    target.__ngbViewportInspect = () => ({
      backend: "svg", visibleNodeCount: graph.nodes.length,
      hitTest: (x, y) => getViewportHost(target).hitTest(x, y)
    });
  }

  async function prepareSvg(side, isCurrent) {
    const presentation = await prepareSvgWorkspace(side, isCurrent);
    return presentation && { ...presentation, activate: () => markSvg(side.target, side.workspace.graph) };
  }

  function stage(sides, isCurrent, onError, options = {}) {
    if (options.allowProgressiveSvg && sides.every(({ target, workspace }) =>
      !canvas.hasCanvas(target) && !canvas.usesCanvas(workspace, options.preference))) return {};
    return prepareWorkspaceCandidate(sides, isCurrent, onError, { prepare: async (side, isCurrent) => {
      const { target, workspace } = side;
      const { transform, context } = readViewportData(target);
      const fallback = async (_workspace, stillMounted) => {
        const presentation = await prepareWorkspaceCandidate([side], stillMounted, undefined, { prepare: prepareSvg });
        if (presentation?.install()) onBackendReplacement(target);
      };
      const prepared = await canvas.prepare(target, workspace, { ...options, isCurrent, fallback,
        isMountCurrent() {
          const current = readViewportData(target);
          return target.isConnected && current.isDisplayed && current.context.documentId === context.documentId;
        },
        transform: side.transform || transform, context: { ...context, ...options.context, ...side.context } });
      if (!prepared) return isCurrent() ? prepareSvg(side, isCurrent) : null;
      return { ...prepared, activate() {
        prepared.activate();
        committed.set(target, { graph: workspace.graph, element: target.firstElementChild });
      } };
    } });
  }

  return Object.freeze({
    stage, markSvg, release: canvas.release,
    shouldStage: (target, workspace, preference) => canvas.hasCanvas(target) || canvas.usesCanvas(workspace, preference),
    needsBackend: ({ target, workspace }, preference) => canvas.hasCanvas(target) !== canvas.usesCanvas(workspace, preference),
    isMounted(target, graph) {
      const record = committed.get(target);
      return Boolean(record?.element && record.graph === graph && target.firstElementChild === record.element);
    },
    backend: target => canvas.hasCanvas(target) ? "canvas" : "svg"
  });
}
