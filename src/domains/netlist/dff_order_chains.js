// A register bank is identified by physical one-bit Q connections first. The
// instance suffix is useful when synthesis has not retained a vector signal.
export function buildDffOrderChains(graph) {
  const registers = new Map(graph.nodes.filter((node) => node.kind === "cell" &&
    ((node.semanticGateKind ?? node.gateKind) === "dff" ||
      (node.operatorInfo?.family === "DFF" && node.operatorInfo.interfaceStatus === "verified")))
    .map((node) => [node.id, node]));
  if (registers.size < 2) return [];

  const signalGroups = new Map(), ambiguousSignals = new Set();
  for (const edge of graph.edges) {
    if (!registers.has(edge.source)) continue;
    const span = edge.signalSpan;
    if (!span || span.width !== 1 || span.left !== span.right ||
      !Number.isSafeInteger(span.left) || typeof span.signalId !== "string") continue;
    const key = span.signalId;
    if (!signalGroups.has(key)) signalGroups.set(key, new Map());
    const members = signalGroups.get(key), previous = members.get(edge.source);
    if (previous !== undefined && previous !== span.left) ambiguousSignals.add(key);
    else members.set(edge.source, span.left);
  }

  const instanceGroups = new Map();
  for (const node of registers.values()) {
    const match = /^(.*)\[([0-9]+)\]$/.exec(node.ref?.instance || "");
    if (!match || !match[1]) continue;
    const bit = Number(match[2]);
    if (!Number.isSafeInteger(bit)) continue;
    if (!instanceGroups.has(match[1])) instanceGroups.set(match[1], []);
    instanceGroups.get(match[1]).push({ nodeId: node.id, bit });
  }

  const candidates = [...signalGroups].map(([key, members]) => ({ source: 0, key,
    chain: ambiguousSignals.has(key) ? [] : orderedMembers([...members].map(([nodeId, bit]) => ({ nodeId, bit }))) }))
    .concat([...instanceGroups].map(([key, members]) => ({ source: 1, key, chain: orderedMembers(members) })))
    .filter((candidate) => candidate.chain.length > 1)
    .sort((a, b) => b.chain.length - a.chain.length || a.source - b.source ||
      compare(a.key, b.key));
  const used = new Set(), chains = [];
  for (const { chain } of candidates) {
    if (chain.some((id) => used.has(id))) continue;
    chains.push(chain);
    for (const id of chain) used.add(id);
  }
  return chains.sort((a, b) => compare(a[0], b[0]));
}

function orderedMembers(members) {
  const byNode = new Map();
  for (const { nodeId, bit } of members) {
    if (byNode.has(nodeId) && byNode.get(nodeId) !== bit) return [];
    byNode.set(nodeId, bit);
  }
  const seenBits = new Set();
  const ordered = [...byNode].map(([nodeId, bit]) => ({ nodeId, bit }))
    .sort((a, b) => a.bit - b.bit || compare(a.nodeId, b.nodeId));
  for (const { bit } of ordered) {
    if (seenBits.has(bit)) return [];
    seenBits.add(bit);
  }
  return ordered.map(({ nodeId }) => nodeId);
}

function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
