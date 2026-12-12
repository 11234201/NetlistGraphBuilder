import { getViewportHost } from "../ui/viewport_host.js";
import { readErrorField } from "../foundation/log_details.js";
import { sameViewportFrames } from "../foundation/viewport_frame.js";
import { writeProcessLogSafely } from "./processLog.js";
import { createWorkspaceCanvasBackend } from "./workspace_canvas_backend.js";
import { prepareSvgWorkspace, prepareWorkspaceCandidate } from "./workspace_candidate_render.js";
import { prepareWorkspaceViewport } from "./workspace_viewport.js";

export function createWorkspacePresentation({ createCanvasHost, readPreference, readViewportData, commitViewportData, logProcess, onBackendReplacement }) {
  const canvas = createWorkspaceCanvasBackend({ createHost: createCanvasHost, readPreference, logProcess });
  const committed = new WeakMap();

  function hasMounted(target) {
    const record = committed.get(target);
    return Boolean(record?.element && target.firstElementChild === record.element);
  }

  function readCommittedViewportFrame(target, identity) {
    const record = committed.get(target);
    if (!hasMounted(target) || !record.viewportFrame) return null;
    const host = getViewportHost(target);
    if (record.viewportHost !== host || record.viewportIdentity !== identity || host.getMountIdentity?.() !== identity) return null;
    const current = readViewportData(target);
    return current.isDisplayed && sameViewportFrames(record.viewportFrame, current.viewportFrame) ? current.viewportFrame : null;
  }

  function preserveViewportMetadata(target) {
    const backendExists = Boolean(target.dataset && Object.hasOwn(target.dataset, "renderBackend"));
    const backend = target.dataset?.renderBackend;
    const inspectExists = Object.hasOwn(target, "__ngbViewportInspect"), inspect = target.__ngbViewportInspect;
    return () => {
      if (target.dataset) {
        if (backendExists) target.dataset.renderBackend = backend;
        else delete target.dataset.renderBackend;
      }
      if (inspectExists) target.__ngbViewportInspect = inspect;
      else delete target.__ngbViewportInspect;
    };
  }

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

  function prepareViewport(target, workspace, { viewportData, viewportRect, onViewport } = {}) {
    if (!commitViewportData) return null;
    const calculate = () => prepareWorkspaceViewport(viewportData || readViewportData(target), workspace,
      viewportRect || target.getBoundingClientRect());
    const initial = calculate();
    if (!initial) return null;
    let current, previous, referenceBefore, referenceAfter, changed = false;
    return { ...initial,
      preflight() {
        previous = readViewportData(target);
        current = calculate();
      },
      commit() {
        if (!previous) { previous = readViewportData(target); current = calculate(); }
        if (!current) return;
        changed = true;
        if (onViewport) onViewport(current.viewport, current.viewportFrame);
        else commitViewportData(target, current.viewport, current.viewportFrame);
        const host = getViewportHost(target);
        host?.setTransform(current.viewport);
        if (hasMounted(target)) {
          referenceBefore = committed.get(target);
          referenceAfter = { ...referenceBefore, viewportHost: host, viewportIdentity: host?.getMountIdentity?.(),
            viewportFrame: onViewport ? current.viewportFrame : readViewportData(target).viewportFrame };
          committed.set(target, referenceAfter);
        }
      },
      rollback() {
        if (!changed) return;
        if (!onViewport && previous.transform) commitViewportData(target, previous.transform, previous.viewportFrame, { restore: true });
        if (referenceAfter && committed.get(target) === referenceAfter) committed.set(target, referenceBefore);
        changed = false;
      }
    };
  }

  async function prepareSvg(side, isCurrent, render, camera = prepareViewport(side.target, side.workspace)) {
    const presentation = await prepareSvgWorkspace(side, isCurrent, render);
    let suspended, previous, restoreMetadata, activated = false;
    return presentation && { ...presentation, preflight: () => camera?.preflight(),
      commit: () => camera?.commit(),
      rollback() {
        camera?.rollback();
        if (!activated) return;
        suspended?.rollback();
        if (previous) committed.set(side.target, previous);
        else committed.delete(side.target);
        restoreMetadata();
      },
      finalize: () => suspended?.finalize(),
      activate() {
        previous = committed.get(side.target);
        restoreMetadata = preserveViewportMetadata(side.target);
        suspended = canvas.suspend(side.target);
        activated = true;
        markSvg(side.target, side.workspace.graph);
      } };
  }

  function stage(sides, isCurrent, onError, options = {}) {
    if (!options.commitState && options.allowProgressiveSvg && sides.every(({ target, workspace }) =>
      !hasMounted(target) && !canvas.hasCanvas(target) && !canvas.usesCanvas(workspace, options.preference))) return {};
    return prepareWorkspaceCandidate(sides, isCurrent, onError, { ...options, prepare: async (side, isCurrent, render) => {
      const transactional = prepared => {
        if (!prepared || !options.commitState) return prepared;
        let rollbackState;
        return { ...prepared, commit() {
          if (options.commitBeforeViewport) rollbackState = options.commitState(side);
          prepared.commit?.();
          if (!options.commitBeforeViewport) rollbackState = options.commitState(side);
        },
          rollback() { try { rollbackState?.(); } finally { prepared.rollback?.(); } } };
      };
      const { target, workspace } = side;
      const { transform, context: mountedContext } = side.viewportData || readViewportData(target);
      // Reusing a live camera must never lend its identity to a candidate.
      const context = side.context ? { ...(side.side && { view: "compare", side: side.side }), ...side.context } : mountedContext;
      const renderContext = { ...options.context, ...context };
      function isMountCurrent() {
        const current = readViewportData(target);
        return target.isConnected && current.isDisplayed && ["documentId", "documentRevision", "sessionId", "unitId"]
          .every(key => current.context[key] === context[key]);
      }
      const camera = prepareViewport(target, workspace, side);
      const fallback = async (_workspace, stillMounted) => {
        const presentation = await prepareWorkspaceCandidate([side], stillMounted, undefined, { prepare: prepareSvg });
        if (!presentation?.install()) return;
        // The SVG now owns the mount. The released Canvas can no longer
        // distinguish a failed refresh from a stale callback.
        const svg = target.firstElementChild;
        try { await onBackendReplacement(target); }
        catch (error) {
          if (readErrorField(error, "name") === "AbortError" || target.firstElementChild !== svg || !isMountCurrent()) return;
          writeProcessLogSafely(logProcess, "warning", "render", "SVG fallback mounted, but refreshing the view failed", {
            ...renderContext, operation: "render.canvas", code: "render.canvas-fallback-refresh-failed",
            provider: workspace.graph.layoutProvider, moduleName: workspace.graph.moduleName,
            viewMode: workspace.graph.view?.mode || "whole", fallbackBackend: "svg", recovery: "svg-mounted", error
          });
        }
      };
      const prepared = await canvas.prepare(target, workspace, { ...options, ...render, isCurrent, fallback,
        viewportRect: side.viewportRect, isMountCurrent,
        transform: camera?.viewport || side.transform || transform, context: renderContext });
      if (!prepared) return isCurrent() ? transactional(await prepareSvg(side, isCurrent, render, camera)) : null;
      const previous = committed.get(target);
      let restoreMetadata;
      return transactional({ ...prepared, preflight() { prepared.preflight?.(); camera?.preflight(); },
        commit: () => camera?.commit(), rollback() {
          camera?.rollback();
          prepared.rollback?.();
          if (previous) committed.set(target, previous);
          else committed.delete(target);
          restoreMetadata?.();
        }, activate() {
        restoreMetadata = preserveViewportMetadata(target);
        prepared.activate();
        committed.set(target, { graph: workspace.graph, element: target.firstElementChild });
      } });
    } });
  }

  return Object.freeze({
    stage, markSvg, prepareViewport, readCommittedViewportFrame, release: canvas.release,
    shouldStage: (target, workspace, preference) => hasMounted(target) || canvas.hasCanvas(target) || canvas.usesCanvas(workspace, preference),
    needsBackend: ({ target, workspace }, preference) =>
      canvas.hasFailed(target) || canvas.hasCanvas(target) !== canvas.usesCanvas(workspace, preference),
    isMounted(target, graph) {
      const record = committed.get(target);
      return Boolean(record?.graph === graph && hasMounted(target));
    },
    backend: target => canvas.hasCanvas(target) ? "canvas" : "svg"
  });
}
