import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { createLibertyLibraryService } from "../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../src/application/cooperative_task.js";
import { encodeFileIrFrames } from "../src/foundation/file_ir_frames.js";
import { serializeWorkerError } from "../src/foundation/worker_error.js";

// The broker retains the authorised file descriptor. Only this worker sees
// the byte stream. At most one read and one result frame can be outstanding.
const { id, name, size, compressed } = workerData;
async function* open() {
  for (let offset = 0; offset < size;) {
    parentPort.postMessage({ read: offset });
    const [bytes] = await once(parentPort, "message");
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || offset + bytes.byteLength > size)
      throw Object.assign(new Error("Invalid library input block"), { code: "INVALID_INPUT_CHUNK" });
    offset += bytes.byteLength;
    yield bytes;
  }
}

try {
  const library = createLibertyLibraryService({ execute: runCooperativeTask });
  let lastProgress = 0;
  const model = await library.importText(null, {
    name, source: { open, size, compressed },
    onProgress(update) {
      if (performance.now() - lastProgress < 200) return;
      lastProgress = performance.now();
      parentPort.postMessage({ progress: update?.phase === "read"
        ? { phase: "read", bytes: update.bytes, retainedBytes: update.retainedBytes }
        : { phase: "parse" } });
    }
  });
  for (const frame of encodeFileIrFrames(model, { id, kind: "liberty" })) {
    parentPort.postMessage({ frame });
    if (!frame.done) {
      const [next] = await once(parentPort, "message");
      if (next !== frame.index + 1)
        throw Object.assign(new Error("Unexpected library result request"), { code: "INVALID_INPUT_FRAME" });
    }
  }
} catch (error) {
  parentPort.postMessage({ error: serializeWorkerError(error) });
}
