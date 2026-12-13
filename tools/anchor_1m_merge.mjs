import { createHash } from "node:crypto";

// Dedicated offline load hook. Count copies in the producing loops and
// distinguish retargeted records from equal copies of their input.
export function instrumentMerge({ before, after, replace }) {
  before("const index = validateMergeInput(input);", "const __op = __details.beginMerge(), __m = __op.row;");
  after("const index = validateMergeInput(input);", `
    Object.assign(__m, { nodes: input.nodes.length, ports: index.portCount, edges: input.edges.length,
      chains: input.chains.length });
    __op.step("preValidateMs");`);
  replace("input.nodes.map((node) => [node.id, { ...node, ports: node.ports.map((port) => ({ ...port })) }])", `
    input.nodes.map((node) => {
      const entry = [node.id, { ...node, ports: node.ports.map((port) => ({ ...port })) }];
      __m.copiedNodes++;
      __m.copiedPorts += entry[1].ports.length;
      return entry;
    })`);
  before("const netByDummy = new IdMap", '__op.step("nodeIndexMs");');
  before("netByDummy.set(node.id,", "__m.dummies++;");
  before("let connectivity;", '__op.step("lineageMs");');
  before("const parent = new Uint32Array", `
    __op.row.connectivityBuilt = 1;
    __op.step("precheckMs");`);
  replace("function portConnectivity(input, nodes, { portCount, portSlot })",
    "function portConnectivity(input, nodes, { portCount, portSlot }, __op)");
  replace("portConnectivity(input, nodes, index)", "portConnectivity(input, nodes, index, __op)");
  before("function root(id) {", `
    __op.row.connectivityBytes = parent.byteLength + rank.byteLength;
    __op.step("connectivityIndexMs");`);
  before("union(edge.sourcePortId, edge.targetPortId);", "__op.row.connectedEdges++;");
  replace("if (node.kind === 'long_edge') union(node.ports[0].id, node.ports[1].id);",
    "if (node.kind === 'long_edge') { __op.row.connectedDummies++; union(node.ports[0].id, node.ports[1].id); }");
  before("return { root, opposite };", '__op.step("connectivityMs");');
  before("if (sameNet && connectivity.root(", "if (sameNet) __op.candidate(previous.id, current.id);");
  replace("&& keepsOwner(current, previous)", "&& __op.owner(keepsOwner, current, previous)");
  before("representatives.set(id, previous.id);", "__m.merged++;");
  before("const ports = new IdMap", `
    if (!connectivity) {
      __m.connectivityBuilt = __m.connectivityMs = __m.connectivityIndexMs = 0;
      __op.step("precheckMs");
    }
    __op.step("candidateMs");`);
  before("const edges = input.edges.map", '__op.step("portIndexMs");');
  replace("portReplacements.get(edge.sourcePortId)", "portReplacements.get(__source = edge.sourcePortId)");
  replace("portReplacements.get(edge.targetPortId)", "portReplacements.get(__target = edge.targetPortId)");
  before("const sourcePortId = portReplacements", "let __source, __target;");
  before("return { ...edge, sourcePortId, targetPortId,", `
    __m.copiedEdges++;
    if (sourcePortId !== __source || targetPortId !== __target) __m.changedEdges++;`);
  replace(`const chains = input.chains.map((chain) => ({ ...chain,
    dummyNodeIds: chain.dummyNodeIds.map((id) => representatives.get(id) ?? id) }));`, `
    __op.step("edgeMs");
    const chains = input.chains.map((chain) => {
      let changed = false;
      const copy = { ...chain, dummyNodeIds: chain.dummyNodeIds.map(id => {
        const replacement = representatives.get(id) ?? id;
        if (replacement !== id) changed = true;
        return replacement;
      }) };
      __m.copiedChains++;
      if (changed) __m.changedChains++;
      return copy;
    });
    __op.step("chainMs");`);
  before("validateProperGraph(result);", '__op.step("assembleMs");');
  after("validateProperGraph(result);", '__op.step("postValidateMs");');
  replace("return freezeRecord(result);", `
    const __output = freezeRecord(result);
    __op.step("freezeMs");
    __details.merged(__op.finish(__output), __output);
    return __output;`);
}

export function beginMerge(onStage) {
  const candidates = createHash("sha256");
  const row = { dummies: 0, connectivityBytes: 0, connectedEdges: 0, connectedDummies: 0,
    candidates: 0, ownerChecks: 0, ownerMs: 0, merged: 0,
    copiedNodes: 0, copiedPorts: 0, copiedEdges: 0, copiedChains: 0, changedEdges: 0, changedChains: 0 };
  let start = performance.now();
  return {
    row,
    candidate(previous, current) {
      row.candidates++;
      candidates.update(JSON.stringify([previous, current]) + "\n");
    },
    finish(output) {
      const equivalences = createHash("sha256");
      for (const item of output.mergeEquivalences) equivalences.update(JSON.stringify(item) + "\n");
      return { ...row, candidateSha: candidates.digest("hex"), equivalenceSha: equivalences.digest("hex") };
    },
    step(key) {
      if (Object.hasOwn(row, key)) throw new Error("Duplicate merge measurement: " + key);
      row[key] = performance.now() - start;
      onStage?.("mergeHyperedgeDummies", { step: key, ...row });
      start = performance.now();
    },
    owner(test, current, previous) {
      const t = performance.now();
      const ok = test(current, previous);
      row.ownerMs += performance.now() - t;
      row.ownerChecks++;
      return ok;
    }
  };
}

export function checkMerge(row, result) {
  const counts = ["nodes", "ports", "edges", "chains", "candidates", "ownerChecks", "merged",
    "dummies", "connectivityBuilt", "connectivityBytes", "connectedEdges", "connectedDummies",
    "copiedNodes", "copiedPorts", "copiedEdges", "copiedChains", "changedEdges", "changedChains"];
  const times = ["preValidateMs", "nodeIndexMs", "precheckMs", "connectivityIndexMs", "connectivityMs", "lineageMs",
    "candidateMs", "ownerMs", "portIndexMs", "edgeMs", "chainMs", "assembleMs", "postValidateMs", "freezeMs"];
  if (times.some(k => !Number.isFinite(row[k]) || row[k] < 0) ||
      counts.some(k => !Number.isSafeInteger(row[k]) || row[k] < 0) || row.ownerMs > row.candidateMs ||
      row.connectivityBuilt !== Number(row.candidates > 0) ||
      row.connectivityBytes !== row.connectivityBuilt * row.ports * 5 ||
      row.connectedEdges !== row.connectivityBuilt * row.edges ||
      row.connectedDummies !== row.connectivityBuilt * row.dummies ||
      row.dummies > row.nodes || (row.connectivityBuilt && row.dummies < 2) ||
      ![row.candidateSha, row.equivalenceSha].every(s => /^[a-f0-9]{64}$/.test(s)) ||
      row.merged !== result.mergeEquivalences.length || row.merged !== row.nodes - result.nodes.length ||
      row.merged !== result.phaseData.mergedDummyCount || Boolean(row.merged) !== Boolean(row.changedChains) ||
      Boolean(row.merged) !== Boolean(row.changedEdges) ||
      row.merged > row.ownerChecks || row.ownerChecks > row.candidates ||
      row.copiedNodes !== row.nodes || row.copiedPorts !== row.ports ||
      row.copiedEdges !== row.edges || row.copiedChains !== row.chains ||
      row.changedEdges > row.copiedEdges || row.changedChains > row.copiedChains ||
      result.edges.length !== row.edges || result.chains.length !== row.chains) {
    throw new Error("Incomplete hyperedge merge measurement");
  }
}

// A weak membership test can check actual sharing without keeping a phase
// alive. Sample a bounded number of slots, never strings or graph references.
const arrays = ["nodes", "edges", "layers", "chains", "logicalEdges", "mergeEquivalences"];
export function markMerge(result) {
  const records = new WeakSet(arrays.map(k => result[k]));
  const n = result.nodes.length;
  const slots = n ? [...new Set([0, Math.floor(n / 2), n - 1])] : [];
  for (const i of slots) {
    const node = result.nodes[i];
    records.add(node);
    records.add(node.ports);
    if (node.ports.length) records.add(node.ports[0]);
  }
  return { records, slots };
}

export function sharedMerge(mark, input) {
  const { records, slots } = mark;
  const shared = { arrays: arrays.filter(k => records.has(input[k])), samples: slots.length,
    nodes: 0, portArrays: 0, ports: 0, sampledPorts: 0 };
  for (const i of slots) {
    const node = input.nodes[i];
    if (records.has(node)) shared.nodes++;
    if (records.has(node.ports)) shared.portArrays++;
    if (node.ports.length) {
      shared.sampledPorts++;
      if (records.has(node.ports[0])) shared.ports++;
    }
  }
  return shared;
}
