import { normalizeSnapshotScope } from "../contracts/provider_snapshot.js";
import { readErrorField } from "../foundation/log_details.js";

const cancelled = error => readErrorField(error, "name") === "AbortError" || readErrorField(error, "code") === "CANCELLED";
const stopped = () => Object.assign(new Error("Snapshot comparison was cancelled"), { name: "AbortError", code: "CANCELLED" });
const invalid = (message, path) => Object.assign(new TypeError(message), { code: "compare.snapshot-invalid", ...(path && { path }) });
const sameScope = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const cancellation = Object.freeze({ status: "cancelled" });
const text = value => typeof value === "string" ? value.slice(0, 256) : undefined;

// Ports own conversion, jobs and the paired DOM/camera transaction. install()
// synchronously returns true only after an atomic commit; discard() releases a
// candidate, never an installed view. Runtime leases stay outside artifacts/IR.
export function createProviderSnapshotCompare({ loadSnapshot, loadMapping, port, logProcess = () => {}, wasReported = () => false } = {}) {
  if (typeof loadSnapshot !== "function" || loadMapping != null && typeof loadMapping !== "function" || typeof port?.preparePair !== "function")
    throw new TypeError("Snapshot comparison requires snapshot loading and paired presentation ports");
  let pending = null, active = null, disposed = false, installing = false, sequence = 0;
  const reported = new WeakSet();

  function current(job) {
    if (disposed || job.abandoned || job.controller.signal.aborted) return false;
    // A committed source lease remains current while another candidate loads.
    // Its caller's pre-install view context no longer owns the installed pair.
    return active === job || pending === job && job.isCurrent() === true;
  }
  function check(job) { if (!current(job)) throw stopped(); }
  function relevant(job) {
    try { return current(job); } catch { return !disposed && !job.abandoned && pending === job && !job.controller.signal.aborted; }
  }
  function failureRelevant(job) {
    if (disposed || pending !== job || job.cancelled || readErrorField(job.signal, "aborted") === true) return false;
    try { return job.isCurrent() === true; } catch { return true; } // Keep the original callback exception.
  }
  function context(job) {
    const result = { requestId: job.requestId, ...job.context };
    if (job.from && job.to) Object.assign(result, {
      designId: text(job.from.designId), fromRevision: job.from.sourceRevision, toRevision: job.to.sourceRevision,
      fromModuleName: text(job.from.moduleName), toModuleName: text(job.to.moduleName),
      fromRootModuleName: text(job.from.rootModuleName), toRootModuleName: text(job.to.rootModuleName),
      fromOccurrencePath: job.from.occurrencePath.slice(0, 8).map(text), toOccurrencePath: job.to.occurrencePath.slice(0, 8).map(text),
      fromPathDepth: job.from.occurrencePath.length, toPathDepth: job.to.occurrencePath.length
    });
    return result;
  }
  function report(error, job, extra = {}, mode = "current") {
    if (!(mode === "lifecycle" || (mode === "pending-failure" ? failureRelevant(job) : relevant(job))) || cancelled(error)) return false;
    if (error && (typeof error === "object" || typeof error === "function")) {
      if (reported.has(error)) return true;
      try { if (wasReported(error)) return true; } catch { /* Preserve the owning exception. */ }
      reported.add(error);
    }
    try { logProcess(extra.level || "error", "navigation", extra.level === "warning" ? "Snapshot comparison is partial" : "Snapshot comparison failed", {
      operation: "compare.snapshot.open", code: "compare.snapshot-failed", ...context(job), ...extra, error
    }, { onlyIfUnreported: true }); } catch { /* A diagnostic sink cannot mask the operation failure. */ }
    return true;
  }
  function reportCleanup(errors, job, operation, code = "compare.snapshot-cleanup-failed") {
    const failures = errors.filter(error => !cancelled(error));
    for (const error of failures) report(error, job, { level: "warning", operation, code,
      stage: "cleanup", outcome: "released-source", cleanupErrorCount: failures.length }, "lifecycle");
    return failures;
  }
  function wait(job, promise) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(stopped());
      job.controller.signal.addEventListener("abort", abort, { once: true });
      Promise.resolve(promise).then(value => {
        job.controller.signal.removeEventListener("abort", abort); resolve(value);
      }, error => { job.controller.signal.removeEventListener("abort", abort); reject(error); });
      if (job.controller.signal.aborted) abort();
    });
  }
  function release(lease) {
    if (lease.released) return lease.completion;
    lease.released = true;
    try { lease.completion = Promise.resolve(lease.release.call(lease.value)).then(() => [], error => [error]); }
    catch (error) { lease.completion = Promise.resolve([error]); }
    return lease.completion;
  }
  async function cleanup(job) {
    if (!job) return [];
    job.abandoned = true; job.controller.abort();
    const results = [];
    try { job.removeSignal?.(); } catch (error) { results.push(Promise.resolve([error])); }
    if (job.transaction && !job.installed && !job.transaction.discarded) {
      job.transaction.discarded = true;
      try { results.push(Promise.resolve(job.transaction.discard?.call(job.transaction.value)).then(() => [], error => [error])); }
      catch (error) { results.push(Promise.resolve([error])); }
    }
    for (const lease of job.leases) results.push(release(lease));
    return (await Promise.all(results)).flat();
  }
  function request(job, scope, side) {
    return Object.freeze({ signal: job.controller.signal, isCurrent: () => current(job), requestId: job.requestId,
      onProgress(value, context) {
        if (job !== pending || job.controller.signal.aborted) return;
        try { job.onProgress?.(side ? { ...value, side } : value, context); } catch { /* Observer only. */ }
      },
      context: Object.freeze({ ...job.context, operation: "compare.snapshot.open", requestId: job.requestId,
        ...(side && { side }), ...(scope && { designId: scope.designId, documentRevision: scope.sourceRevision,
          moduleName: scope.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: scope.occurrencePath }) }) });
  }
  async function acquire(job, scope, side) {
    const options = request(job, scope, side);
    options.onProgress({ phase: "fetching", detail: "Fetching snapshot from provider" });
    check(job);
    const value = await loadSnapshot(scope, options);
    const lease = { value, release: value?.release, released: false };
    if (typeof lease.release !== "function") throw invalid("Snapshot loading must return a release callback", `$.${side}.release`);
    job.leases.push(lease);
    if (job.abandoned) {
      const errors = await release(lease);
      if (job.cleanupOperation) reportCleanup(errors, job, job.cleanupOperation);
      return value;
    }
    if (!value.document || typeof value.document !== "object") throw invalid("Snapshot loading must return a document", `$.${side}.document`);
    if (!sameScope(normalizeSnapshotScope(value.scope), scope)) throw invalid("Loaded snapshot belongs to another scope", `$.${side}.scope`);
    return value;
  }
  async function prepare(job, value) {
    const transaction = await port.preparePair(value, request(job));
    job.transaction = { value: transaction, discarded: false };
    job.transaction.discard = transaction?.discard;
    job.transaction.install = transaction?.install;
    if (typeof job.transaction.install !== "function" || typeof job.transaction.discard !== "function")
      throw invalid("Paired presentation requires synchronous install and discard callbacks", "$.transaction");
    if (job.abandoned) {
      const errors = await cleanup(job);
      if (job.cleanupOperation) reportCleanup(errors, job, job.cleanupOperation);
    }
    return job.transaction;
  }
  function stopPending() {
    const job = pending; pending = null;
    if (job) { job.cancelled = true; return cleanup(job); }
    return Promise.resolve([]);
  }
  return Object.freeze({
    async open(options = {}) {
      // An install callback may synchronously request another pair. Defer that
      // request until the atomic install adopts its leases before superseding.
      if (installing) await Promise.resolve();
      if (disposed) return cancellation;
      const superseded = pending;
      if (superseded) superseded.cleanupOperation = "compare.snapshot.supersede";
      void stopPending().then(errors => {
        if (superseded) reportCleanup(errors, superseded, superseded.cleanupOperation);
      }).catch(error => {
        if (superseded) reportCleanup([error], superseded, superseded.cleanupOperation);
      });
      const job = { controller: new AbortController(), isCurrent: () => true, leases: [], context: {},
        requestId: `snapshot-compare:${++sequence}`, abandoned: false, installed: false, stage: "scope" };
      pending = job;
      try {
        job.onProgress = options.onProgress;
        if (options.isCurrent !== undefined && typeof options.isCurrent !== "function") throw invalid("Snapshot comparison requires an isCurrent callback", "$.isCurrent");
        job.isCurrent = options.isCurrent || job.isCurrent;
        for (const key of ["documentId", "page", "requestId", "side", "sessionId"]) {
          const value = text(options.context?.[key]); if (value !== undefined) job.context[key] = value;
        }
        job.requestId = job.context.requestId || job.requestId;
        if (Number.isSafeInteger(options.context?.documentRevision)) job.context.documentRevision = options.context.documentRevision;
        const signal = options.signal, abort = () => {
          job.cleanupOperation ||= "compare.snapshot.cancel";
          job.cancelled = true; job.controller.abort();
        };
        job.signal = signal;
        signal?.addEventListener("abort", abort, { once: true });
        let removed = false;
        job.removeSignal = () => { if (!removed) { removed = true; signal?.removeEventListener("abort", abort); } };
        if (signal?.aborted) abort();
        check(job);
        job.from = normalizeSnapshotScope(options.from); job.to = normalizeSnapshotScope(options.to);
        if (job.from.designId !== job.to.designId) throw invalid("Snapshot comparison requires the same design", "$.to.designId");
        job.stage = "load";
        const [left, right] = await wait(job, Promise.all([acquire(job, job.from, "left"), acquire(job, job.to, "right")]));
        check(job);
        let cellMapping = null;
        if (loadMapping) {
          job.stage = "mapping";
          request(job).onProgress({ phase: "fetching", detail: "Fetching revision mapping from provider" });
          check(job);
          try {
            cellMapping = await wait(job, loadMapping({ from: job.from, to: job.to }, request(job)));
            check(job);
            if (cellMapping !== null && (!sameScope(normalizeSnapshotScope(cellMapping?.from), job.from) ||
                !sameScope(normalizeSnapshotScope(cellMapping?.to), job.to))) throw invalid("Cell mapping belongs to another snapshot pair", "$.cellMapping");
          } catch (error) {
            if (!relevant(job) || cancelled(error)) throw error;
            report(error, job, { level: "warning", code: "compare.mapping-partial", stage: "mapping", outcome: "heuristic-fallback" });
            cellMapping = null;
          }
        }
        check(job); job.stage = "prepare";
        request(job).onProgress({ phase: "layout", detail: "Preparing snapshot layouts" });
        check(job);
        const transaction = await wait(job, prepare(job, { left, right, from: job.from, to: job.to, cellMapping }));
        check(job); job.stage = "install";
        let committed;
        installing = true;
        try { committed = transaction.install.call(transaction.value); }
        finally { installing = false; }
        if (committed !== true && committed !== false) {
          if (committed && typeof committed.then === "function") Promise.resolve(committed).catch(() => {});
          throw invalid("Paired presentation install must synchronously return a boolean", "$.transaction.install");
        }
        if (!committed) {
          job.cleanupOperation = "compare.snapshot.cancel";
          reportCleanup(await cleanup(job), job, job.cleanupOperation);
          return cancellation;
        }
        job.installed = true;
        const previous = active; active = job;
        if (pending === job) pending = null;
        const errors = [];
        let warning;
        try { warning = transaction.value.warning; } catch (error) { warning = error; }
        if (warning !== undefined && warning !== null && !cancelled(warning)) {
          report(warning, job, { level: "warning", code: "compare.snapshot-presentation-partial", stage: "presentation", outcome: "committed" });
          errors.push(warning);
        }
        try { job.removeSignal?.(); } catch (error) {
          errors.push(...reportCleanup([error], job, "compare.snapshot.open", "compare.snapshot-release-failed"));
        }
        const previousErrors = await cleanup(previous);
        if (previous) errors.push(...reportCleanup(previousErrors, previous, "compare.snapshot.replace", "compare.snapshot-release-failed"));
        if (errors.length) {
          return { status: "committed", partial: true, error: errors[0], reported: true };
        }
        return { status: "committed" };
      } catch (error) {
        const relevantFailure = relevant(job) && !cancelled(error);
        if (!relevantFailure) job.cleanupOperation ||= "compare.snapshot.cancel";
        const stage = job.stage, errors = await cleanup(job);
        if (!relevantFailure || !failureRelevant(job)) {
          reportCleanup(errors, job, job.cleanupOperation || "compare.snapshot.cancel");
          return cancellation;
        }
        const didReport = report(error, job, { stage, ...(errors.length && { cleanupErrorCount: errors.length }) }, "pending-failure");
        return { status: "failed", error, reported: didReport };
      } finally {
        job.onProgress = null;
        try { job.removeSignal?.(); } catch { /* Cleanup must not mask the operation result. */ }
        if (pending === job) pending = null;
      }
    },
    async cancel() {
      if (installing) await Promise.resolve();
      const candidate = pending;
      if (candidate) candidate.cleanupOperation = "compare.snapshot.cancel";
      const errors = await stopPending();
      const failures = candidate ? reportCleanup(errors, candidate, "compare.snapshot.cancel") : [];
      return { status: "cancelled", ...(failures.length && { partial: true, error: failures[0], reported: true }) };
    },
    async close() {
      if (installing) await Promise.resolve();
      const candidate = pending;
      if (candidate) candidate.cleanupOperation = "compare.snapshot.close";
      const candidateCleanup = stopPending();
      const previous = active; active = null;
      const [candidateErrors, previousErrors] = await Promise.all([candidateCleanup, cleanup(previous)]);
      const errors = [...(candidate ? reportCleanup(candidateErrors, candidate, "compare.snapshot.close") : []),
        ...(previous ? reportCleanup(previousErrors, previous, "compare.snapshot.close") : [])];
      return { status: "closed", ...(errors.length && { partial: true, error: errors[0], reported: true }) };
    },
    async dispose() {
      disposed = true;
      if (installing) await Promise.resolve();
      const candidate = pending;
      if (candidate) candidate.cleanupOperation = "compare.snapshot.dispose";
      const candidateCleanup = stopPending();
      const previous = active; active = null;
      const [candidateErrors, previousErrors] = await Promise.all([candidateCleanup, cleanup(previous)]);
      const errors = [...(candidate ? reportCleanup(candidateErrors, candidate, "compare.snapshot.dispose") : []),
        ...(previous ? reportCleanup(previousErrors, previous, "compare.snapshot.dispose") : [])];
      return { status: "disposed", ...(errors.length && { partial: true, error: errors[0], reported: true }) };
    }
  });
}
