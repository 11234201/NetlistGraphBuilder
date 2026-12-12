import { errorMessage } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";

export function presentationFailureContext(options, state, provider) {
  const { jobContext, jobContexts, requestId, side, presentationCandidate } = options;
  return {
    provider, requestId, side,
    ...(options.workspaceActivity && { activityId: options.workspaceActivity.activityId,
      phase: options.workspaceActivity.read().phase, recovery: "retained-previous-view" }),
    view: state.compare.active ? "compare" : "single",
    ...(state.compare.active ? { leftModule: state.compare.leftModuleName, rightModule: state.compare.rightModuleName }
      : { moduleName: options.viewCandidate?.single?.module?.name || state.currentModule?.name }),
    documentId: jobContext?.documentId ?? state.document?.documentId,
    documentRevision: jobContext?.sourceRevision ?? state.document?.sourceRevision,
    jobId: jobContext?.jobId,
    sessionId: jobContext?.sessionId,
    ...(!jobContext && jobContexts && { jobs: Object.entries(jobContexts).map(([side, job]) => ({ side, jobId: job.jobId, sessionId: job.sessionId })) }),
    ...(presentationCandidate && { setting: presentationCandidate.setting || "gateSymbolMode" }),
    gateSymbolMode: presentationCandidate?.presentationPolicy.gateSymbolMode,
    ...(presentationCandidate?.setting === "connectionMode" && { connectionMode: presentationCandidate.presentationPolicy.connectionMode }),
    outcome: "retained-workspace"
  };
}

export function reportWorkspaceRenderFailure(error, context, { logProcess, setStatus }, onFailed) {
  const label = context.view === "compare" ? "Compare render failed" : "Render failed";
  const message = `${label}: ${errorMessage(error)}`;
  writeProcessLogSafely(logProcess, "error", "render", message, {
    ...context, operation: "render.mount", code: "render.mount-failed", error
  });
  setStatus(message);
  onFailed?.(error);
}
