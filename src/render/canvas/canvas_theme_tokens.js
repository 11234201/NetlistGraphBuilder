import { CELL_MAPPING_CHANGES } from "../../contracts/provider_snapshot.js";
const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_STYLES = 512;
const PRESENTATION_ATTRIBUTES = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity",
  "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "visibility", "paint-order", "text-anchor",
  "font-size", "font-style", "font-weight", "font-family", "class", "data-pin-name"];

export function createCanvasThemeTokens(viewportElement) {
  const document = viewportElement.ownerDocument;
  const window = document.defaultView;
  const probe = document.createElementNS(SVG_NS, "svg");
  const group = document.createElementNS(SVG_NS, "g");
  const elements = new Map();
  const cache = new Map();
  probe.setAttribute("class", "schematic-svg");
  probe.setAttribute("aria-hidden", "true");
  Object.assign(probe.style, { position: "absolute", width: "0", height: "0", pointerEvents: "none" });
  probe.append(group);

  function read(tag, attributes = {}, groupClass = "", wireWidth) {
    const values = PRESENTATION_ATTRIBUTES.map(name => name === "data-pin-name" && attributes[name] != null ? "" : attributes[name]);
    const fontSize = attributes.style?.match(/^\s*font-size:\s*([0-9.]+px)\s*;?\s*$/)?.[1];
    const key = JSON.stringify([tag, groupClass, wireWidth, fontSize, values]);
    let style = cache.get(key);
    if (style) return style;

    let element = elements.get(tag);
    if (!element) elements.set(tag, element = document.createElementNS(SVG_NS, tag));
    group.setAttribute("class", groupClass);
    if (Number.isFinite(wireWidth)) group.style.setProperty("--wire-width", `${wireWidth}px`);
    else group.style.removeProperty("--wire-width");
    for (const [index, name] of PRESENTATION_ATTRIBUTES.entries()) {
      if (values[index] == null) element.removeAttribute(name);
      else element.setAttribute(name, values[index]);
    }
    element.style.fontSize = fontSize || "";
    group.replaceChildren(element);
    viewportElement.append(probe);
    try {
      style = snapshotStyle(window.getComputedStyle(element));
    } finally {
      probe.remove();
    }
    if (cache.size >= MAX_STYLES) cache.delete(cache.keys().next().value);
    cache.set(key, style);
    return style;
  }

  function readOverview() {
    const rootStyle = window.getComputedStyle(viewportElement);
    const shape = { class: "node-shape" };
    return Object.freeze({
      wire: rootStyle.getPropertyValue("--wire").trim() || read("path", { class: "wire" }, "edge").stroke,
      node: read("rect", shape, "node").stroke,
      module: rootStyle.getPropertyValue("--accent").trim() || read("rect", shape, "node input").stroke,
      register: read("rect", shape, "node focus-input").stroke,
      critical: read("rect", shape, "node timing-critical").stroke,
      selected: read("path", { class: "wire" }, "edge is-selected").stroke,
      matched: read("path", { class: "wire" }, "edge is-compare-match").stroke,
      unmatched: read("path", { class: "wire" }, "edge is-compare-unmatched").stroke,
      mapping: Object.freeze(Object.fromEntries(CELL_MAPPING_CHANGES.map(kind => [kind,
        read("rect", shape, "node is-mapping-" + kind).stroke])))
    });
  }

  return Object.freeze({ read, readOverview, clear() { cache.clear(); } });
}

function snapshotStyle(style) {
  const number = (value, fallback) => Number.isFinite(Number.parseFloat(value)) ? Number.parseFloat(value) : fallback;
  const dash = (style.strokeDasharray || "").split(/[ ,]+/).map(Number.parseFloat).filter(Number.isFinite);
  return Object.freeze({
    visible: style.visibility !== "hidden" && style.visibility !== "collapse" && style.display !== "none",
    fill: style.fill || "none", stroke: style.stroke || "none", width: number(style.strokeWidth, 1),
    fillOpacity: number(style.fillOpacity, 1), strokeOpacity: number(style.strokeOpacity, 1),
    opacity: number(style.opacity, 1), cap: style.strokeLinecap || "butt", join: style.strokeLinejoin || "miter", dash,
    font: `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize || "12px"} ${style.fontFamily || "sans-serif"}`,
    align: style.textAnchor === "middle" ? "center" : style.textAnchor === "end" ? "right" : "left",
    strokeFirst: style.paintOrder?.startsWith("stroke") === true
  });
}
