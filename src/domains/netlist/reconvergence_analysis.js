import { createOrderedStructureIndex } from "../../analysis/structure_index.js";
import { normalizeStructurePolicy } from "../../analysis/structure_policy.js";
import { findReconvergence } from "../../analysis/reconvergence.js";

const rules = {
  canBranch: (node) => ["input", "driver", "assign"].includes(node.role),
  canVisit: () => true,
  canMerge: (node) => node.role === "gate",
  stepCost: (node) => Number(node.role === "gate")
};

export function createNetlistStructureIndex(model) {
  const outgoing = new Map(), degree = new Map(), level = new Map();
  for (const node of model.nodes) {
    outgoing.set(node.id, []); degree.set(node.id, 0); level.set(node.id, 0);
  }
  for (const edge of model.edges) {
    outgoing.get(edge.source).push(edge.target);
    degree.set(edge.target, degree.get(edge.target) + 1);
  }
  const ready = model.nodes.filter((node) => !degree.get(node.id)).map((node) => node.id);
  function release(id, excluded) {
    for (const target of outgoing.get(id)) {
      if (excluded?.has(target)) continue;
      if (!excluded) level.set(target, Math.max(level.get(target), level.get(id) + 1));
      degree.set(target, degree.get(target) - 1);
      if (!degree.get(target)) ready.push(target);
    }
  }
  let next = 0;
  while (next < ready.length) release(ready[next++]);
  const reasons = new Set(model.reasons);
  if (ready.length !== model.nodes.length) {
    reasons.add("combinational-cycle");
    // Kahn's remainder includes every downstream gate. Cut only the vertices
    // in cycles so independent paths below a feedback input are still provable.
    const cyclic = cycleMembers(outgoing, degree);
    for (const id of cyclic) release(id, cyclic);
    while (next < ready.length) release(ready[next++]);
  }
  const resolved = new Set(ready);
  const nodes = model.nodes.filter((node) => resolved.has(node.id)).map((node) => ({ ...node, level: level.get(node.id) }));
  const edges = model.edges.filter((edge) => resolved.has(edge.source) && resolved.has(edge.target));
  return { ...createOrderedStructureIndex({ nodes, edges }), reasons: [...reasons].sort() };
}

// Iterative Tarjan traversal. Both a feedback loop and its downstream cone can
// be much deeper than the JavaScript call stack.
function cycleMembers(outgoing, degree) {
  const visited = new Map(), pending = [], active = [], cyclic = new Set();
  function enter(id) {
    const frame = { id, rank: visited.size, low: visited.size, next: 0, active: true };
    visited.set(id, frame);
    pending.push(frame);
    active.push(frame);
  }
  for (const [id, remaining] of degree) {
    if (!remaining || visited.has(id)) continue;
    enter(id);
    while (pending.length) {
      const current = pending.at(-1), targets = outgoing.get(current.id);
      if (current.next < targets.length) {
        const target = targets[current.next++];
        if (target === current.id) cyclic.add(target);
        const seen = visited.get(target);
        if (!seen) enter(target);
        else if (seen.active) current.low = Math.min(current.low, seen.rank);
        continue;
      }
      pending.pop();
      const parent = pending.at(-1);
      if (parent) parent.low = Math.min(parent.low, current.low);
      if (current.low !== current.rank) continue;
      const multiple = active.at(-1) !== current;
      let member;
      do {
        member = active.pop();
        member.active = false;
        if (multiple) cyclic.add(member.id);
      } while (member !== current);
    }
  }
  return cyclic;
}

export function analyzeNetlistReconvergence(index, options = {}) {
  const reconvergence = findReconvergence(index, normalizeStructurePolicy(options), rules);
  const reasons = [...new Set([...index.reasons, ...reconvergence.reasons])].sort();
  const status = reasons.length ? "partial" : "complete";
  return { status, reconvergence: { ...reconvergence, status, reasons } };
}
