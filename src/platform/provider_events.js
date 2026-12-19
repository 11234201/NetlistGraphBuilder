import { normalizeProviderEvent, PROVIDER_LIMITS } from "../contracts/data_provider.js";
import { readErrorField } from "../foundation/log_details.js";

export const PROVIDER_EVENT_POLICY = Object.freeze({ reconnectDelayMs: 1000, maximumReconnectDelayMs: 30000,
  failureWindowMs: 10000, maximumFrameBytes: 256 * 1024, maximumConnectionBytes: PROVIDER_LIMITS.maxResponseBytes,
  maximumDataLines: 4096, maximumDesigns: 64 });
const controlledReasons = new WeakMap();
const failure = (message, cause) => {
  const error = Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    name: "ProviderEventStreamError", code: "provider.events-invalid-stream" });
  controlledReasons.set(error, message);
  return error;
};
class HandlerFailure extends Error { constructor(cause) { super("Provider event handler failed", { cause }); } }

// Fetch permits Bearer headers without putting credentials in an EventSource
// URL. onFailure receives the original exception plus a safe log-ready details
// snapshot; owners must log details.error, not resnapshot the first argument.
export function createProviderEventStream({ fetch: fetchRequest = globalThis.fetch?.bind(globalThis), headers = {},
  endpoint = "/api/provider/events", onEvent, onConnected, onDisconnected, onFailure = () => {},
  isCurrent = () => true, clock = {}, limits = {} } = {}) {
  if (typeof fetchRequest !== "function" || typeof onEvent !== "function") throw new TypeError("Provider events require fetch and an event handler");
  if (typeof endpoint !== "string" || !/^\/(?!\/)[^?#]*$/.test(endpoint)) throw new TypeError("Provider events require a same-origin path without query or fragment");
  const policy = { ...PROVIDER_EVENT_POLICY };
  for (const [key, value] of Object.entries(limits)) {
    if (!["maximumFrameBytes", "maximumConnectionBytes", "maximumDataLines", "maximumDesigns"].includes(key) ||
        !Number.isSafeInteger(value) || value < 1 || value > policy[key]) throw new TypeError("Invalid Provider event stream budget");
    policy[key] = value;
  }
  const schedule = clock.setTimeout?.bind(clock) || globalThis.setTimeout;
  const unschedule = clock.clearTimeout?.bind(clock) || globalThis.clearTimeout;
  const now = clock.now?.bind(clock) || Date.now;
  const designs = new Map(), failureTimes = new Map(), cancelledReaders = new WeakSet();
  let started = false, closed = false, controller, reader, retryTimer, releaseWait, cursor = null, attempt = 0, suppressed = 0;

  function closeReader(value) {
    if (!value || cancelledReaders.has(value)) return;
    cancelledReaders.add(value);
    try { Promise.resolve(value.cancel()).catch(() => {}).finally(() => { try { value.releaseLock(); } catch {} }); }
    catch { /* The owning request result takes priority over cleanup failure. */ }
  }
  function close() {
    if (closed) return;
    closed = true;
    controller?.abort(); closeReader(reader);
    if (retryTimer !== undefined) unschedule(retryTimer);
    retryTimer = undefined;
    releaseWait?.(); releaseWait = null;
    designs.clear();
  }
  function active() {
    if (closed) return false;
    try {
      const current = isCurrent();
      if (current && typeof current.then === "function") {
        Promise.resolve(current).catch(() => {});
        throw new TypeError("Provider event currentness must be a synchronous boolean");
      }
      if (current === true) return true;
      if (current !== false) throw new TypeError("Provider event currentness must be a synchronous boolean");
    }
    catch (error) { notify(error, "callback", true); }
    close(); return false;
  }
  function notify(error, category, force = false) {
    if (closed) return;
    const code = category === "callback" ? "provider.events-callback-failed" : "provider.events-disconnected";
    const timestamp = now(), previous = failureTimes.get(code);
    if (!force && previous !== undefined && timestamp - previous < policy.failureWindowMs) { suppressed++; return; }
    failureTimes.set(code, timestamp);
    const message = category === "callback" ? "Provider event callback failed; subscription stopped" : "Provider event stream disconnected; reconnecting";
    const reason = controlledReasons.get(error) || (category === "protocol" ? "Provider event envelope failed validation" :
      category === "callback" ? "Provider event consumer failed" : "Provider event transport failed");
    const details = Object.freeze({ operation: "provider.events", code, category, reason, attempt, lastEventId: cursor,
      suppressed, error: safeFailure(error, message, code) });
    suppressed = 0;
    try { Promise.resolve(onFailure(error, details)).catch(() => {}); } catch { /* Diagnostics cannot create another failure loop. */ }
  }
  async function waitToReconnect() {
    const delay = Math.min(policy.maximumReconnectDelayMs, policy.reconnectDelayMs * 2 ** Math.min(attempt++, 5));
    await new Promise(resolve => { releaseWait = resolve; retryTimer = schedule(resolve, delay); });
    retryTimer = undefined; releaseWait = null;
  }
  async function run() {
    while (active()) {
      const currentController = new AbortController(); controller = currentController;
      try {
        let requestHeaders;
        try {
          const supplied = typeof headers === "function" ? headers({ lastEventId: cursor, attempt }) : headers;
          requestHeaders = new Headers(supplied);
          requestHeaders.set("accept", "text/event-stream"); requestHeaders.delete("last-event-id");
          if (cursor !== null) requestHeaders.set("last-event-id", String(cursor));
        } catch (error) { throw new HandlerFailure(error); }
        const response = await fetchRequest(endpoint, { method: "GET", credentials: "same-origin", cache: "no-store",
          headers: requestHeaders, signal: currentController.signal });
        if (!active()) { try { void response.body?.cancel?.().catch?.(() => {}); } catch {} break; }
        if (!response.ok || response.headers?.get?.("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream") {
          try { void response.body?.cancel?.().catch?.(() => {}); } catch {}
          throw failure("Provider event endpoint did not return an SSE response");
        }
        await consume(response);
      } catch (error) {
        if (!active()) break;
        if (error instanceof HandlerFailure) { notify(error.cause, "callback", true); close(); break; }
        notify(error, error?.code === "provider.events-invalid-stream" || error?.code === "provider.invalid-dto" ? "protocol" : "transport");
      } finally {
        currentController.abort();
        if (controller === currentController) controller = null;
      }
      // Reader EOF and rate-limited failures still change the live UI state.
      if (onDisconnected && active()) await onDisconnected();
      if (active()) await waitToReconnect();
    }
  }

  async function consume(response) {
    const currentReader = response.body?.getReader?.();
    if (!currentReader) throw failure("Provider event response has no readable body");
    reader = currentReader;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, frameBytes = 0, line = "", pendingCr = false, data = [], id, eventType;
    function decode(value, options) {
      try { return decoder.decode(value, options); }
      catch (error) { throw failure("Provider event response is not valid UTF-8", error); }
    }
    async function frame() {
      const fields = { data, id, eventType }; data = []; id = undefined; eventType = undefined;
      if (!fields.data.length) {
        if (fields.id === "") { cursor = null; for (const state of designs.values()) state.eventId = 0; }
        return;
      }
      if (fields.id === undefined || !/^[1-9][0-9]{0,15}$/.test(fields.id) || !Number.isSafeInteger(Number(fields.id)))
        throw failure("Provider event id must be a positive safe decimal integer");
      let raw;
      try { raw = JSON.parse(fields.data.join("\n")); }
      catch (error) { throw failure("Provider event data is not valid JSON", error); }
      const event = normalizeProviderEvent(raw), eventId = Number(fields.id);
      if (eventId !== event.eventId || fields.eventType && fields.eventType !== event.type)
        throw failure("Provider SSE metadata does not match the event envelope");
      const previous = designs.get(event.designId);
      if (previous && (eventId <= previous.eventId || event.type === "revision.changed" && event.newRevision <= previous.revision)) {
        if (eventId > previous.eventId) { previous.eventId = eventId; cursor = Math.max(cursor ?? 0, eventId); }
        return;
      }
      if (!previous && designs.size >= policy.maximumDesigns) throw failure("Provider event design budget exceeded");
      if (!active()) return;
      try { await onEvent(event); }
      catch (error) { if (active()) throw new HandlerFailure(error); return; }
      if (!active()) return;
      designs.set(event.designId, { eventId, revision: event.newRevision ?? previous?.revision ?? 0 });
      cursor = Math.max(cursor ?? 0, eventId);
      attempt = 0; failureTimes.clear(); suppressed = 0;
    }
    async function endLine() {
      const value = line; line = "";
      if (!value) { await frame(); frameBytes = 0; return; }
      if (value.startsWith(":")) return;
      const colon = value.indexOf(":"), field = colon < 0 ? value : value.slice(0, colon);
      let content = colon < 0 ? "" : value.slice(colon + 1);
      if (content.startsWith(" ")) content = content.slice(1);
      if (field === "data") {
        if (data.length >= policy.maximumDataLines) throw failure("Provider event data-line budget exceeded");
        data.push(content);
      } else if (field === "id") id = content;
      else if (field === "event") eventType = content;
    }
    async function feed(text) {
      for (const character of text) {
        // A bare CR terminates a line immediately. Waiting for the next byte
        // would leave the last busy/idle frame pending on an open connection.
        if (pendingCr) {
          pendingCr = false;
          if (character === "\n") {
            if (frameBytes && ++frameBytes > policy.maximumFrameBytes) throw failure("Provider event frame budget exceeded");
            continue;
          }
        }
        const point = character.codePointAt(0);
        frameBytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
        if (frameBytes > policy.maximumFrameBytes) throw failure("Provider event frame budget exceeded");
        pendingCr = character === "\r";
        if (pendingCr || character === "\n") await endLine();
        else line += character;
        if (closed) return;
      }
    }
    try {
      if (onConnected) {
        try { await onConnected(); } catch (error) { throw new HandlerFailure(error); }
      }
      while (active()) {
        const part = await currentReader.read();
        if (!active()) return;
        if (part.done) {
          await feed(decode());
          return; // Incomplete frames are replayed from the last committed id.
        }
        bytes += part.value.byteLength;
        if (bytes > policy.maximumConnectionBytes) throw failure("Provider event connection byte budget exceeded");
        await feed(decode(part.value, { stream: true }));
      }
    } finally {
      closeReader(currentReader);
      if (reader === currentReader) reader = null;
    }
  }

  return Object.freeze({ start() {
    if (started || !active()) return false;
    started = true;
    void run().catch(error => { if (!closed) { notify(error, "callback", true); close(); } });
    return true;
  }, close });
}

function safeFailure(original, message, code) {
  const names = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "ProviderDtoError", "ProviderEventStreamError"]);
  const name = value => names.has(readErrorField(value, "name")) ? readErrorField(value, "name") : "Error";
  const stack = new Error(message).stack;
  function cause(value, depth) {
    if (value === undefined || depth > 3) return undefined;
    return Object.freeze({ name: name(value), message: "Provider event failure details omitted", stack,
      ...(readErrorField(value, "cause") === undefined ? {} : { cause: cause(readErrorField(value, "cause"), depth + 1) }) });
  }
  return Object.freeze({ name: name(original), message, code, stack,
    ...(readErrorField(original, "cause") === undefined ? {} : { cause: cause(readErrorField(original, "cause"), 0) }) });
}
