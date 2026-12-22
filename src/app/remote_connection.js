import { restoreWorkerError } from "../foundation/worker_error.js";
import { readRemoteResult } from "./remote_attachment_input.js";
import { requestInputFrame } from "./remote_input_source.js";
import { createDesignSourceIdentity, designSourceRef } from "../persistence/source_identity.js";

// A reload may need to reauthorize saved inputs before the first work poll.
// The binding started after initialization takes over that exact connection.
const earlyConnections = new WeakMap();

export function takeRemoteConnection(windowTarget) {
  const identity = earlyConnections.get(windowTarget);
  earlyConnections.delete(windowTarget);
  return identity;
}

export async function workbenchCall(w, identity, op, fields = {}, keepalive = false, signal) {
  const response = await w.fetch("/__ngb/workbench", {
    method:"POST", headers:{"content-type":"application/json"}, keepalive, signal,
    body:JSON.stringify({version:1, op, page:identity?.page, connection:identity?.connection, ...fields})
  });
  const result = await response.json();
  if (response.ok) return result;
  const error = result.error?.inputDiagnostic && ["input-ir", "restore-ir", "restore-open"].includes(op)
    ? restoreWorkerError(result.error.inputDiagnostic) : Object.assign(new Error(result.error.message), result.error);
  error.workbenchResponse = true;
  throw error;
}

export function joinRemotePage(w, token, page, resume, signal) {
  return workbenchCall(w, null, "join", { token, page, resume, fileIr:1,
    reload:w.performance.getEntriesByType("navigation")[0]?.type === "reload" }, false, signal);
}

function unavailable() {
  throw Object.assign(new Error("Saved server input is unavailable or has changed. Reselect the original files."),
    {code:"session.server-file-unavailable"});
}

export async function restoreServerSources(session, {signal, update}, w = globalThis) {
  const files = session.sourceFiles.map(designSourceRef);
  const expected = createDesignSourceIdentity(session.sourceLabel, files);
  if (expected.fingerprint !== session.sourceIdentity?.fingerprint || expected.size !== session.sourceIdentity.size)
    unavailable();
  const restored = await restoreSources(files, {signal, onProgress:update}, w, true);
  return { ...session, sourceFiles:restored };
}

export function restoreAigSources(files, options, w = globalThis) {
  return restoreSources(files, options, w, false);
}

async function restoreSources(files, {signal, onProgress}, w, netlist) {
  const token = w.sessionStorage.getItem("ngb.remote.token");
  const saved = JSON.parse(w.sessionStorage.getItem("ngb.remote.page") || "null");
  const hash = new URLSearchParams(w.location.hash.slice(1));
  if (!token || !saved?.page || !saved.resume || hash.has("ngb") || hash.has("page")) unavailable();
  const identity = earlyConnections.get(w) ?? await joinRemotePage(w, token, saved.page, saved.resume, signal);
  earlyConnections.set(w, identity);
  if (identity.page !== saved.page || identity.fileInput !== "ir-v1") unavailable();
  const call = (op, fields, abort) => workbenchCall(w, identity, op, fields, false, abort);
  const pull = (fields, abort) => requestInputFrame((data, s) => call("restore-ir", data, s), fields, abort,
    ms => new Promise(resolve => w.setTimeout(resolve, ms)));
  const restored = [];
  for (const ref of files) {
    signal?.throwIfAborted();
    if (!ref.serverRef) {
      restored.push(ref);
      continue;
    }
    let file;
    try {
      ({ file } = await call("restore-open", {serverRef:ref.serverRef}, signal));
      if (file?.name !== ref.name || file.source?.serverRef !== ref.serverRef) unavailable();
      const {kind, prepared:result} = await readRemoteResult(file, ref.serverRef, pull, {signal, onProgress});
      if (netlist ? kind !== "netlist" : kind !== ref.kind || !["aig","level"].includes(kind)) unavailable();
      if (result.identity.fingerprint !== ref.identity.fingerprint || result.identity.size !== ref.identity.size) unavailable();
      restored.push(result);
    } catch (error) {
      if (netlist || signal?.aborted || error.name === "AbortError") throw error;
      restored.push({error});
    } finally {
      if (file?.source?.id) {
        // The service also expires an abandoned recovery. Never hide a read error.
        await call("restore-close", {id:ref.serverRef,inputId:file.source.id}).catch(() => {});
      }
    }
  }
  signal?.throwIfAborted();
  return restored;
}
