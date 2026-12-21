import { randomUUID, timingSafeEqual } from "node:crypto";
import { failure } from "./workbench_files.mjs";
import { requestUrl } from "./workbench_http.mjs";

const endpoint = "/api/workbench/events";
const maxBytes = 16 * 1024;
const topics = new Set(["selection", "revision"]);
const controlTopics = new Set(["page", "job"]);
const loopback = address => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);

function checkSourceScope(event) {
  if (!Object.hasOwn(event, "sourceScope")) return;
  const scope = event.sourceScope, keys = ["documentId", "designId", "sourceRevision", "moduleName", "rootModuleName", "occurrencePath"];
  if (!scope || Array.isArray(scope) || Object.keys(scope).some(key => ![...keys, "reference"].includes(key)) || keys.some(key => !Object.hasOwn(scope, key)) ||
      ["documentId", "designId", "moduleName", "rootModuleName"].some(key => typeof scope[key] !== "string" || !scope[key]) ||
      !Number.isSafeInteger(scope.sourceRevision) || scope.sourceRevision < 1 || scope.sourceRevision !== event.documentRevision ||
      JSON.stringify(scope.occurrencePath) !== JSON.stringify(event.occurrencePath) || event.objectRef &&
      (event.objectRef.documentId !== scope.documentId || event.objectRef.unitId !== scope.moduleName ||
        JSON.stringify(event.objectRef.occurrencePath || []) !== JSON.stringify(scope.occurrencePath)))
    throw failure("INVALID_ARGUMENT", "Invalid workbench event source scope");
  if (Object.hasOwn(scope, "reference") && scope.reference !== null) {
    const ref = scope.reference, required = ["canonicalId", "displayName", "escaped", "kind", "moduleName", "occurrencePath", "signalSpan"];
    const uiKind = event.objectRef?.terminalId && event.objectRef.kind === "cell" ? "pin" :
      ["input", "output"].includes(event.objectRef?.kind) ? "port" : event.objectRef?.kind;
    if (!ref || Array.isArray(ref) || required.some(key => !Object.hasOwn(ref, key)) || Object.keys(ref).some(key => ![...required, "terminalId"].includes(key)) ||
        ["canonicalId", "displayName"].some(key => typeof ref[key] !== "string" || !ref[key]) || typeof ref.escaped !== "boolean" ||
        !["cell", "port", "net", "pin"].includes(ref.kind) || ref.kind !== uiKind || ref.moduleName !== scope.moduleName ||
        JSON.stringify(ref.occurrencePath) !== JSON.stringify(scope.occurrencePath) ||
        (ref.kind === "pin" ? typeof ref.terminalId !== "string" || !ref.terminalId : Object.hasOwn(ref, "terminalId")))
      throw failure("INVALID_ARGUMENT", "Invalid workbench event source reference");
    const span = ref.signalSpan;
    if (span !== null && (!span || !["net", "port"].includes(ref.kind) || Object.keys(span).length !== 3 || span.signalId !== ref.canonicalId ||
        !Number.isSafeInteger(span.left) || !Number.isSafeInteger(span.right) || Math.abs(span.left - span.right) >= 65536))
      throw failure("INVALID_ARGUMENT", "Invalid workbench event source interval");
  }
}

// Copy only bounded JSON data. Event streams never retain graph/session snapshots.
export function normalizeWorkbenchEvent(value) {
  let count = 0;
  function copy(item, depth = 0) {
    if (++count > 2048 || depth > 10) throw failure("INVALID_ARGUMENT", "Event data exceeds its structural budget");
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item === "string" && Buffer.byteLength(item) <= 4096) return item;
    if (Array.isArray(item)) return item.map(child => copy(child, depth + 1));
    if (item && typeof item === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      const result = {};
      for (const [key, child] of Object.entries(item)) {
        if (["__proto__", "prototype", "constructor"].includes(key) || Buffer.byteLength(key) > 128)
          throw failure("INVALID_ARGUMENT", "Invalid event data key");
        result[key] = copy(child, depth + 1);
      }
      return result;
    }
    throw failure("INVALID_ARGUMENT", "Expected bounded JSON event data");
  }
  const event = copy(value);
  if (!event || Array.isArray(event) || !topics.has(event.topic) ||
      ![null, undefined, "A", "B"].includes(event.side) ||
      !Number.isSafeInteger(event.documentRevision) || event.documentRevision < 0 ||
      event.objectRef !== null && (!event.objectRef || typeof event.objectRef !== "object" || Array.isArray(event.objectRef)) ||
      !Array.isArray(event.occurrencePath) || event.occurrencePath.length > 64 ||
      event.occurrencePath.some(part => typeof part !== "string" || Buffer.byteLength(part) > 1024) ||
      Object.keys(event).some(key => !["topic", "side", "documentRevision", "objectRef", "occurrencePath", "sourceScope"].includes(key)))
    throw failure("INVALID_ARGUMENT", "Invalid workbench event envelope");
  checkSourceScope(event);
  if (Buffer.byteLength(JSON.stringify(event)) > maxBytes) throw failure("REQUEST_LIMIT", "Event data is too large");
  return { topic:event.topic, side:event.side || null, documentRevision:event.documentRevision,
    objectRef:event.objectRef, occurrencePath:event.occurrencePath,
    ...(event.sourceScope && { sourceScope: event.sourceScope }) };
}

export function createWorkbenchEvents({ token, log, onChange = () => {}, sessionId = randomUUID(), heartbeatMs = 1000 }) {
  const clients = new Set(), ring = [];
  let serial = 0, closed = false, lastDisconnected = -Infinity;
  const needsPublisher = client => client.topics.has("selection") || client.topics.has("revision");
  const subscribed = () => [...clients].some(needsPublisher);
  let retainControl = false;
  const frame = event => `id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  function report(error) {
    if (Date.now() - lastDisconnected < 10000) return;
    lastDisconnected = Date.now();
    try { log?.write("warning", "events.disconnected", "Event subscriber disconnected", {
      error, operation:"workbench.events", code:"events.disconnected", sessionId
    }); } catch { /* Logging cannot affect event delivery or cleanup. */ }
  }
  function disconnect(client, error) {
    if (!clients.delete(client)) return;
    clearInterval(client.timer);
    if (error) report(error);
    if (needsPublisher(client)) onChange();
  }
  function write(client, text) {
    try {
      if (!client.res.write(text)) {
        const error = failure("EVENT_BACKPRESSURE", "Event subscriber is too slow");
        disconnect(client, error);
        client.res.destroy();
      }
    } catch (error) { disconnect(client, error); client.res.destroy(); }
  }
  function publish(value, pageId) {
    const data = normalizeWorkbenchEvent(value);
    if (!subscribed()) return { eventsSubscribed:false };
    if (closed || serial >= Number.MAX_SAFE_INTEGER) throw failure("SERVER_STOPPING", "Event stream is unavailable");
    return enqueue(data, data.topic + ".changed", pageId);
  }
  // Only the broker can emit control events. Do not copy command payloads,
  // result documents or exception messages into the replay buffer.
  function control(topic, action, pageId, fields) {
    if (!retainControl || closed || serial >= Number.MAX_SAFE_INTEGER) return;
    const data = {topic};
    for (const [key, value] of Object.entries(fields)) {
      if (key === "error")
        data.error = {code:typeof value?.code === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value.code)
          ? value.code : "COMMAND_FAILED"};
      else if (value === null || Number.isSafeInteger(value) ||
          typeof value === "string" && Buffer.byteLength(value) <= 1024) data[key] = value;
    }
    enqueue(data, topic + "." + action, pageId);
  }
  function enqueue(data, type, pageId) {
    const event = { ...data, eventId:++serial, type, sessionId, pageId };
    ring.push(event);
    if (ring.length > 128) ring.shift();
    const text = frame(event);
    for (const client of clients) if (client.topics.has(event.topic)) write(client, text);
    return { eventId:event.eventId, eventsSubscribed:subscribed() };
  }
  function route(req, res) {
    let parsed;
    try { parsed = requestUrl(req); } catch { return false; }
    if (parsed.pathname !== endpoint) return false;
    try {
      const host = new URL("http://" + req.headers.host);
      if (!loopback(req.socket.remoteAddress) || !["127.0.0.1", "[::1]"].includes(host.hostname) ||
          req.headers.origin && new URL(req.headers.origin).origin !== host.origin)
        throw Object.assign(failure("ACCESS_DENIED", "Event stream requires a loopback same-origin request"), {status:403});
      const authorization = req.headers.authorization || "";
      const expected = "Bearer " + token;
      if (Buffer.byteLength(authorization) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(authorization), Buffer.from(expected)))
        throw Object.assign(failure("UNAUTHORIZED", "Event stream requires a session token"), {status:401});
      if (req.method !== "GET") throw Object.assign(failure("INVALID_ARGUMENT", "Event stream requires GET"), {status:405});
      if (closed) throw Object.assign(failure("SERVER_STOPPING", "Event stream is closed"), {status:503});
      const requested = (parsed.searchParams.get("topics") ?? "selection").split(",");
      if (requested.some(topic => !topics.has(topic) && !controlTopics.has(topic)) || [...parsed.searchParams.keys()].some(key => key !== "topics") ||
          parsed.searchParams.getAll("topics").length > 1)
        throw failure("INVALID_ARGUMENT", "Invalid event topics");
      const rawLastId = req.headers["last-event-id"];
      const lastId = rawLastId === undefined ? 0 : Number(rawLastId);
      if (rawLastId !== undefined && !/^\d{1,16}$/.test(rawLastId) || !Number.isSafeInteger(lastId) || lastId < 0 || lastId > serial)
        throw failure("INVALID_ARGUMENT", "Invalid Last-Event-ID");
      if (clients.size >= 8) throw Object.assign(failure("EVENT_LIMIT", "Too many event subscribers"), {status:429});
      // Tcl 8.5 consumes ordinary SSE lines; close-delimited HTTP avoids a chunk decoder.
      res.useChunkedEncodingByDefault = false;
      res.writeHead(200, {"content-type":"text/event-stream; charset=utf-8", "cache-control":"no-cache, no-transform",
        "connection":"close", "x-content-type-options":"nosniff"});
      res.flushHeaders();
      const client = {res, topics:new Set(requested)};
      if (requested.some(topic => controlTopics.has(topic))) retainControl = true;
      clients.add(client);
      res.on("close", () => disconnect(client));
      res.on("error", error => disconnect(client, error));
      client.timer = setInterval(() => write(client, ": heartbeat\n\n"), heartbeatMs);
      client.timer.unref();
      if (needsPublisher(client)) onChange();
      write(client, ": connected\n\n");
      if (rawLastId !== undefined)
        for (const event of ring) if (clients.has(client) && event.eventId > lastId && client.topics.has(event.topic)) write(client, frame(event));
    } catch (error) {
      const status = error.status || 400;
      try { log?.error("workbench.events_failed", error, {operation:"workbench.events", code:error.code, sessionId}); }
      catch { /* A diagnostic sink cannot mask a rejected request. */ }
      res.writeHead(status, {"content-type":"application/json", "cache-control":"no-store", "connection":"close"});
      res.end(JSON.stringify({error:{code:error.code || "INVALID_ARGUMENT", message:error.message}}));
    }
    return true;
  }
  function close() {
    closed = true;
    for (const client of clients) { disconnect(client); client.res.end(); }
    ring.length = 0;
  }
  return { subscribed, publish, control, route, close, sessionId };
}
