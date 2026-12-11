import { getLeafDisplayName, getPortDisplayLabel } from "../../layout/nodeGeometry.js";
import { BUS_ADAPTER_RAIL_INSET } from "./netlist_bus_adapter_geometry.js";
import { hasHierarchyPinTargets, resolveNetlistNodeTimingClass } from "./netlist_presentation_policy.js";

const RAIL_STROKE_RADIUS = 1.5;

export function createNetlistDisplayNode(node) {
  const { id, x, y, width, height, kind, gateKind, title, label, busWidth, compareState } = node;
  const primary = (kind === "input" || kind === "output") && node.ref?.name;
  const pinTargets = hasHierarchyPinTargets(node);
  const ports = (node.ports || []).map(port => ({ x: round(x + port.x), y: round(y + port.y),
    offsetX: port.x, offsetY: port.y, pinName: port.rawPin || port.pin,
    terminalId: port.terminalId ?? (port.logicalPins ? port.rawPin : port.pin), direction: port.direction,
    side: port.side, label: getPortDisplayLabel(port), busWidth: port.busWidth, signalSpan: port.signalSpan,
    hitEnabled: pinTargets }));
  return { id, x, y, width, height, kind, gateKind, title, label, busWidth, compareState, ports,
    displayLabel: getLeafDisplayName(label),
    timingClass: resolveNetlistNodeTimingClass(node),
    isHinst: Boolean(node.referencedModuleName), targetModuleName: node.referencedModuleName,
    ...(primary && { portName: node.ref.parentName || node.ref.name, portNet: node.ref.name,
      portDirection: node.ref.direction || kind, signalSpan: node.ref.signalSpan }),
    busTaps: busTaps(node)
  };
}

function busTaps(node) {
  if (!node.busAdapter) return [];
  const { x, y, width, busAdapter } = node;
  const split = node.gateKind === "split";
  const inset = Math.min(BUS_ADAPTER_RAIL_INSET, width / 2);
  const railX = round(split ? x + inset : x + width - inset);
  const byPin = new Map(node.ports.map(port => [port.pin, port]));
  const result = [];
  for (const tap of busAdapter.taps) {
    const port = byPin.get(tap.pin);
    if (!port || !tap.net) continue;
    const px = round(x + port.x), py = round(y + port.y);
    const left = Math.min(railX, px), right = Math.max(railX, px);
    result.push({ x: left - 3, y: py - 4, width: right - left + 6, height: 8,
      pinName: tap.pin, netName: tap.net, signalSpan: tap.signalSpan });
    if (split && tap.rangeLabel) {
      result.push({ x: railX + 3, y: py - 15, width: Math.min(Math.max(1, width - inset - 5), tap.rangeLabel.length * 5.5),
        height: 12, pinName: tap.pin, netName: tap.net, signalSpan: tap.signalSpan });
    }
  }
  const common = byPin.get(busAdapter.commonPin);
  if (common && busAdapter.commonNet) {
    const px = round(x + common.x), py = round(y + common.y);
    // The SVG rail is painted over the common lead and its hit stroke. Its
    // center and 3px stroke select the adapter body instead of the trunk net.
    const railEdge = railX + (split ? -RAIL_STROKE_RADIUS : RAIL_STROKE_RADIUS);
    const width = split ? railEdge - px : px - railEdge;
    if (width > 0) result.push({ x: Math.min(railEdge, px), y: py - 4, width, height: 8,
      kind: "wire", pinName: busAdapter.commonPin, netName: busAdapter.commonNet, signalSpan: common.signalSpan });
  }
  return result;
}

function round(value) { return Math.round(value * 10) / 10; }
