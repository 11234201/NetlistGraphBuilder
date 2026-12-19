import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { normalizeProviderRequest, normalizeProviderResult, normalizeProviderEvent,
  PROVIDER_ERROR_CODES, PROVIDER_LIMITS } from "../src/contracts/data_provider.js";

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

async function readRequest(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 1024 * 1024) fail("BUDGET_EXCEEDED", "Hierarchy request too large");
    chunks.push(chunk);
  }
  let json;
  try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { fail("INVALID_JSON", "Malformed hierarchy request"); }
  return normalizeProviderRequest(json);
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
  if (!/^[\x21-\x7e]{16,4096}$/.test(token || "")) fail("PROVIDER_UNAUTHORIZED", "Invalid hierarchy credential");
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
    const details = () => ({ operation: "hierarchy.query", providerMethod: method, requestId: id,
      designId, documentRevision: params?.revision, moduleName: params?.moduleName,
      occurrencePath: params?.occurrencePath, includeLeafCells: params?.includeLeafCells,
      elapsedMs: performance.now() - start });
    try {
      const supplied = Buffer.from(req.headers.authorization || "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        return reply(res, 401, { code: "PROVIDER_UNAUTHORIZED" });
      if (closed) return reply(res, 503, { code: "PROVIDER_BUSY" });
      if (req.method === "GET" && req.url === "/events") return subscribe(res);
      if (req.method !== "POST" || req.url !== "/rpc") return reply(res, 404, { code: "OBJECT_NOT_FOUND" });
      ({ id, method, params } = await readRequest(req));
      key = JSON.stringify(params.requestId ?? id);
      if (method === "design.cancelRequest") {
        const active = jobs.get(key);
        active?.abort();
        return reply(res, 200, { jsonrpc: "2.0", id, result: { cancelled: Boolean(active) } });
      }
      if (jobs.size >= 32 || jobs.has(key)) fail("PROVIDER_BUSY", "Concurrent hierarchy request limit");
      job = new AbortController();
      jobs.set(key, job);
      res.once("close", () => { if (!res.writableFinished) job.abort(); });
      const result = await dispatch(method, params, job.signal);
      if (job.signal.aborted) fail("CANCELLED", "Hierarchy request cancelled");
      reply(res, 200, { jsonrpc: "2.0", id, result: normalizeProviderResult(method, result) });
      try { log?.write("info", "hierarchy.query", "Hierarchy read", details(), false); } catch { /* Optional sink. */ }
    } catch (error) {
      const code = job?.signal.aborted ? "CANCELLED" : error.code;
      if (!req.aborted && code !== "CANCELLED") {
        const info = { ...details(), code: code || "hierarchy.query-failed", error };
        try {
          if (code === "PROVIDER_BUSY") log?.write("warning", "hierarchy.busy", "Hierarchy is still loading", info);
          else log?.error("hierarchy.query-failed", error, info);
        } catch { /* Keep the original RPC response. */ }
      }
      reply(res, 200, { jsonrpc: "2.0", id, error: Object.hasOwn(PROVIDER_ERROR_CODES, code)
        ? { code: PROVIDER_ERROR_CODES[code], message: "Hierarchy request failed",
          data: { code, ...(code === "PROVIDER_BUSY" && { retryAfterMs: 250 }) } }
        : { code: code === "INVALID_JSON" ? -32700 : -32602, message: "Invalid hierarchy request" } });
    } finally { if (job) jobs.delete(key); }
  });
  server.maxConnections = 64;
  return { publish, async listen() {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address();
  }, async close() {
    closed = true;
    for (const job of jobs.values()) job.abort();
    for (const res of clients) res.end();
    if (server.listening) {
      const done = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await done;
    }
  } };
}
