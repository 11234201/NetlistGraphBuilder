import { runCooperativeTask } from "../application/cooperative_task.js";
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
    detach(target, record);
    disposeRecord(record);
    record.finalizePrevious?.();
  }

  function detach(target, record) {
    record.observer?.disconnect();
    record.unregister?.();
    record.unregister = null;
    if (active.get(target) !== record) return;
    active.delete(target);
    delete target.__ngbViewportInspect;
    delete target.dataset.renderBackend;
  }

  function attach(target, record) {
    record.unregister = registerViewportHost(target, record.host);
    active.set(target, record);
    try {
      const Observer = target.ownerDocument.defaultView?.MutationObserver;
      if (Observer) {
        record.observer ||= new Observer(() => {
          if (active.get(target) === record && !target.contains(record.wrapper)) release(target);
        });
        record.observer.observe(target, { childList: true });
      }
      target.dataset.renderBackend = "canvas";
      target.__ngbViewportInspect = record.inspect;
    } catch (error) {
      detach(target, record);
      throw error;
    }
  }

  function disposeRecord(record) {
    if (record.disposed) return;
    record.disposed = true;
    record.host.dispose();
  }

  // Installation may replace several panes and their cameras. Keep the prior
  // Canvas alive until the entire transaction succeeds, including SVG cutover.
  function suspend(target) {
    let previous = active.get(target);
    if (previous) detach(target, previous);
    let pending = true;
    return {
      rollback() {
        if (!pending) return;
        pending = false;
        const retained = previous;
        previous = null;
        if (!retained || retained.disposed) return;
        if (active.has(target)) {
          disposeRecord(retained);
          retained.finalizePrevious?.();
          return;
        }
        attach(target, retained);
      },
      finalize() {
        if (!pending) return;
        pending = false;
        const retained = previous;
        previous = null;
        if (retained) {
          disposeRecord(retained);
          retained.finalizePrevious?.();
        }
      }
    };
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
    const ownsMount = () => Boolean(record && active.get(target) === record && target.contains(wrapper) && isMountCurrent());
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
      if (ownsMount()) {
        if (lost) return;
        lost = error;
        // A failed SVG replacement leaves this host installed but inactive.
        // Re-selecting Canvas must be able to create a fresh context.
        record.failed = true;
        reportFallback(error, code);
        Promise.resolve().then(() => ownsMount() && fallback(workspace, ownsMount))
          .catch(failure => {
            if (failure?.name !== "AbortError" && ownsMount()) {
              report("error", "render.canvas-fallback-failed", "SVG fallback could not be mounted", failure,
                { recovery: "renderer-unavailable", fallbackBackend: "svg" });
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
      let displayScene;
      if (workspace.scene.prepareDisplayScene) {
        const snapshots = runCooperativeTask(workspace.scene.prepareDisplayScene(), {
          signal: { get aborted() { return cancelled(); } },
          onProgress(progress) {
            if (cancelled()) return;
            try { options.onProgress?.({ phase: "render.canvas.prepare", detail: "Preparing Canvas", ...progress }); }
            catch { /* Progress must not interrupt preparation. */ }
          }
        });
        // Before host creation paint can only settle via abort. Do not wait
        // for the next timer tick in a throttled or hidden tab to unwind.
        displayScene = await Promise.race([snapshots, paint]);
      } else displayScene = getDisplayScene(workspace.scene);
      if (cancelled()) return null;
      const previousScene = options.adjusted && active.get(target)?.displayScene;
      if (previousScene) prepareAdjustedSceneSpatialIndex(previousScene, displayScene);
      host = createHost({ mountElement: wrapper, viewportElement: target, displayScene,
        readViewportRect: () => !record && options.viewportRect || target.getBoundingClientRect(),
        onContextLost: error => onCanvasFailure(error, "render.canvas-context-lost"),
        onError: error => onCanvasFailure(error, "render.canvas-paint-failed"),
        initialTransform: options.transform, isCurrent,
        onPaintComplete: ready, onPaintCancelled: abort, onProgress: options.onProgress,
        onWarning(error, details) {
          if (primitiveWarned || lost || (record ? !ownsMount() : cancelled())) return;
          primitiveWarned = true;
          const label = details?.primitiveType === "wire-label";
          report("warning", "render.canvas-primitive-degraded",
            label ? "Canvas could not measure a wire label" : "Canvas omitted an invalid shape",
            error, label ? { ...details, recovery: "wire-hit-retained" } : details);
        } });
      await paint;
      if (lost) throw lost;
      if (cancelled()) {
        host.dispose();
        return null;
      }
      let state = "prepared", previous;
      function rollback() {
        if (state !== "activated") return;
        state = "rolled-back";
        try {
          detach(target, record);
          disposeRecord(record);
        } finally { previous.rollback(); }
      }
      return {
        nodes: [wrapper],
        // A faster pane can lose its context while its peer is still drawing.
        // Reject the pair before changing either live mount.
        preflight() { if (lost) throw lost; },
        activate() {
          if (state !== "prepared") return;
          previous = suspend(target);
          state = "activated";
          record = { host, displayScene, wrapper, disposed: false, finalizePrevious: previous.finalize,
            inspect: () => ({
              backend: "canvas",
              ...(host.inspect?.() || {}),
              hitTest: (x, y) => host.hitTest(x, y)
            }) };
          attach(target, record);
        },
        rollback,
        finalize() {
          if (state !== "activated") return;
          state = "finalized";
          previous.finalize();
        },
        discard() {
          if (state === "activated") rollback();
          else if (state === "prepared") { state = "discarded"; host.dispose(); }
        }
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

  return Object.freeze({ usesCanvas, prepare, release, suspend, hasCanvas: target => active.has(target),
    hasFailed: target => active.get(target)?.failed === true });
}
