import { adapterEndpointLabel, qualifyAdapterTarget } from "../../analysis/inspector_connection_evidence.js";
import { graphNodeIndex, incidentEdges } from "../../analysis/inspector_graph_index.js";
import { describePinConnection } from "../../netlist/expression_graph.js";

export function inspectNetlistBusAdapter(graph, node) {
  const adapter = node?.busAdapter;
  if (!graph || !adapter || !["join", "split"].includes(node.gateKind)) return null;

  const byId = graphNodeIndex(graph);
  const edgeByPin = new Map();
  for (const edge of incidentEdges(graph, node.id)) {
    const pin = edge.source === node.id ? edge.sourcePin : edge.target === node.id ? edge.targetPin : null;
    if (pin === null) continue;
    if (!edgeByPin.has(pin)) edgeByPin.set(pin, []);
    edgeByPin.get(pin).push(edge);
  }
  for (const edges of edgeByPin.values()) edges.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const split = node.gateKind === "split";
  const scalar = node.busWidth === 1;
  const terminal = byId.get(adapter.nodeId);
  const trunk = edgeByPin.get(adapter.commonPin)?.[0];
  const signalName = trunk?.syntheticNet && !trunk.logicalSignalRange
    ? terminalSignalName(terminal, adapter.pin) : trunk?.label;
  const portRange = ["input", "output"].includes(terminal?.kind) ? terminal.ref?.range : null;
  const formalRange = terminal?.portDescriptors?.find(port => port.pin === adapter.pin)?.formalRange;
  // When the instance connection resizes the bus, its actual lanes are not the formal pin's whole range.
  const selected = trunk?.logicalSignalRange;
  const commonRange = selected && Math.abs(selected.left - selected.right) + 1 === node.busWidth
    ? { msb: selected.left, lsb: selected.right, width: node.busWidth } : null;
  const range = scalar ? null : commonRange || portRange || (formalRange?.width === node.busWidth ? formalRange :
    { msb: node.busWidth - 1, lsb: 0, width: node.busWidth });
  const terminalBits = scalar ? scalarTerminalBitRange(terminal, adapter.pin) : null;
  const scalarBits = scalar ? adapter.taps.map(tap => terminalBits || scalarBitRange(graph, edgeByPin.get(tap.pin)?.[0])) : [];
  const commonBits = scalar
    ? scalarBits.length > 0 && scalarBits.every(bits => bits && bits === scalarBits[0]) ? scalarBits[0] : null
    : range.width === node.busWidth ? formatRange(range.msb, range.lsb) : null;
  // Hidden intervals have a position on the source bus but no pin on the displayed Split.
  const taps = split && adapter.hiddenTaps?.length
    ? [...adapter.taps, ...adapter.hiddenTaps].sort((a, b) => a.sourceSequencePosition - b.sourceSequencePosition)
    : adapter.taps;
  const rows = [
    makeRow(adapter.commonPin, commonBits, edgeByPin.get(adapter.commonPin), byId, split),
    ...taps.map((tap, index) => {
      if (split && tap.status) {
        return { pin: tap.pin ?? null, bits: tap.rangeLabel, direction: "output",
          status: tap.status, netTarget: null, peerTarget: null };
      }
      const edges = edgeByPin.get(tap.pin);
      return makeRow(tap.pin, scalar ? scalarBits[index] : split ? tap.rangeLabel || getTapBits(edges?.[0], range, split)
        : getTapBits(edges?.[0], range, split) || tap.rangeLabel,
        edges, byId, !split, tap.signalLabel, tap.net);
    })
  ];
  return {
    kind: node.kind,
    ...(!scalar && signalName ? { signal: { name: signalName, width: node.busWidth } } : {}),
    summary: [["Kind", scalar ? "Signal Join" : split ? "Bus Split" : "Bus Join"], ["Label", node.label],
      [scalar ? "Width" : "Bus width", `${node.busWidth} ${scalar ? "bit" : "bits"}`]],
    busMapping: { kind: node.gateKind, rows }
  };
}

function terminalSignalName(terminal, pinName) {
  const pin = terminal?.ref?.pins?.find(item => (item.pinDisplayName || item.pin) === pinName);
  return pin ? describePinConnection(pin) : terminal?.label;
}

function scalarTerminalBitRange(terminal, pin) {
  const descriptor = terminal?.portDescriptors?.find(port => port.pin === pin);
  const endpoint = terminal?.pinEndpoints?.find(candidate => candidate.pin === pin);
  const range = descriptor?.formalRange;
  // Bits slots retain the complete formal range and their connection position.
  // Only equal widths prove a direct mapping into that range.
  if (range?.width > 1 && range.width === descriptor.actualWidth &&
      Number.isSafeInteger(range.msb) && Number.isSafeInteger(range.lsb) &&
      Number.isSafeInteger(endpoint?.sequenceIndex) && endpoint.sequenceIndex >= 0 && endpoint.sequenceIndex < range.width) {
    const index = range.msb + Math.sign(range.lsb - range.msb) * endpoint.sequenceIndex;
    return formatRange(index, index);
  }
  return null;
}

function scalarBitRange(graph, edge) {
  const span = edge?.signalSpan;
  const declared = graph.signalConnections?.signalRanges?.[span?.signalId];
  return declared?.width > 1 && span?.width === 1 && Number.isSafeInteger(span.left) && span.left === span.right
    ? formatRange(span.left, span.right) : null;
}

function makeRow(pin, bits, edges = [], byId, input, signalLabel, netName) {
  const edge = edges[0];
  const net = signalLabel || edge?.label || edge?.net;
  const distinctNets = [...new Set(edges.map(item => item.net).filter(Boolean))]
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  const peerTargets = [...new Map(edges.map(item => {
    const peer = byId.get(input ? item.source : item.target);
    const peerPin = input ? item.sourcePin : item.targetPin;
    if (!peer) return null;
    const target = { kind: "node", id: peer.id, label: adapterEndpointLabel(peer, peerPin),
      ...(peer.kind === "cell" && peerPin && { terminalId: peerPin }) };
    return [JSON.stringify([peer.id, peerPin]), qualifyAdapterTarget(target, peer, byId)];
  }).filter(Boolean)).values()];
  return {
    pin,
    bits,
    direction: input ? "input" : "output",
    net,
    netTarget: (netName || edge?.net) ? { kind: "net", name: netName || edge.net, label: net } : null,
    ...(distinctNets.length > 1 ? { netTargets: distinctNets.map(name => ({ kind: "net", name, label: name })) } : {}),
    peerTarget: peerTargets[0] || null,
    ...(peerTargets.length > 1 ? { peerTargets } : {})
  };
}

function getTapBits(edge, range, split) {
  if (!edge) return null;
  const start = split ? edge.sourceSequencePosition : edge.targetSequencePosition;
  const width = edge.busWidth || 1;
  if (!Number.isSafeInteger(start) || start < 0 || start + width > range.width) return null;
  const step = range.msb <= range.lsb ? 1 : -1;
  const left = range.msb + step * start;
  const right = left + step * (width - 1);
  const span = edge.signalSpan;
  const sequenceStep = split ? edge.sourceSequenceStep : edge.targetSequenceStep;
  // The merged edge label can follow the other endpoint's sequence direction.
  const reversed = span && sequenceStep * (span.right - span.left) < 0;
  return reversed ? formatRange(right, left) : formatRange(left, right);
}

function formatRange(left, right) {
  return left === right ? `[${left}]` : `[${left}:${right}]`;
}
