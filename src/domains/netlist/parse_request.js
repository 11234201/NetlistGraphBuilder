import { mergeNetlistSources, readNetlistSources } from "./design_merge.js";
import { getLayoutGoldenState } from "./layout_golden.js";
import { netlistFeature } from "./netlist_feature.js";
import { importTimingJson, importTimingSource, mergeImportedTiming } from "./timing_import.js";
import { jsonAttachmentKind } from "../../contracts/json_attachment.js";
import { parseJsonAttachmentText } from "../../foundation/json_error_location.js";

// Cache the original file models only after the new document has an index.
export function createNetlistBatchParser(parseSource) {
  let previous = [];
  return (request, report) => {
    if (request.kind !== "verilog" || request.retained === undefined) return parseNetlistRequest(request, report, parseSource);
    const { retained } = request;
    if (!Number.isSafeInteger(retained) || retained < 0 || retained > previous.length) {
      throw new RangeError("Invalid Verilog batch prefix");
    }
    const sources = previous.slice(0, retained).concat(request.sources);
    const result = parseNetlistRequest({ ...request, sources }, report, parseSource);
    previous = result.sources;
    return result;
  };
}

export function parseNetlistRequest(request, report, parseSource) {
  switch (request.kind) {
    case "attachment-json":
      return parseJsonAttachment(request, report);
    case "golden":
      report({ phase: "parse", detail: "Parsing Golden" });
      return getLayoutGoldenState(request.text);
    case "timing": {
      if (!request.preparedAttachment) report({ phase: "parse", detail: "Parsing timing" });
      const imported = request.preparedAttachment ?? importTimingSource(request.text, { name: request.name });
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
        ? netlistFeature.importSource(sources[0], context, parseSource)
        : mergeNetlistSources(sources, context, parseSource);
      // One structured clone preserves the shared arrays of cells, ports and
      // connections between source-local modules and their document copies.
      return { ...document, sources: readNetlistSources(document), searchIndex: index(document, report) };
    }
    default: throw new Error("Unsupported Netlist import request");
  }
}

async function parseJsonAttachment({ file, name, classifyOnly, clipboard }, report) {
  report({ phase: "read", detail: "Reading JSON" });
  // Clipboard and remote contents are already decoded. Avoid encoding a
  // second large UTF-8 buffer on the main thread just to build a Blob.
  const text = typeof file.text === "string" ? file.text.replace(/^\uFEFF/, "") : await file.text();
  report({ phase: "parse", detail: "Identifying JSON" });
  let value;
  try { value = parseJsonAttachmentText(text); }
  catch (error) {
    // An arbitrary clipboard fragment is not necessarily an import attempt.
    if (clipboard && error instanceof SyntaxError &&
        !/"(?:points|modules|paths)"\s*:|"kind"\s*:\s*"netlist-layout-golden"/.test(text)) return { kind:"unrelated" };
    throw error;
  }
  const kind = jsonAttachmentKind(value);
  if (clipboard && kind === "golden" && value?.kind !== "netlist-layout-golden") return { kind:"unrelated" };
  // A batch sorts dependencies before applying attachments and must not keep
  // every parsed document alive while it classifies the remaining files.
  if (classifyOnly) return { kind };
  report({ phase: "parse", detail: kind === "timing" ? "Parsing timing" : "Parsing Golden" });
  // parseLayoutGolden also accepts serialized text. A JSON string root must
  // not be decoded a second time as if it were another file.
  const prepared = kind === "timing" ? importTimingJson(value, clipboard ? "pasted timing" : name, text.length)
    : getLayoutGoldenState(typeof value === "string" ? null : value);
  return { kind, prepared };
}

function index(document, report) {
  report({ phase: "index", detail: "Indexing netlist" });
  return netlistFeature.buildSearchIndex(document);
}
