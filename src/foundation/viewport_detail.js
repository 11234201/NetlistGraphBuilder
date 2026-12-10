// Both completed SVG and Canvas presentations use actual CSS pixels per world
// unit. Gesture previews may separately suppress decoration until they settle.
export function getViewportDetailLevel(scale) {
  if (scale < 0.25) return "overview";
  if (scale < 0.65) return "middle";
  return "full";
}
