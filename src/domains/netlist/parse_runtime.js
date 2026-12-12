import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { runWorkerTask } from "../../foundation/worker_task.js";
import { retainNetlistSearchIndex } from "./netlist_feature.js";
import { parseNetlistRequest } from "./parse_request.js";

function parse(request, { signal, onProgress,
  workerFactory = typeof Worker === "function" ? () => new Worker(new URL("./parse_worker.js", import.meta.url), { type: "module" }) : null },
  finish) {
  return runWorkerTask(request, { signal, onProgress, workerFactory, runInline: parseNetlistRequest, finish,
    adopt(value, options) {
      if (!validReply(request, value)) throw Object.assign(new TypeError("Invalid Netlist import Worker reply"),
        { code: "netlist.invalid-import-reply" });
      // Golden is a private edit candidate. Its badge tables remain mutable.
      if (request.kind === "golden") return value;
      // Structured clone restores an ordinary prototype on scope dictionaries.
      if (request.kind === "timing") Object.setPrototypeOf(value.timing.scopes, null);
      return adoptWorkerSnapshot(value, options);
    }
  });
}

function validReply(request, value) {
  if (request.kind === "golden") return value?.nodePositions instanceof Map && value.nodeSizes instanceof Map && value.display;
  if (request.kind === "timing") return value?.timing?.kind === "timing-dataset" && Array.isArray(value.timing.records)
    && value.timing.scopes && value.summary;
  if (!Array.isArray(value?.searchIndex)) return false;
  if (request.kind === "index") return true;
  const { documentId, sourceRevision } = request.context;
  return value.domainId === "netlist" && Array.isArray(value.model?.modules) && value.model.modules.length &&
    (!documentId || value.documentId === documentId) && (!sourceRevision || value.sourceRevision === Number(sourceRevision));
}

export function importNetlistSources(sources, options = {}) {
  const { documentId, sourceRevision } = options;
  return parse({ kind: "verilog", sources, context: { documentId, sourceRevision } }, options, result => {
    const { searchIndex, ...document } = result;
    const documentEnvelope = Object.freeze(document);
    retainNetlistSearchIndex(documentEnvelope, searchIndex);
    return { documentEnvelope, searchIndex };
  });
}

export function indexNetlistDocument(document, options = {}) {
  return parse({ kind: "index", document }, options, ({ searchIndex }) => retainNetlistSearchIndex(document, searchIndex));
}

export function importTimingText(text, options = {}) {
  return parse({ kind: "timing", text, name: options.name, existingTiming: options.existingTiming }, options);
}

export function parseGoldenInput(text, options = {}) {
  return parse({ kind: "golden", text }, options);
}
