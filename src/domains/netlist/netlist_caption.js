// SVG presentation and paint metrics share caption choice and SVG textLength.
// These helpers create no primitives and do not read layout or UI state.
export function getNetlistCellCaptions(node) {
  const gateKind = node.gateKind || "blackbox";
  const inferred = node.kind === "cell" && gateKind !== "module" && node.namingInference?.status === "candidate"
    ? node.namingInference.core : null;
  const caption = node.hasExplicitTitle ? node.title : inferred;
  const kindText = String(gateKind).toUpperCase();
  return { rectangle: String(caption || node.title || kindText), conventional: String(caption || kindText) };
}

export function getNetlistCaptionTextLength(text, availableWidth) {
  return String(text ?? "").length * 8 > availableWidth ? Math.max(1, availableWidth) : undefined;
}

export function getNetlistWiringCaption(node) {
  const compact = node.height < 32;
  const fontSize = Math.min(12, node.height * 0.55);
  return { text: node.title || node.label, fontSize,
    y: compact ? node.y + node.height / 2 + fontSize * 0.3 : node.y + 18, compact };
}
