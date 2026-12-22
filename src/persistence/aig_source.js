import { AIG_IMPORT_LIMITS } from "../contracts/aig_import_limits.js";
import { createSourceIdentity, designSourceRef } from "./source_identity.js";

// Graphs and Level files can independently be local or server-backed.
// Never persist a decoded graph, read capability or unfiltered descriptor.
export function aigFileRef(file, remote = true) {
  try {
    const ref = designSourceRef(file);
    if (ref.serverRef && (!remote || !ref.identity.size || ref.identity.size > AIG_IMPORT_LIMITS.sourceCharacters))
      throw new Error("Invalid server reference or size");
    return ref;
  } catch (cause) {
    throw Object.assign(new Error("Invalid AIG file reference", { cause }), { code: "aig.invalid-source" });
  }
}

export function aigSourceRecord(source, remote = true) {
  const file = aigFileRef(source, remote);
  const format = source.format ?? source.parsed?.format;
  if (format !== undefined && !["dot", "abc-dot", "blif"].includes(format)) throw new Error("Invalid AIG format");
  return { ...file, ...(format && { format }),
    ...(source.levelFile !== undefined && { levelFile: aigFileRef(source.levelFile, remote) }) };
}

export function aigFileIdentity(file) {
  const ref = aigFileRef(file);
  return ref.identity ?? createSourceIdentity(ref.name, ref.text);
}

export function sameAigIdentity(left, right) {
  return left && right && left.name === right.name && left.size === right.size && left.fingerprint === right.fingerprint;
}

export function aigSourceCharacters(source) {
  function size(file) {
    const ref = aigFileRef(file);
    return ref.identity?.size ?? ref.text.length;
  }
  return size(source) + (source.levelFile === undefined ? 0 : size(source.levelFile));
}

export function hasServerAig(source) {
  return Boolean(source.serverRef || source.levelFile?.serverRef);
}
