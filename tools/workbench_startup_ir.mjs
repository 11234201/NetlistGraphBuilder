import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {createWorkbenchFiles, failure} from "./workbench_files.mjs";
import {createLibertyIrPool} from "./liberty_ir_job.mjs";
import {FILE_IR_LIMITS} from "../src/foundation/file_ir_frames.js";

const ticketLifetime = 600_000;
const accessIdle = 45_000;
const maxReaders = 64;
const limits = {maxBytes:16 * 1024 ** 2, chunkBytes:1024 ** 2};

// Startup arguments are explicit file grants. No browser path, workbench
// pairing credential or active workspace is required to read the snapshot.
export async function createStartupIr(options, protectedFile, now = () => performance.now()) {
  const files = await createWorkbenchFiles([], protectedFile);
  const manifest = {version:2, target:{...options.target}, inputs:{}};
  const snapshots = new Map(), readers = new Map();
  const attach = createLibertyIrPool();
  let total = 0, resultBytes = 0;
  for (const key of ["cellConfig","netlist","timing"]) {
    const path = options.inputs[key];
    if (!path) continue;
    const input = await files.openSource(resolve(path), false, limits);
    const kind = key === "cellConfig" ? "cell-config" : key;
    const id = randomUUID(), frames = [];
    const task = attach(input, id, false, kind, kind === "netlist" ? manifest.target : undefined);
    try {
      total += input.size;
      if (total > 24 * 1024 ** 2) throw failure("FILE_LIMIT","Startup inputs exceed 24 MiB");
      for (;;) {
        const {frame} = await task.readFrame(frames.length);
        if (!frame) continue;
        const wire = JSON.stringify(frame);
        resultBytes += Buffer.byteLength(wire);
        if (resultBytes > FILE_IR_LIMITS.totalBytes) throw failure("FILE_LIMIT","Startup IR is too large");
        frames.push(wire);
        if (frame.done) break;
      }
      snapshots.set(id, frames);
      manifest.inputs[key] = {name:input.name, source:{id, kind, size:input.size, compressed:false,
        version:1, ...(kind === "netlist" && {serverRef:randomUUID()})}};
    } finally {
      task.close();
    }
  }
  const token = randomUUID(), expires = now() + ticketLifetime;
  const denied = () => failure("ACCESS_DENIED", "Startup authorization expired or unavailable. Reopen the launch link.");
  let timer;
  function prune() {
    const time = now();
    for (const [reader, until] of readers) if (until <= time) readers.delete(reader);
    if (time >= expires && !readers.size) {
      snapshots.clear();
      clearInterval(timer);
    }
  }
  timer = setInterval(prune, accessIdle);
  timer.unref();
  return {token, manifest, read(message) {
    prune();
    if (message.op === "startup-open") {
      if (message.token !== token || message.startupIr !== 1 || now() >= expires) throw denied();
      if (readers.size >= maxReaders) throw failure("QUEUE_FULL","Too many startup readers");
      const access = randomUUID();
      readers.set(access, now() + accessIdle);
      return {...manifest, access};
    }
    if (!readers.has(message.access)) throw denied();
    if (message.op === "startup-close") {
      readers.delete(message.access);
      prune();
      return {};
    }
    const frames = snapshots.get(message.inputId);
    const index = message.index;
    if (message.op !== "startup-ir" || !frames || !Number.isSafeInteger(index) || index < 0 || index >= frames.length)
      throw denied();
    readers.set(message.access, now() + accessIdle);
    return {frame:JSON.parse(frames[index])};
  }};
}
