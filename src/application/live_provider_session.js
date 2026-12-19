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
  const timingJobs = new Map(), pendingTiming = new Map(), previousViews = new Map();
  let available = displayed, invalidationJob, queued = false, startupRequests;
  let statusError = "", busy, timingState, indexState, previousActive, readyGeneration = 0;
  let preparation, connected = false, updatesInterrupted = false;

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
  // capture already validated the immutable document and revision.
  function sameView(a, b) {
    return a === b || Boolean(a && b && a.side === b.side && a.moduleName === b.moduleName &&
      a.rootModuleName === b.rootModuleName && a.occurrencePath.length === b.occurrencePath.length &&
      a.occurrencePath.every((part, i) => part === b.occurrencePath[i]));
  }
  function readView() { return capture(port.readView()); }
  function expected(scope) { return { ...analysis, moduleName: scope.moduleName,
    rootModuleName: scope.rootModuleName, occurrencePath: scope.occurrencePath }; }
  // Both visible Compare panes can change independently of the active side.
  // readTimingViews excludes pinned snapshots, which own their own STA run.
  function targets(scope) {
    if (!scope?.side) return scope ? [scope] : [];
    return readTimingViews().filter(row => row.scope.side).map(row => row.scope);
  }
  function viewCurrent(scope) { return current() && targets(readView()).some(item => sameView(item, scope)); }
  function manualTiming(scope) {
    const dataset = readTimingViews().find(row => sameView(row.scope, scope))?.dataset;
    return dataset && !dataset.providerBinding ? dataset : null;
  }
  function readTimingViews() {
    const views = port.readTimingViews();
    if (!Array.isArray(views) || views.length > 3) throw new TypeError("Provider timing views must be a bounded list");
    return views.map(value => ({ scope: capture(value), dataset: value.dataset })).filter(value => value.scope);
  }
  function finishActivity(task, scope) {
    try { task?.finish(); }
    catch (error) { report(error, scope, { operation: "provider.activity.finish", level: "warning" }); }
  }
  // The shell owns these computations, which can span many view requests.
  // Keep one elapsed clock across index, STA and the first data transfer.
  function preparationStatus(failed) {
    const waiting = !failed && available === displayed && !updatesInterrupted;
    const detail = !waiting ? "" : indexState === "busy" ? "Indexing hierarchy" :
      timingState === "busy" || !connected && !timingState && pendingTiming.size ? "Preparing timing" :
      preparation && timingJobs.size ? "Loading timing" : "";
    if (!detail) {
      const task = preparation;
      preparation = undefined;
      finishActivity(task);
    } else if (!preparation) {
      preparation = activity?.begin({ channel: "background", showWhenIdle: true, cancellable: false,
        title: "Shell", operation: "provider.background", phase: "preparing", detail,
        context: context(), signal: controller.signal });
    } else if (preparation.read().detail !== detail) {
      preparation.update({ phase: "preparing", detail });
    }
    return detail ? detail + "…" : "";
  }
  function status() {
    if (!current()) return;
    const failure = indexState === "failed" ? "Hierarchy indexing failed" : timingState === "failed" ? "Timing analysis failed" : "";
    const preparing = preparationStatus(failure);
    const scope = readView();
    const active = scope && readTimingViews().find(row => sameView(row.scope, scope));
    const freshness = active?.dataset?.providerBinding ? deriveTimingDataset(active.dataset,
      { designId, sourceRevision: available }, expected(scope)).freshness : null;
    const needsInstance = timingState && scope && !info.topModules?.includes(scope.rootModuleName) &&
      (!active?.dataset || active.dataset.providerBinding);
    const hint = needsInstance ? "Select an instance in Hierarchy for timing" : "";
    renderStatus({ designId, displayedRevision: displayed, availableRevision: available,
      timingText: freshness?.text || (failure ? "" : [preparing, hint].filter(Boolean).join(" · ")), hasTiming,
      canRefreshTiming: hasTiming && Boolean(scope) && available === displayed,
      loading: Boolean(timingJobs.size || invalidationJob), error: failure || statusError ||
        (updatesInterrupted ? "Live updates interrupted" : ""), ...(busy && { busy }) });
  }
  function abortSide(side) {
    const job = timingJobs.get(side);
    timingJobs.delete(side);
    pendingTiming.delete(side);
    job?.abort();
  }
  function abortTiming() {
    const jobs = [...timingJobs.values()];
    timingJobs.clear();
    pendingTiming.clear();
    for (const job of jobs) job.abort();
  }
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

  function refreshTiming({ foreground = false } = {}) { return refreshScope(undefined, { foreground }); }
  async function refreshScope(target, { foreground = false, replace } = {}) {
    let scope, job, task, active;
    try {
      if (!current()) return { status: "cancelled" };
      scope = target || readView();
      if (!hasTiming) { status(); return { status: "unsupported" }; }
      if (!scope) { status(); return { status: "inactive" }; }
      if (available !== displayed) { status(); return { status: "stale" }; }
      // An explicit refresh can run before the queued view notification.
      // That notification must not replace a request for the same scope.
      previousViews.set(scope.side, scope);
      startupRequests?.set(scope.side, scope);
      abortSide(scope.side);
      const manual = manualTiming(scope);
      if (!foreground && (manual && manual !== replace || timingState === "failed" || indexState === "failed")) {
        status();
        return { status: "unchanged" };
      }
      job = new AbortController();
      timingJobs.set(scope.side, job);
      const side = scope.side === "left" ? "A · " : scope.side === "right" ? "B · " : "";
      task = activity?.begin({ operation: "provider.timing.refresh", title: side + "Refreshing live timing", showWhenIdle: true,
        phase: "fetching", detail: "Fetching timing from provider", channel: foreground ? "foreground" : "background",
        signal: job.signal, context: context(scope) });
      const requestSignal = task?.signal || job.signal;
      active = () => {
        if (timingJobs.get(scope.side) !== job || requestSignal.aborted || available !== displayed || !viewCurrent(scope)) return false;
        // A report may finish importing while a background request or Worker
        // is in flight. Only an explicit refresh may replace that same report.
        const override = manualTiming(scope);
        return !override || override === manual;
      };
      if (!active()) return { status: "cancelled" };
      statusError = ""; status();
      const fetchOverlay = () => client.request("timing.getOverlay", { designId, revision: displayed,
        moduleName: scope.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: [...scope.occurrencePath],
        scope: scope.occurrencePath.length ? "occurrence" : "module", corner: analysis.corner, mode: analysis.mode },
      { signal: requestSignal, isCurrent: active, context: context(scope) });
      let generation = readyGeneration, overlay = await fetchOverlay();
      if (!active()) return { status: "cancelled" };
      // Coalesce all readiness signals received during each RPC. An already
      // idle stream permits one initial retry, never polling the same generation.
      const pending = () => advertised.has("providerStateEvents") && overlay?.staRunId === "pending" &&
        overlay.records?.length === 0 && overlay.paths?.length === 0;
      let retryIdle = timingState === "idle";
      while (pending() && (retryIdle || readyGeneration !== generation)) {
        retryIdle = false;
        generation = readyGeneration;
        overlay = await fetchOverlay();
        if (!active()) return { status: "cancelled" };
      }
      task?.update({ phase: "timing", detail: "Preparing timing data" });
      const dataset = toTimingDataset(overlay, { current: { designId, sourceRevision: displayed },
        expected: expected(scope), rootModuleName: scope.rootModuleName });
      if (pending()) {
        pendingTiming.set(scope.side, { scope, replace: manual });
        return { status: "unchanged" };
      }
      if (!foreground && activity?.snapshot().foreground) await waitForForeground(requestSignal);
      if (!active()) return { status: "cancelled" };
      const result = await apply(dataset, scope, active, requestSignal, task?.update);
      if (active() && result.partial) statusError = "Timing updated; presentation refresh incomplete";
      return result;
    } catch (error) {
      if (task?.signal.aborted || cancelled(error) || !aliveAfterFailure() || job && timingJobs.get(scope.side) !== job) return { status: "cancelled" };
      // Recheck the view without allowing a second query failure to replace the first.
      let same = true; try { same = active ? active() : !scope || viewCurrent(scope); } catch {}
      if (!same) return { status: "cancelled" };
      statusError = "Could not refresh timing";
      report(error, scope, { operation: "provider.timing.refresh" });
      throw error;
    } finally {
      finishActivity(task, scope);
      if (job && timingJobs.get(scope.side) === job) {
        timingJobs.delete(scope.side);
        try { status(); } catch (error) { report(error, scope, { operation: "provider.status" }); }
      }
    }
  }

  function warnStale(dataset, scope) {
    const freshness = dataset?.freshness, binding = dataset?.providerBinding;
    if (freshness?.status !== "stale") return;
    const warningKey = JSON.stringify([scope.moduleName, scope.rootModuleName, scope.occurrencePath, scope.side, binding, available]);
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
          readTimingViews().some(other => sameView(other.scope, scope));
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
      finishActivity(task);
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
  function replayPending() {
    readyGeneration++;
    for (const { scope, replace } of [...pendingTiming.values()]) {
      if (!viewCurrent(scope)) { pendingTiming.delete(scope.side); continue; }
      // Keep consuming SSE while the provider and Worker run. refreshScope owns failures.
      void refreshScope(scope, { replace }).catch(() => {});
    }
  }
  function onConnected() {
    if (!current() || !advertised.has("providerStateEvents")) return;
    // Reconnect may resume at the last event ID with no new state frame.
    // A new stream must not retain a previous stream's busy indicator.
    const refreshStatus = updatesInterrupted || timingState === "busy" || indexState === "busy" || preparation;
    connected = true;
    updatesInterrupted = false;
    if (timingState === "busy") timingState = undefined;
    if (indexState === "busy") indexState = undefined;
    try {
      replayPending();
      if (refreshStatus) status();
    } catch (error) {
      report(error, undefined, { operation: "provider.events.connected" });
      throw error;
    }
  }
  async function onEvent(value) {
    if (!current()) return;
    try {
      const event = normalizeProviderEvent(value);
      if (event.type === "provider.state") {
        if (event.designId !== designId || !advertised.has("providerStateEvents")) return { status: "unchanged" };
        if (event.operation === "hierarchy.timing" || event.operation === "hierarchy.timing.failed" ||
            event.operation === "hierarchy.index" || event.operation === "hierarchy.index.failed") {
          updatesInterrupted = false;
          const timing = event.operation.startsWith("hierarchy.timing");
          const prior = timing ? timingState : indexState;
          const next = event.operation.endsWith(".failed") ? "failed" : event.state;
          if (timing) timingState = next;
          else indexState = next;
          if (next === "failed" && prior !== next) {
            abortTiming();
            const error = new Error(timing ? "Provider reported a timing analysis failure" : "Provider reported an indexing failure");
            report(error, readView(), { operation: "provider.background", code: event.operation, eventId: event.eventId });
          }
          if (timing && next === "idle") replayPending();
          status();
          return { status: "committed" };
        }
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
  function onDisconnected() {
    if (!advertised.has("providerStateEvents") || updatesInterrupted || !aliveAfterFailure()) return;
    connected = false;
    updatesInterrupted = true;
    try { status(); } catch (cause) { report(cause, undefined, { operation: "provider.status" }); }
  }
  function onFailure(error, details) {
    if (!aliveAfterFailure() || cancelled(error) || reported.has(error)) return;
    onDisconnected();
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
        const next = targets(scope);
        const activeChanged = !sameView(scope, previousActive);
        previousActive = scope;
        const changed = next.filter(item => !sameView(previousViews.get(item.side), item));
        let removed = false;
        for (const side of previousViews.keys()) {
          if (next.some(item => item.side === side)) continue;
          previousViews.delete(side); startupRequests?.delete(side); abortSide(side); removed = true;
        }
        if (!removed && !changed.length) {
          if (activeChanged) status();
          return;
        }
        abortInvalidation();
        for (const item of changed) previousViews.set(item.side, item);
        if (available !== displayed) {
          void invalidateTiming().catch(error => report(error, scope, { operation: "provider.view" }));
        } else {
          for (const item of changed) void refreshScope(item).catch(() => {}); // refreshScope owns reporting
          if (!changed.length) status();
        }
      } catch (error) { report(error, scope, { operation: "provider.view" }); }
    });
  }
  function dispose() {
    if (disposed) return;
    disposed = true; controller.abort(); abortTiming(); abortInvalidation();
    finishActivity(preparation);
    preparation = undefined;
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
        startupRequests = new Map();
        const active = readView();
        previousActive = active;
        for (const item of targets(active)) previousViews.set(item.side, item);
        unsubscribe = port.subscribeView(viewChanged);
        if (typeof unsubscribe !== "function") throw new TypeError("Provider view subscription must return its disposer");
        status();
        if (hasEvents) {
          const connecting = activity?.begin({ operation: "provider.subscribe", title: "Live design",
            channel: "background", showWhenIdle: true, cancellable: false, signal: controller.signal,
            phase: "connecting", detail: "Connecting to live updates", context: context() });
          let result;
          try {
            result = normalizeProviderResult("events.subscribe", await client.request("events.subscribe", {
              designId, sinceRevision: displayed }, { signal: controller.signal, isCurrent: current, context: context() }));
          } finally {
            finishActivity(connecting);
          }
          if (!current()) return { status: "cancelled" };
          if (result.designId !== designId) throw new ProviderDtoError("$.result.designId", "subscription belongs to another design");
          if (result.sourceRevision > available) await advanceRevision(result.sourceRevision);
          if (!current()) return { status: "cancelled" };
          stream = makeEvents({ onEvent, onConnected, onDisconnected, onFailure, isCurrent: current });
          stream.start();
        }
        // Lazy startup can finish its subscription after a foreground timing
        // refresh or a view change. The newer request owns that presentation.
        const remaining = targets(readView()).filter(item => !sameView(item, startupRequests.get(item.side)));
        startupRequests = undefined;
        const results = await Promise.all(remaining.map(item => refreshScope(item)));
        const stopped = results.find(row => normalStop.has(row.status));
        const partial = results.find(row => row.partial);
        return stopped || { status: "started",
          ...(partial ? { partial: true, error: partial.error, reported: partial.reported } : {}) };
      } catch (error) {
        if (!aliveAfterFailure() || cancelled(error)) return { status: "cancelled" };
        report(error, undefined, { operation: "provider.session.start" }); throw error;
      } finally {
        startupRequests = undefined;
      }
    })();
    return startPromise;
  }
  return Object.freeze({ hierarchy, start, refreshTiming, availableRevision: () => available, dispose });
}
