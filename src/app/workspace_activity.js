import { createWorkbenchActivity } from "../application/workbench_activity.js";
import { writeProcessLogSafely } from "./processLog.js";

export function createBrowserActivity(logProcess) {
  return createWorkbenchActivity({
    onCancelled(details) {
      writeProcessLogSafely(logProcess, "debug", "runtime", details.code, details);
    }
  });
}

// Imports, retries and remote commands can carry their own enclosing activity.
// Only the creator owns completion. In particular a retry must not abort itself.
export function trackWorkspace(activity, options, state, compare = false) {
  if (!activity || options.workspaceActivity) return options;
  const parent = activity.forSignal(options.signal);
  const handle = parent || activity.begin({
    operation: compare ? "view.compare" : "view.single",
    title: compare ? "Preparing Compare" : "Preparing " + (state.currentModule?.displayName || "view"),
    signal: options.signal, context: { documentId: state.document?.documentId,
      documentRevision: state.document?.sourceRevision, view: compare ? "compare" : "single" },
    ...options.activityOptions
  });
  const result = { ...options, signal: handle.signal, workspaceActivity: handle,
    onProgress(progress, context) {
      handle.update(progress, context);
      options.onProgress?.(progress, context);
    } };
  if (!parent) {
    for (const key of [compare ? "onCommitted" : "onRendered", "onFailed", "onCancelled"]) {
      result[key] = (...args) => {
        handle.finish();
        return options[key]?.(...args);
      };
    }
  }
  return result;
}
