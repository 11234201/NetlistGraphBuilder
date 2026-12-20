import { runViewPipeline } from "./view_pipeline.js";
import { runCooperativeTask } from "./cooperative_task.js";

// A candidate document owns its jobs and artifacts before it becomes visible.
// Failure/cancellation never discards the last usable workspace.
export function createDomainWorkspace({ documents, sessions, jobs, registry, layout, onCommit }) {
  let generation = 0;
  let parsing = null;
  let candidate = null;
  let active = null;
  function close(value) {
    if (!value) return;
    jobs.cancelSession(value.sessionId);
    sessions.close(value.sessionId);
    // A presentation candidate shares its immutable source with the visible view.
    if (active && active !== value && active.document === value.document) return;
    jobs.cancelDocument(value.document.documentId);
    sessions.closeByDocument(value.document.documentId);
    documents.close(value.document.documentId);
  }
  function cancel() {
    generation += 1;
    parsing?.abort();
    parsing = null;
    close(candidate);
    candidate = null;
  }
  async function open(domainId, input, restore = null, onFailure, previousDocument = null, progress = {}) {
    if (progress.signal?.aborted) return null;
    if (previousDocument && previousDocument !== active?.document) return null;
    cancel();
    const ticket = generation;
    const documentId = `document:workspace:${ticket}`;
    const sourceRevision = previousDocument ? previousDocument.sourceRevision + 1 : 1;
    // A parse Worker starts before a candidate session can own a job.
    // Explicit cancellation and a newer open must both terminate it.
    const controller = new AbortController();
    const abort = () => controller.abort();
    parsing = controller;
    progress.signal?.addEventListener("abort", abort, { once: true });
    let document, feature;
    try {
      feature = registry.require(domainId);
      if (typeof feature.createWorkspaceStages !== "function") throw new Error("Domain has no workspace contribution");
      report(progress, { phase: "parse", detail: "Parsing" }, { documentId, sourceRevision });
      if (ticket !== generation || progress.signal?.aborted) return null;
      document = await feature.importSource(input, { documentId, sourceRevision, restore,
        signal: controller.signal, onProgress: progress.update, ...(previousDocument ? { previousDocument } : {}) });
      if (ticket !== generation || progress.signal?.aborted) return null;
      documents.open(document);
    } catch (error) {
      if (ticket !== generation || progress.signal?.aborted) return null;
      notifyFailure(onFailure, { domainId, documentId, documentRevision: sourceRevision }, progress);
      throw error;
    } finally {
      if (parsing === controller) parsing = null;
      progress.signal?.removeEventListener("abort", abort);
    }
    return prepare(document, feature, restore, ticket, onFailure, progress);
  }
  async function relayout(restore, onFailure, progress = {}) {
    if (!active || progress.signal?.aborted) return null;
    const { document, feature } = active;
    cancel();
    return prepare(document, feature, restore, generation, onFailure, progress);
  }
  async function prepare(document, feature, restore, ticket, onFailure, progress) {
    const pending = { document, sessionId: `${document.documentId}:single:${ticket}`, feature };
    candidate = pending;
    const diagnostics = { domainId: document.domainId, documentId: document.documentId,
      documentRevision: document.sourceRevision, sessionId: pending.sessionId, provider: layout?.version };
    const abort = () => { if (ticket === generation) cancel(); };
    progress.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (feature.restoreView) restore = feature.restoreView(document, restore);
      const unitId = feature.listUnits(document)[0].id;
      const session = sessions.create({ sessionId: pending.sessionId, documentId: document.documentId,
        domainId: document.domainId, unitId, mode: "whole", viewport: restore?.viewport,
        ...feature.restoreFocus?.(document, unitId, restore?.focus),
        presentationPolicy: feature.normalizePresentation(restore?.presentationPolicy) });
      diagnostics.viewMode = session.viewMode;
      const job = jobs.start({ sessionId: session.sessionId, kind: "domain-workspace",
        onProgress: (step, context) => report(progress, step, context),
        run: async ({ signal, jobId, reportProgress }) => {
          diagnostics.jobId = jobId;
          reportProgress({ phase: "layout", detail: "Layout" });
          if (signal.aborted) return null;
          const stages = feature.createWorkspaceStages({ layout, execute: runCooperativeTask,
            reportScope: (summary) => Object.assign(diagnostics, summary) });
          const pipeline = await runViewPipeline(stages,
            { document, session, signal, presentationPolicy: session.presentationPolicy });
          reportProgress({ phase: "index", detail: "Indexing" });
          if (signal.aborted) return null;
          return feature.describeWorkspace(document, pipeline);
        } });
      const result = await job.promise;
      if (ticket !== generation) return null;
      if (result.status !== "committed") { close(pending); candidate = null; return null; }
      const value = { ...pending, ...result.artifact.value };
      const previous = active;
      // Presentation mounts into a detached candidate; an old view remains usable until ready.
      report(progress, { phase: "render", detail: "Rendering" });
      if (ticket !== generation) return null;
      const committed = await onCommit(value, restore, () => ticket === generation, progress);
      if (ticket !== generation || committed === false) {
        close(pending);
        if (ticket === generation) candidate = null;
        return null;
      }
      active = value;
      candidate = null;
      close(previous);
      return value;
    } catch (error) {
      close(pending);
      if (ticket !== generation) return null;
      candidate = null;
      notifyFailure(onFailure, diagnostics, progress);
      throw error;
    } finally {
      progress.signal?.removeEventListener("abort", abort);
    }
  }
  return Object.freeze({ open, relayout, cancel, read: () => active,
    leave() { cancel(); close(active); active = null; } });
}

function report(progress, step, context) {
  try { progress.update?.(step, context); } catch { /* Progress is advisory. */ }
}

function notifyFailure(report, context, progress) {
  try {
    report?.(progress.activityId ? { ...context, activityId: progress.activityId,
      phase: progress.read?.().phase, recovery: "retained-previous-view" } : context);
  } catch { /* Preserve the original exception if a diagnostic callback fails. */ }
}
