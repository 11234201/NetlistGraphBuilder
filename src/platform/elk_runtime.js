import { markFailureOwned, ownFailureLocation } from "../foundation/failure_ownership.js";

const ELK_RUNTIME_URL = new URL("../../vendor/elkjs-0.11.1/lib/elk.bundled.js", import.meta.url);
export const ELK_RUNTIME_LOAD_TIMEOUT_MS = 30000;

// One browser download may serve both Compare sides. Cancelling a waiter must
// not cancel the other side or move layout execution onto the UI thread.
export function createBrowserElkFactory(environment = globalThis, options = {}) {
  let pending;
  const timeoutMs = options.timeoutMs ?? ELK_RUNTIME_LOAD_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("Invalid ELK runtime load timeout");

  function load() {
    if (typeof environment.ELK === "function") return Promise.resolve(environment.ELK);
    if (pending) return pending;
    const operation = new Promise((resolve, reject) => {
      let script, timer, releaseLocation, settled = false;
      function onExecutionError(event) {
        if (event.filename !== script?.src ||
            (environment.document.currentScript && environment.document.currentScript !== script)) return;
        markFailureOwned(event);
        const error = runtimeError("Could not execute the offline ELK runtime", event.error ?? event,
          "ELK_RUNTIME_EXECUTION_FAILED");
        error.diagnostic = { ...error.diagnostic, eventType: "error", line: event.lineno, column: event.colno };
        finish(error);
      }
      function finish(error) {
        if (settled) return;
        settled = true;
        if (timer !== undefined) environment.clearTimeout(timer);
        environment.removeEventListener?.("error", onExecutionError, true);
        releaseLocation?.();
        if (script) {
          script.onload = script.onerror = null;
          script.remove();
        }
        if (error) reject(error);
        else resolve(environment.ELK);
      }
      try {
        if (!environment.document?.head) throw new Error("Browser document is unavailable");
        script = environment.document.createElement("script");
        markFailureOwned(script);
        script.src = ELK_RUNTIME_URL.href;
        script.async = true;
        releaseLocation = ownFailureLocation(environment, script.src);
        environment.addEventListener?.("error", onExecutionError, true);
        script.onload = () => finish(typeof environment.ELK === "function" ? null :
          runtimeError("Vendored ELK did not expose its constructor"));
        script.onerror = event => {
          const error = runtimeError("Could not load the offline ELK runtime", event?.error || event);
          error.diagnostic.eventType = String(event?.type || "error");
          finish(error);
        };
        timer = environment.setTimeout(() => finish(runtimeError("Offline ELK runtime loading timed out", undefined,
          "ELK_RUNTIME_LOAD_TIMEOUT")), timeoutMs);
        environment.document.head.appendChild(script);
      } catch (error) { finish(runtimeError("Could not initialize the offline ELK runtime", error)); }
    });
    pending = operation.catch(error => { pending = undefined; throw error; });
    return pending;
  }

  return async ({ signal } = {}) => {
    checkCancelled(signal);
    const Constructor = await waitForRuntime(load(), signal);
    checkCancelled(signal);
    return new Constructor();
  };
}

function runtimeError(message, cause, code = "ELK_RUNTIME_LOAD_FAILED") {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  error.diagnostic = { assetPath: ELK_RUNTIME_URL.pathname };
  return error;
}

function checkCancelled(signal) {
  if (!signal?.aborted) return;
  const error = new Error("ELK runtime request cancelled");
  error.name = "AbortError";
  throw error;
}

function waitForRuntime(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => { signal.removeEventListener("abort", abort); settle(value); };
    const abort = () => {
      try { checkCancelled(signal); } catch (error) { finish(reject, error); }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}
