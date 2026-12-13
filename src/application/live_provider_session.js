import { normalizeProviderEvent, normalizeProviderResult, ProviderDtoError } from "../contracts/data_provider.js";

const cancelled = error => error?.name === "AbortError" || error?.code === "CANCELLED";
const validName = value => typeof value === "string" && value.length > 0 && value.length <= 65536;
const warningCodes = new Set(["provider.busy", "provider.stale-revision", "provider.budget-exceeded"]);
const success = new Set(["committed", "unchanged"]);
const normalStop = new Set(["cancelled", "superseded"]);

// One immutable source snapshot owns one session. Ports own installation and
// presentation; this use case never changes the source, viewport or layout.
export function createLiveProviderSession({ client, info, capabilities, documentId, modules = [], signal, activity,
  isCurrent = () => true, port, makeHierarchy, makeEvents, toTimingDataset, renderStatus = () => {},
  deriveTimingDataset, logProcess = () => {}, wasReported = () => false } = {}) {
  if (!client || typeof client.request !== "function" || !validName(info?.designId) ||
      !Number.isSafeInteger(info?.sourceRevision) || info.sourceRevision < 1 || !validName(documentId))
    throw new TypeError("Live Provider session requires a client and a source document identity");
  for (const name of ["readView", "readTimingViews", "applyTiming", "subscribeView"])
    if (typeof port?.[name] !== "function") throw new TypeError("Live Provider session requires port." + name);
  if (typeof makeHierarchy !== "function") throw new TypeError("Live Provider session requires a hierarchy factory");
  const advertised = new Set(capabilities?.capabilities || []), hasTiming = advertised.has("timing");
  if (hasTiming && typeof toTimingDataset !== "function") throw new TypeError("Live Provider session requires a timing adapter");
  if (hasTiming && typeof deriveTimingDataset !== "function") throw new TypeError("Live Provider session requires a timing freshness policy");
  const hasEvents = advertised.has("revisionEvents") || advertised.has("providerStateEvents");
  if (hasEvents && typeof makeEvents !== "function") throw new TypeError("Live Provider session requires an event stream factory");
  const selected = capabilities?.timingContexts?.[0];
  const analysis = Object.freeze({ corner: selected?.corner || "default", mode: selected?.mode || "default",
    ...(selected?.unit ? { unit: selected.unit } : {}) });
  const designId = info.designId, displayed = info.sourceRevision, controller = new AbortController();
  const reported = new WeakSet(), staleWarnings = new Set();
  let disposed = false, started = false, startPromise, unsubscribe, stream, hierarchy;
  let available = displayed, timingJob, invalidationJob, queued = false, previousView, timingGeneration = 0;
  let loading = false, statusError = "", busy;

  function current() { return !disposed && !controller.signal.aborted && isCurrent() === true; }
  function aliveAfterFailure() {
    if (disposed || controller.signal.aborted) return false;
    try { return isCurrent() === true; } catch { return true; } // Preserve the original callback exception.
  }
  function context(scope = {}) {
    return { documentId, documentRevision: displayed, designId, availableRevision: available,
      ...(scope.moduleName ? { moduleName: scope.moduleName } : {}),
      ...(scope.rootModuleName ? { rootModuleName: scope.rootModuleName } : {}),
      ...(scope.occurrencePath ? { occurrencePath: [...scope.occurrencePath] } : {}),
      ...(scope.side ? { side: scope.side } : {}), ...(scope.sessionId ? { sessionId: scope.sessionId } : {}) };
  }
  function report(error, scope, extra = {}) {
    if (!aliveAfterFailure() || cancelled(error)) return;
    if (error && (typeof error === "object" || typeof error === "function")) {
      if (reported.has(error)) return;
      try { if (wasReported(error)) return; } catch { /* The owning exception takes priority. */ }
      reported.add(error);
    }
    try { logProcess(extra.level || (warningCodes.has(error?.code) ? "warning" : "error"), "timing",
      "Live Provider operation failed", { operation: "provider.session", code: error?.code || "provider.session-failed",
        ...context(scope), ...extra, error }, { onlyIfUnreported: true }); }
    catch { /* A diagnostic sink cannot mask the original exception. */ }
  }
  function capture(value) {
    if (!value || value.documentId !== documentId || value.sourceRevision !== displayed) return null;
    if (!validName(value.moduleName) || value.rootModuleName !== undefined && !validName(value.rootModuleName) ||
        !Array.isArray(value.occurrencePath) || value.occurrencePath.length > 64 || !value.occurrencePath.every(validName) ||
        ![null, undefined, "left", "right"].includes(value.side))
      throw new TypeError("Provider view must contain a bounded canonical module, root, path and side");
    return Object.freeze({ documentId, sourceRevision: displayed, documentRevision: displayed,
      moduleName: value.moduleName, rootModuleName: value.rootModuleName || value.moduleName,
      occurrencePath: Object.freeze([...value.occurrencePath]), side: value.side || null,
      ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}) });
  }
  function key(scope) { return scope ? JSON.stringify([scope.documentId, scope.sourceRevision, scope.moduleName,
    scope.rootModuleName, scope.occurrencePath, scope.side]) : null; }
  function readView() { return capture(port.readView()); }
  function expected(scope) { return { ...analysis, moduleName: scope.moduleName,
    rootModuleName: scope.rootModuleName, occurrencePath: scope.occurrencePath }; }
  function viewCurrent(scope) { return current() && key(readView()) === key(scope); }
  function readTimingViews() {
    const views = port.readTimingViews();
    if (!Array.isArray(views) || views.length > 3) throw new TypeError("Provider timing views must be a bounded list");
    return views.map(value => ({ scope: capture(value), dataset: value.dataset })).filter(value => value.scope);
  }
  function status() {
    if (!current()) return;
    const scope = readView();
    const active = scope && readTimingViews().find(row => key(row.scope) === key(scope));
    const freshness = active?.dataset?.providerBinding ? deriveTimingDataset(active.dataset,
      { designId, sourceRevision: available }, expected(scope)).freshness : null;
    renderStatus({ designId, displayedRevision: displayed, availableRevision: available,
      timingText: freshness?.text || "", hasTiming, canRefreshTiming: hasTiming && Boolean(scope) && available === displayed,
      loading: loading || Boolean(invalidationJob), error: statusError, ...(busy && { busy }) });
  }
  function abortTiming() { timingJob?.controller.abort(); timingJob = null; loading = false; }
  function abortInvalidation() { invalidationJob?.controller.abort(); invalidationJob = null; }
  // Automatic timing must not start a new presentation generation in the
  // middle of a foreground view change. Recheck the view once it settles.
  function waitForForeground(signal) {
    return new Promise(resolve => {
      let unsubscribe, finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", finish);
        unsubscribe?.();
        resolve();
      };
      unsubscribe = activity.subscribe(({ foreground }) => { if (!foreground) finish(); });
      if (finished) { unsubscribe(); return; }
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted || !activity.snapshot().foreground) finish();
    });
  }
  async function apply(dataset, scope, active, operationSignal, onProgress) {
    if (!active()) return { status: "cancelled" };
    const result = await port.applyTiming(dataset, Object.freeze({ ...scope, signal: operationSignal, isCurrent: active, onProgress }));
    if (!active()) return { status: "cancelled" };
    if (normalStop.has(result?.status)) return result;
    if (success.has(result?.status)) {
      if (result?.error && result.reported && typeof result.error === "object") reported.add(result.error);
      if (result?.error && !result.reported) report(result.error, scope,
        { operation: "provider.timing.present", level: "warning", committed: success.has(result.status) });
      return result.error ? { ...result, partial: true } : result;
    }
    if (result?.status === "failed" && result.error) {
      if (result.reported && typeof result.error === "object") reported.add(result.error);
      throw result.error;
    }
    throw new TypeError("Provider timing presentation must return its status and original failure");
  }

  async function refreshTiming({ foreground = false } = {}) {
    let scope, job, task;
    try {
      if (!current()) return { status: "cancelled" };
      scope = readView();
      timingGeneration++;
      abortTiming();
      if (!hasTiming) { status(); return { status: "unsupported" }; }
      if (!scope) { status(); return { status: "inactive" }; }
      if (available !== displayed) { status(); return { status: "stale" }; }
      // An explicit refresh can run before the queued view notification.
      // That notification must not replace a request for the same scope.
      previousView = key(scope);
      const requestController = new AbortController();
      job = { controller: requestController }; timingJob = job;
      task = activity?.begin({ operation: "provider.timing.refresh", title: "Refreshing live timing",
        phase: "fetching", detail: "Fetching timing from provider", channel: foreground ? "foreground" : "background",
        signal: requestController.signal, context: context(scope) });
      const requestSignal = task?.signal || requestController.signal;
      const active = () => timingJob === job && !requestSignal.aborted && available === displayed && viewCurrent(scope);
      if (!active()) return { status: "cancelled" };
      loading = true; statusError = ""; status();
      const overlay = await client.request("timing.getOverlay", { designId, revision: displayed,
        moduleName: scope.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: [...scope.occurrencePath],
        scope: scope.occurrencePath.length ? "occurrence" : "module", corner: analysis.corner, mode: analysis.mode },
      { signal: requestSignal, isCurrent: active, context: context(scope) });
      if (!active()) return { status: "cancelled" };
      task?.update({ phase: "timing", detail: "Preparing timing data" });
      const dataset = toTimingDataset(overlay, { current: { designId, sourceRevision: displayed },
        expected: expected(scope), rootModuleName: scope.rootModuleName });
      if (!foreground && activity?.snapshot().foreground) await waitForForeground(requestSignal);
      if (!active()) return { status: "cancelled" };
      const result = await apply(dataset, scope, active, requestSignal, task?.update);
      if (active() && success.has(result.status)) {
        loading = false;
        if (result.partial) statusError = "Timing updated; presentation refresh incomplete";
        status();
      } else if (active()) { loading = false; status(); }
      return result;
    } catch (error) {
      if (task?.signal.aborted || cancelled(error) || !aliveAfterFailure() || job && timingJob !== job) return { status: "cancelled" };
      // Recheck the view without allowing a second query failure to replace the first.
      let same = true; try { same = !scope || key(readView()) === key(scope); } catch {}
      if (!same) return { status: "cancelled" };
      loading = false; statusError = "Could not refresh timing";
      report(error, scope, { operation: "provider.timing.refresh" });
      try { status(); } catch (statusFailure) { report(statusFailure, scope, { operation: "provider.status" }); }
      throw error;
    } finally {
      task?.finish();
      if (timingJob === job) {
        timingJob = null;
        if (loading) {
          loading = false;
          try { status(); } catch (error) { report(error, scope, { operation: "provider.status" }); }
        }
      }
    }
  }

  function warnStale(dataset, scope) {
    const freshness = dataset?.freshness, binding = dataset?.providerBinding;
    if (freshness?.status !== "stale") return;
    const warningKey = JSON.stringify([key(scope), binding, available]);
    if (staleWarnings.has(warningKey)) return;
    staleWarnings.add(warningKey);
    if (staleWarnings.size > 256) staleWarnings.delete(staleWarnings.values().next().value);
    try { logProcess("warning", "timing", freshness.text, { ...freshness.diagnostic, ...context(scope),
      operation: "timing.freshness", code: "timing.stale-revision", timingRevision: binding.sourceRevision,
      staRunId: binding.staRunId, corner: binding.corner, mode: binding.mode, unit: binding.unit }); }
    catch { /* Warnings cannot alter the installed derived dataset. */ }
  }
  async function invalidateTiming({ updateStatus = true } = {}) {
    abortInvalidation();
    const job = { controller: new AbortController(), revision: available }; invalidationJob = job;
    let activeRow, task, firstFailure, outcome = "committed";
    try {
      task = activity?.begin({ operation: "provider.timing.invalidate", title: "Updating stale timing", cancellable: false,
        phase: "timing", detail: "Updating stale timing", channel: "background", signal: job.controller.signal, context: context() });
      if (updateStatus) try { status(); } catch (error) { report(error, undefined, { operation: "provider.status" }); }
      for (const row of readTimingViews()) {
        const { scope, dataset } = row, binding = (dataset?.sourceTiming || dataset)?.providerBinding;
        if (!binding || binding.designId !== designId) continue;
        const active = () => current() && invalidationJob === job && !job.controller.signal.aborted && available === job.revision &&
          readTimingViews().some(other => key(other.scope) === key(scope));
        activeRow = active;
        if (!active()) continue;
        try {
          const derived = deriveTimingDataset(dataset, { designId, sourceRevision: available }, expected(scope));
          const result = await apply(derived, scope, active, task?.signal || job.controller.signal, task?.update);
          if (normalStop.has(result.status)) outcome = result.status;
          if (success.has(result.status) && current() && invalidationJob === job && available === job.revision) warnStale(derived, scope);
        } catch (error) {
          // A failed presentation on one side must not prevent the remaining
          // live views from retiring their stale metrics.
          let same = true;
          try { same = active(); } catch { /* Preserve the original failure. */ }
          if (!same || cancelled(error)) { outcome = "cancelled"; continue; }
          report(error, scope, { operation: "provider.timing.invalidate" });
          firstFailure ??= { error, active };
        }
      }
      if (firstFailure) { activeRow = firstFailure.active; throw firstFailure.error; }
      return { status: current() && invalidationJob === job ? outcome : "cancelled" };
    } catch (error) {
      if (cancelled(error) || !aliveAfterFailure() || invalidationJob !== job || job.controller.signal.aborted) return { status: "cancelled" };
      let same = true; try { same = activeRow?.() ?? true; } catch { /* Preserve the original callback exception. */ }
      if (!same) return { status: "cancelled" };
      throw error;
    } finally {
      task?.finish();
      if (invalidationJob === job) {
        invalidationJob = null;
        if (updateStatus) try { status(); } catch (error) { report(error, undefined, { operation: "provider.status" }); }
      }
    }
  }
  async function advanceRevision(revision) {
    if (!current() || revision <= available) return { status: "unchanged" };
    available = revision; abortTiming(); statusError = "";
    let statusFailure;
    try { status(); } catch (error) { statusFailure = error; report(error, undefined, { operation: "provider.status" }); }
    // A broken status callback must not leave the old red metrics effective.
    const result = await invalidateTiming({ updateStatus: !statusFailure });
    if (statusFailure) throw statusFailure;
    return result;
  }
  async function onEvent(value) {
    if (!current()) return;
    try {
      const event = normalizeProviderEvent(value);
      if (event.type === "provider.state") {
        if (event.designId !== designId || !advertised.has("providerStateEvents")) return { status: "unchanged" };
        busy = event.state === "busy" ? event : undefined;
        status();
        return { status: "committed" };
      }
      return event.designId === designId ? await advanceRevision(event.newRevision) : { status: "unchanged" };
    } catch (error) {
      if (!aliveAfterFailure() || cancelled(error)) return;
      report(error, undefined, { operation: "provider.revision" }); throw error;
    }
  }
  function onFailure(error, details) {
    if (!aliveAfterFailure() || cancelled(error) || reported.has(error)) return;
    try { if (wasReported(error)) return; } catch { /* Keep the transport snapshot if the dedup sink fails. */ }
    // Transport owns this safe snapshot: raw parse/HTTP exceptions may contain
    // credentials or response excerpts and must never be resnapshotted here.
    const callbackFailed = details?.code === "provider.events-callback-failed";
    try { logProcess(callbackFailed ? "error" : "warning", "import",
      callbackFailed ? "Provider event callback failed" : "Provider event stream disconnected", {
      ...details, ...context(), error: details.error }, { onlyIfUnreported: true }); }
    catch { /* The stream retains its own retry and callback-failure policy. */ }
  }
  function viewChanged() {
    try { if (queued || !current()) return; }
    catch (error) { report(error, undefined, { operation: "provider.view" }); return; }
    queued = true;
    queueMicrotask(() => {
      queued = false;
      let scope;
      try {
        if (!current()) return;
        scope = readView();
        const next = key(scope);
        if (next === previousView) return;
        previousView = next; abortTiming(); abortInvalidation();
        const operation = available === displayed ? refreshTiming() : invalidateTiming();
        Promise.resolve(operation).catch(error => report(error, scope, { operation: "provider.view" }));
      } catch (error) { report(error, scope, { operation: "provider.view" }); }
    });
  }
  function dispose() {
    if (disposed) return;
    disposed = true; controller.abort(); abortTiming(); abortInvalidation();
    signal?.removeEventListener("abort", dispose);
    for (const cleanup of [unsubscribe, () => stream?.close(), () => hierarchy?.dispose()]) {
      try { cleanup?.(); } catch { /* Dispose is idempotent and best effort. */ }
    }
  }
  signal?.addEventListener("abort", dispose, { once: true });
  if (signal?.aborted) dispose();
  try { hierarchy = makeHierarchy({ client, info, modules, signal: controller.signal, isCurrent: current,
    context: context(), reportFailure: (error, details) => report(error, details, details) });
    if (disposed) hierarchy?.dispose(); }
  catch (error) { report(error, undefined, { operation: "provider.hierarchy" }); dispose(); throw error; }

  function start() {
    if (started) return startPromise;
    started = true;
    startPromise = (async () => {
      try {
        if (!current()) return { status: "cancelled" };
        const initialGeneration = timingGeneration;
        previousView = key(readView());
        unsubscribe = port.subscribeView(viewChanged);
        if (typeof unsubscribe !== "function") throw new TypeError("Provider view subscription must return its disposer");
        status();
        if (hasEvents) {
          const result = normalizeProviderResult("events.subscribe", await client.request("events.subscribe", {
            designId, sinceRevision: displayed }, { signal: controller.signal, isCurrent: current, context: context() }));
          if (!current()) return { status: "cancelled" };
          if (result.designId !== designId) throw new ProviderDtoError("$.result.designId", "subscription belongs to another design");
          if (result.sourceRevision > available) await advanceRevision(result.sourceRevision);
          if (!current()) return { status: "cancelled" };
          stream = makeEvents({ onEvent, onFailure, isCurrent: current });
          stream.start();
        }
        // Lazy startup can finish its subscription after a foreground timing
        // refresh or a view change. The newer request owns that presentation.
        if (initialGeneration !== timingGeneration) return { status: "started" };
        const result = await refreshTiming();
        return normalStop.has(result.status) ? result : { status: "started",
          ...(result.partial ? { partial: true, error: result.error, reported: result.reported } : {}) };
      } catch (error) {
        if (!aliveAfterFailure() || cancelled(error)) return { status: "cancelled" };
        report(error, undefined, { operation: "provider.session.start" }); throw error;
      }
    })();
    return startPromise;
  }
  return Object.freeze({ hierarchy, start, refreshTiming, availableRevision: () => available, dispose });
}
