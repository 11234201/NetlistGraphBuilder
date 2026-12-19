// Only root fields distinguish Timing from Golden. Neither filenames nor a
// prefix of a large file are sufficient for classification.
export function jsonAttachmentKind(value) {
  const record = item => item !== null && typeof item === "object" && !Array.isArray(item);
  if (!record(value) || value.kind === "netlist-layout-golden" || value.kind === "netlist-cell-config") return "golden";
  if (Object.hasOwn(value, "paths") && Array.isArray(value.paths)) return "timing";
  return ["points", "modules"].some(key => Object.hasOwn(value, key) && record(value[key])) ? "timing" : "golden";
}
