// Optional acceptance-only tap of the product's original fetch/reader. It never
// reads, clones, tees, fulfils or cancels a response on the consumer's behalf.
import { PROVIDER_LIMITS } from "../../../../src/contracts/data_provider.js";
import { LOG_DETAIL_LIMITS } from "../../../../src/foundation/log_details.js";

let installation = 0;
function installInRealm(config) {
  const target = config.target || globalThis, originalFetch = target.fetch;
  const notify = config.onObservation || (record => target[config.bindingName](record));
  const pending = new Set(), limits = config.detailLimits;
  let accepting = true, notifying = true;
  function errorSnapshot(error) {
    let remaining = limits.characters, nodes = limits.nodes;
    const seen = new WeakSet();
    const text = value => { const result = value.slice(0, Math.min(limits.text, remaining)); remaining -= result.length; return result; };
    function visit(value, depth) {
      if (--nodes < 0 || remaining <= 0 || depth >= limits.depth) return "[Truncated]";
      if (typeof value === "string") return text(value);
      if (value == null || typeof value === "boolean" || typeof value === "number") return value;
      if (typeof value !== "object") return typeof value === "function" ? "[Function]" : "[Unsupported]";
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
      const result = {};
      for (const key of ["name", "message", "stack", "code", "cause"]) {
        let item;
        try { item = value[key]; } catch { item = "[Unreadable]"; }
        if (item !== undefined) result[key] = visit(item, depth + 1);
      }
      return result;
    }
    try { return visit(error, 0); } catch { return "[Unreadable]"; }
  }
  function emit(metadata, kind, extra = {}) {
    if (!notifying) return;
    const record = { ...metadata, occurrencePath: metadata.occurrencePath?.slice(),
      parentOccurrencePath: metadata.parentOccurrencePath?.slice(), kind, ...extra };
    try {
      const delivery = Promise.resolve(notify(record)).catch(() => {});
      pending.add(delivery); void delivery.then(() => pending.delete(delivery), () => pending.delete(delivery));
    } catch { /* A diagnostic sink cannot replace any original fetch/read result. */ }
  }
  function metadataFor(input, init) {
    let url;
    try { url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, target.location?.href || "http://localhost/"); }
    catch { return null; }
    if (url.pathname !== "/api/provider/rpc") return null;
    let sent;
    try {
      if (typeof init?.body !== "string" || init.body.length > config.maximumBytes) return { metadataStatus: "unavailable" };
      sent = JSON.parse(init.body);
    } catch { return { metadataStatus: "invalid-json" }; } // Never expose parse messages containing a body.
    const scalar = value => typeof value === "string" && value.length <= config.maximumStringLength || typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
    const path = value => Array.isArray(value) && value.length <= config.maximumPathLength && value.every(item => typeof item === "string" && item.length <= config.maximumStringLength) ? value.slice() : undefined;
    const params = sent?.params;
    return { metadataStatus: "decoded", requestId: scalar(sent?.id), method: scalar(sent?.method), designId: scalar(params?.designId),
      revision: scalar(params?.revision), moduleName: scalar(params?.moduleName), rootModuleName: scalar(params?.rootModuleName),
      occurrencePath: path(params?.occurrencePath), parentOccurrencePath: path(params?.parentOccurrencePath) };
  }
  function instrument(response, metadata) {
    metadata = { ...metadata, httpStatus: response.status };
    emit(metadata, "headers", { bytes: 0 });
    const stream = response.body;
    if (!stream) { emit(metadata, "observer-warning", { diagnosticCode: "observer.body-unavailable" }); return; }
    let bytes = 0, terminal = false, cancelRequested = false, summaryStatus = "pending", chunks = [];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    function fail(error, stage) {
      if (terminal) return;
      terminal = true; chunks = [];
      emit(metadata, "consumer-error", { bytes, stage, error: errorSnapshot(error) });
    }
    function complete() {
      if (terminal) return;
      terminal = true;
      if (cancelRequested) { chunks = []; emit(metadata, "consumer-cancelled", { bytes }); return; }
      let envelope;
      if (summaryStatus === "pending") {
        try { chunks.push(decoder.decode()); } catch { summaryStatus = "invalid-utf8"; }
        if (summaryStatus === "pending") {
          let dto;
          try { dto = JSON.parse(chunks.join("")); } catch { summaryStatus = "invalid-json"; }
          if (summaryStatus === "pending") {
            if (!dto || typeof dto !== "object" || Array.isArray(dto)) summaryStatus = "invalid-envelope";
            else {
              const scalar = value => value == null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || typeof value === "string" && value.length <= limits.text ? value : undefined;
              const id = typeof dto.id === "string" && dto.id.length <= config.maximumStringLength || typeof dto.id === "number" && Number.isSafeInteger(dto.id) ? dto.id : undefined;
              envelope = { id, jsonrpc: scalar(dto.jsonrpc), hasResult: Object.hasOwn(dto, "result"), hasError: Object.hasOwn(dto, "error"),
                ...(Object.hasOwn(dto, "error") && { rpcCode: scalar(dto.error?.code), code: scalar(dto.error?.data?.code) }) };
              summaryStatus = "decoded";
            }
          }
        }
      }
      chunks = [];
      emit(metadata, "consumer-eof", { bytes, consumerComplete: true, summaryStatus, ...(envelope && { envelope }) });
    }
    function observeRead(result) {
      if (!notifying) { chunks = []; return; }
      if (terminal) return;
      if (result.done) { complete(); return; }
      if (!ArrayBuffer.isView(result.value)) { summaryStatus = "unsupported-chunk"; chunks = []; return; }
      bytes += result.value.byteLength;
      if (bytes > config.maximumBytes) { summaryStatus = "response-limit"; chunks = []; return; }
      if (summaryStatus === "pending") {
        try { chunks.push(decoder.decode(result.value, { stream: true })); }
        catch { summaryStatus = "invalid-utf8"; chunks = []; }
      }
    }
    function side(promise, fulfilled, rejected) {
      const observation = Promise.resolve(promise).then(fulfilled, rejected).catch(error => {
        emit(metadata, "observer-warning", { bytes, diagnosticCode: "observer.hook-failed", error: errorSnapshot(error) });
      });
      pending.add(observation); void observation.then(() => pending.delete(observation), () => pending.delete(observation));
    }
    function wrapCancel(object) {
      const original = object.cancel;
      Object.defineProperty(object, "cancel", { configurable: true, writable: true, value: function (...args) {
        if (this === object && !terminal) cancelRequested = true;
        let result;
        try { result = Reflect.apply(original, this, args); }
        catch (error) { if (this === object) fail(error, "cancel"); throw error; }
        if (this === object && !terminal) side(result, () => {
          if (!terminal) { terminal = true; chunks = []; emit(metadata, "consumer-cancelled", { bytes }); }
        }, error => fail(error, "cancel"));
        return result;
      } });
    }
    const getReader = stream.getReader;
    try {
      wrapCancel(stream);
      Object.defineProperty(stream, "getReader", { configurable: true, writable: true, value: function (...args) {
        let reader;
        try { reader = Reflect.apply(getReader, this, args); }
        catch (error) { if (this === stream) fail(error, "get-reader"); throw error; }
        if (this !== stream) return reader;
        try {
          const read = reader.read;
          wrapCancel(reader);
          Object.defineProperty(reader, "read", { configurable: true, writable: true, value: function (...readArgs) {
            let result;
            try { result = Reflect.apply(read, this, readArgs); }
            catch (error) { if (this === reader) fail(error, "read"); throw error; }
            if (this === reader) side(result, observeRead, error => fail(error, "read"));
            return result; // Preserve the original promise, value object and exception identity.
          } });
        } catch (error) { emit(metadata, "observer-warning", { diagnosticCode: "observer.reader-unavailable", error: errorSnapshot(error) }); }
        return reader;
      } });
    } catch (error) { emit(metadata, "observer-warning", { diagnosticCode: "observer.stream-unavailable", error: errorSnapshot(error) }); }
  }
  function wrappedFetch(...args) {
    const metadata = accepting ? metadataFor(args[0], args[1]) : null;
    let result;
    try { result = Reflect.apply(originalFetch, this, args); }
    catch (error) { if (metadata) emit(metadata, "consumer-error", { stage: "fetch", bytes: 0, error: errorSnapshot(error) }); throw error; }
    if (metadata) {
      const observation = Promise.resolve(result).then(response => instrument(response, metadata), error => {
        emit(metadata, "consumer-error", { stage: "fetch", bytes: 0, error: errorSnapshot(error) });
      }).catch(error => emit(metadata, "observer-warning", { diagnosticCode: "observer.hook-failed", error: errorSnapshot(error) }));
      pending.add(observation); void observation.then(() => pending.delete(observation), () => pending.delete(observation));
    }
    return result;
  }
  target.fetch = wrappedFetch;
  const seal = () => { accepting = false; if (target.fetch === wrappedFetch) target.fetch = originalFetch; };
  return {
    seal,
    stop() { seal(); notifying = false; },
    async drain() { while (pending.size) await Promise.all([...pending]); }
  };
}

const configuration = () => ({ maximumBytes: PROVIDER_LIMITS.maxResponseBytes, maximumStringLength: PROVIDER_LIMITS.maxStringLength,
  maximumPathLength: PROVIDER_LIMITS.maxOccurrenceDepth, detailLimits: LOG_DETAIL_LIMITS });

// Test entry uses the exact self-contained function installed in the browser.
export function installFetchObserverForTarget(target, { onObservation = () => {} } = {}) {
  return installInRealm({ ...configuration(), target, onObservation });
}

export async function installBrowserFetchObserver(page, { onObservation = () => {} } = {}) {
  const suffix = ++installation, bindingName = `__ngbProviderFetchObservation${suffix}`, controlName = `__ngbProviderFetchObserver${suffix}`;
  const deliveries = new Set();
  let notifying = true;
  await page.exposeBinding(bindingName, (source, record) => {
    if (!notifying) return;
    try {
      const delivery = Promise.resolve(onObservation(record)).catch(() => {});
      deliveries.add(delivery); void delivery.then(() => deliveries.delete(delivery), () => deliveries.delete(delivery));
      return delivery;
    } catch { /* A broken diagnostic sink cannot affect product consumption. */ }
  });
  await page.addInitScript({ content: `globalThis[${JSON.stringify(controlName)}]=(${installInRealm.toString()})(${JSON.stringify({ ...configuration(), bindingName })});` });
  return {
    async seal() { await page.evaluate(name => globalThis[name]?.seal(), controlName); },
    async stop() { notifying = false; await page.evaluate(name => globalThis[name]?.stop(), controlName); },
    async drain() {
      await page.evaluate(name => globalThis[name]?.drain(), controlName);
      while (deliveries.size) await Promise.all([...deliveries]);
    }
  };
}
