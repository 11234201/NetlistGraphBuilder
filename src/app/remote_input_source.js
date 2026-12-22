import { readNetlistResult } from "../domains/netlist/remote_netlist.js";
import { runCooperativeTask } from "../application/cooperative_task.js";
import { isAttachmentDescriptor } from "./remote_attachment_input.js";

const commandFailure = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });

export function requireInputProtocol(protocol) {
  if (protocol !== "legacy" && protocol !== "ir-v1")
    throw commandFailure("UNAVAILABLE", "Incompatible file input protocol. Restart the server and reload this page.");
}

export function checkInputFiles(protocol, files) {
  requireInputProtocol(protocol);
  if (protocol !== "ir-v1") return;
  for (const file of files) {
    if (!file || typeof file.name !== "string" || !file.name ||
        Object.keys(file).some(key => key !== "name" && key !== (file.error ? "error" : "source")) ||
        (!file.error && !isLibraryDescriptor(file.source) && !isNetlistDescriptor(file.source) && !isAttachmentDescriptor(file.source)))
      throw commandFailure("INVALID_INPUT_SOURCE", "Expected an authorized file IR descriptor");
  }
}

function isNetlistDescriptor(source) {
  return source?.kind === "netlist" && source.version === 1 && source.compressed === false &&
    typeof source.id === "string" && !!source.id && Number.isSafeInteger(source.size) &&
    source.size >= 0 && source.size <= 16 * 1024 ** 2 && Object.keys(source).length === 6 &&
    typeof source.serverRef === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(source.serverRef);
}

export function readRemoteNetlist(file, jobId, readFrame, { signal, onProgress }) {
  checkInputFiles("ir-v1", [file]);
  if (!isNetlistDescriptor(file.source) || typeof readFrame !== "function")
    throw commandFailure("INVALID_INPUT_SOURCE", "Invalid Verilog IR descriptor");
  return readNetlistResult(file, (index, abort) => readFrame({id:jobId, inputId:file.source.id, index}, abort),
    { signal, onProgress, execute: runCooperativeTask });
}

function isLibraryDescriptor(source) {
  return source?.kind === "liberty" && source.version === 1 && typeof source.compressed === "boolean" &&
    typeof source.id === "string" && !!source.id && Number.isSafeInteger(source.size) && source.size >= 0 &&
    Object.keys(source).length === 5;
}

// On response loss repeat the same index. The host retains the last frame
// until the next pull. Never retry a protocol failure, cancellation or ack here.
export async function requestInputFrame(read, fields, signal, sleep) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await read(fields, signal); }
    catch (error) {
      if (error?.workbenchResponse || error?.name === "AbortError" || signal?.aborted ||
          !(error instanceof TypeError || error instanceof SyntaxError) || attempt >= 2) throw error;
      await sleep(550 * (attempt + 1));
    }
  }
}

/** Job-scoped lazy data. Only the host owns the authorized file handle. */
export function createRemoteInputSource(file, jobId, readChunk, readFrame) {
  const source = file.source;
  if (source?.kind !== undefined || source?.version !== undefined) {
    if (!isLibraryDescriptor(source) || typeof readFrame !== "function")
      throw commandFailure("INVALID_INPUT_SOURCE", "Invalid file IR descriptor");
    return {
      id: source.id, size: source.size, compressed: source.compressed,
      readFrame: (index, signal) => readFrame({ id: jobId, inputId: source.id, index }, signal)
    };
  }
  if (!source || typeof source.id !== "string" || !Number.isSafeInteger(source.size) || source.size < 0 ||
      !Number.isInteger(source.chunkBytes) || source.chunkBytes < 1 || source.chunkBytes > 1024 * 1024 ||
      typeof readChunk !== "function")
    throw commandFailure("INVALID_INPUT_SOURCE", "Invalid streamed input descriptor");
  return {
    size: source.size, compressed: /\.gz$/i.test(file.name),
    async *open(signal) {
      for (let offset = 0; offset < source.size;) {
        signal?.throwIfAborted();
        const reply = await readChunk({ id: jobId, inputId: source.id, offset }, signal);
        signal?.throwIfAborted();
        const expected = Math.min(source.chunkBytes, source.size - offset);
        if (reply?.offset !== offset || typeof reply.data !== "string" || reply.data.length > 4 * Math.ceil(expected / 3))
          throw commandFailure("INVALID_INPUT_CHUNK", "Invalid streamed input chunk");
        let text;
        try { text = atob(reply.data); }
        catch (cause) { throw commandFailure("INVALID_INPUT_CHUNK", "Invalid streamed input encoding", { cause }); }
        if (text.length !== expected || reply.eof !== (offset + expected === source.size))
          throw commandFailure("INVALID_INPUT_CHUNK", "Truncated or mismatched streamed input chunk");
        const bytes = new Uint8Array(text.length);
        for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
        offset += bytes.length;
        yield bytes;
      }
    }
  };
}
