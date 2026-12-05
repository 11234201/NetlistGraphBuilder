export function inspectNetlistBusAdapter(graph, node) {
  const adapter = node?.busAdapter;
  if (!graph || !adapter || !["join", "split"].includes(node.gateKind)) return null;

  const byId = new Map(graph.nodes.map(candidate => [candidate.id, candidate]));
  const edgeByPin = new Map();
  for (const edge of graph.edges) {
    if (edge.source === node.id) edgeByPin.set(edge.sourcePin, edge);
    if (edge.target === node.id) edgeByPin.set(edge.targetPin, edge);
  }

  const split = node.gateKind === "split";
  const terminal = byId.get(adapter.nodeId);
  const portRange = ["input", "output"].includes(terminal?.kind) ? terminal.ref?.range : null;
  const formalRange = terminal?.portDescriptors?.find(port => port.pin === adapter.pin)?.formalRange;
  // When the instance connection resizes the bus, its actual lanes are not the formal pin's whole range.
  const range = portRange || (formalRange?.width === node.busWidth ? formalRange :
    { msb: node.busWidth - 1, lsb: 0, width: node.busWidth });
  const commonBits = range.width === node.busWidth ? formatRange(range.msb, range.lsb) : null;
  const rows = [
    makeRow(adapter.commonPin, commonBits, edgeByPin.get(adapter.commonPin), byId, split),
    ...adapter.taps.map(tap => {
      const edge = edgeByPin.get(tap.pin);
      return makeRow(tap.pin, getTapBits(edge, range, split), edge, byId, !split, tap.signalLabel);
    })
  ];
  return {
    kind: node.kind,
    summary: [["Kind", split ? "Bus Split" : "Bus Join"], ["Label", node.label], ["Bus width", `${node.busWidth} bits`]],
    busMapping: { kind: node.gateKind, rows }
  };
}

function makeRow(pin, bits, edge, byId, input, signalLabel) {
  const net = signalLabel || edge?.label || edge?.net;
  const peer = byId.get(input ? edge?.source : edge?.target);
  const peerPin = input ? edge?.sourcePin : edge?.targetPin;
  return {
    pin,
    bits,
    direction: input ? "input" : "output",
    net,
    netTarget: edge?.net ? { kind: "net", name: edge.net, label: net } : null,
    peerTarget: peer ? { kind: "node", id: peer.id,
      label: peerPin && peerPin !== peer.label ? `${peer.label}.${peerPin}` : peer.label } : null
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
