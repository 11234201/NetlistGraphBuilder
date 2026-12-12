import { RENDERER_PREFERENCES } from "../render/render_backend_policy.js";
import { writeProcessLogSafely } from "./processLog.js";

export function createRendererPreference({ activity, readUrl, readControl, readViews, needsBackend, stage, refresh,
  readContext, logProcess, setStatus }) {
  let current = "auto";
  let pending = null;
  const sync = () => {
    const control = readControl();
    if (control) control.value = current;
  };
  function bind() {
    const query = new URLSearchParams(readUrl());
    const choice = query.get("renderer");
    if (RENDERER_PREFERENCES.includes(choice)) current = choice;
    sync();
    readControl()?.addEventListener("change", (event) => {
      set(event.currentTarget.value).catch(error => {
        if (error?.name !== "AbortError") setStatus(error.message);
      });
    });
  }
  async function set(preference) {
    if (!RENDERER_PREFERENCES.includes(preference)) {
      throw Object.assign(new Error("Renderer must be auto, svg, or canvas"), { code: "INVALID_ARGUMENT" });
    }
    const operation = "render.backend.select";
    const context = readContext?.();
    let views, request, failedView;
    const isCurrent = () => !request?.signal.aborted && (!views || views.every(view => view.isCurrent()));
    const cancelled = () => new DOMException("Renderer change cancelled", "AbortError");
    try {
      views = readViews().filter(view => needsBackend(view, preference));
      if (preference === current && !pending && !views.length) return current;
      request = activity?.begin({ operation, title: `Switching renderer to ${preference}`,
        phase: "render", detail: "Preparing canvas", targetId: "rendererSelect", context }) || new AbortController();
      pending?.abort?.();
      pending = request;
      if (!isCurrent()) throw cancelled();
      request.signal.addEventListener("abort", sync, { once: true });
      if (views.length) {
        const presentation = await stage(views, isCurrent, {
          signal: request.signal, renderSignal: views[0].renderSignal, preference,
          context: { activityId: request.activityId }, onProgress: request.update,
          onError(_error, index) { failedView = views[index]; },
          // Keep the old hosts until every side has also refreshed its selection.
          commitState({ target }) { refresh(target); }
        });
        if (!isCurrent()) {
          presentation?.discard?.();
          throw cancelled();
        }
        if (!presentation?.install()) throw cancelled();
      }
      current = preference;
      sync();
      setStatus(`Renderer preference: ${current}`);
      return current;
    } catch (error) {
      if (!isCurrent()) throw cancelled();
      if (error?.name !== "AbortError") writeProcessLogSafely(logProcess, "error", "render", "Renderer change failed", {
        ...context, operation, code: "render.backend-select-failed", error, preference,
        activityId: request?.activityId, phase: request?.read?.().phase || "prepare",
        side: failedView?.side, moduleName: failedView?.workspace?.graph?.moduleName,
        recovery: "retained-previous-view"
      });
      throw error;
    } finally {
      request?.signal.removeEventListener("abort", sync);
      request?.finish?.();
      if (!pending || pending === request) {
        pending = null;
        sync();
      }
    }
  }
  return Object.freeze({ bind, read: () => current, set });
}
