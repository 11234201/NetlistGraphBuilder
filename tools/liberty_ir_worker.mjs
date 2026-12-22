import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { createLibertyLibraryService } from "../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../src/application/cooperative_task.js";
import { encodeFileIrFrames } from "../src/foundation/file_ir_frames.js";
import { serializeWorkerError } from "../src/foundation/worker_error.js";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { createSourceIdentity } from "../src/persistence/source_identity.js";

// The broker retains the authorised file descriptor. Only this worker sees
// the byte stream. At most one read and one result frame can be outstanding.
const { id, name, size, compressed, kind } = workerData;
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

async function parseNetlist() {
  if (compressed || size > 16 * 1024 ** 2) throw Object.assign(new Error("Invalid netlist size"), {code:"FILE_LIMIT"});
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of open()) text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  parentPort.postMessage({ progress: { phase: "parse" } });
  const parsed = parseVerilog(text);
  if (!parsed.modules.length)
    throw Object.assign(new Error("No module declarations found"), { code: "netlist.empty" });
  return { name, size: text.length, parsed, identity: createSourceIdentity(name, text) };
}

async function parseLibrary() {
  const library = createLibertyLibraryService({ execute: runCooperativeTask });
  let lastProgress = 0;
  return library.importText(null, {
    name, source: { open, size, compressed },
    onProgress(update) {
      if (performance.now() - lastProgress < 200) return;
      lastProgress = performance.now();
      parentPort.postMessage({ progress: update?.phase === "read"
        ? { phase: "read", bytes: update.bytes, retainedBytes: update.retainedBytes }
        : { phase: "parse" } });
    }
  });
}

try {
  const model = kind === "netlist" ? await parseNetlist() : await parseLibrary();
  for (const frame of encodeFileIrFrames(model, { id, kind })) {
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
