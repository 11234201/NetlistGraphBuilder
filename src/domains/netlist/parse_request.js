import { mergeNetlistSources } from "./design_merge.js";
import { getLayoutGoldenState } from "./layout_golden.js";
import { netlistFeature } from "./netlist_feature.js";
import { importTimingSource, mergeImportedTiming } from "./timing_import.js";

export function parseNetlistRequest(request, report) {
  switch (request.kind) {
    case "golden":
      report({ phase: "parse", detail: "Parsing Golden" });
      return getLayoutGoldenState(request.text);
    case "timing": {
      report({ phase: "parse", detail: "Parsing timing" });
      const imported = importTimingSource(request.text, { name: request.name });
      if (!request.existingTiming) return imported;
      report({ phase: "index", detail: "Merging timing reports" });
      return { ...imported, timing: mergeImportedTiming(request.existingTiming, imported.timing) };
    }
    case "index":
      return { searchIndex: index(request.document, report) };
    case "verilog": {
      report({ phase: "parse", detail: "Parsing Verilog" });
      const { sources, context } = request;
      const document = sources.length === 1
        ? netlistFeature.importSource({ ...sources[0], name: sources[0].name || "Verilog" }, context)
        : mergeNetlistSources(sources, context);
      // Adopt the model and index as snapshot roots together. DocumentStore
      // can then revalidate the envelope without copying the IR on the UI.
      return { ...document, searchIndex: index(document, report) };
    }
    default: throw new Error("Unsupported Netlist import request");
  }
}

function index(document, report) {
  report({ phase: "index", detail: "Indexing netlist" });
  return netlistFeature.buildSearchIndex(document);
}
