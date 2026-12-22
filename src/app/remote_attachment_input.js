import { createFileIrReader } from "../foundation/file_ir_frames.js";
import { runCooperativeTask } from "../application/cooperative_task.js";
import { prepareRemoteAttachment } from "../domains/netlist/remote_attachment.js";

import { prepareRemoteNetlist } from "../domains/netlist/remote_netlist.js";
import { prepareRemoteAig } from "../domains/aig/remote_aig.js";
const kinds = new Set(["timing", "golden", "cell-config"]);
const references = new Set(["netlist","aig","level","auto"]);
const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export function isAttachmentDescriptor(source) {
  const ref = references.has(source?.kind);
  return (ref || kinds.has(source?.kind)) && source.version === 1 && source.compressed === false &&
    typeof source.id === "string" && !!source.id && count(source.size, 16 * 1024 ** 2) &&
    (ref ? Object.keys(source).length === 6 && typeof source.serverRef === "string" &&
      /^[A-Za-z0-9_-]{16,128}$/.test(source.serverRef) : Object.keys(source).length === 5);
}

function check(value) {
  if (!value) throw Object.assign(new Error("Invalid server attachment record"), {code:"INVALID_INPUT_SOURCE"});
}

export async function readRemoteResult(file, id, readFrame, {signal, onProgress}) {
  const source = file.source;
  check(isAttachmentDescriptor(source) && typeof readFrame === "function");
  const read = createFileIrReader(source);
  for (let index = 0; ; ) {
    signal?.throwIfAborted();
    const packet = await readFrame({id, inputId:source.id, index}, signal);
    signal?.throwIfAborted();
    if (packet?.pending === true) {
      const {progress} = packet;
      check(Object.keys(packet).length === 2 && ["read", "parse"].includes(progress?.phase) &&
        Object.keys(progress).every(key => key === "phase" || key === "bytes" && count(progress.bytes, source.size) ||
          key === "retainedBytes" && count(progress.retainedBytes, 64 * 1024 ** 2)));
      onProgress?.(progress);
      continue;
    }
    check(packet?.frame && Object.keys(packet).length === 1);
    const value = read(packet.frame);
    if (!index++) onProgress?.({phase:"transfer",detail:"Receiving file model"});
    if (!packet.frame.done) continue;
    const auto = source.kind === "auto";
    if (auto) check(["netlist","aig","level","liberty","timing","golden"].includes(value?.kind) &&
      Object.keys(value).length === 2 && Object.hasOwn(value, "model"));
    const kind = auto ? value.kind : source.kind;
    const model = auto ? value.model : value;
    const options = {name:file.name, size:source.size, serverRef:source.serverRef, signal, execute:runCooperativeTask};
    if (kind === "netlist") return {kind, prepared:await prepareRemoteNetlist(file, model, options)};
    if (kind === "aig" || kind === "level") return {kind, prepared:await prepareRemoteAig(kind, model, options)};
    if (kind === "liberty") return {kind, prepared:{model, size:source.size, compressed:false}};
    return {kind, prepared:await prepareRemoteAttachment(kind, model, options)};
  }
}
