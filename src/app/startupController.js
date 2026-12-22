import { normalizeStartupManifest, STARTUP_MANIFEST_VERSION } from "../persistence/startup_codec.js";
import { startupParameters } from "./startup_parameters.js";
import { fetchStartupIr, isPreparedStartup, startupToken } from "./startup_ir.js";

export { normalizeStartupManifest, STARTUP_MANIFEST_VERSION };
// Older hosts serve file bodies on the legacy manifest URL. Never probe it.
export const STARTUP_MANIFEST_ENDPOINT = "./__ngb_startup_target__.json";

export async function fetchStartupManifest(search, fetchImpl = globalThis.fetch, { signal, windowTarget = globalThis } = {}) {
  const parameters = startupParameters(search);
  if (parameters.get("startup") !== "1") return null;
  const token = startupToken(windowTarget);
  if (token != null) return fetchStartupIr(token, fetchImpl, signal);
  const response = await fetchImpl(STARTUP_MANIFEST_ENDPOINT, { cache: "no-store", ...(signal ? { signal } : {}) });
  if (response.status === 403 || response.status === 404)
    throw Object.assign(new Error("Incompatible startup file protocol. Restart the server."), {code:"UNAVAILABLE"});
  if (!response.ok) throw new Error(`Startup manifest request failed: HTTP ${response.status}`);
  const value = await response.json();
  if (value?.version === 2) throw Object.assign(
    new Error("Startup files require authorization. Reopen the launch link or reselect the files."), {code:"ACCESS_DENIED"});
  if (value?.inputs && Object.keys(value.inputs).length)
    throw Object.assign(new Error("Incompatible startup file protocol. Restart the server."), {code:"UNAVAILABLE"});
  return normalizeStartupManifest(value);
}

export async function executeStartupManifest(manifest, handlers, { signal } = {}) {
  const normalized = isPreparedStartup(manifest) ? manifest : normalizeStartupManifest(manifest);
  const invoke = (name, ...args) => {
    if (signal?.aborted) throw Object.assign(new Error("Startup import cancelled"), { name: "AbortError" });
    return handlers[name]?.(...args);
  };
  await invoke("configureTarget", normalized.target);
  for (const kind of ["cellConfig", "netlist"]) {
    const input = normalized.inputs[kind];
    if (input) await invoke(`load${capitalize(kind)}`, input, normalized.target);
  }
  await invoke("ensureDesign", normalized.target);
  if (normalized.inputs.timing) await invoke("loadTiming", normalized.inputs.timing, normalized.target);
  if (normalized.target.module) await invoke("selectModule", normalized.target.module);
  if (Array.isArray(normalized.target.focus)) {
    if (handlers.focusCells) await invoke("focusCells", normalized.target.focus);
    else for (const focus of normalized.target.focus) await invoke("focusCell", focus);
  } else if (normalized.target.focus) {
    await invoke("focusCell", normalized.target.focus);
  }
  await invoke("ready", normalized);
  return normalized;
}

function capitalize(value) {
  return value[0].toUpperCase() + value.slice(1);
}
