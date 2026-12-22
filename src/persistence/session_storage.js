import { decodeSessionSnapshot, FILE_SESSION_VERSION, sessionVersion } from "./session_codec.js";
import { readSessionView, saveSessionView } from "./session_view_storage.js";

export const SESSION_STATE_KEY = "netlistGraphBuilder.session.v2";
export const FILE_SESSION_STATE_KEY = "netlistGraphBuilder.session.v3";
export const LEGACY_SESSION_STATE_KEY = "netlistGraphBuilder.session.v1";
export const UNSAVED_SESSION_KEY = "netlistGraphBuilder.session.unsaved";

// The last good snapshot stays intact. Even a same-name replacement must not
// make either that snapshot or a v1 fallback look like the latest session.
export function markSessionUnsaved(error, fileName, storage) {
  try {
    const target = arguments.length > 2 ? storage : globalThis.sessionStorage;
    const name = typeof fileName === "string" ? fileName.slice(0, 120) : "";
    try { target.setItem(UNSAVED_SESSION_KEY, "!" + name); }
    catch { target.setItem(UNSAVED_SESSION_KEY, "!"); }
    return { ok: false, error, marked: true };
  } catch {
    // Storage can be completely disabled. Keep the original failure for Log.
    return { ok: false, error, marked: false };
  }
}

export function loadSessionStateResult(storage) {
  let encoded;
  try {
    const target = arguments.length > 0 ? storage : globalThis.sessionStorage;
    if (!target || typeof target.getItem !== "function") throw new Error("Session storage is unavailable");
    const files = target.getItem(FILE_SESSION_STATE_KEY);
    encoded = files || target.getItem(SESSION_STATE_KEY) || target.getItem(LEGACY_SESSION_STATE_KEY);
    const snapshot = encoded && decodeSessionSnapshot(encoded);
    if (snapshot && Boolean(files) !== (snapshot.version === FILE_SESSION_VERSION))
      throw new Error("Unexpected session storage version");
    const { value, viewError } = snapshot ? readSessionView(target, snapshot) : { value: null };
    const marker = target.getItem(UNSAVED_SESSION_KEY);
    const result = marker?.startsWith("!") ? { ok: true, value: null, previous: value, unsavedName: marker.slice(1) }
      : { ok: true, value };
    return viewError ? { ...result, viewError } : result;
  } catch (error) {
    return { ok: false, value: null, error, ...(encoded && { unreadable: true }) };
  }
}

export function saveSessionStateResult(snapshot, storage) {
  let target;
  try {
    target = arguments.length > 1 ? storage : globalThis.sessionStorage;
    if (!target || typeof target.setItem !== "function") throw new Error("Session storage is unavailable");
    const files = sessionVersion(snapshot) === FILE_SESSION_VERSION;
    saveSessionView(target, files ? FILE_SESSION_STATE_KEY : SESSION_STATE_KEY, snapshot);
    // Switch formats only after the complete replacement succeeds. A quota
    // failure must leave the previous base and its view available together.
    const obsolete = files ? SESSION_STATE_KEY : FILE_SESSION_STATE_KEY;
    if (target.getItem?.(obsolete)) {
      if (target.removeItem) {
        target.removeItem(obsolete);
        target.removeItem("netlistGraphBuilder.session.view.v" + (files ? 2 : 3));
      } else target.setItem(obsolete, "");
    }
    if (target.removeItem) target.removeItem(UNSAVED_SESSION_KEY);
    else if (target.getItem?.(UNSAVED_SESSION_KEY)?.startsWith("!")) target.setItem(UNSAVED_SESSION_KEY, "");
    return { ok: true };
  } catch (error) {
    return markSessionUnsaved(error, snapshot?.sourceLabel, target);
  }
}

// Preserve the value/bool API for callers that do not need diagnostics.
export function loadSessionState(...args) {
  return loadSessionStateResult(...args).value;
}

export function saveSessionState(...args) {
  return saveSessionStateResult(...args).ok;
}
