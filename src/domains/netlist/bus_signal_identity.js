import { describePinConnection } from "../../netlist/expression_graph.js";
import { getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { busRange, sliceBusSpan } from "./bus_terminal_ranges.js";
import { graphNetEdges, graphNodeIndex, incidentEdges } from "../../analysis/inspector_graph_index.js";

const indexes = new WeakMap();
const own = (table, id) => table && Object.hasOwn(table, id) ? table[id] : undefined;
const rangeWidth = r => Math.abs(r.right - r.left) + 1;
const indexed = (r, name) => name + (name.startsWith("\\") ? " " : "") +
  (r.left === r.right ? `[${r.left}]` : `[${r.left}:${r.right}]`);

function carriers(graph) {
  const prior = indexes.get(graph);
  if (prior && prior.edges === graph.edges && prior.nodes === graph.nodes &&
      prior.edgeCount === graph.edges?.length && prior.nodeCount === graph.nodes?.length) return prior.shared;
  const shared = new Map();
  for (const edge of graph.edges || []) {
    if (!edge.sourceBusNet || !edge.sharedAliasCarrier) continue;
    if (!shared.has(edge.sourceBusNet)) shared.set(edge.sourceBusNet, []);
    shared.get(edge.sourceBusNet).push(edge);
  }
  indexes.set(graph, { nodes: graph.nodes, edges: graph.edges, edgeCount: graph.edges?.length,
    nodeCount: graph.nodes?.length, shared });
  return shared;
}

function reference(graph, span) {
  const range = busRange(span);
  if (!range) return null;
  const facts = graph.signalConnections;
  const declared = own(facts?.signalRanges, range.signalId);
  const info = own(facts?.declarations, range.signalId);
  const name = info?.displayName || span.rootDisplayName || span.rootName || range.signalId;
  const scalar = !declared && range.left === 0 && range.right === 0 && !span.rootName;
  const label = scalar ? name : indexed(range, name);
  const canonical = scalar ? range.signalId : indexed(range, range.signalId);
  return { ...range, label, canonical, ...(info?.expressionResult ? { expression: true } : {}),
    ...(declared && (declared.msb !== range.left || declared.lsb !== range.right) ? { slice: true } : {}) };
}

function signal(graph, span) {
  const ref = reference(graph, span);
  if (!ref) return null;
  const queryRange = busRange(ref);
  return { title: ref.label, kind: ref.expression ? "Expression result" : ref.slice ? "Net slice" : "Net",
    primary: ref.expression ? null : queryRange, queryRange, copyName: ref.expression ? null : ref.label,
    segments: [] };
}

function segment(graph, edge, adapter, common) {
  const split = adapter?.gateKind === "split";
  const position = split ? edge.sourceSequencePosition : edge.targetSequencePosition;
  const width = edge.busWidth || edge.signalSpan?.width || 1;
  const span = common && sliceBusSpan({ ...common, width: rangeWidth(common) }, position, width);
  const source = graphNodeIndex(graph).get(edge.source);
  const op = source?.operatorInfo?.origin === "expression" && source.operatorInfo.source;
  const targetSpan = !split && span || edge.signalSpan;
  const sourceSpan = split && span || edge.sourceSignalSpan;
  const src = reference(graph, sourceSpan);
  const dst = reference(graph, targetSpan);
  let from = src?.label;
  if (!from) {
    if (source?.kind === "constant") from = source.ref?.displayName || source.label || edge.sourcePin;
    else if (source?.kind === "implicit") from = "Undriven";
    else if (op) from = op.expressionText || source.label;
    else if (source?.kind === "cell") from = [source.label, edge.sourcePin].filter(Boolean).join(".");
    else from = edge.connectionLabel || edge.label || source?.label;
  }
  const targetPin = adapter?.busAdapter.pin;
  const recipient = adapter && graphNodeIndex(graph).get(adapter.busAdapter.nodeId);
  const to = !split && adapter && !span && recipient?.kind === "cell"
    ? [recipient.ref?.instanceDisplayName || recipient.label, targetPin].filter(Boolean).join(".") : dst?.label;
  return { source: src, target: dst, position, width, from, to,
    ...(edge.sourceSequenceStep * edge.targetSequenceStep < 0 && { reversed: true }),
    ...(edge.net && { net: edge.net }) };
}

export function resolveSharedBusIdentity(graph, name) {
  if (!graph?.busProjection || !name) return null;
  const members = carriers(graph).get(name);
  if (!members || members.length < 2) return null;
  const first = members[0].sourceSignalSpan;
  if (!first || members.some(({ sourceSignalSpan: item }) => item?.signalId !== first.signalId ||
      item.left !== first.left || item.right !== first.right)) return null;
  const identity = signal(graph, first);
  if (identity) identity.segments = members.map(edge => segment(graph, edge));
  return identity;
}

export function resolveBusSignalIdentity(graph, edge) {
  if (!edge || !graph?.busProjection) return null;
  const byId = graphNodeIndex(graph);
  const adapter = byId.get(edge.busAdapterNodeId);
  const span = adapter ? edge.logicalSignalRange : edge.signalSpan;
  let identity = signal(graph, span);
  if (!adapter?.busAdapter) {
    if (identity) identity.segments = [segment(graph, edge)];
    return identity;
  }
  const { nodeId, pin } = adapter.busAdapter;
  const terminal = byId.get(nodeId);
  const actual = terminal?.ref?.pins?.find(p => (p.pinDisplayName || p.pin) === pin);
  const syntax = actual && getPinConnectionStructure(actual);
  if (!identity && ["concat", "repeat"].includes(syntax?.kind)) {
    const expression = describePinConnection(actual);
    const endpoint = [terminal.ref.instanceDisplayName || terminal.label, pin].filter(Boolean).join(".");
    identity = { title: adapter.gateKind === "join" ? endpoint + " ← " + expression : endpoint + " → " + expression,
      kind: "Concatenation", primary: null, copyName: expression, copyExpression: true };
  }
  identity ||= { title: edge.label, kind: "Display segment", primary: null, copyName: null };
  if (identity.kind === "Expression result") {
    const formula = terminal?.operatorInfo?.source?.expressionText;
    if (formula) Object.assign(identity, { copyName: formula, copyExpression: true });
  }
  identity.segments = incidentEdges(graph, adapter.id).filter(e => e.id !== edge.id)
    .map(branch => segment(graph, branch, adapter, span))
    .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || b.width - a.width ||
      (a.from || "").localeCompare(b.from || "") || (a.to || "").localeCompare(b.to || ""));
  return identity;
}

export function adapterTrunk(graph, node) {
  return node?.busAdapter && graph?.busProjection
    ? incidentEdges(graph, node.id).find(e => e.busAdapterNodeId === node.id) : null;
}

export function busAdapterNode(graph, trunk) {
  return graphNodeIndex(graph).get(trunk.busAdapterNodeId);
}

export function busSelection(graph, netName) {
  if (!graph?.busProjection) return null;
  const edges = graphNetEdges(graph, netName);
  const trunk = edges.find(edge => edge.busAdapterNodeId && edge.syntheticNet);
  if (trunk) return resolveBusSignalIdentity(graph, trunk);
  const shared = resolveSharedBusIdentity(graph, netName);
  if (shared) return shared;
  if (edges.length !== 1) return null;
  const edge = edges[0];
  const byId = graphNodeIndex(graph);
  if (!edge.busAdapterNodeId && !byId.get(edge.target)?.busAdapter && !byId.get(edge.source)?.busAdapter) return null;
  return resolveBusSignalIdentity(graph, edge);
}

// Keep display endpoints and logical coverage separate. A failed or partial
// query cannot certify a hole, and multiple disjoint drivers are legal.
export function withBusIdentity(inspection, identity, logical, graph) {
  if (!identity) return inspection;
  const { primary, queryRange } = identity;
  const facts = graph?.signalConnections;
  const declaration = own(facts?.declarations, primary?.signalId);
  const declared = own(facts?.signalRanges, primary?.signalId);
  const coverageRows = [];
  if (logical?.recordBudget) coverageRows.push(["Interval records",
    logical.recordBudget.stage === "query" ? "Query limit reached" : "Collection limit reached"]);
  if (declaration && declared) {
    coverageRows.push(["Declaration", indexed({ left: declared.msb, right: declared.lsb }, declaration.displayName)],
      ["Signedness", declaration.signed ? "signed" : "unsigned"]);
    if (declaration.span?.line) coverageRows.push(["Declared at", "Line " + declaration.span.line]);
  }
  const segments = logical?.signalConnections?.drivers?.segments || [];
  for (const [label, matches] of [
    ["Driver conflict", r => r.driverCount > 1],
    ["Undriven", r => !logical?.partial && r.driverCount === 0]
  ]) {
    const intervals = segments.filter(matches);
    if (intervals.length) {
      const ranges = intervals.slice(0, 20).map(r => indexed(r, ""));
      if (intervals.length > ranges.length) ranges.push(`+${intervals.length - ranges.length} ranges`);
      coverageRows.push([label, ranges.join(", ")]);
    }
  }
  const proofs = (logical?.signalConnections?.drivers?.matches || []).filter(m => m.endpoint?.intervalProof);
  for (const match of proofs.slice(0, 20)) {
    const proof = match.endpoint.intervalProof;
    const source = proof.repeatSource && reference(graph, proof.repeatSource);
    const label = proof.extension === "sign" ? "Sign extension" : proof.extension ? "Fill" :
      proof.repeat ? "Repeated source" : proof.fill ? "Constant" : "Wiring";
    const value = source?.label || proof.fill?.digits;
    const copies = proof.repeat?.count > 1 ? " × " + proof.repeat.count : "";
    coverageRows.push([label, indexed(match.requested, "") + (value ? " ← " + value : "") + copies]);
  }
  if (proofs.length > 20) coverageRows.push(["More wiring", proofs.length - 20 + " ranges"]);
  const signal = queryRange && { name: identity.title, width: rangeWidth(queryRange) };
  return { ...inspection, busIdentity: identity, ...(signal && { signal }),
    ...(logical?.recordBudget && { partial: true, recordBudget: logical.recordBudget }),
    ...(coverageRows.length && { coverageRows }),
    ...(logical?.definitionPresentation && { definitionRows: logical.definitionRows,
      definitionPresentation: logical.definitionPresentation, definitionAdditional: logical.definitionAdditional }) };
}
