import { createLayoutGolden } from "./layout_golden.js";

export function serializeGoldenRequest({ graph, options, svgParts }, report) {
  // Keep the large contiguous snapshot and its escaped JSON copy off the UI.
  if (svgParts) {
    report({ phase: "snapshot", detail: "Assembling SVG snapshot" });
    options = { ...options, svgSnapshot: svgParts.join("") };
  }
  report(options.diagnostics ? { phase: "quality", detail: "Comparing layout quality" }
    : { phase: "geometry", detail: "Collecting node positions" });
  const golden = createLayoutGolden(graph, options);
  report({ phase: "json", detail: "Serializing Golden" });
  return { kind: golden.kind, moduleName: golden.moduleName, diagnostics: Object.hasOwn(golden, "diff"),
    text: JSON.stringify(golden, null, 2) };
}
