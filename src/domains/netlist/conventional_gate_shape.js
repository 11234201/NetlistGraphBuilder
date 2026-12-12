import { svgElement } from "../../render/svg_scene_renderer.js";

// The same silhouette is used for inferred cells and verified scalar RTL
// operators. Its outer box and pin anchors remain the committed geometry.
export function conventionalGateOutline(node, gateKind = node.gateKind) {
  let left = round(node.x);
  const y = round(node.y), height = round(node.height);
  let width = round(node.width);
  const outerLeft = left;
  const xor = gateKind === "xor" || gateKind === "xnor";
  const xorInset = xor ? Math.min(7, width / 8) : 0;
  left += xorInset;
  width -= xorInset;
  let inset = Math.min(12, Math.max(5, width * 0.08), height / 4);
  // An Adjust resize can put the outer inputs closer to the top or bottom
  // than the nominal outline inset. Keep their horizontal entry rows on it.
  for (const port of node.ports || []) {
    if (port.side === "top" || port.side === "bottom") continue;
    const pinY = round(node.y + port.y);
    const clearance = Math.min(pinY - y, y + height - pinY);
    if (clearance >= 0) inset = Math.min(inset, clearance);
  }
  const face = gateKind === "buf" || gateKind === "inv" ? "triangle"
    : gateKind === "and" || gateKind === "nand" ? "ellipse" : "curve";
  return { gateKind, face, width, left, outerLeft, xorInset, right: left + width, top: y + inset, bottom: y + height - inset,
    mid: y + height / 2, shoulder: left + width * (face === "ellipse" ? 0.45 : 0.42), backControl: left + width * 0.18 };
}

export function createConventionalGateShape({ gateKind, face, width, left, outerLeft, right, top, bottom, mid, shoulder, backControl }) {
  if (face === "triangle") {
    return svgElement("polygon", {
      class: "node-shape",
      points: `${left},${top} ${left},${bottom} ${right},${mid}`
    });
  }
  if (face === "ellipse") {
    const d = `M ${left} ${top} L ${shoulder} ${top} A ${(right - shoulder)} ${(bottom - top) / 2} 0 0 1 ${shoulder} ${bottom} L ${left} ${bottom} Z`;
    return svgElement("path", { class: "node-shape", d });
  }
  const d = `M ${left} ${top} Q ${backControl} ${mid} ${left} ${bottom} Q ${shoulder} ${bottom} ${right} ${mid} Q ${shoulder} ${top} ${left} ${top} Z`;
  const shape = svgElement("path", { class: "node-shape", d });
  if (gateKind !== "xor" && gateKind !== "xnor") return shape;
  const extraD = `M ${outerLeft} ${top} Q ${outerLeft + width * 0.18} ${mid} ${outerLeft} ${bottom}`;
  return svgElement("g", {}, [shape, svgElement("path", { class: "gate-extra-shape", d: extraD })]);
}

// Invert the same triangle, ellipse or quadratic used by the outline. Both
// the output leads and the badge clearance calculation need this intersection.
export function gateRightEdge({ face, width, left, right, top, bottom, mid, shoulder }, y) {
  const fraction = Math.min(1, Math.abs(y - mid) / ((bottom - top) / 2));
  if (face === "triangle") return right - width * fraction;
  if (face === "ellipse") return shoulder + (right - shoulder) * Math.sqrt(1 - fraction * fraction);
  const t = Math.sqrt(1 - fraction);
  return left + t * (2 * (shoulder - left) * (1 - t) + width * t);
}

function round(value) { return Math.round(value * 10) / 10; }
