import { AIG_IMPORT_LIMITS, requireAig } from "./aig_diagnostics.js";
import { AIG_NORMALIZATION_VERSION, isAigNormalizationVersion } from "../../contracts/aig_identity.js";
import { blifNumberSuffix } from "./blif_signal_name.js";
import { createAigTreeSymmetry } from "./aig_symmetry.js";
import { createAigRefinement } from "./aig_refinement.js";
import { createSharedSymmetry } from "./aig_shared_symmetry.js";
export { AIG_NORMALIZATION_VERSION } from "../../contracts/aig_identity.js";

// BLIF definitions have unique IDs, including the synthetic XOR terms.
// Capture the defining ID before folding aliases or deriving display labels.
// This keeps all independent ANDs and needs no search over permutations.
export function normalizeAig(raw, options = {}) {
  const context = { format: raw.format, name: options.name };
  const normalizationVersion = raw.format === "blif" ? options.normalizationVersion ?? AIG_NORMALIZATION_VERSION : 1;
  requireAig(isAigNormalizationVersion(normalizationVersion), "Unsupported AIG identity version", context, {}, "aig.identity-version");
  const byName = normalizationVersion === AIG_NORMALIZATION_VERSION;
  requireAig(raw.nodes.length + raw.outputs.length <= AIG_IMPORT_LIMITS.objects, "AIG object count exceeds the 100000-object import limit", context);
  const bySource = new Map(raw.nodes.map((node) => [node.id, node]));
  requireAig(bySource.size === raw.nodes.length, "Duplicate source object identity", context);
  const pending = new Map();
  const users = new Map(raw.nodes.map((node) => [node.id, []]));
  for (const node of raw.nodes) {
    // A simplified constant or literal still has to validate all input names
    // and combinational dependencies declared by its source table.
    const dependencies = node.declaredInputs || node.fanins.map((edge) => edge.source);
    for (const [slot, dependency] of dependencies.entries()) {
      if (!bySource.has(dependency)) {
        const { line, column } = node.inputPositions?.[slot] || node.fanins[slot] || node;
        requireAig(false, `Undefined signal '${dependency}' used by '${node.generatedFor || node.id}'`,
          context, { ...node, line, column }, "aig.undefined-input");
      }
      users.get(dependency).push(node.id);
    }
    pending.set(node.id, dependencies.length);
  }
  const queue = raw.nodes.filter((node) => pending.get(node.id) === 0).map((node) => node.id);
  const signals = new Map();
  const vertices = [];
  let constant = null;
  const vertex = (sourceId, value) => {
    const result = { index: vertices.length, sourceId, incoming: [], sourceRefs: [], ...value };
    if (byName) {
      result.serial = blifNumberSuffix(sourceId).replace(/^0+(?=\d)/, "");
      // Plain inputs precede the numbered signals, plain gates follow.
      result.nameGroup = result.serial ? 1 : value.kind === "pi" ? 0 : 2;
    }
    if (!byName || value.kind === "constant") result.outgoing = [];
    vertices.push(result);
    return result;
  };
  const connect = (driver, target, inverted, sourceRef) => {
    const edge = { source: driver.index, target: target.index, inverted, sourceRef };
    target.incoming.push(edge);
    driver.outgoing?.push(edge);
  };
  for (let offset = 0; offset < queue.length; offset++) {
    const node = bySource.get(queue[offset]);
    const literals = node.fanins.map((edge, slot) => {
      const source = signals.get(edge.source);
      const generatedFor = node.generatedFor || bySource.get(edge.source).generatedFor;
      return { vertex: source.vertex, inverted: source.inverted !== edge.inverted,
        sourceRef: { id: edge.source, targetId: node.id, slot, sourceInverted: edge.inverted, line: edge.line, column: edge.column,
          ...(generatedFor ? { generatedFor } : {}) } };
    });
    let signal;
    if (node.kind === "pi") signal = { vertex: vertex(node.id, { kind: "pi", label: node.label, level: 0 }), inverted: false };
    else if (node.kind === "constant") {
      requireAig(literals.length === 0, "Constant cannot have literal fanins: " + node.id, context, node);
      constant ||= vertex("", { kind: "constant", label: "0", level: 0 });
      signal = { vertex: constant, inverted: Boolean(node.value) };
    } else if (node.kind === "alias") {
      requireAig(literals.length === 1, "Alias requires exactly one literal: " + node.id, context, node);
      signal = { vertex: literals[0].vertex, inverted: literals[0].inverted };
    } else {
      requireAig(node.kind === "and" && literals.length === 2, `Invalid AND object '${node.id}'`, context, node);
      const result = vertex(node.id, { kind: "and", level: 1 + Math.max(...literals.map((literal) => literal.vertex.level)) });
      for (const literal of literals) connect(literal.vertex, result, literal.inverted, literal.sourceRef);
      signal = { vertex: result, inverted: Boolean(node.outputInverted) };
    }
    signal.vertex.sourceRefs.push({ id: node.id, label: node.label, line: node.line, column: node.column, inverted: signal.inverted,
      ...(node.kind === "alias" ? { alias: true } : {}),
      ...(node.generatedFor ? { generatedFor: node.generatedFor } : {}) });
    signals.set(node.id, signal);
    for (const user of users.get(node.id)) {
      const remaining = pending.get(user) - 1;
      pending.set(user, remaining);
      if (remaining === 0) queue.push(user);
    }
  }
  if (signals.size !== raw.nodes.length) {
    const node = raw.nodes.find((item) => !signals.has(item.id));
    requireAig(false, `Combinational cycle near '${node.generatedFor || node.id}'`, context, node, "aig.cycle");
  }
  for (const output of raw.outputs) {
    const signal = signals.get(output.source);
    requireAig(signal, `Undefined output signal '${output.source}'`, context, output);
    const result = vertex(output.id, { kind: "po", label: output.label, level: signal.vertex.level });
    result.sourceRefs.push({ id: output.id, label: output.label, line: output.line, column: output.column, inverted: false });
    const { line, column } = output.inputPosition || output;
    connect(signal.vertex, result, Boolean(signal.inverted !== output.inverted), { id: output.source, targetId: output.id,
      slot: 0, sourceInverted: output.inverted, line, column });
  }
  const active = vertices.filter((node) => node !== constant || node.outgoing.length > 0);
  for (const node of active) node.sourceRefs = sortRefs(node.sourceRefs);
  const order = byName ? active.sort(compareByName) : canonicalOrder(active, context, normalizationVersion === 2);
  const identities = new Map();
  let nodeNumber = 1;
  let outputNumber = 0;
  for (const node of order) identities.set(node.index, node.kind === "constant" ? "n0" : node.kind === "po" ? `po${outputNumber++}` : `n${nodeNumber++}`);
  // Serial numbers need not follow dependencies. Keep the public node list
  // topological even when a gate's source number precedes one of its inputs.
  if (byName) order.sort((a, b) => kindOrder(a) - kindOrder(b) || a.level - b.level);
  const nodes = [];
  const edges = [];
  for (const node of order) {
    const id = identities.get(node.index);
    nodes.push({ id, kind: node.kind, label: node.kind === "and" ? id.slice(1) : node.label, level: node.level, sourceRefs: node.sourceRefs });
    const incoming = [...node.incoming].sort((first, second) => compare(identities.get(first.source), identities.get(second.source)) || Number(first.inverted) - Number(second.inverted));
    incoming.forEach((edge, slot) => edges.push({ id: `${id}:${slot}`, source: identities.get(edge.source), target: id, slot, inverted: edge.inverted, sourceRefs: [{ ...edge.sourceRef, inverted: edge.inverted }] }));
  }
  const provenance = [...signals].map(([id, signal]) => ({ id, nodeId: identities.get(signal.vertex.index) || null, inverted: signal.inverted, label: bySource.get(id).label, line: bySource.get(id).line, column: bySource.get(id).column })).sort((first, second) => compare(first.id, second.id));
  return { normalizationVersion, nodes, edges, provenance };
}

function compareByName(first, second) {
  // Numbered inputs and gates share a sequence regardless of prefix.
  // Compare decimal strings exactly, including numbers beyond safe integers.
  return first.nameGroup - second.nameGroup ||
    first.serial.length - second.serial.length || compare(first.serial, second.serial) ||
    (!first.serial && first.level - second.level) || compare(first.sourceId, second.sourceId);
}

// ABC DOT v1 and saved BLIF v1/v2 references need the original structural
// order. New BLIF inputs never enter the symmetry search or its work budget.
function canonicalOrder(active, context, stableSourceTies) {
  const topological = [...active].sort((first, second) => first.level - second.level || kindOrder(first) - kindOrder(second));
  const forward = new Map();
  const reverse = new Map();
  let serial = 0;
  // Assign exact, compressed signatures by layer: deep chains never build
  // exponentially long structural strings or consume the JS recursion stack.
  for (const layer of layers(topological)) {
    const keys = layer.map((node) => node.kind === "and" ? JSON.stringify(node.incoming.map((edge) => [forward.get(edge.source), edge.inverted]).sort(tupleCompare)) : JSON.stringify([node.kind, node.label]));
    const ids = new Map([...new Set(keys)].sort(compare).map((key) => [key, serial++]));
    layer.forEach((node, index) => forward.set(node.index, ids.get(keys[index])));
  }
  serial = 0;
  for (const layer of layers([...topological].reverse())) {
    const keys = layer.map((node) => JSON.stringify([node.kind === "po" ? node.label : null, node.outgoing.map((edge) => [reverse.get(edge.target), forward.get(edge.target), edge.inverted]).sort(tupleCompare)]));
    const ids = new Map([...new Set(keys)].sort(compare).map((key) => [key, serial++]));
    layer.forEach((node, index) => reverse.set(node.index, ids.get(keys[index])));
  }
  let work = 0;
  const cost = active.length + active.reduce((sum, node) => sum + node.incoming.length, 0);
  const consume = (amount = cost) => {
    work += amount;
    if (work > AIG_IMPORT_LIMITS.normalizationWork) requireAig(false,
      "AIG canonical identity work budget exceeded; reduce unresolved symmetric branches", context,
      { work, limit: AIG_IMPORT_LIMITS.normalizationWork, nodes: active.length }, "aig.identity-budget");
  };
  const compress = (keys) => {
    const ids = new Map([...new Set(keys.values())].sort(compare).map((key, index) => [key, index]));
    return new Map([...keys].map(([id, key]) => [id, ids.get(key)]));
  };
  const initial = compress(new Map(active.map((node) => [node.index, JSON.stringify([node.kind, node.level, forward.get(node.index), reverse.get(node.index)])])));
  // Equal structural codes can describe different representatives of an
  // automorphism. Source identity breaks only that final tie, so reordering
  // declarations cannot exchange their labels or stored selection targets.
  // References are already sorted; do not include source positions or labels.
  const sourceKeys = stableSourceTies ? new Map(active.map((node) => [node.index, JSON.stringify(node.sourceRefs.map((ref) => ref.id))])) : null;
  const refine = createAigRefinement(active, consume);
  const stack = [{ seed: initial }];
  let best = null;
  let symmetry, pruned = false;
  // A later leaf may have a smaller structural code. Only recover the
  // optimal source binding when the winning code is known or tied.
  function resolved(leaf) {
    if (!pruned || !sourceKeys) return leaf.order;
    return leaf.minimum ??= symmetry.minimumOrder(leaf.order, leaf.colors);
  }
  while (stack.length) {
    const branch = stack.pop();
    const colors = refine(branch.seed, branch.pinned, branch.unique);
    const cells = new Map();
    for (const node of active) {
      const color = colors.get(node.index);
      if (!cells.has(color)) cells.set(color, []);
      cells.get(color).push(node);
    }
    const cell = [...cells].sort((first, second) => first[0] - second[0]).find(([, group]) => group.length > 1 && !areTwins(group))?.[1];
    if (cell) {
      let unique = 0;
      for (const color of colors.values()) unique = Math.max(unique, color + 1);
      if (!symmetry) {
        const shared = [...cells.values()].some(group => group.length > 1 && group[0].outgoing.length > 1);
        symmetry = (!shared && sourceKeys && createAigTreeSymmetry(topological, sourceKeys, consume)) ||
          createSharedSymmetry(active, colors, sourceKeys, consume, refine);
      }
      const choices = symmetry.representatives(cell, colors);
      if (choices.length < cell.length) pruned = true;
      // Siblings share their immutable parent. Refinement reads the single
      // override directly, so queuing a branch no longer copies the graph.
      consume(choices.length);
      for (const node of choices) stack.push({ seed: colors, pinned: node.index, unique });
      continue;
    }
    const order = [...active].sort((first, second) => kindOrder(first) - kindOrder(second) || first.level - second.level || (first.kind === "pi" || first.kind === "po" ? compare(first.label, second.label) : colors.get(first.index) - colors.get(second.index)) || compare(first.sourceRefs[0]?.id || "", second.sourceRefs[0]?.id || ""));
    const positions = new Map(order.map((node, index) => [node.index, index]));
    const code = JSON.stringify(order.map((node) => [node.kind, node.label || "", node.incoming.map((edge) => [positions.get(edge.source), edge.inverted]).sort(tupleCompare)]));
    if (best && code > best.code) continue;
    const candidate = { code, order, colors };
    if (!best || code < best.code || sourceKeys && compareSourceOrders(resolved(candidate), resolved(best), sourceKeys) < 0)
      best = candidate;
  }
  return resolved(best);
}

function compareSourceOrders(first, second, sourceKeys) {
  for (let index = 0; index < first.length; index++) {
    const difference = compare(sourceKeys.get(first[index].index), sourceKeys.get(second[index].index));
    if (difference) return difference;
  }
  return 0;
}

function areTwins(group) {
  const key = (node) => JSON.stringify([node.incoming.map((edge) => [edge.source, edge.inverted]).sort(tupleCompare), node.outgoing.map((edge) => [edge.target, edge.inverted]).sort(tupleCompare)]);
  const first = key(group[0]);
  return group.every((node) => key(node) === first);
}

function layers(nodes) {
  const result = [];
  let previous = "";
  for (const node of nodes) {
    const key = `${node.level}:${kindOrder(node)}`;
    if (key !== previous) { result.push([]); previous = key; }
    result.at(-1).push(node);
  }
  return result;
}

function kindOrder(node) { return { constant: 0, pi: 1, and: 2, po: 3 }[node.kind]; }
function compare(first, second) { return first < second ? -1 : first > second ? 1 : 0; }
function tupleCompare(first, second) { return compare(JSON.stringify(first), JSON.stringify(second)); }
function sortRefs(refs) { return [...refs].sort((first, second) => compare(first.id, second.id)); }
