import { createFileIrReader } from "../../foundation/file_ir_frames.js";
import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";

const moduleFields = new Set(["name", "displayName", "span", "ports", "nets", "portOrder", "cells", "assigns",
  "alwaysBlocks", "diagnostics", "attributes", "unsupportedAssigns", "parameters"]);
const list = Array.isArray;
const string = value => typeof value === "string";
const named = item => string(item?.name) && item.name && string(item.displayName);
const count = (n, limit) => Number.isSafeInteger(n) && n >= 0 && n <= limit;

function check(condition) {
  if (!condition) throw Object.assign(new Error("Invalid structural Verilog result"), {code:"netlist.invalid-source"});
}

// Validate source-local fields before handing the candidate to the common
// merge/index Worker. It must never receive a pre-merged workspace or text.
function* validate(model, file) {
  check(model?.name === file.name && count(model.size, file.source.size) && Object.keys(model).length === 4 &&
    model.identity?.name === file.name && model.identity.size === model.size && Object.keys(model.identity).length === 3 &&
    string(model.identity.fingerprint) && /^fnv1a32:[0-9a-f]{8}$/.test(model.identity.fingerprint));
  const parsed = model.parsed;
  check(list(parsed?.modules) && parsed.modules.length && list(parsed.diagnostics) && Object.keys(parsed).length === 2);
  let entries = 0;
  for (const module of parsed.modules) {
    check(named(module) && Object.keys(module).every(key => moduleFields.has(key)) &&
      count(module.span?.line - 1, model.size) && count(module.span?.column - 1, model.size));
    for (const field of ["ports", "nets", "portOrder", "cells", "assigns", "alwaysBlocks", "diagnostics"])
      check(list(module[field]));
    for (const field of ["parameters", "attributes", "unsupportedAssigns"])
      if (Object.hasOwn(module, field)) check(list(module[field]));
    for (const group of [module.ports, module.nets, module.parameters || []]) {
      for (const item of group) {
        check(named(item));
        if (++entries % 256 === 0) yield;
      }
    }
    for (const cell of module.cells) {
      check(string(cell?.instance) && string(cell.type) && list(cell.pins));
      for (const pin of cell.pins) {
        check(string(pin?.pin) && string(pin.net));
        if (++entries % 256 === 0) yield;
      }
      if (++entries % 256 === 0) yield;
    }
    for (const pin of module.portOrder) {
      check(string(pin));
      if (++entries % 256 === 0) yield;
    }
    for (const assign of module.assigns) {
      check(string(assign?.lhs) && string(assign.rhs));
      if (++entries % 256 === 0) yield;
    }
    yield;
  }
}

export async function readNetlistResult(file, pull, {signal, onProgress, execute}) {
  const { id, serverRef, size } = file.source;
  const read = createFileIrReader({id, kind:"netlist"});
  for (let index = 0; ; ) {
    signal?.throwIfAborted();
    const packet = await pull(index, signal);
    signal?.throwIfAborted();
    if (packet?.pending === true) {
      const {progress} = packet;
      check(Object.keys(packet).length === 2 && ["read", "parse"].includes(progress?.phase) &&
        Object.keys(progress).every(key => key === "phase" || key === "bytes" && count(progress.bytes, size) ||
          key === "retainedBytes" && count(progress.retainedBytes, 64 * 1024 ** 2)));
      onProgress?.(progress);
      continue;
    }
    check(packet?.frame && Object.keys(packet).length === 1);
    const value = read(packet.frame);
    if (!index++) onProgress?.({phase:"transfer", detail:"Receiving Verilog modules"});
    if (!packet.frame.done) continue;
    await execute(validate(value, file), { signal });
    return adoptWorkerSnapshot({ ...value, serverRef }, { signal });
  }
}
