import { decodeSessionSnapshot } from "./session_codec.js";
import { readSessionView, saveSessionView } from "./session_view_storage.js";

export const SESSION_STATE_KEY = "netlistGraphBuilder.session.v2";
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
    encoded = target.getItem(SESSION_STATE_KEY) || target.getItem(LEGACY_SESSION_STATE_KEY);
    const { value, viewError } = encoded ? readSessionView(target, decodeSessionSnapshot(encoded)) : { value: null };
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
    saveSessionView(target, SESSION_STATE_KEY, snapshot);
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
