import { Worker } from "node:worker_threads";

// Load the browser's real module entry, exercising structured clone in both
// directions. Only the dedicated Worker message surface needs an adapter.
export function createModuleWorker(entry, messages = []) {
  const script = `import { parentPort } from "node:worker_threads";
    globalThis.self = { postMessage: (value, transfer) => parentPort.postMessage(value, transfer) };
    await import(${JSON.stringify(entry.href)});
    parentPort.on("message", data => self.onmessage({ data }));`;
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(script)));
  const adapter = {
    postMessage(data) { worker.postMessage(data); if (Object.hasOwn(data, "request")) messages.push(data.request); },
    terminate() { return worker.terminate(); }
  };
  worker.on("message", data => adapter.onmessage?.({ data }));
  worker.on("messageerror", error => adapter.onmessageerror?.(error));
  worker.on("error", error => adapter.onerror?.({ message: error.message, error }));
  return adapter;
}
