import { buildAdjustedView } from "../application/adjusted_view.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { writeProcessLogSafely } from "./processLog.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";

function beginMovement(activity, signal, context) {
  return activity?.begin({ operation: "adjust.move", title: "Rerouting adjusted node",
    targetId: "adjustLayoutButton", signal, context });
}

export function scheduleAdjustedCommit({ activity, request, editSignal, isCurrent, preview, commit, afterPaint,
  context, logProcess, setStatus }) {
  // Reserve ownership at pointer release, before the next paint. A newer
  // gesture or Escape may arrive while the browser is waiting for that frame.
  const handle = beginMovement(activity, editSignal, context);
  const signal = handle?.signal || editSignal;
  const clear = () => {
    signal.removeEventListener("abort", clear);
    request.signal?.removeEventListener("abort", supersede);
    const showCancellation = preview && signal.reason === "cancelled" && !editSignal.aborted &&
      request.isCurrent() && isCurrent();
    preview?.clear();
    preview = null;
    if (showCancellation) setStatus?.("Node move cancelled");
  };
  const supersede = () => { handle?.cancel(); clear(); };
  const current = () => !signal.aborted && request.isCurrent() && isCurrent();
  signal.addEventListener("abort", clear, { once: true });
  request.signal?.addEventListener("abort", supersede, { once: true });
  afterPaint(async () => {
    try {
      if (current()) await commit(current, signal);
    } catch (error) {
      if (signal.aborted || !request.isCurrent() || readErrorField(error, "name") === "AbortError") return;
      const message = "Could not move node: " + errorMessage(error);
      writeProcessLogSafely(logProcess, "error", "layout", message, {
        ...context, operation: "adjust.move", code: "adjust.move-failed", error,
        activityId: handle?.activityId, phase: readErrorField(error, "workerPhase") || handle?.read().phase,
        recovery: "retained-previous-view"
      });
      setStatus(message);
    } finally {
      handle?.finish();
      clear();
    }
  });
}

// Keep the preview and the committed scene separate until the replacement
// presentation has installed. Session collections are read-only proxies, so
// only send ordinary Maps to the calculation worker.
export async function mountAdjustedView({ activity, compute, target, renderGraphMount, autoGraph,
  side, nodeId, position, nodePositions, nodeSizes, layoutPolicy, presentationPolicy, editSignal,
  isCurrent, commit, renderOptions = {} }) {
  if (!isCurrent() || editSignal.aborted || renderOptions.signal?.aborted) return { cancelled: true };
  const parent = activity?.forSignal(renderOptions.signal);
  const handle = parent || beginMovement(activity, editSignal, {
    view: side ? "compare" : "single", side, moduleName: autoGraph.moduleName, nodeId });
  const signal = handle?.signal || editSignal;
  const current = () => !signal.aborted && !renderOptions.signal?.aborted && isCurrent();
  const onProgress = progress => {
    if (!current()) return;
    handle?.update(side ? { ...progress, side } : progress);
    renderOptions.onProgress?.(progress);
  };
  const abort = () => handle?.cancel();
  const ownerSignal = parent ? editSignal : renderOptions.signal;
  let adjusted;
  try {
    ownerSignal?.addEventListener("abort", abort, { once: true });
    const positions = new Map(nodePositions);
    if (position) positions.set(nodeId, position);
    const input = { layoutPolicy, nodePositions: positions, nodeSizes: new Map(nodeSizes) };
    const prepareAdjusted = compute?.adjust && (async requestSignal => {
      requestSignal?.addEventListener("abort", abort, { once: true });
      try {
        adjusted = await compute.adjust({ ...input, autoGraph, presentationPolicy, signal, onProgress });
        return adjusted;
      } finally {
        requestSignal?.removeEventListener("abort", abort);
      }
    });
    if (!prepareAdjusted) {
      adjusted = buildAdjustedView(autoGraph, { ...input, applyOverrides: applyWorkspaceOverrides,
        createScene: graph => createNetlistScene(graph, { presentationPolicy }) });
    }
    return await renderGraphMount(target, adjusted?.graph, { ...renderOptions, adjusted: true,
      prepareAdjusted, scene: adjusted?.scene, signal, onProgress, isCurrent: current,
      onMounted: () => commit(adjusted) });
  } finally {
    ownerSignal?.removeEventListener("abort", abort);
    if (!parent) handle?.finish();
  }
}
