import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { normalizeProviderRequest, normalizeProviderResult, normalizeProviderEvent,
  PROVIDER_ERROR_CODES, PROVIDER_LIMITS, PROVIDER_METHODS, ProviderDtoError } from "../src/contracts/data_provider.js";
import { registerDiagnosticErrorSnapshot, sanitizeLogDetails } from "../src/foundation/log_details.js";

const fail = (code, message, cause) => { throw Object.assign(new Error(message, { cause }), { code }); };
const redact = (value, token) => typeof value === "string" && token ? value.replaceAll(token, "[Redacted]") : value;

// Retain the exception for the owner. A nested native error can quote a
// credential even when it isn't stored under a sensitive key.
export function logHierarchyFailure(log, event, error, details, token) {
  try {
    if (error && typeof error === "object" && token) {
      const snapshot = sanitizeLogDetails(error);
      let changed = false;
      const safe = JSON.stringify(snapshot, (_, value) => {
        const result = redact(value, token);
        if (value !== result) changed = true;
        return result;
      });
      if (changed) registerDiagnosticErrorSnapshot(error, JSON.parse(safe));
    }
    const info = { ...details, code: redact(details.code, token), error };
    if (log?.write && error?.message?.includes(token))
      log.write("error", event, "Hierarchy operation failed", info);
    else log?.error(event, error, info);
  } catch { /* Diagnostic failures must not change the original outcome. */ }
}

async function readRequest(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((bytes += chunk.length) > 1024 * 1024) {
      req.resume();
      fail("BUDGET_EXCEEDED", "Hierarchy request too large");
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch (error) {
    registerDiagnosticErrorSnapshot(error, { name: error.name, message: "Invalid hierarchy JSON",
      stack: error.stack?.split("\n").filter(line => /^\s+at /.test(line)).join("\n") });
    fail("INVALID_JSON", "Malformed hierarchy request", error);
  }
}

function rpcError(error, code) {
  if (Object.hasOwn(PROVIDER_ERROR_CODES, code)) return { code: PROVIDER_ERROR_CODES[code],
    message: "Hierarchy request failed", data: { code, ...(code === "PROVIDER_BUSY" && { retryAfterMs: 250 }) } };
  if (code === "INVALID_JSON") return { code: -32700, message: "Malformed hierarchy request" };
  if (error instanceof ProviderDtoError && !error.path.startsWith("$.result")) {
    if (error.path === "$.method" && error.diagnostic.reason === "unexpected enum value")
      return { code: -32601, message: "Unknown hierarchy method" };
    if (error.path.startsWith("$.params")) return { code: -32602, message: "Invalid hierarchy parameters" };
    return { code: -32600, message: "Invalid hierarchy request" };
  }
  return { code: -32603, message: "Hierarchy request failed" };
}

function reply(res, status, value) {
  if (res.destroyed || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > PROVIDER_LIMITS.maxResponseBytes) fail("BUDGET_EXCEEDED", "Hierarchy response too large");
  res.writeHead(status, { "content-type": "application/json", "content-length": body.length,
    "cache-control": "no-store", connection: "close" });
  res.end(body);
}

// This service has one immutable revision. A connecting client always gets
// the latest state of each operation, even if it missed the transition.
export function hierarchyHttp({ token, designId, dispatch, log }) {
  if (typeof token !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(token)) fail("PROVIDER_UNAUTHORIZED", "Invalid hierarchy credential");
  const expected = Buffer.from("Bearer " + token);
  const clients = new Set(), jobs = new Map(), states = new Map();
  let eventId = 0, closed = false;
  function writeEvent(res, event) {
    if (!res.write("id: " + event.eventId + "\nevent: provider.state\ndata: " + JSON.stringify(event) + "\n\n"))
      res.destroy();
  }
  function publish(operation, state) {
    const event = normalizeProviderEvent({ type: "provider.state", eventId: ++eventId, designId, operation, state });
    states.set(operation.replace(/\.failed$/, ""), event);
    for (const res of clients) writeEvent(res, event);
  }
  function subscribe(res) {
    if (clients.size >= 8) return reply(res, 503, { code: "PROVIDER_BUSY" });
    res.useChunkedEncodingByDefault = false;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "close" });
    res.flushHeaders();
    clients.add(res);
    const timer = setInterval(() => { if (!res.write(": heartbeat\n\n")) res.destroy(); }, 1000);
    res.on("close", () => { clearInterval(timer); clients.delete(res); });
    res.on("error", () => res.destroy());
    for (const event of [...states.values()].sort((a, b) => a.eventId - b.eventId)) writeEvent(res, event);
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    let id = null, method, params, job, key;
    const start = performance.now();
    const details = () => ({ operation: "hierarchy.query", providerMethod: method, requestId: redact(id, token),
      designId, documentRevision: params?.revision, moduleName: redact(params?.moduleName, token),
      occurrencePath: params?.occurrencePath?.map(name => redact(name, token)), includeLeafCells: params?.includeLeafCells,
      elapsedMs: performance.now() - start });
    try {
      const supplied = Buffer.from(req.headers.authorization || "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        return reply(res, 401, { code: "PROVIDER_UNAUTHORIZED" });
      if (closed) return reply(res, 503, { code: "PROVIDER_BUSY" });
      if (req.method === "GET" && req.url === "/events") return subscribe(res);
      if (req.method !== "POST" || req.url !== "/rpc") return reply(res, 404, { code: "OBJECT_NOT_FOUND" });
      const request = await readRequest(req);
      if (PROVIDER_METHODS.includes(request?.method)) method = request.method;
      if ((Number.isSafeInteger(request?.id) && request.id > 0) ||
          (typeof request?.id === "string" && request.id.length > 0 && request.id.length <= 256)) id = request.id;
      ({ method, params } = normalizeProviderRequest(request));
      if (closed || res.destroyed) return;
      key = JSON.stringify(params.requestId ?? id);
      if (method === "design.cancelRequest") {
        const active = jobs.get(key);
        active?.controller.abort();
        return reply(res, 200, { jsonrpc: "2.0", id, result: { cancelled: Boolean(active) } });
      }
      if (jobs.size >= 32 || jobs.has(key)) fail("PROVIDER_BUSY", "Concurrent hierarchy request limit");
      job = { controller: new AbortController(), done: Promise.withResolvers() };
      jobs.set(key, job);
      res.once("close", () => { if (!res.writableFinished) job.controller.abort(); });
      const result = await dispatch(method, params, job.controller.signal);
      if (job.controller.signal.aborted) fail("CANCELLED", "Hierarchy request cancelled");
      reply(res, 200, { jsonrpc: "2.0", id, result: normalizeProviderResult(method, result) });
      try { log?.write("info", "hierarchy.query", "Hierarchy read", details(), false); } catch { /* Optional sink. */ }
    } catch (error) {
      const code = job?.controller.signal.aborted ? "CANCELLED" : error?.code;
      if (!req.aborted && code !== "CANCELLED") {
        const info = { ...details(), code: code || "hierarchy.query-failed", error };
        try {
          if (code === "PROVIDER_BUSY") log?.write("warning", "hierarchy.busy", "Hierarchy is still loading", info);
          else logHierarchyFailure(log, "hierarchy.query-failed", error, info, token);
        } catch { /* Keep the original RPC response. */ }
      }
      reply(res, 200, { jsonrpc: "2.0", id, error: rpcError(error, code) });
    } finally {
      if (job) {
        jobs.delete(key);
        job.done.resolve();
      }
    }
  });
  server.maxConnections = 64;
  return { publish, async listen() {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address();
  }, async close() {
    closed = true;
    for (const job of jobs.values()) job.controller.abort();
    for (const res of clients) res.end();
    if (server.listening) {
      const done = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await done;
    }
    await Promise.all(Array.from(jobs.values(), job => job.done.promise));
  } };
}
