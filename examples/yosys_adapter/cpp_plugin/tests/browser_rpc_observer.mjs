// Optional acceptance instrumentation. Product DTO validation and UI outcomes
// remain authoritative when Playwright cannot retrieve an already-used body.
import { createProcessLog, writeProcessLogSafely } from "../../../../src/app/processLog.js";
import { readErrorField } from "../../../../src/foundation/log_details.js";

function cancellation(error, request, terminalError) {
  if ([error, terminalError].some(value => readErrorField(value, "name") === "AbortError" ||
      ["CANCELLED", "ERR_ABORTED"].includes(readErrorField(value, "code")))) return { cancelled: true, failed: true };
  try {
    const failure = request.failure?.();
    return { cancelled: failure?.errorText === "net::ERR_ABORTED", failed: Boolean(failure), failure };
  } catch (probeError) { return { cancelled: false, failed: true, probeError }; }
}

export function matchesRpcObservationScope(row, scope) {
  const samePath = key => scope[key] === undefined || Array.isArray(scope[key]) && Array.isArray(row[key]) &&
    scope[key].length === row[key].length && scope[key].every((part, index) => part === row[key][index]);
  return row.method === scope.method && row.revision === scope.revision &&
    ["designId", "moduleName", "rootModuleName"].every(key => scope[key] === undefined || row[key] === scope[key]) &&
    samePath("occurrencePath") && samePath("parentOccurrencePath");
}

export function isSuccessfulRpcObservation(row, scope) {
  return row.httpStatus === 200 && ["decoded", "unavailable"].includes(row.bodyStatus) &&
    row.transportStatus === "finished" && !row.cancelled && !row.hasRpcError && matchesRpcObservationScope(row, scope);
}

export function isCompleteRpcConsumption(row, request, scope, code) {
  const envelope = row.envelope;
  return row.kind === "consumer-eof" && row.consumerComplete === true && row.metadataStatus === "decoded" && row.summaryStatus === "decoded" &&
    (typeof row.requestId === "string" && row.requestId.length > 0 || Number.isSafeInteger(row.requestId)) &&
    request.requestId === row.requestId && row.httpStatus === 200 && request.httpStatus === 200 &&
    envelope?.jsonrpc === "2.0" && envelope.id === row.requestId &&
    (code === undefined ? envelope.hasResult === true && envelope.hasError === false :
      envelope.hasError === true && envelope.hasResult === false && envelope.code === code) &&
    matchesRpcObservationScope(row, scope) && matchesRpcObservationScope(request, scope);
}

export function createBrowserRpcObserver({ sanitize = text => text, log = createProcessLog({ capacity: 128 }) } = {}) {
  const rows = [], pending = new Map(), requestFailures = new Map();
  let accepting = true;
  function reportFailure(error, row = {}, code = "provider.observer-body-unavailable", extra = {}) {
    writeProcessLogSafely(entry => log.append(entry), { level: "warning", phase: "runtime",
      message: "Provider acceptance response observation was incomplete", details: {
        operation: "acceptance.provider.observe-rpc", code, requestId: row.requestId,
        providerMethod: row.method, designId: row.designId, documentRevision: row.revision, moduleName: row.moduleName, rootModuleName: row.rootModuleName,
        occurrencePath: row.occurrencePath, parentOccurrencePath: row.parentOccurrencePath, httpStatus: row.httpStatus,
        outcome: "HTTP metadata retained; actual UI and RPC error checks remain required", error, ...extra
      } });
  }
  function observe(response) {
    if (!accepting) return Promise.resolve(null);
    let request, row;
    try {
      if (!new URL(response.url()).pathname.endsWith("/api/provider/rpc")) return Promise.resolve(null);
      request = response.request();
      const sent = request.postDataJSON();
      row = { requestId: sent.id, method: sent.method, designId: sent.params?.designId, revision: sent.params?.revision,
        moduleName: sent.params?.moduleName, rootModuleName: sent.params?.rootModuleName,
        occurrencePath: Array.isArray(sent.params?.occurrencePath) ? sent.params.occurrencePath.slice() : undefined,
        parentOccurrencePath: Array.isArray(sent.params?.parentOccurrencePath) ? sent.params.parentOccurrencePath.slice() : undefined,
        httpStatus: response.status(), bodyStatus: "pending", transportStatus: "pending", cancelled: false, hasRpcError: false };
      // Capture request identity and the actual HTTP status before any async
      // CDP body read, so an observation failure cannot erase the request.
      rows.push(row);
    } catch (error) {
      reportFailure(error, row, "provider.observer-metadata-unavailable");
      return Promise.resolve(null);
    }
    let cancel;
    const stopped = new Promise(resolve => { cancel = reason => resolve({ stopped: true, reason }); });
    const failed = new Promise(resolve => { requestFailures.set(request, resolve); });
    // Both handlers remain attached even if cleanup stops observing first.
    // A late CDP rejection therefore cannot become an unhandled rejection.
    let observedBody;
    const body = Promise.resolve().then(() => response.json()).then(dto => ({ dto }), error => ({ error }))
      .then(outcome => { observedBody = outcome; return outcome; });
    // A body-read error can precede requestfailed. Wait for the real response
    // terminal state before allowing metadata to prove a successful transport.
    const finished = Promise.resolve().then(() => response.finished()).then(error => ({ terminalError: error }), terminalError => ({ terminalError }));
    const complete = Promise.all([body, finished]).then(([content, terminal]) => ({ ...content, ...terminal }));
    const task = Promise.race([complete, failed, stopped]).then(outcome => {
      if (outcome.stopped) {
        row.bodyStatus = "stopped"; row.transportStatus = "stopped"; row.observationStoppedReason = outcome.reason;
        return row;
      }
      const transport = cancellation(outcome.error, request, outcome.terminalError);
      row.cancelled = transport.cancelled;
      row.transportStatus = outcome.terminalError == null && !outcome.failedEvent && !transport.failed ? "finished" : "failed";
      if (transport.probeError && !outcome.failedEvent) reportFailure(transport.probeError, row, "provider.observer-cancellation-unavailable");
      if (outcome.failedEvent) {
        row.bodyStatus = row.cancelled ? "cancelled" : "unavailable";
        const hasBodyError = observedBody && Object.hasOwn(observedBody, "error");
        if (!row.cancelled) reportFailure(hasBodyError ? observedBody.error : transport.probeError || transport.failure, row,
          "provider.observer-transport-unavailable", { transportFailure: transport.failure,
            ...(transport.probeError ? { observerProbeError: transport.probeError } : {}) });
        return row;
      }
      if (Object.hasOwn(outcome, "error")) {
        row.bodyStatus = row.cancelled ? "cancelled" : "unavailable";
        if (!row.cancelled) reportFailure(outcome.error, row);
      } else {
        const dto = outcome.dto;
        if (!dto || typeof dto !== "object" || Array.isArray(dto) || dto.jsonrpc !== "2.0" || dto.id !== row.requestId ||
            Object.hasOwn(dto, "result") === Object.hasOwn(dto, "error")) {
          row.bodyStatus = "invalid";
          if (!row.cancelled) reportFailure(new TypeError("Observed response is not a matching JSON-RPC envelope"), row, "provider.observer-invalid-body");
          if (outcome.terminalError != null && !row.cancelled) reportFailure(outcome.terminalError, row, "provider.observer-transport-unavailable");
          return row;
        }
        row.bodyStatus = "decoded";
        row.hasRpcError = Object.hasOwn(dto, "error");
        if (row.hasRpcError) {
          // Error codes come only from the actual body, never from a CDP
          // exception, its message, or the requested test scenario.
          row.code = dto.error?.data?.code;
          row.rpcCode = dto.error?.code;
          row.cancelled ||= row.code === "CANCELLED" || row.rpcCode === -32008;
        }
      }
      if (outcome.terminalError != null && !row.cancelled && outcome.terminalError !== outcome.error)
        reportFailure(outcome.terminalError, row, "provider.observer-transport-unavailable");
      return row;
    }).catch(error => {
      row.bodyStatus = "unavailable";
      reportFailure(error, row);
      return row;
    });
    pending.set(task, { cancel, row });
    void task.then(() => { pending.delete(task); requestFailures.delete(request); }, () => { pending.delete(task); requestFailures.delete(request); });
    return task;
  }
  return {
    rows, observe, reportFailure,
    observeRequestFailed(request) { requestFailures.get(request)?.({ failedEvent: true }); },
    stop() { accepting = false; },
    stopConsumed(requestIds) {
      const consumed = new Set(requestIds);
      for (const { cancel, row } of pending.values()) if (consumed.has(row.requestId)) cancel("consumer-eof-observed");
    },
    cancelPending() { for (const { cancel } of pending.values()) cancel("observer-cleanup"); },
    async drain() { await Promise.all([...pending.keys()]); },
    hasSuccessful(scope) { return rows.some(row => isSuccessfulRpcObservation(row, scope)); },
    toJsonLines() {
      try { return sanitize(log.toJsonLines()); }
      catch { return ""; } // A failed log sink must not mask UI or body outcomes.
    }
  };
}
