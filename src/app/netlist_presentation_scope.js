import { normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";

// Symbol preferences stay shared; connection projection belongs to each view.
export function scopedPresentationPolicy(shared, scoped) {
  return normalizeNetlistPresentationPolicy({ ...shared,
    connectionMode: scoped?.connectionMode ?? shared?.connectionMode });
}

export function comparePresentationPolicy(state, side) {
  return scopedPresentationPolicy(state.presentationPolicy, state.compare?.presentationPolicies?.[side]);
}

export function comparePresentationPolicies(state) {
  return Object.fromEntries(["left", "right"].map(side => [side, comparePresentationPolicy(state, side)]));
}

export function activePresentationPolicy(state) {
  const side = ["left", "right"].includes(state.compare?.activeSide) ? state.compare.activeSide
    : state.compare?.selectedSide === "right" ? "right" : "left";
  return state.compare?.active ? comparePresentationPolicy(state, side) : normalizeNetlistPresentationPolicy(state.presentationPolicy);
}
