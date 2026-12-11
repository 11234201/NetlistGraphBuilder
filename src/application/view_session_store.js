import { normalizeShowPath } from "../contracts/show_path.js";
import { createObjectRef, isObjectRef, objectRefKey } from "../contracts/object_ref.js";
import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { normalizeViewQuery } from "../contracts/view_query.js";
import { normalizeViewportFrame, sameViewportFrames } from "../foundation/viewport_frame.js";

function requireId(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} is required`);
  return value;
}

export function createViewSession(value, { validateSelectionRef } = {}) {
  const documentId = requireId(value?.documentId, "View documentId");
  const unitId = requireId(value?.unitId, "View unitId");
  const focusedRootRefs = normalizeRefs(value.focusedRootRefs, documentId, unitId, "focusedRootRefs");
  const activeFocusedRootRef = normalizeRef(value.activeFocusedRootRef, documentId, unitId, "activeFocusedRootRef");
  const selectedObjectRef = normalizeRef(value.selectedObjectRef, documentId, unitId, "selectedObjectRef",
    ref => validateSelectionRef?.(ref, value) === true);
  if (activeFocusedRootRef && !focusedRootRefs.some((ref) => objectRefKey(ref) === objectRefKey(activeFocusedRootRef))) {
    throw new Error("View activeFocusedRootRef must be one of focusedRootRefs");
  }
  return Object.freeze({
    sessionId: requireId(value?.sessionId, "View sessionId"),
    documentId,
    domainId: requireId(value?.domainId, "View domainId"),
    unitId,
    sessionRevision: normalizeRevision(value.sessionRevision, "sessionRevision"),
    computationRevision: normalizeRevision(value.computationRevision, "computationRevision"),
    ...normalizeViewQuery(value),
    showPath: normalizeShowPath(value.showPath),
    focusedRootRefs,
    activeFocusedRootRef,
    selectedObjectRef,
    layoutPolicy: normalizeRecord(value.layoutPolicy, "layoutPolicy"),
    presentationPolicy: normalizeRecord(value.presentationPolicy, "presentationPolicy"),
    overrides: immutableSnapshot(value.overrides || null),
    viewport: normalizeViewport(value.viewport),
    // undefined is an internal pending legacy import; a fresh session uses null.
    viewportFrame: Object.hasOwn(value, "viewportFrame")
      ? value.viewportFrame == null ? value.viewportFrame : immutableSnapshot(normalizeViewportFrame(value.viewportFrame))
      : null
  });
}

export function createViewSessionStore(initialSessions = []) {
  const sessions = new Map();
  const selectionValidators = new Map();
  for (const value of initialSessions) {
    const session = createViewSession(value);
    if (sessions.has(session.sessionId)) throw new Error(`Duplicate view session: ${session.sessionId}`);
    sessions.set(session.sessionId, session);
  }
  const listeners = new Set();
  const notify = (next, previous) => listeners.forEach((listener) => listener(next, previous));
  const update = (sessionId, decide, options = {}) => {
    const previous = sessions.get(sessionId);
    if (!previous) throw new Error(`Unknown view session: ${sessionId}`);
    const decision = decide(previous);
    if (!decision || decision === previous) return previous;
    const candidate = {
      ...previous,
      ...decision,
      sessionRevision: previous.sessionRevision + 1,
      computationRevision: previous.computationRevision + (options.invalidateComputation === false ? 0 : 1)
    };
    const validateSelectionRef = selectionValidators.get(sessionId);
    // Display provenance is transient. A viewport/layout publication must not
    // fail because the previous ROI selection disappeared with its graph.
    if (!Object.hasOwn(decision, "selectedObjectRef") && candidate.selectedObjectRef?.unitId !== candidate.unitId &&
        candidate.selectedObjectRef && validateSelectionRef?.(candidate.selectedObjectRef, candidate) !== true)
      candidate.selectedObjectRef = null;
    const next = createViewSession(candidate, { validateSelectionRef });
    if (next.sessionId !== previous.sessionId || next.documentId !== previous.documentId || next.domainId !== previous.domainId) {
      throw new Error("View session identity cannot change during update");
    }
    sessions.set(sessionId, next);
    notify(next, previous);
    return next;
  };
  return Object.freeze({
    setSelectionRefValidator(sessionId, validate) {
      requireId(sessionId, "View sessionId");
      if (typeof validate !== "function") throw new TypeError("Selection scope validator must be a function");
      selectionValidators.set(sessionId, validate);
      return () => { if (selectionValidators.get(sessionId) === validate) selectionValidators.delete(sessionId); };
    },
    create(value) {
      if (sessions.has(value?.sessionId)) throw new Error(`Duplicate view session: ${value.sessionId}`);
      const session = createViewSession(value, { validateSelectionRef: selectionValidators.get(value.sessionId) });
      sessions.set(session.sessionId, session);
      notify(session, null);
      return session;
    },
    get(sessionId) {
      return sessions.get(sessionId) || null;
    },
    require(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`Unknown view session: ${sessionId}`);
      return session;
    },
    update,
    updateViewport(sessionId, viewport, options = {}) {
      const previous = sessions.get(sessionId);
      if (!previous) throw new Error(`Unknown view session: ${sessionId}`);
      const normalized = normalizeViewport(viewport);
      const viewportFrame = Object.hasOwn(options, "viewportFrame")
        ? options.viewportFrame === null ? null : immutableSnapshot(normalizeViewportFrame(options.viewportFrame))
        : previous.viewportFrame;
      return sameViewport(previous.viewport, normalized) && sameViewportFrames(previous.viewportFrame, viewportFrame)
        ? previous
        : update(sessionId, () => ({ viewport: normalized, viewportFrame }), { invalidateComputation: false });
    },
    close(sessionId) {
      const previous = sessions.get(sessionId);
      if (!previous) return false;
      sessions.delete(sessionId);
      notify(null, previous);
      return true;
    },
    closeByDocument(documentId) {
      const matching = [...sessions.values()].filter((session) => session.documentId === documentId);
      for (const session of matching) {
        sessions.delete(session.sessionId);
        notify(null, session);
      }
      return matching.length;
    },
    list() {
      return [...sessions.values()];
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new Error("View session listener must be a function");
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  });
}

function normalizeRevision(value, label) {
  if (value === undefined || value === null) return 1;
  if (!Number.isInteger(value) || value < 1) throw new Error(`View ${label} must be a positive integer`);
  return value;
}

function normalizeRefs(values, documentId, unitId, label) {
  if (values !== undefined && !Array.isArray(values)) throw new Error(`View ${label} must be an array`);
  const refs = (values || []).map((value) => normalizeRef(value, documentId, unitId, label));
  const keys = refs.map(objectRefKey);
  if (new Set(keys).size !== keys.length) throw new Error(`View ${label} must not contain duplicates`);
  return Object.freeze(refs);
}

function normalizeRef(value, documentId, unitId, label, validateProjected = () => false) {
  if (value === undefined || value === null) return null;
  if (!isObjectRef(value)) throw new Error(`View ${label} must contain ObjectRef values`);
  const ref = createObjectRef(value);
  if (ref.documentId !== documentId || ref.unitId !== unitId && !validateProjected(ref)) {
    throw new Error(`View ${label} belongs to another document or unit`);
  }
  return ref;
}

function normalizeRecord(value, label) {
  const record = value ?? {};
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`View ${label} must be an object`);
  }
  return immutableSnapshot(record);
}

function normalizeViewport(value) {
  const source = value || { x: 0, y: 0, scale: 1 };
  const viewport = { x: Number(source.x), y: Number(source.y), scale: Number(source.scale) };
  if (!Object.values(viewport).every(Number.isFinite) || viewport.scale <= 0) {
    throw new Error("View viewport must be finite with a positive scale");
  }
  return Object.freeze(viewport);
}

function sameViewport(left, right) {
  return left.x === right.x && left.y === right.y && left.scale === right.scale;
}
