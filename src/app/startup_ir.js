import { normalizeStartupTarget } from "../persistence/startup_codec.js";
import { workbenchCall } from "./remote_connection.js";
import { checkInputFiles, readRemoteNetlist, requestInputFrame } from "./remote_input_source.js";
import { readRemoteAttachment } from "./remote_attachment_input.js";

const verified = new WeakSet();
const storageKey = "ngb.startup.access";
const kinds = {cellConfig:"cell-config", netlist:"netlist", timing:"timing"};
const record = value => value && typeof value === "object" && !Array.isArray(value);
export const isPreparedStartup = manifest => verified.has(manifest);

export function startupToken(w) {
  const hash = new URLSearchParams(w.location?.hash?.slice(1));
  if (hash.has("startupIr")) {
    const token = hash.get("startupIr");
    try {
      w.sessionStorage.removeItem(storageKey);
      if (token) w.sessionStorage.setItem(storageKey, token);
      hash.delete("startupIr");
      const suffix = hash.size ? "#" + hash : "";
      w.history.replaceState({...w.history.state, ngbStartup:true}, "", w.location.pathname + w.location.search + suffix);
    } catch { /* A launch link also works when tab storage is disabled. */ }
    return token;
  }
  if (!hash.size && w.history?.state?.ngbStartup && w.performance?.getEntriesByType?.("navigation")[0]?.type === "reload") {
    try { return w.sessionStorage.getItem(storageKey); }
    catch { /* The public manifest will explain how to reopen the page. */ }
  }
  return null;
}

function check(valid) {
  if (!valid) throw Object.assign(new Error("Invalid server startup manifest"), {code:"INVALID_INPUT_SOURCE"});
}

export async function fetchStartupIr(token, fetchImpl, signal) {
  const call = (op, fields, abort) =>
    workbenchCall({fetch:(...args) => fetchImpl(...args)}, null, op, fields, op === "startup-close", abort);
  const reply = await call("startup-open", {token, startupIr:1}, signal);
  const access = reply?.access;
  check(typeof access === "string" && access.length > 0 && access.length <= 128);
  try {
    check(reply.version === 2 && Object.keys(reply).length === 4 && record(reply.inputs) && record(reply.target) &&
      Object.keys(reply.inputs).length && Object.keys(reply.inputs).every(key => Object.hasOwn(kinds, key)));
    const target = normalizeStartupTarget(reply.target);
    const inputs = {};
    const pull = ({inputId, index}, abort) => requestInputFrame(
      (fields, s) => call("startup-ir", fields, s), {access, inputId, index}, abort,
      ms => new Promise(resolve => setTimeout(resolve, ms)));
    let total = 0;
    const ids = new Set();
    for (const [key, file] of Object.entries(reply.inputs)) {
      checkInputFiles("ir-v1", [file]);
      check(file.source?.kind === kinds[key] && !/[\\/\0]/.test(file.name) && !ids.has(file.source.id));
      ids.add(file.source.id);
      total += file.source.size;
      check(total <= 24 * 1024 ** 2);
    }
    for (const key of Object.keys(kinds)) {
      const file = reply.inputs[key];
      if (!file) continue;
      const name = file.name;
      inputs[key] = key === "netlist"
        ? {name, preparedNetlist:await readRemoteNetlist(file, null, pull, {signal})}
        : {name, preparedAttachment:(await readRemoteAttachment(file, null, pull, {signal})).prepared};
    }
    signal?.throwIfAborted();
    const prepared = {version:2, inputs, target};
    verified.add(prepared);
    return prepared;
  } finally {
    // The reader also expires on disconnect. Cleanup never replaces a read error.
    await call("startup-close", {access}).catch(() => {});
  }
}
