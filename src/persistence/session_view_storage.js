import { SESSION_CODEC_VERSION, decodeSessionSnapshot, encodeSessionSnapshot } from "./session_codec.js";

// A source replacement always commits ONE self-contained v2 entry. A view
// update writes ONE smaller entry tied to that exact base. No staging copy
// of a large source has to coexist with the previous copy under quota.
const VIEW_KEY = "netlistGraphBuilder.session.view.v2";
const MIN_SOURCE_CHARS = 64 * 1024;
const bases = new WeakMap();

function remember(target, id, { source, sourceFiles, sourceLabel, documentId }) {
  bases.set(target, { id, source, sourceLabel, documentId: documentId ?? null,
    files: sourceFiles?.map(({ name, text }) => ({ name, text })) || [] });
}

function sameSource(base, { source, sourceFiles, sourceLabel, documentId }) {
  return base && base.source === source && base.sourceLabel === sourceLabel && base.documentId === (documentId ?? null) &&
    base.files.length === (sourceFiles?.length || 0) &&
    base.files.every(({ name, text }, i) => name === sourceFiles[i].name && text === sourceFiles[i].text);
}

export function saveSessionView(target, baseKey, snapshot) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("Session snapshot is required");
  const { source, sourceFiles, sessionBaseId: _reserved, ...view } = snapshot;
  const large = (source?.length || 0) + (sourceFiles?.reduce((n, file) => n + file.text.length, 0) || 0) >= MIN_SOURCE_CHARS;
  const base = bases.get(target);
  // Confirm that the tab still owns this generation, even if storage was
  // cleared externally. No decoding, hashing or source serialization here.
  if (large && sameSource(base, snapshot) &&
      target.getItem?.(baseKey)?.startsWith(`{"sessionBaseId":"${base.id}"`)) {
    target.setItem(VIEW_KEY, encodeSessionSnapshot({ sessionBaseId: base.id, ...view }));
    return;
  }
  const id = large ? globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}` : undefined;
  target.setItem(baseKey, encodeSessionSnapshot({ sessionBaseId: id, ...view, source, sourceFiles }));
  if (id) remember(target, id, snapshot);
  else bases.delete(target);
  // If the tab closes between these calls the previous view cannot apply.
  if (base) target.removeItem?.(VIEW_KEY);
}

export function readSessionView(target, snapshot) {
  const { sessionBaseId: id, ...value } = snapshot;
  if (!id || typeof id !== "string") return { value };
  remember(target, id, value);
  try {
    const encoded = target.getItem(VIEW_KEY);
    if (encoded == null) return { value };
    const view = JSON.parse(encoded);
    if (typeof view?.sessionBaseId === "string" && view.sessionBaseId !== id) return { value };
    if (view?.sessionBaseId !== id || view.version !== SESSION_CODEC_VERSION ||
        "source" in view || "sourceFiles" in view || view.sourceLabel !== value.sourceLabel ||
        (view.documentId ?? null) !== value.documentId || (value.moduleName && !view.moduleName)) {
      throw new Error("Invalid saved session view");
    }
    const restored = decodeSessionSnapshot({ ...view, sourceIdentity: value.sourceIdentity });
    delete restored.sessionBaseId;
    return { value: { ...restored, source: value.source, ...(value.sourceFiles && { sourceFiles: value.sourceFiles }) } };
  } catch (viewError) {
    return { value, viewError };
  }
}
