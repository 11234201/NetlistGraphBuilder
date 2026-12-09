import { svgElement, svgText } from "../../render/svg_scene_renderer.js";
import { BUS_ADAPTER_RAIL_INSET } from "./netlist_bus_adapter_geometry.js";

const BUS_ADAPTER_JUNCTION_RADIUS = 3.6;

export function createBusAdapterPrimitive(node, attributes) {
  const { x, y, width, height, busWidth, busAdapter, ports } = node;
  const split = node.gateKind === "split";
  const byPin = new Map(ports.map(port => [port.pin, port]));
  const common = byPin.get(busAdapter.commonPin);
  const inset = Math.min(BUS_ADAPTER_RAIL_INSET, width / 2);
  const railX = round(split ? x + inset : x + width - inset);
  const commonY = round(y + common.y);
  let railTop = commonY, railBottom = commonY;
  const taps = busAdapter.taps.flatMap(tap => {
    const port = byPin.get(tap.pin);
    if (!port) return [];
    const tapY = round(y + port.y);
    railTop = Math.min(railTop, tapY);
    railBottom = Math.max(railBottom, tapY);
    const branch = [
      title(tap.signalLabel || port.pin),
      horizontalLead(railX, round(x + port.x), tapY, port.busWidth),
      svgElement("circle", { class: "bus-adapter-junction", cx: railX, cy: tapY, r: BUS_ADAPTER_JUNCTION_RADIUS })
    ];
    if (split && tap.rangeLabel) {
      const available = Math.max(1, width - inset - 5);
      branch.push(svgElement("text", { class: "bus-tap-label", x: round(railX + 3), y: round(tapY - 5),
        ...(tap.rangeLabel.length * 5.5 > available ? { textLength: round(available), lengthAdjust: "spacingAndGlyphs" } : {})
      }, [svgText(tap.rangeLabel)]));
    }
    return [svgElement("g", { "data-tap-pin": port.pin, "data-tap-range": tap.rangeLabel, "data-bus-tap-net": tap.net }, branch)];
  });
  const rail = svgElement("path", { class: "node-shape", d: `M ${railX} ${railTop} V ${railBottom}`, "stroke-linecap": "round" });
  const label = busWidth === 1 ? "Signal join; 1 bit" : `${split ? "Bus taps" : "Bus join"}; ${busWidth}-bit bus`;
  const commonLead = horizontalLead(round(x + common.x), railX, commonY, common.busWidth);
  const commonConnection = busAdapter.commonNet ? svgElement("g", { "data-bus-common-net": busAdapter.commonNet }, [
    commonLead,
    svgElement("line", { ...commonLead.attributes, class: "bus-adapter-common-hit", stroke: "transparent",
      "stroke-width": 8, "pointer-events": "stroke" })
  ]) : commonLead;
  return svgElement("g", { ...attributes, "aria-label": label, "data-bus-width": busWidth }, [
    title(label),
    svgElement("rect", { class: "bus-adapter-hit", x: round(x), y: round(y), width: round(width), height: round(height),
      fill: "transparent", "pointer-events": "all" }),
    commonConnection,
    rail,
    ...taps
  ]);
}

function horizontalLead(from, to, y, width) {
  return svgElement("line", { class: "bus-adapter-lead", x1: from, x2: to, y1: y, y2: y, "stroke-width": width > 1 ? 3 : 1.6 });
}

function title(text) { return svgElement("title", {}, [svgText(text)]); }
function round(value) { return Math.round(value * 10) / 10; }
