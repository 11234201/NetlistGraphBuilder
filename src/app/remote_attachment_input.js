import { createFileIrReader } from "../foundation/file_ir_frames.js";
import { runCooperativeTask } from "../application/cooperative_task.js";
import { prepareRemoteAttachment } from "../domains/netlist/remote_attachment.js";

const kinds = new Set(["timing", "golden", "cell-config", "attachment-json"]);
const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
export function isAttachmentDescriptor(source) {
  return kinds.has(source?.kind) && source.version === 1 && source.compressed === false &&
    typeof source.id === "string" && !!source.id && count(source.size, 16 * 1024 ** 2) && Object.keys(source).length === 5;
}

function check(value) {
  if (!value) throw Object.assign(new Error("Invalid server attachment record"), {code:"INVALID_INPUT_SOURCE"});
}

export async function readRemoteAttachment(file, id, readFrame, {signal, onProgress}) {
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
    if (!index++) onProgress?.({phase:"transfer",detail:"Receiving attachment"});
    if (!packet.frame.done) continue;
    const auto = source.kind === "attachment-json";
    if (auto) check(["timing","golden"].includes(value?.kind) && Object.keys(value).length === 2);
    const kind = auto ? value.kind : source.kind;
    const prepared = await prepareRemoteAttachment(kind, auto ? value.model : value, {
      name:file.name, size:source.size, signal, execute:runCooperativeTask
    });
    return {kind, prepared};
  }
}
