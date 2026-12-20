import { svgElement, svgText, serializeSvgPrimitive } from "./svg_scene_renderer.js";
import { PATH_LEVELS_UNAVAILABLE, levelText, pathBoundaryReportLines, pathDisplayExplanation, pathReportName } from "../contracts/show_path.js";
import { normalizeWorldBounds } from "../foundation/world_bounds.js";

const EXPORT_CSS = `
:root { --wire: #64748b; --selected: #7c3aed; }
.schematic-svg { background: #f4f6f8; font-family: "Segoe UI", Arial, sans-serif; }
.wire, .wire-bridge { fill: none; stroke: var(--wire); stroke-width: var(--wire-width, 1.6px); }
.edge.overview-glue .wire { stroke-dasharray: 6 4; }
.wire-hit-area { fill: none; stroke: transparent; stroke-width: 14; }
.wire-bridge-cutout { fill: none; stroke: #f4f6f8; stroke-width: max(5px, calc(var(--wire-width, 1.6px) + 3px)); stroke-linecap: round; }
.wire-label { font-size: 11px; fill: #475569; paint-order: stroke; stroke: #f8fafc; stroke-width: 4px; stroke-linejoin: round; }
.wire-junction { fill: var(--wire); }
.node-shape { fill: #fdfefe; stroke: #334155; stroke-width: 1.4; }
.node.gate-conventional .node-shape { stroke-linejoin: round; }
.gate-extra-shape { fill: none; stroke: #334155; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.gate-port-lead { stroke: #334155; stroke-width: 1.4; }
.pin-clock-triangle { fill: none; stroke: #334155; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
.node.is-compare-match .node-shape { stroke: #476577; stroke-width: 2.2; }
.node.is-compare-unmatched .node-shape { stroke: #a45009; stroke-width: 2.2; stroke-dasharray: 5 3; }
.edge.is-compare-match .wire { stroke: #476577; stroke-width: max(2.2px, var(--wire-width, 1.6px)); }
.edge.is-compare-unmatched .wire { stroke: #a45009; stroke-width: max(2.2px, var(--wire-width, 1.6px)); stroke-dasharray: 5 3; }
.node.input .node-shape { fill: #e7f3f4; stroke: #1f7a8c; }
.node.output .node-shape { fill: #fff7e6; stroke: #b7791f; }
.node.focus-input .node-shape, .node.focus-output .node-shape { fill: #f5f3ff; stroke: #7c3aed; stroke-dasharray: 5 3; }
.gate-kind { font-size: 12px; font-weight: 700; fill: #111827; }
.gate-kind.operator-notation { font-size: 19px; }
.node.bus-adapter .node-shape { fill: none; stroke-width: 3; }
.bus-adapter-lead { stroke: #334155; }
.bus-adapter-junction { fill: #334155; }
.bus-tap-label { font-size: 9px; fill: #334155; }
.node-label { font-size: 11px; fill: #475569; }
.node-meta { font-size: 8px; fill: #687789; }
.pin-label { font-size: 9px; fill: #64748b; }
.pin-dot { fill: #fff; stroke: #334155; stroke-width: 1.2; }
.pin-bubble { fill: #fff; stroke: #111827; stroke-width: 1.3; }
.pin-dot.pin-timing, .pin-bubble.pin-timing { stroke: #2563eb; }
.pin-dot.pin-critical, .pin-bubble.pin-critical { fill: #fee2e2; stroke: #b91c1c; }
.timing-badge { font-size: 9px; font-weight: 700; fill: #34495c; paint-order: stroke; stroke: #fff; stroke-width: 3px; stroke-linejoin: round; }
.node.timing-critical .timing-badge { fill: #b91c1c; }
.node.constant .node-shape, .node.implicit .node-shape { fill: #f1f5f9; stroke: #64748b; stroke-dasharray: 4 3; }
.node.blackbox .node-shape { fill: #f8fafc; stroke: #475569; stroke-dasharray: 6 3; }
.node.timing-annotated .node-shape { stroke: #2563eb; }
.node.timing-critical .node-shape { stroke: #b91c1c; }
.node.focused-root .node-shape { stroke: #7c3aed; stroke-width: 2.8; }
.node.focused-root-active .node-shape { stroke: #5b21b6; stroke-width: 4; }
.node.assign .node-shape { fill: #edf7ed; stroke: #2f855a; }
.node.hub .node-shape { fill: #dbeafe; stroke: #2563eb; }
.node.group .node-shape { fill: #f3e8ff; stroke: #7e22ce; stroke-width: 2; stroke-dasharray: 7 3; }
.node.is-mapping-added .node-shape { stroke: #15803d; stroke-width: 3.2; stroke-dasharray: none; }
.node.is-mapping-removed .node-shape { stroke: #b91c1c; stroke-width: 3.2; stroke-dasharray: 6 3; }
.node.is-mapping-replaced .node-shape { stroke: #7e22ce; stroke-width: 3.2; stroke-dasharray: 12 4; }
.node.is-mapping-rewired .node-shape { stroke: #b45309; stroke-width: 3.2; stroke-dasharray: 3 2; }
.node.is-mapping-restructured .node-shape { stroke: #1d4ed8; stroke-width: 3.2; stroke-dasharray: 8 3 2 3; }
.node:is(.is-selected,.is-compare-counterpart) .node-shape { stroke-opacity: 0; }
.node[class*="is-mapping-"]:is(.is-selected,.is-compare-counterpart) .node-shape { stroke-opacity: 1; stroke-width: 6; }
.node:is(.is-selected,.is-compare-counterpart) .node-selection-outline { visibility: visible; }
.node.is-compare-unmatched .node-selection-outline { stroke-dasharray: 5 3; }
.node.gate-conventional .node-selection-outline { stroke-linejoin: round; }
.node.blackbox .node-selection-outline { stroke-dasharray: 6 3; }
.node.constant .node-selection-outline, .node.implicit .node-selection-outline { stroke-dasharray: 4 3; }
.node.focus-input .node-selection-outline, .node.focus-output .node-selection-outline { stroke-dasharray: 5 3; }
.edge:is(.is-selected,.is-compare-counterpart) .wire, .wire.is-selected { stroke: var(--selected); stroke-width: max(2.6px, var(--wire-width, 1.6px)); }
[data-recon-role="a"] { --recon-color: #1776c8; }
[data-recon-role="b"] { --recon-color: #b45a16; }
[data-recon-role="shared"] { --recon-color: #833fa4; }
[data-recon-role="region"] { --recon-color: #368577; }
.node[data-recon-role] .node-shape { stroke: var(--recon-color); stroke-width: 3.2; }
.edge[data-recon-role] .wire { stroke: var(--recon-color); stroke-width: max(3.2px, var(--wire-width, 1.6px)); }
.edge[data-recon-role]:is(.is-selected,.is-compare-counterpart) .wire,
.edge[data-recon-role] .wire.is-selected,
.node[data-recon-role]:is(.is-selected,.is-compare-counterpart) .node-selection-outline {
  stroke: var(--recon-color);
  filter: drop-shadow(1.5px 1.5px 0 var(--selected)) drop-shadow(-1.5px -1.5px 0 var(--selected));
}
`;

export function createStandaloneSvg(svgMarkup, path, scope = "", display = {}) {
  let markup = String(svgMarkup || "");
  if (path) markup = appendPathReport(markup, path, scope, display);
  const openingEnd = markup.indexOf(">");
  if (!markup.startsWith("<svg") || openingEnd < 0) {
    throw new Error("Expected SVG markup");
  }
  const opening = markup.slice(0, openingEnd)
    .replace(/\sxmlns="[^"]*"/, "") + ' xmlns="http://www.w3.org/2000/svg">';
  return `<?xml version="1.0" encoding="UTF-8"?>\n${opening}<style>${EXPORT_CSS}</style>${markup.slice(openingEnd + 1)}`;
}

function appendPathReport(markup, path, scope, display) {
  const viewBox = readSvgViewBox(markup);
  const bounds = viewBox.bounds;
  const lines = ["Show Path · " + scope, [path.status, ...path.reasons,
    path.nodeIds.size + " nodes", path.edgeIds.size + " wires"].join(" · ")];
  if (display.boundaries) lines.push("Display boundaries: " + display.boundaries.length);
  if (display.boundaries?.some(row => row.cutReason)) lines.push(pathDisplayExplanation(display.boundaries));
  if (display.truncated) lines.push("Focused budget reached");
  if (path.distancesAvailable === false) lines.push(PATH_LEVELS_UNAVAILABLE);
  lines.push(...pathBoundaryReportLines(path));
  for (const [title, rows, count, automatic] of [["Starts", path.starts, path.startCount, path.automaticStarts],
    ["Ends", path.ends, path.endCount, path.automaticEnds]]) {
    lines.push(title + " (" + count + (automatic ? ", automatic)" : ")"));
    for (const row of rows) lines.push(pathReportName(row) + " · " + levelText(row) + (row.distancesAvailable === false ? "" :
        !row.reachable && !row.reachabilityUnknown ? " · unreachable" : display.visible && !display.visible.has(row.displayId) ? " · outside Focused" : ""));
    if (rows.length < count) lines.push("Endpoint list truncated at " + rows.length);
  }
  const width = lines.reduce((w, line) => Math.max(w, 32 + 14 * line.length), bounds.width);
  const lineHeight = 19, bottom = bounds.y + bounds.height;
  const expanded = normalizeWorldBounds({ ...bounds, width, height: bounds.height + (lines.length + 1) * lineHeight },
    { code: "svg.export-bounds-invalid" });
  const text = lines.map((line, i) => svgElement("text", { x: bounds.x + 16, y: bottom + (i + 1) * lineHeight }, [svgText(line)]));
  const report = serializeSvgPrimitive(svgElement("g", { "aria-label": "Show Path", fill: "#213247", "font-size": 13 }, text));
  return markup.replace(viewBox.attribute, `viewBox="${expanded.x} ${expanded.y} ${expanded.width} ${expanded.height}"`)
    .replace(/<\/svg>$/, () => report + "</svg>");
}

function readSvgViewBox(markup) {
  const opening = markup.slice(0, markup.indexOf(">") + 1);
  const match = /\bviewBox\s*=\s*(["'])(.*?)\1/.exec(opening);
  const values = match?.[2].trim().split(/[\s,]+/);
  const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  if (!values || values.length !== 4 || values.some(value => !numeric.test(value))) {
    throw Object.assign(new Error("Show Path SVG requires a finite scene viewBox"), { code: "svg.export-bounds-invalid" });
  }
  const [x, y, width, height] = values.map(Number);
  const bounds = normalizeWorldBounds({ x, y, width, height }, { code: "svg.export-bounds-invalid" });
  if (width <= 0 || height <= 0) {
    throw Object.assign(new Error("Show Path SVG requires positive scene spans"), { code: "svg.export-bounds-invalid" });
  }
  return { attribute: match[0], bounds };
}
