// SVG's node and terminal attributes feed the same semantic navigation used
// by keyboard or other viewport hit-test adapters.
export function readPinHierarchyHit(target) {
  const pin = target?.closest?.("[data-pin-name]");
  const node = target?.closest?.("[data-node-id]");
  if (!node) return null;
  const side = target.closest("[data-compare-side]")?.dataset.compareSide;
  if (pin) return { kind: "pin", nodeId: node.dataset.nodeId, side,
    pinName: pin.dataset.pinName, terminalId: pin.dataset.pinTerminal };
  if (node.dataset.portName) return { kind: "port", nodeId: node.dataset.nodeId, side,
    portName: node.dataset.portName, portNet: node.dataset.portNet };
  return null;
}
