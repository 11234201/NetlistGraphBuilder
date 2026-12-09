import { getDisplayScene } from "../render/display_scene.js";
import { resolveRenderBackend } from "../render/render_backend_policy.js";
import { prepareAdjustedSceneSpatialIndex } from "../render/scene_spatial_index.js";
import { registerViewportHost } from "../ui/viewport_host.js";
import { writeProcessLogSafely } from "./processLog.js";

export function createWorkspaceCanvasBackend({ createHost, readPreference, logProcess }) {
  const active = new WeakMap();

  function usesCanvas(workspace, preference = readPreference()) {
    const scene = workspace.scene;
    return resolveRenderBackend(workspace.graph, preference, Boolean(scene?.readDisplayScene)) === "canvas";
  }

  function release(target) {
    const record = active.get(target);
    if (!record) return;
    active.delete(target);
    record.observer?.disconnect();
    record.unregister();
    record.host.dispose();
    delete target.__ngbViewportInspect;
    delete target.dataset.renderBackend;
  }

  async function prepare(target, workspace, options) {
    const { isCurrent, isMountCurrent = isCurrent, signal, renderSignal, preference, fallback, context } = options;
    if (!usesCanvas(workspace, preference)) return null;
    const wrapper = target.ownerDocument.createElement("div");
    wrapper.className = "schematic-canvas-host";
    let host, record, ready, rejectPaint, lost, warned = false, primitiveWarned = false;
    const paint = new Promise((resolve, reject) => { ready = resolve; rejectPaint = reject; });
    paint.catch(() => {});
    const abort = () => rejectPaint(new DOMException("Canvas render superseded", "AbortError"));
    const signals = [...new Set([signal, renderSignal].filter(Boolean))];
    const cancelled = () => !isCurrent() || signals.some(value => value.aborted);
    function report(level, code, message, error, details = {}) {
      writeProcessLogSafely(logProcess, level, "render", message, {
        ...context, operation: "render.canvas", code, provider: workspace.graph.layoutProvider,
        moduleName: workspace.graph.moduleName, viewMode: workspace.graph.view?.mode || "whole",
        ...details, error, ...(level === "warning" && code !== "render.canvas-primitive-degraded" && { fallbackBackend: "svg" })
      });
    }
    const reportFallback = (error, code) => {
      if (warned) return;
      warned = true;
      report("warning", code, "Canvas unavailable; switching to SVG", error);
    };
    let failedCode;
    const onCanvasFailure = (error, code) => {
      if (active.get(target) === record && record && isMountCurrent() && target.contains(wrapper)) {
        if (lost) return;
        lost = error;
        reportFallback(error, code);
        Promise.resolve().then(() => fallback(workspace, () => isMountCurrent() && active.get(target) === record))
          .catch(failure => {
            if (isMountCurrent() && active.get(target) === record && failure?.name !== "AbortError") {
              report("error", "render.canvas-fallback-failed", "SVG fallback could not be mounted", failure);
            }
          });
      } else {
        lost = error;
        failedCode = code;
        rejectPaint(error);
      }
    };
    for (const value of signals) value.addEventListener("abort", abort, { once: true });
    try {
      if (cancelled()) return null;
      const displayScene = getDisplayScene(workspace.scene);
      const previousScene = options.adjusted && active.get(target)?.displayScene;
      if (previousScene) prepareAdjustedSceneSpatialIndex(previousScene, displayScene);
      host = createHost({ mountElement: wrapper, viewportElement: target, displayScene,
        onContextLost: error => onCanvasFailure(error, "render.canvas-context-lost"),
        onError: error => onCanvasFailure(error, "render.canvas-paint-failed"),
        initialTransform: options.transform, isCurrent,
        onPaintComplete: ready,
        onWarning(error, details) {
          if (primitiveWarned || !isMountCurrent()) return;
          primitiveWarned = true;
          report("warning", "render.canvas-primitive-degraded", "Canvas omitted an invalid shape", error, details);
        } });
      await paint;
      if (lost) throw lost;
      if (cancelled()) {
        host.dispose();
        return null;
      }
      return {
        nodes: [wrapper],
        activate() {
          release(target);
          record = { host, displayScene, unregister: registerViewportHost(target, host) };
          active.set(target, record);
          const Observer = target.ownerDocument.defaultView?.MutationObserver;
          if (Observer) {
            record.observer = new Observer(() => { if (!target.contains(wrapper)) release(target); });
            record.observer.observe(target, { childList: true });
          }
          target.dataset.renderBackend = "canvas";
          target.__ngbViewportInspect = () => ({
            backend: "canvas",
            ...(host.inspect?.() || {}),
            hitTest: (x, y) => host.hitTest(x, y)
          });
        },
        discard() { host.dispose(); }
      };
    } catch (error) {
      host?.dispose();
      if (cancelled() || error?.name === "AbortError") return null;
      reportFallback(error, failedCode || (error?.code === "render.canvas-context-lost"
        ? "render.canvas-context-lost" : "render.canvas-prepare-failed"));
      return null;
    } finally {
      for (const value of signals) value.removeEventListener("abort", abort);
    }
  }

  return Object.freeze({ usesCanvas, prepare, release, hasCanvas: target => active.has(target) });
}
