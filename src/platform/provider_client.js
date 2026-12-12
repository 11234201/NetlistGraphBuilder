import { normalizeProviderParams, normalizeProviderResponse, ProviderDtoError, PROVIDER_LIMITS, PROVIDER_SCHEMAS } from "../contracts/data_provider.js";
import { registerDiagnosticErrorSnapshot } from "../foundation/log_details.js";

export const PROVIDER_CLIENT_POLICY = Object.freeze({ timeoutMs: 15000, cancelTimeoutMs: 1000, maximumTimeoutMs: 300000 });
const codes = Object.freeze({ PROVIDER_UNREACHABLE: "provider.unreachable", PROVIDER_TIMEOUT: "provider.timeout",
  PROVIDER_BUSY: "provider.busy", PROVIDER_UNAUTHORIZED: "provider.unauthorized", STALE_REVISION: "provider.stale-revision",
  OBJECT_NOT_FOUND: "provider.object-not-found", BUDGET_EXCEEDED: "provider.budget-exceeded", CANCELLED: "CANCELLED" });
let clientSequence = 0;
const parseFailureStacks = new WeakMap(), reportedFailures = new WeakSet();
const rpcFailureSnapshots = new WeakMap();

function requestNamespace() {
  try {
    const crypto = globalThis.crypto;
    const uuid = crypto?.randomUUID?.();
    if (typeof uuid === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)) return uuid;
  } catch { /* Restricted contexts may deny randomUUID but expose random values. */ }
  try {
    const words = new Uint32Array(4);
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(words);
      return [...words].map(value => value.toString(16).padStart(8, "0")).join("");
    }
  } catch { /* ID isolation is still available in older/offline restricted hosts. */ }
  const number = read => { try { const value = read(); return Number.isFinite(value) ? value.toString(36).slice(0, 24) : "0"; } catch { return "0"; } };
  const random = [];
  for (let index = 0; index < 4; index++) {
    try { const value = Math.random(); random.push(Number.isFinite(value) && value >= 0 && value < 1
      ? Math.floor(value * 0x100000000).toString(16).padStart(8, "0") : "00000000"); }
    catch { random.push("00000000"); }
  }
  return `fallback-${number(() => Date.now())}-${number(() => globalThis.performance?.timeOrigin)}-${number(() => globalThis.performance?.now())}-${random.join("")}`;
}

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
  logProcess = () => {}, isCurrent = () => true, codecs = [],
  setTimeout: schedule = globalThis.setTimeout, clearTimeout: unschedule = globalThis.clearTimeout } = {}) {
  if (typeof fetchRequest !== "function") throw new TypeError("ProviderClient requires fetch");
  if (typeof endpoint !== "string" || !/^\/(?!\/)[^?#]*$/.test(endpoint)) throw new TypeError("ProviderClient requires a same-origin path without query or fragment");
  normalizeTimeout(timeoutMs);
  const protocols = extensionCodecs(codecs);
  // HTTP cancellation is shared by the upstream service, including other tabs.
  // A module-local counter alone would restart at 1 in every browser realm.
  const prefix = `ngb-provider-${requestNamespace()}-${++clientSequence}`, pending = new Map();
  let serial = 0, closed = false, responseBudget = PROVIDER_LIMITS.maxResponseBytes;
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
      params = protocols.has(method) ? protocols.get(method).normalizeParams(method, value) : normalizeProviderParams(method, value);
      if (["design.traceSubgraph", "design.searchObjects"].includes(method)) id = params.requestId;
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
        const value = await readJson(response, controller.signal,
          method === "provider.getCapabilities" ? PROVIDER_LIMITS.maxResponseBytes : responseBudget);
        return protocols.has(method) ? protocols.get(method).normalizeResponse(method, value) : normalizeProviderResponse(method, value);
      })();
      const response = await Promise.race([transport, stopped]);
      if (!current()) { stop(cancelled()); throw cancelled(); }
      if (response.id !== id) throw new ProviderDtoError("$.id", "response identity does not match the request");
      if (response.error) {
        const error = new ProviderRequestError(response.error.data?.code || "PROVIDER_UNREACHABLE", "Provider returned a query error", {
          cause: response.error, retryAfterMs: response.error.data?.retryAfterMs });
        if (context.deferred && error.providerCode === "OBJECT_NOT_FOUND") error.code = "OBJECT_NOT_FOUND";
        rpcFailureSnapshots.set(error, { name: "ProviderRpcError", message: "Provider query was rejected (message omitted)",
          code: response.error.code, ...(response.error.data && { data: { code: response.error.data.code,
            ...(response.error.data.retryAfterMs !== undefined && { retryAfterMs: response.error.data.retryAfterMs }) } }) });
        throw error;
      }
      validateScope(method, params, response.result);
      protocols.get(method)?.validateScope(method, params, response.result);
      if (method === "provider.getCapabilities") responseBudget = response.result.limits.maxResponseBytes;
      return response.result;
    } catch (original) {
      let extensionError = false;
      try { extensionError = protocols.get(method)?.isDtoError?.(original) === true; } catch { /* Preserve the owning exception. */ }
      const error = original instanceof ProviderDtoError || original instanceof ProviderRequestError || extensionError ? original :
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
    const snapshot = logErrorSnapshot(error);
    if (snapshot !== error) {
      registerDiagnosticErrorSnapshot(error, snapshot);
      if (snapshot.cause && error.cause && typeof error.cause === "object") registerDiagnosticErrorSnapshot(error.cause, snapshot.cause);
    }
    try {
      const code = context.providerOperation && error instanceof ProviderDtoError && error.diagnostic.reason.includes("budget")
        ? "provider.budget-exceeded" : error.code;
      logProcess(protocols.get(method)?.recoverable || ["PROVIDER_BUSY", "STALE_REVISION", "BUDGET_EXCEEDED"].includes(error.providerCode) ? "warning" : "error",
        "import", "Provider request failed", { operation: code === "OBJECT_NOT_FOUND" ? "workbench.intent" :
          (code === "provider.budget-exceeded" || error instanceof ProviderDtoError) && context.providerOperation || "provider.request", code,
          ...(error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
          requestId: id, providerMethod: method, ...context, error }, { onlyIfUnreported: true });
    } catch { /* A diagnostic sink cannot mask the original request failure. */ }
  }

  return Object.freeze({ request, close() {
    if (closed) return;
    closed = true;
    for (const stop of pending.values()) stop(cancelled());
  } });
}

function extensionCodecs(codecs) {
  if (!Array.isArray(codecs) || codecs.length > 8) throw new TypeError("Provider codecs require a bounded list");
  const methods = new Map();
  for (const codec of codecs) {
    if (!codec || !Array.isArray(codec.methods) || !codec.methods.length || codec.methods.length > 32 ||
        ["normalizeParams", "normalizeResponse", "validateScope"].some(name => typeof codec[name] !== "function") ||
        codec.isDtoError !== undefined && typeof codec.isDtoError !== "function")
      throw new TypeError("Provider codecs require declared methods and normalizers");
    const recoverable = codec.recoverableMethods || [];
    if (!Array.isArray(recoverable) || recoverable.length > codec.methods.length || recoverable.some(method => !codec.methods.includes(method)))
      throw new TypeError("Recoverable Provider codec methods must be declared");
    for (const method of codec.methods) {
      if (typeof method !== "string" || !method || method.length > 256 || methods.has(method) || Object.hasOwn(PROVIDER_SCHEMAS.params, method))
        throw new TypeError("Provider codec methods must be unique and cannot replace core methods");
      methods.set(method, Object.freeze({ normalizeParams: codec.normalizeParams, normalizeResponse: codec.normalizeResponse,
        validateScope: codec.validateScope, isDtoError: codec.isDtoError, recoverable: recoverable.includes(method) }));
    }
    collectDiagnosticFields(codec.schemas);
  }
  return methods;
}

function normalizeTimeout(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > PROVIDER_CLIENT_POLICY.maximumTimeoutMs)
    throw new TypeError("Provider timeout must be a positive, bounded integer");
  return value;
}

function cancelled(cause) { return new ProviderRequestError("CANCELLED", "Provider request cancelled", { cause }); }

function captureContext(context = {}) {
  const result = {};
  if (context.deferred === true) result.deferred = true;
  if (["provider.hydrate", "provider.search"].includes(context.operation)) result.providerOperation = context.operation;
  for (const key of ["documentId", "documentRevision", "designId", "commandRequestId", "sessionId", "viewScopeId", "side", "moduleName", "pageId", "page"]) {
    const value = context[key];
    if (typeof value === "string" || typeof value === "number" && Number.isFinite(value)) result[key] = value;
  }
  if (typeof context.rootModuleName === "string") result.rootModuleName = context.rootModuleName.slice(0, 1024);
  if (Array.isArray(context.occurrencePath) && context.occurrencePath.length <= 64 &&
      context.occurrencePath.every(part => typeof part === "string" && part.length <= 1024)) result.occurrencePath = Object.freeze([...context.occurrencePath]);
  return Object.freeze(result);
}

async function readJson(response, signal, maximumBytes) {
  const size = response.headers?.get?.("content-length");
  if (size !== null && size !== undefined && Number(size) > maximumBytes) {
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
      if (bytes > maximumBytes) throw new ProviderDtoError("$", "response byte budget exceeded");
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
  if (rpcFailureSnapshots.has(error)) return { name: error.name, message: error.message, code: error.code,
    stack: error.stack, cause: rpcFailureSnapshots.get(error) };
  if (!parseFailureStacks.has(error)) {
    if (!(error instanceof ProviderDtoError)) return error;
    const path = safeDiagnosticPath(error.path);
    if (path === error.path) return error;
    const message = "Provider DTO did not satisfy the public contract";
    return { name: error.name, message, code: error.code, path,
      stack: `${error.name}: ${message}\n${String(error.stack || "").split("\n").slice(1, 17).join("\n")}`,
      diagnostic: { code: error.code, fieldPath: path, reason: "Unknown or unsafe DTO field" } };
  }
  const causeStack = String(parseFailureStacks.get(error) || "").split("\n").slice(1, 17).join("\n");
  return { name: error.name, message: error.message, code: error.code, stack: error.stack, diagnostic: error.diagnostic,
    cause: { name: error.cause.name, message: "Provider JSON response could not be parsed (body omitted)",
      stack: `${error.cause.name}: Provider JSON response could not be parsed\n${causeStack}` } };
}

const diagnosticFields = new Set(["params", "result", "event", "__proto__", "constructor", "prototype"]);
function collectDiagnosticFields(schema, seen = new WeakSet(), depth = 0) {
  if (!schema || typeof schema !== "object" || seen.has(schema) || depth > 64) return;
  seen.add(schema);
  for (const key of Object.keys(schema.properties || {})) diagnosticFields.add(key);
  for (const value of Object.values(schema)) if (value && typeof value === "object") {
    if (Array.isArray(value)) value.forEach(item => collectDiagnosticFields(item, seen, depth + 1));
    else collectDiagnosticFields(value, seen, depth + 1);
  }
}
collectDiagnosticFields(PROVIDER_SCHEMAS);
function safeDiagnosticPath(path) {
  if (typeof path !== "string" || !path.startsWith("$")) return "$.[unknown]";
  return path.replace(/\.([A-Za-z_$][\w$]*)|\[("(?:\\.|[^"\\])*")\]/g, (part, bare, quoted) => {
    const key = bare ?? JSON.parse(quoted);
    return diagnosticFields.has(key) ? part : ".[unknown]";
  });
}

function validateScope(method, params, result) {
  if (params.rootModuleName !== undefined && result.rootModuleName !== params.rootModuleName &&
      !(method === "design.searchObjects" && result.rootModuleName === undefined))
    throw new ProviderDtoError("$.result.rootModuleName", "response belongs to another hierarchy root");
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
  if (method === "design.searchObjects") {
    if (result.items.length > params.limit)
      throw new ProviderDtoError("$.result.items", "response exceeds the requested search page budget");
    if (result.nextCursor !== null && result.nextCursor === params.cursor)
      throw new ProviderDtoError("$.result.nextCursor", "search cursor did not advance");
    if (result.items.some(item => params.kinds && !params.kinds.includes(item.kind) ||
        params.occurrencePath?.some((part, i) => part !== item.occurrencePath[i])))
      throw new ProviderDtoError("$.result.items", "search results belong to a different query scope");
  }
}
