import { normalizeProviderParams, normalizeProviderResponse, ProviderDtoError, PROVIDER_LIMITS } from "../contracts/data_provider.js";

export const PROVIDER_CLIENT_POLICY = Object.freeze({ timeoutMs: 15000, cancelTimeoutMs: 1000, maximumTimeoutMs: 300000 });
const codes = Object.freeze({ PROVIDER_UNREACHABLE: "provider.unreachable", PROVIDER_TIMEOUT: "provider.timeout",
  PROVIDER_BUSY: "provider.busy", PROVIDER_UNAUTHORIZED: "provider.unauthorized", STALE_REVISION: "provider.stale-revision",
  OBJECT_NOT_FOUND: "provider.object-not-found", BUDGET_EXCEEDED: "provider.budget-exceeded", CANCELLED: "CANCELLED" });
let clientSequence = 0;
const parseFailureStacks = new WeakMap(), reportedFailures = new WeakSet();

export function wasProviderRequestReported(error) { return reportedFailures.has(error); }

export class ProviderRequestError extends Error {
  constructor(providerCode, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = providerCode === "CANCELLED" ? "AbortError" : "ProviderRequestError";
    this.code = codes[providerCode] || "provider.request-failed";
    this.providerCode = providerCode;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

// Only this operation boundary reports failures. Consumers keep the current
// document/canvas until a successful request is installed by their own transaction.
export function createProviderClient({ fetch: fetchRequest = globalThis.fetch?.bind(globalThis),
  endpoint = "/api/provider/rpc", headers = {}, timeoutMs = PROVIDER_CLIENT_POLICY.timeoutMs,
  logProcess = () => {}, isCurrent = () => true,
  setTimeout: schedule = globalThis.setTimeout, clearTimeout: unschedule = globalThis.clearTimeout } = {}) {
  if (typeof fetchRequest !== "function") throw new TypeError("ProviderClient requires fetch");
  if (typeof endpoint !== "string" || !/^\/(?!\/)[^?#]*$/.test(endpoint)) throw new TypeError("ProviderClient requires a same-origin path without query or fragment");
  normalizeTimeout(timeoutMs);
  const prefix = `ngb-provider-${++clientSequence}`, pending = new Map();
  let serial = 0, closed = false;
  const nextId = () => {
    let id;
    do { id = `${prefix}-${++serial}`; } while (pending.has(id));
    return id;
  };

  function requestHeaders(method, id, context) {
    const supplied = typeof headers === "function" ? headers({ method, requestId: id, context }) : headers;
    const result = new Headers(supplied);
    result.set("content-type", "application/json");
    return result;
  }

  async function sendCancel(id, context) {
    const controller = new AbortController();
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => fetchRequest(endpoint, { method: "POST", credentials: "same-origin",
          headers: requestHeaders("design.cancelRequest", id, context), signal: controller.signal,
          body: JSON.stringify({ jsonrpc: "2.0", id: nextId(), method: "design.cancelRequest", params: { requestId: id } })
        })).then(response => response.body?.cancel?.()).catch(() => {}),
        new Promise(resolve => { timer = schedule(resolve, PROVIDER_CLIENT_POLICY.cancelTimeoutMs); })
      ]);
    } catch { /* Cancellation delivery is best effort; never replace the owning result. */ }
    finally { unschedule(timer); controller.abort(); }
  }

  async function request(method, value, options = {}) {
    const context = captureContext(options.context), timeout = normalizeTimeout(options.timeoutMs ?? timeoutMs);
    const current = () => !closed && !options.signal?.aborted && isCurrent(context) && (options.isCurrent?.(context) ?? true);
    if (!current()) throw cancelled(options.signal?.reason);
    let params, id = nextId();
    try {
      params = normalizeProviderParams(method, value);
      if (method === "design.traceSubgraph") id = params.requestId;
      if (pending.has(id)) throw new ProviderDtoError("$.params.requestId", "request identity is already in flight");
    } catch (error) { report(error, method, id, context, current); throw error; }
    const controller = new AbortController();
    let timer, stop, started = false, settled = false, cancelSent = false;
    const stopped = new Promise((_, reject) => { stop = error => {
      if (settled) return;
      reject(error);
      controller.abort(error);
      if (started && method !== "design.cancelRequest" && !cancelSent) {
        cancelSent = true;
        void sendCancel(id, context);
      }
    }; });
    const onAbort = () => stop(cancelled(options.signal?.reason));
    pending.set(id, stop);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = schedule(() => stop(new ProviderRequestError("PROVIDER_TIMEOUT", "Provider request timed out", {
      cause: Object.assign(new Error("Provider deadline elapsed"), { name: "TimeoutError" })
    })), timeout);
    try {
      const transport = (async () => {
        started = true;
        const response = await fetchRequest(endpoint, { method: "POST", credentials: "same-origin",
          headers: requestHeaders(method, id, context), signal: controller.signal,
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
        if (!response.ok) {
          void response.body?.cancel?.().catch?.(() => {});
          const providerCode = response.status === 504 ? "PROVIDER_TIMEOUT" : response.status === 503 ? "PROVIDER_BUSY" :
            response.status === 401 || response.status === 403 ? "PROVIDER_UNAUTHORIZED" : "PROVIDER_UNREACHABLE";
          throw new ProviderRequestError(providerCode,
            "Provider HTTP request failed", { cause: Object.assign(new Error("Provider HTTP status was unsuccessful"), { status: response.status }) });
        }
        return normalizeProviderResponse(method, await readJson(response, controller.signal));
      })();
      const response = await Promise.race([transport, stopped]);
      if (!current()) { stop(cancelled()); throw cancelled(); }
      if (response.id !== id) throw new ProviderDtoError("$.id", "response identity does not match the request");
      if (response.error) throw new ProviderRequestError(response.error.data?.code || "PROVIDER_UNREACHABLE", "Provider returned a query error", {
        cause: response.error, retryAfterMs: response.error.data?.retryAfterMs
      });
      validateScope(method, params, response.result);
      return response.result;
    } catch (original) {
      const error = original instanceof ProviderDtoError || original instanceof ProviderRequestError ? original :
        new ProviderRequestError("PROVIDER_UNREACHABLE", "Provider request could not be completed", { cause: original });
      if (error.code === "CANCELLED" || !current()) throw cancelled(error);
      report(error, method, id, context, current);
      throw error;
    } finally {
      settled = true;
      unschedule(timer);
      pending.delete(id);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  function report(error, method, id, context, current) {
    if (error.code === "CANCELLED" || !current()) return;
    reportedFailures.add(error);
    try {
      logProcess(["PROVIDER_BUSY", "STALE_REVISION", "BUDGET_EXCEEDED"].includes(error.providerCode) ? "warning" : "error",
        "import", "Provider request failed", { operation: "provider.request", code: error.code,
          error: logErrorSnapshot(error), requestId: id, providerMethod: method, ...context }, { onlyIfUnreported: true });
    } catch { /* A diagnostic sink cannot mask the original request failure. */ }
  }

  return Object.freeze({ request, close() {
    if (closed) return;
    closed = true;
    for (const stop of pending.values()) stop(cancelled());
  } });
}

function normalizeTimeout(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > PROVIDER_CLIENT_POLICY.maximumTimeoutMs)
    throw new TypeError("Provider timeout must be a positive, bounded integer");
  return value;
}

function cancelled(cause) { return new ProviderRequestError("CANCELLED", "Provider request cancelled", { cause }); }

function captureContext(context = {}) {
  const result = {};
  for (const key of ["documentId", "documentRevision", "sessionId", "viewScopeId", "side", "moduleName", "pageId", "page"]) {
    const value = context[key];
    if (typeof value === "string" || typeof value === "number" && Number.isFinite(value)) result[key] = value;
  }
  return Object.freeze(result);
}

async function readJson(response, signal) {
  const size = response.headers?.get?.("content-length");
  if (size !== null && size !== undefined && Number(size) > PROVIDER_LIMITS.maxResponseBytes) {
    void response.body?.cancel?.().catch?.(() => {});
    throw new ProviderDtoError("$", "response byte budget exceeded");
  }
  const reader = response.body?.getReader?.();
  if (!reader) throw new ProviderDtoError("$", "expected a streamed UTF-8 JSON response");
  const chunks = [], decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, finished = false;
  const decode = (value, options) => {
    try { return decoder.decode(value, options); }
    catch (cause) {
      const error = new ProviderDtoError("$", "response is not valid UTF-8 JSON");
      error.cause = cause;
      throw error;
    }
  };
  try {
    while (true) {
      if (signal.aborted) throw cancelled(signal.reason);
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > PROVIDER_LIMITS.maxResponseBytes) throw new ProviderDtoError("$", "response byte budget exceeded");
      chunks.push(decode(value, { stream: true }));
    }
    chunks.push(decode());
    finished = true;
    try { return JSON.parse(chunks.join("")); }
    catch (cause) {
      const error = new ProviderDtoError("$", "response is not valid JSON");
      error.cause = cause;
      // Native JSON.parse messages/stacks may quote the response body. Retain the
      // original exception for callers while recording a safe failure callsite.
      parseFailureStacks.set(error, new Error("Provider JSON parsing failed").stack);
      throw error;
    }
  } finally {
    if (!finished || signal.aborted) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function logErrorSnapshot(error) {
  if (!parseFailureStacks.has(error)) return error;
  const causeStack = String(parseFailureStacks.get(error) || "").split("\n").slice(1, 17).join("\n");
  return { name: error.name, message: error.message, code: error.code, stack: error.stack, diagnostic: error.diagnostic,
    cause: { name: error.cause.name, message: "Provider JSON response could not be parsed (body omitted)",
      stack: `${error.cause.name}: Provider JSON response could not be parsed\n${causeStack}` } };
}

function validateScope(method, params, result) {
  if (params.designId !== undefined && result.designId !== undefined && result.designId !== params.designId)
    throw new ProviderDtoError("$.result.designId", "response belongs to another design");
  if (params.revision !== undefined && result.sourceRevision !== params.revision)
    throw new ProviderDtoError("$.result.sourceRevision", "response belongs to another revision");
  const graph = method === "design.traceSubgraph" ? result.module : result;
  if (["design.getModuleGraph", "design.traceSubgraph"].includes(method) && graph.canonicalId !== params.moduleName)
    throw new ProviderDtoError(method === "design.traceSubgraph" ? "$.result.module.canonicalId" : "$.result.canonicalId", "response belongs to another module");
  if (["design.getModuleGraph", "design.traceSubgraph", "timing.getOverlay"].includes(method) &&
      JSON.stringify(graph.occurrencePath) !== JSON.stringify(params.occurrencePath))
    throw new ProviderDtoError(method === "design.traceSubgraph" ? "$.result.module.occurrencePath" : "$.result.occurrencePath", "response belongs to another occurrence");
  if (method === "timing.getOverlay" && ["moduleName", "corner", "mode"].some(key => result[key] !== params[key]))
    throw new ProviderDtoError("$.result", "timing response belongs to another analysis scope");
  if (method === "design.traceSubgraph" && result.module.cells.length + result.module.ports.length > params.maxNodes)
    throw new ProviderDtoError("$.result.module", "response exceeds the requested trace node budget");
  if (method === "design.getHierarchy" && result.nodes.length > params.limit)
    throw new ProviderDtoError("$.result.nodes", "response exceeds the requested hierarchy page budget");
}
