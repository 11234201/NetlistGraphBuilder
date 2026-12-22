import { isAttachmentDescriptor, readRemoteResult } from "./remote_attachment_input.js";

const commandFailure = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });

export function requireInputProtocol(protocol) {
  if (protocol !== "ir-v1")
    throw commandFailure("UNAVAILABLE", "Incompatible file input protocol. Restart the server and reload this page.");
}

export function checkInputFiles(protocol, files) {
  requireInputProtocol(protocol);
  for (const file of files) {
    if (!file || typeof file.name !== "string" || !file.name ||
        Object.keys(file).some(key => key !== "name" && key !== (file.error ? "error" : "source")) ||
        (!file.error && !isLibraryDescriptor(file.source) && !isAttachmentDescriptor(file.source)))
      throw commandFailure("INVALID_INPUT_SOURCE", "Expected an authorized file IR descriptor");
  }
}

export async function readRemoteNetlist(file, jobId, readFrame, options) {
  checkInputFiles("ir-v1", [file]);
  if (!["netlist","auto"].includes(file.source?.kind))
    throw commandFailure("INVALID_INPUT_SOURCE", "Invalid Verilog IR descriptor");
  const result = await readRemoteResult(file, jobId, readFrame, options);
  if (result.kind !== "netlist") throw commandFailure("INVALID_INPUT_SOURCE", "Expected a netlist");
  return result.prepared;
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
export function createRemoteInputSource(file, jobId, readFrame) {
  const source = file.source;
  if (!isLibraryDescriptor(source) || typeof readFrame !== "function")
    throw commandFailure("INVALID_INPUT_SOURCE", "Invalid file IR descriptor");
  return {
    id:source.id, size:source.size, compressed:source.compressed,
    readFrame:(index, signal) => readFrame({id:jobId, inputId:source.id, index}, signal)
  };
}
