import { RENDERER_PREFERENCES } from "../render/render_backend_policy.js";

export function createRendererPreference({ readUrl, readControl, readViews, needsBackend, stage, refresh, setStatus }) {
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
      set(event.currentTarget.value).catch(error => setStatus(error.message));
    });
  }
  async function set(preference) {
    if (!RENDERER_PREFERENCES.includes(preference)) {
      throw Object.assign(new Error("Renderer must be auto, svg, or canvas"), { code: "INVALID_ARGUMENT" });
    }
    const views = readViews().filter(view => needsBackend(view, preference));
    if (preference === current && !pending && !views.length) return current;
    pending?.abort();
    const request = new AbortController();
    pending = request;
    try {
      if (views.length) {
        const isCurrent = () => !request.signal.aborted && views.every(view => view.isCurrent());
        const presentation = await stage(views, isCurrent, {
          signal: request.signal, renderSignal: views[0].renderSignal, preference
        });
        if (!presentation?.install()) return current;
        views.forEach(({ target }) => refresh(target));
      }
      if (!request.signal.aborted) {
        current = preference;
        sync();
        setStatus(`Renderer preference: ${current}`);
      }
      return current;
    } finally {
      if (pending === request) {
        pending = null;
        sync();
      }
    }
  }
  return Object.freeze({ bind, read: () => current, set });
}
