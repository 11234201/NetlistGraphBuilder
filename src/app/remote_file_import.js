import { batchNeedsNetlist, detectQuickInputKind, isNetlistAttachment, planAigLevelBatch, sortQuickInputBatch } from "./quickInput.js";
import { createRemoteInputSource } from "./remote_input_source.js";
import { isAttachmentDescriptor, readRemoteResult } from "./remote_attachment_input.js";
import { classifyFileInput, fileCommandKinds } from "../contracts/file_input.js";
import { createNetlistImportBatch, parseJsonAttachmentFile } from "../domains/netlist/parse_runtime.js";

export function commandFailure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

export function compareSideFor(mode, side, allowed) {
  if (!side) return null;
  if (mode !== "Compare" || !allowed || !["A", "B"].includes(side)) {
    throw commandFailure("INVALID_SIDE", "A Compare side is unavailable for this action");
  }
  return side === "A" ? "left" : "right";
}

function errorRecord(error) {
  return { code: error.code || "IMPORT_FAILED", message: error.message };
}

export function createRemoteFileImport({ context, graphs, importRequests, loadText, loadCellConfig, priority, logFile, readFrame }) {
  return async function importFiles(job) {
    let request;
    const ensureRequest = () => request ??= importRequests.begin({
      operation: "import.remote", title: "Remote: Opening files", context: { requestId: job.id }
    });
    try { return await run(job, ensureRequest); }
    finally { request?.finish?.(); }
  };
  async function run({ id, name, files, opts, continuation }, ensureRequest) {
    if (continuation && (continuation.name !== name || continuation.side !== (opts.side || "") ||
        continuation.documentVersion !== context().documentVersion)) {
      throw commandFailure("STALE_DOCUMENT", "The previous import no longer belongs to this target");
    }
    const seen = new Set(continuation?.seenKinds || []);
    function syncRetainedKinds() {
      // Leaving AIG clears its collection; a later AIG must open before it can append.
      if (context().mode !== "AIG") seen.delete("aig");
    }
    function recovery() {
      syncRetainedKinds();
      const targetContext = context();
      return {targetContext, continuation:{name, side:opts.side || "", documentVersion:targetContext.documentVersion,
        seenKinds:["netlist", "aig", "timing"].filter(kind => seen.has(kind))}};
    }
    const mixed = name === "files import";
    const adding = name.endsWith(" add");
    const explicitAig = name === "aig add" || (name === "design add" && context().mode === "AIG");
    const compareSide = compareSideFor(context().mode, opts.side, mixed || name.startsWith("design ") || name.startsWith("timing "));
    if (explicitAig && files.every(file => !file.source)) return graphs.add(files);
    if (!files.length) throw commandFailure("INVALID_ARGUMENT", "Choose at least one input file");
    const results = new Array(files.length);
    const entries = [];
    let firstFileError;
    const receipt = () => files.map((file, index) => results[index] || { name:file.name, status:"uncommitted" });
    function failed(file, index, error, kind, details = {}) {
      const item = { name: file.name, kind, status: "failed", error: errorRecord(error) };
      results[index] = item;
      if (!file.error && (mixed || details.operation)) {
        firstFileError ??= error;
        const {graphId,documentId,documentVersion} = context();
        logFile(error, name, id, {command:name, fileName:file.name, fileIndex:index, kind, side:opts.side, graphId,
          documentId, documentVersion, ...details});
      }
      if (!mixed) {
        error.files = receipt();
        if (seen.size || continuation) Object.assign(error, recovery());
        throw error;
      }
    }
    async function fetchModel(file) {
      const ticket = ensureRequest(), version = context().documentVersion;
      try {
        const result = await readRemoteResult(file, id, readFrame, {signal:ticket.signal, onProgress:ticket.update});
        if (version !== context().documentVersion)
          throw commandFailure("STALE_DOCUMENT", "Document changed during server import");
        return result;
      } finally {
        if (ticket.signal.aborted) throw cancelled();
      }
    }
    async function prepare(entry) {
      if (entry.prepared || !entry.file.source || entry.kind === "liberty") return;
      const result = await fetchModel(entry.file);
      if (entry.kind !== result.kind) throw commandFailure("WRONG_INPUT_KIND", "File type changed during import");
      entry.prepared = result.prepared;
    }
    // Preserve caller order in the receipt. The workspace import order follows
    // the same library/design/attachment policy as local multi-file drops.
    for (const [index, file] of files.entries()) {
      try {
        if (file.error) {
          // Preserve identifiable failed pair members for the binding step.
          if (mixed && /\.(v|sv|dot|blif|level)$/i.test(file.name))
            entries.push({ index, file, name:file.name, kind:detectQuickInputKind("", { name:file.name }) });
          throw commandFailure(file.error.code, file.error.message);
        }
        let kind = file.source?.kind ?? classifyFileInput(name, file.name, file.text, { deferJson: mixed });
        let prepared;
        if (file.source) {
          const explicit = fileCommandKinds[name];
          if ((explicit && explicit !== kind) || (!explicit && kind === "cell-config"))
            throw commandFailure("WRONG_INPUT_KIND", "File type does not match this command");
          if (kind === "auto") ({kind, prepared} = await fetchModel(file));
        } else if (kind === "attachment-json") {
          const ticket = ensureRequest();
          const input = { text: file.text, name: file.name };
          try {
            ({kind, prepared} = await parseJsonAttachmentFile(input, {
              signal: ticket.signal, onProgress: ticket.update,
              classifyOnly: files.length > 1 || !!compareSide || seen.has("timing")
            }));
          } finally {
            if (ticket.signal.aborted) throw cancelled();
          }
        }
        if (file.source && kind !== "liberty" && !(kind === "netlist" && file.source.kind === "netlist") &&
            !isAttachmentDescriptor(file.source))
          throw commandFailure("WRONG_INPUT_KIND", "Unsupported streamed file type");
        if (name === "compare design" && kind !== "netlist")
          throw commandFailure("INVALID_SIDE", "Compare accepts only Verilog designs");
        if (!mixed && name.startsWith("design ") && !["netlist", "aig"].includes(kind)) {
          throw commandFailure("WRONG_INPUT_KIND", "Expected a Verilog, DOT or BLIF design");
        }
        if (compareSide && !["netlist", "timing"].includes(kind)) {
          throw commandFailure("INVALID_SIDE", "Compare file inputs accept netlists and timing reports");
        }
        entries.push({ index, file, name:file.name, kind, prepared });
      } catch (error) {
        if (error.name === "AbortError" || error.code === "CANCELLED" || error.code === "STALE_DOCUMENT") throw error;
        // A table header can identify a Level before its rows fail validation.
        // Keep that pair together even when the auto parser returned no model.
        if (mixed && file.source?.kind === "auto" && String(error.code).startsWith("aig.level-")) {
          entries.push({index, file, name:file.name, kind:"level", invalid:true});
          failed(file, index, error, "level", {operation:"aig.level.import"});
        } else failed(file, index, error);
      }
    }
    const pureAig = entries.length > 0 && entries.every(e => e.kind === "aig");
    if (explicitAig || name === "design add" && pureAig) {
      if (!pureAig) throw commandFailure("DOMAIN_MISMATCH", "Choose only AIG graphs for this collection", {files:receipt()});
      if (entries.every(e => !e.file.source)) return graphs.add(files);
      for (const entry of entries) {
        try { await prepare(entry); }
        catch (error) {
          if (error.name === "AbortError" || ["CANCELLED","STALE_DOCUMENT"].includes(error.code)) throw error;
          failed(entry.file, entry.index, error, entry.kind, {operation:name,stage:"aig.collection.add"});
        }
      }
      return graphs.add(entries.map(e => e.prepared), ensureRequest());
    }
    if (name === "design add" && entries.some(e => e.kind === "aig")) {
      throw commandFailure("DOMAIN_MISMATCH", "Choose either netlists or AIGs for a design add", {
        files: files.map(file => ({name:file.name, status:"uncommitted"}))
      });
    }
    if (mixed && entries.filter(e => e.kind === "liberty").length > 1) {
      throw commandFailure("MULTIPLE_LIBRARIES", "Choose one Liberty file per batch");
    }
    if (entries.some(entry => entry.kind === "level") && entries.length !== files.length) {
      throw commandFailure("AMBIGUOUS_LEVEL_TARGET", "A file could not be identified. Select its AIG and Level file together.", {
        files: receipt()
      });
    }
    let pairs;
    try { pairs = planAigLevelBatch(entries); }
    catch (error) {
      const entry = entries[error.entryIndex];
      if (!entry) throw error;
      failed(entry.file, entry.index, error, entry.kind, {operation:"pair-aig-level"});
      error.files = receipt();
      throw error;
    }
    const {levelForAig, attachedLevels} = pairs;
    sortQuickInputBatch(entries, priority);
    const needsNetlist = mixed && batchNeedsNetlist(entries, files.length);
    const request = entries.length ? ensureRequest() : null;
    const netlistBatch = entries.filter(entry => entry.kind === "netlist").length > 1 ? createNetlistImportBatch() : null;
    try { await applyEntries(); }
    finally { netlistBatch?.dispose(); }
    function cancelled() {
      return commandFailure("CANCELLED", "Import cancelled or superseded", {
        name: "AbortError", files: receipt(), ...(seen.size || continuation ? recovery() : {})
      });
    }
    async function applyEntries() {
      for (const entry of entries) {
        syncRetainedKinds();
        const {index, file, kind} = entry;
        if (attachedLevels.has(entry)) continue;
        const level = levelForAig.get(entry);
        if (level && (results[index] || results[level.index])) {
          const other = results[index] ? level : entry;
          results[other.index] ??= {name:other.name, kind:other.kind, status:level.invalid ? "uncommitted" : "skipped",
            reason:level.invalid ? "Invalid paired Level" : "Could not read paired file"};
          continue;
        }
        if (results[index]) continue;
        if (request.signal.aborted) throw cancelled();
        if (needsNetlist && !seen.has("netlist") && isNetlistAttachment(kind)) {
          results[index] = { name: file.name, kind, status: "skipped", reason: "No netlist in this batch loaded successfully" };
          continue;
        }
        const details = {};
        try {
          if (kind === "level" && context().mode !== "AIG") {
            throw commandFailure("DOMAIN_MISMATCH", "Open an AIG before loading its Level file");
          }
          if (context().mode === "AIG" && !["netlist", "aig", "level"].includes(kind)) {
            throw commandFailure("DOMAIN_MISMATCH", "Open a netlist before loading this input");
          }
          if (file.source && kind !== "liberty") {
            details.operation = kind === "netlist" ? "import.remote-netlist"
              : kind === "aig" ? "aig.import" : kind === "level" ? "aig.level.import" : "import.remote-attachment";
            await prepare(entry);
          }
          if (level?.file.source) {
            details.operation = "aig.level.import";
            await prepare(level);
            details.operation = "aig.import";
          }
          if (kind === "cell-config") {
            await loadCellConfig(file, { ...opts, signal: request.signal, preparedAttachment:entry.prepared });
          } else {
            const appendable = kind === "netlist" || kind === "timing" || kind === "aig";
            const append = appendable && (adding || seen.has(kind));
            const view = opts.view;
            const options = { kind, label:file.name, request, append, compareSide };
            if (netlistBatch && kind === "netlist") options.netlistBatch = netlistBatch;
            if (entry.prepared) {
              if (kind === "netlist") options.preparedNetlist = entry.prepared;
              else if (kind === "aig") options.preparedAig = entry.prepared;
              else if (kind === "level") options.preparedLevel = entry.prepared;
              else if (kind !== "liberty") options.preparedAttachment = entry.prepared;
            }
            if (level) options.levelFile = level.prepared ?? level.file;
            if (level || kind === "level") options.onFailureContext = context => Object.assign(details, context);
            if (kind === "liberty") {
              options.signal = request.signal;
              options.onProgress = request.update;
              options.requestId = id;
              const target = context();
              options.diagnosticContext = { fileIndex:index, page:target.page, documentId:target.documentId,
                documentVersion:target.documentVersion, view:target.mode, moduleName:target.moduleName };
              if (file.source) options.source = entry.prepared ?? createRemoteInputSource(file, id, readFrame);
            }
            if (view) {
              options.deferLayout = view === "search-first";
              options.presentationPolicy = { viewStyle:view === "standard" ? "standard" : "abc" };
            }
            const result = await loadText(file.text, options);
            if (!result) throw cancelled();
          }
          if (request.signal.aborted) throw cancelled();
          seen.add(kind);
          results[index] = { name:file.name, kind, status:"committed" };
          if (level) results[level.index] = {name:level.name, kind:"level", status:"committed"};
        } catch (error) {
          if (request.signal.aborted) throw cancelled();
          if (error.name === "AbortError" || error.code === "CANCELLED" || error.code === "STALE_DOCUMENT") throw error;
          const target = level && (details.operation === "aig.level.import" || String(error.code || "").startsWith("aig.level")) ? level : entry;
          if (level) {
            const other = target === level ? entry : level;
            results[other.index] = {name:other.name, kind:other.kind, status:"uncommitted"};
          }
          failed(target.file, target.index, error, target.kind, details);
        }
      }
    }
    const partial = results.some(item => item.status !== "committed");
    if (partial && !results.some(item => item.status === "committed")) {
      throw commandFailure("IMPORT_FAILED", "No files were imported", {
        files:results, cause:firstFileError, ...(continuation ? recovery() : {})
      });
    }
    return { ...context(), files:results, partial, ...(partial ? recovery() : {}) };
  }
}
