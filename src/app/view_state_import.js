import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { cloneGraphOverrides } from "../domains/netlist/graph_overrides.js";
import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { normalizeViewportFrame } from "../foundation/viewport_frame.js";
import { getReframedViewportTransform, svgViewportComponents } from "../foundation/viewport.js";

export const SINGLE_VIEW_STATE_FIELDS = Object.freeze([
  "transform", "viewportFrame", "layoutPolicy", "presentationPolicy", "nodePositions", "nodeSizes", "graphOverrides"
]);
export const COMPARE_VIEW_STATE_FIELDS = Object.freeze(["transforms", "viewportFrames", "presentationPolicies", "nodePositions", "nodeSizes", "graphOverrides"]);

export function normalizeNetlistLayoutCommand(command) {
  const policy = command.layoutPolicy;
  // Keep explicit command validation at the command owner; archive imports may
  // be tolerant, but malformed commands must not silently reset the policy.
  if (command.type !== "layout.policy.set" || !policy || typeof policy !== "object" || Array.isArray(policy)) return command;
  return { ...command, layoutPolicy: normalizeLayoutPolicy(policy) };
}

// Decode legacy snapshot fields only at an explicit import boundary. Normal
// commands consume ViewSession values and never reconstruct them from projections.
export function importViewState(value = {}, current = {}) {
  const patch = {};
  if (value.viewport !== undefined || value.transform !== undefined) patch.viewport = value.viewport ?? value.transform;
  if (Object.hasOwn(value, "viewportFrame")) patch.viewportFrame = value.viewportFrame == null
    ? value.viewportFrame : normalizeViewportFrame(value.viewportFrame);
  if (value.layoutPolicy !== undefined) patch.layoutPolicy = normalizeLayoutPolicy(value.layoutPolicy);
  if (value.presentationPolicy !== undefined) patch.presentationPolicy = value.presentationPolicy;
  if (value.overrides !== undefined || ["nodePositions", "nodeSizes", "graphOverrides"].some((key) => value[key] !== undefined)) {
    const source = value.overrides === null ? {} : value.overrides || { ...current.overrides, ...value };
    patch.overrides = {
      nodePositions: new Map(source.nodePositions || []),
      nodeSizes: new Map(source.nodeSizes || []),
      graphOverrides: cloneGraphOverrides(source.graphOverrides)
    };
  }
  return immutableSnapshot(patch);
}

const EMPTY_STATE = immutableSnapshot({ viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null, layoutPolicy: {}, presentationPolicy: {},
  overrides: { nodePositions: new Map(), nodeSizes: new Map(), graphOverrides: cloneGraphOverrides() } });

export function initialViewState(value = {}) {
  return immutableSnapshot({ ...EMPTY_STATE, ...importViewState(value) });
}

export function projectViewState(state, session) {
  state.transform = session.viewport;
  state.viewportFrame = session.viewportFrame;
  state.layoutPolicy = session.layoutPolicy;
  state.presentationPolicy = session.presentationPolicy;
  const overrides = session.overrides || EMPTY_STATE.overrides;
  state.nodePositions = overrides.nodePositions;
  state.nodeSizes = overrides.nodeSizes;
  state.graphOverrides = overrides.graphOverrides;
}

export function compareSideViewState(value, side) {
  return {
    ...(value.presentationPolicies?.[side] ? { presentationPolicy: value.presentationPolicies[side] } : {}),
    ...(value.transforms?.[side] ? { viewport: value.transforms[side] } : {}),
    ...(value.viewportFrames && Object.hasOwn(value.viewportFrames, side) ? { viewportFrame: value.viewportFrames[side] } : {}),
    ...(value.overrides?.[side] ? { overrides: value.overrides[side] } : {}),
    ...Object.fromEntries(["nodePositions", "nodeSizes", "graphOverrides"].filter((key) => value[key]?.[side] !== undefined)
      .map((key) => [key, value[key][side]]))
  };
}

export function projectCompareViewState(compare, side, session) {
  const overrides = session.overrides || EMPTY_STATE.overrides;
  compare.transforms = Object.freeze({ ...compare.transforms, [side]: session.viewport });
  compare.viewportFrames = Object.freeze({ ...compare.viewportFrames, [side]: session.viewportFrame });
  compare.presentationPolicies = Object.freeze({ ...compare.presentationPolicies, [side]: session.presentationPolicy });
  for (const key of ["nodePositions", "nodeSizes", "graphOverrides"]) {
    compare[key] = Object.freeze({ ...compare[key], [side]: overrides[key] });
  }
}

// Archive entry point only: a camera without a frame has the old zero-origin
// reference; absence of both is an unsaved/pending camera and starts with Fit.
// Runtime imports/commands without frame metadata keep their current reference.
export function importArchivedViewport(value = {}) {
  const viewport = value.viewport ?? value.transform;
  if (viewport === undefined && !Object.hasOwn(value, "viewportFrame")) {
    return { viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null };
  }
  try {
    const viewportFrame = Object.hasOwn(value, "viewportFrame") ? normalizeViewportFrame(value.viewportFrame) : undefined;
    if (viewport === undefined) {
      const error = new RangeError("Saved viewport frame requires its camera transform");
      error.code = "viewport.frame-invalid";
      error.diagnostic = { field: "viewport", reason: "missing-camera" };
      throw error;
    }
    const camera = { x: Number(viewport?.x), y: Number(viewport?.y), scale: Number(viewport?.scale) };
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite) || camera.scale <= 0) {
      throw Object.assign(new RangeError("Saved camera must contain finite coordinates and a positive scale"), {
        code: "viewport.frame-invalid", diagnostic: { field: "viewport", reason: "invalid-camera" } });
    }
    svgViewportComponents(camera);
    if (viewportFrame) getReframedViewportTransform({ transform: camera,
      previousViewBox: viewportFrame.viewBox, nextViewBox: viewportFrame.viewBox,
      previousViewport: viewportFrame.viewportSize, nextViewport: viewportFrame.viewportSize });
    return { viewport: camera, viewportFrame };
  } catch (error) {
    return { viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null,
      warning: { code: "viewport.frame-invalid", error, outcome: "fit" } };
  }
}
