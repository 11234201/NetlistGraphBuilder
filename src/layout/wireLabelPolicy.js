export const DEFAULT_WIRE_LABEL_OFFSETS = Object.freeze([-8, 18, -26, 36]);
export const ELK_WIRE_LABEL_OFFSET = -5;
export const ELK_WIRE_LABEL_MINIMUM_PADDING = 32;
export const ELK_BUS_WIRE_LABEL_MINIMUM_PADDING = 24;
export const WIRE_LABEL_BASELINE_OFFSETS = Object.freeze([...DEFAULT_WIRE_LABEL_OFFSETS, ELK_WIRE_LABEL_OFFSET]);

export const WIRE_LABEL_BOX_METRICS = Object.freeze({ sidePadding: 3, ascent: 13, descent: 4 });

export function estimateWireLabelWidth(label) {
  return Math.max(12, String(label || "").length * 6.5);
}

// SVG, SVG export and the Canvas painter use an 11px wire-label font.
// Reserve an em per code unit for wide glyphs at the viewport boundary.
export function estimateWireLabelViewportWidth(label) {
  return Math.max(12, String(label || "").length * 11);
}

/** Use one baseline, anchor and halo convention for all label bounds. */
export function getWireLabelBox(point, width, anchor) {
  const { sidePadding, ascent, descent } = WIRE_LABEL_BOX_METRICS;
  const x = Number(point.x), y = Number(point.y);
  const left = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
  return { left: left - sidePadding, right: left + width + sidePadding,
    top: y - ascent, bottom: y + descent };
}
