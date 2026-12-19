import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { runWorkerTask } from "../../foundation/worker_task.js";
import { retainNetlistSearchIndex } from "./netlist_feature.js";
import { createNetlistBatchParser, parseNetlistRequest } from "./parse_request.js";
import { requestWorker, workerAbortError } from "../../foundation/worker_request.js";

function defaultWorkerFactory() {
  return typeof Worker === "function"
    ? () => new Worker(new URL("./parse_worker.js", import.meta.url), { type: "module" }) : null;
}

function parse(request, { signal, onProgress, workerFactory = defaultWorkerFactory() }, finish) {
  return runWorkerTask(request, { signal, onProgress, workerFactory, runInline: parseNetlistRequest, finish,
    adopt: (value, options) => adoptReply(request, value, options)
  });
}

function adoptReply(request, value, options) {
  if (!validReply(request, value)) throw Object.assign(new TypeError("Invalid Netlist import Worker reply"),
    { code: "netlist.invalid-import-reply" });
  const attachment = request.kind === "attachment-json";
  const kind = attachment ? value.kind : request.kind;
  if (attachment && (request.classifyOnly || kind === "unrelated")) return { kind };
  // Golden is a private edit candidate. Its badge tables remain mutable.
  if (kind === "golden") return value;
  // Structured clone restores an ordinary prototype on scope dictionaries.
  if (kind === "timing") Object.setPrototypeOf((attachment ? value.prepared : value).timing.scopes, null);
  return adoptWorkerSnapshot(value, options);
}

function validReply(request, value) {
  if (request.kind === "attachment-json" && request.clipboard && value?.kind === "unrelated") return true;
  if (request.kind === "attachment-json") return (value?.kind === "timing" || value?.kind === "golden") &&
    (request.classifyOnly || validReply({ kind: value.kind }, value.prepared));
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
  return parse({ kind: "verilog", sources, context: { documentId, sourceRevision } }, options, finishImport);
}

function finishImport({ searchIndex, ...document }) {
  const documentEnvelope = Object.freeze(document);
  retainNetlistSearchIndex(documentEnvelope, searchIndex);
  return { documentEnvelope, searchIndex };
}

// One owner, one in-flight file. A failed or cancelled request cannot
// contribute its prefix to a later import, even if its reply arrived.
export function createNetlistImportBatch({ workerFactory = defaultWorkerFactory() } = {}) {
  let worker, inline, active, previous = [], disposed = false;
  function reset() {
    try { worker?.terminate(); } catch { /* Keep the original import outcome. */ }
    worker = inline = null;
    previous = [];
  }
  async function importSources(sources, { documentId, sourceRevision, signal: parentSignal, onProgress } = {}) {
    if (active || disposed) throw new Error("Netlist import batch is not available");
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    const cancel = () => controller.abort();
    try {
      if (parentSignal?.aborted) throw workerAbortError();
      parentSignal?.addEventListener("abort", cancel, { once: true });
      if (!sources.length || sources.some(source => typeof source?.text !== "string")) {
        throw new TypeError("Expected Verilog batch sources with text");
      }
      let retained = 0;
      while (retained < previous.length && retained < sources.length) {
        const old = previous[retained], next = sources[retained];
        if (old.text !== next.text || old.name !== next.name || old.mediaType !== next.mediaType) break;
        retained++;
      }
      const suffix = sources.slice(retained).map(({ name, text, mediaType }) => ({ name, text, mediaType }));
      const request = { kind: "verilog", sources: suffix, retained, context: { documentId, sourceRevision } };
      let result;
      if (workerFactory) {
        worker ??= workerFactory();
        let reply;
        try { reply = await requestWorker(worker, request, { signal, onProgress, keepAlive: true }); }
        catch (error) { worker = null; throw error; } // requestWorker terminates on failure.
        result = await adoptReply(request, reply, { signal });
      } else {
        inline ??= createNetlistBatchParser();
        result = runWorkerTask(request, { signal, onProgress, runInline: inline });
      }
      if (signal.aborted) throw workerAbortError();
      previous = previous.slice(0, retained).concat(suffix);
      return finishImport(result);
    } catch (error) {
      reset();
      throw error;
    } finally {
      parentSignal?.removeEventListener("abort", cancel);
      active = null;
    }
  }
  return { importSources, dispose() {
    disposed = true;
    // requestWorker settles the pending import and owns termination on abort.
    if (active) active.abort();
    else reset();
  } };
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

export function parseJsonAttachmentFile(file, options = {}) {
  return parse({ kind: "attachment-json", file, name: file.name, classifyOnly: options.classifyOnly,
    clipboard: options.clipboard }, options);
}
