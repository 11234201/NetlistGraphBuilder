import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { batchNeedsNetlist, completeQuickInputHeader, detectQuickInputKind, getQuickInputPriority,
  isIncompleteInputHeader, isNetlistAttachment, planAigLevelBatch, sortQuickInputBatch } from "../app/quickInput.js";
import { createBulkTextInput } from "./bulk_text_input.js";
import { finishInputBatch, showInputBatchResult } from "./input_batch_result.js";
import { captureDialogFocus } from "./dialog_focus.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";

export function createQuickInputController({ elements, windowTarget, loadText, setStatus, logProcess, revealFailures, createNetlistImportBatch, parseJsonAttachmentFile,
  importRequests, readClipboardTarget, getInputPriority = getQuickInputPriority, getLevelTarget, readLevelFile, readAigFile,
  chooseAigDrop, schedule = defaultSchedule }) {
  const reportFailure = (error, message, context = {}) => {
    if (readErrorField(error, "name") === "AbortError") return;
    let sequence;
    try {
      sequence = logProcess?.("error", "import", message, { error, code: readErrorField(error, "code") || context.operation + ".failed", ...context },
        { onlyIfUnreported: context.kind === "netlist" || context.kind === "timing" || context.kind === "level" ||
          context.kind === "liberty" || context.kind === "golden" || Boolean(context.levelFileName) });
    } catch { /* The failed input and its status remain available if logging fails. */ }
    setStatus(message);
    return Number.isInteger(sequence) ? sequence : undefined;
  };
  let dragDepth = 0;
  let textKind = "netlist";
  let textOptions = { append: false, compareSide: null };
  let latestFileRequest = 0;
  let importRequest = null;
  const cancelPendingLoad = () => {
    importRequest?.cancel();
    importRequest = null;
    latestFileRequest += 1;
  };
  const beginRequest = kind => {
    latestFileRequest += 1;
    importRequest = importRequests.begin(kind ? {
      operation: "import." + kind, title: kind === "files" ? "Opening files" : "Opening " + kind
    } : undefined);
    return latestFileRequest;
  };
  const isCurrent = (requestId) => requestId === latestFileRequest && importRequest?.isCurrent();
  function requestOptions(kind, details) {
    if (kind === "liberty") return { signal: importRequest?.signal, onProgress: importRequest?.update };
    if (kind === "aig" || kind === "level") return { request: importRequest, onFailureContext: (context) => Object.assign(details, context) };
    return { request: importRequest };
  }
  const checkFileSize = (file, kind) => {
    if (kind !== "liberty") return;
    const streamed = typeof file.stream === "function";
    if (file.size > (streamed ? LIBERTY_LIMITS.maxSourceBytes : LIBERTY_LIMITS.maxBytes))
      throw Object.assign(new Error(streamed ? "Liberty source exceeds the 16 GiB limit" : "Liberty maxBytes exceeded (64 MiB)"),
        { code: "liberty.source-limit" });
  };
  function readEntry(entry) {
    if (entry.classificationText != null) return entry.classificationText;
    if (entry.kind === "level") return readLevelFile(entry.file, importRequest.signal);
    if (entry.kind === "aig" && readAigFile) return readAigFile(entry.file, importRequest.signal);
    return entry.file.text();
  }
  let dialogSession = 0;
  let pendingSubmission = null;
  const formControl = (selector) => elements.textForm?.querySelector?.(selector);
  const submitButton = formControl("[data-text-submit]");
  const textStatus = formControl("[data-text-status]");
  const aigOptions = formControl("[data-aig-input-options]");
  const aigView = formControl("[data-aig-input-view]");
  let pasteView = aigView?.value;
  const showTextStatus = (message = "") => {
    if (!textStatus) return;
    textStatus.textContent = message;
    textStatus.hidden = !message;
  };
  const setSubmitting = (busy) => {
    elements.textForm?.setAttribute?.("aria-busy", String(busy));
    if (submitButton) {
      const indexOnly = textKind === "aig" && aigView?.value === "search-first";
      submitButton.disabled = busy;
      submitButton.textContent = textKind === "level" ? (busy ? "Applying…" : "Apply levels")
        : indexOnly ? (busy ? "Indexing…" : "Index") : (busy ? "Drawing…" : "Draw");
    }
    for (const control of [elements.textInput, aigView, formControl("[data-bulk-text-expand]"), formControl("[data-bulk-text-clear]")]) {
      if (control) control.disabled = busy;
    }
  };
  aigView?.addEventListener?.("change", () => {
    pasteView = aigView.value;
    setSubmitting(Boolean(pendingSubmission));
  });
  const textBuffer = createBulkTextInput({
    input: elements.textInput,
    notice: elements.textForm?.querySelector?.("[data-bulk-text-notice]"),
    expandButton: elements.textForm?.querySelector?.("[data-bulk-text-expand]"),
    clearButton: elements.textForm?.querySelector?.("[data-bulk-text-clear]")
  });

  const clearDrag = () => {
    dragDepth = 0;
    elements.body?.classList.remove("is-dragging-files");
    elements.dropOverlay?.setAttribute("aria-hidden", "true");
  };
  const showDrag = () => {
    elements.body?.classList.add("is-dragging-files");
    elements.dropOverlay?.setAttribute("aria-hidden", "false");
  };
  const loadFiles = async (files, batchOptions = {}) => {
    const requestId = beginRequest(batchOptions.preferredKind || "files");
    const ticket = importRequest;
    const netlistBatch = files.length > 1 ? createNetlistImportBatch?.() : null;
    // Keep the receipt in caller order even when dependencies reorder the reads.
    const results = Array.from(files, file => ({ name: file.name }));
    const previousStatus = elements.status?.textContent;
    try {
      const outcome = await readBatch(requestId, files, batchOptions, netlistBatch, results);
      const superseded = requestId !== latestFileRequest || !ticket.isLatest() || ticket.signal.reason === "superseded";
      const receipt = finishInputBatch(results, superseded, ticket.signal.aborted || outcome === "cancelled");
      if (results.length > 1 && !superseded) {
        showInputBatchResult(receipt, { status: elements.status, previousStatus, reason: outcome?.reason, setStatus, revealFailures });
      }
      return receipt;
    }
    finally {
      netlistBatch?.dispose();
      ticket.finish?.();
    }
  };
  const readBatch = async (requestId, files, batchOptions, netlistBatch, results) => {
    const entries = [];
    for (const [index, result] of results.entries()) {
      if (!isCurrent(requestId)) return;
      const file = files[index];
      let classificationText = null;
      let kind, prepared;
      const classify = (text) => detectQuickInputKind(text, { name: file.name, preferredKind: batchOptions.preferredKind });
      try {
        const autoJson = parseJsonAttachmentFile && !batchOptions.preferredKind && file instanceof Blob;
        let json = autoJson && /\.json$/i.test(file.name);
        if (!json) {
          try { kind = classify(""); }
          catch { /* Unknown extensions and tables need a sample. */ }
        }
        if (!kind && !json) {
          const sampleBytes = 65536;
          classificationText = file.slice ? await file.slice(0, sampleBytes).text() : await file.text();
          if (!isCurrent(requestId)) return;
          if (file.slice && file.size > sampleBytes && isIncompleteInputHeader(classificationText, file)) {
            classificationText = await completeQuickInputHeader(file, classificationText, sampleBytes, importRequest.signal);
            if (!isCurrent(requestId)) return;
          }
          json = file.slice && (/\.json$/i.test(file.name) || classificationText.trimStart().startsWith("{"));
          if (!json) {
            try { kind = classify(classificationText); }
            catch (error) {
              // A compiler directive can precede an arbitrarily long comment
              // block. Retry this file alone, regardless of how it was opened.
              if (error.code || !file.slice || !(file.size > sampleBytes)) throw error;
            }
          }
        }
        if (autoJson && json && !/\.(csv|tsv)$/i.test(file.name)) {
          ({ kind, prepared } = await parseJsonAttachmentFile(file, {
            signal: importRequest.signal, onProgress: importRequest.update,
            classifyOnly: files.length > 1 || Boolean(batchOptions.append || batchOptions.compareSide)
          }));
          if (!isCurrent(requestId)) return;
        } else if (!kind) {
          classificationText = await file.text();
          if (!isCurrent(requestId)) return;
          kind = classify(classificationText);
        }
        // Only adapters without slice() need to retain their sole read.
        if (file.slice) classificationText = null;
      } catch (error) {
        if (!isCurrent(requestId)) return;
        if (error?.name === "AbortError") return "cancelled";
        result.status = "failed";
        result.logSequence = reportFailure(error, `Load failed ${file.name}: ${errorMessage(error)}`,
          { fileName: file.name, operation: "classify-file", phase: error?.workerPhase });
        continue;
      }
      result.kind = kind;
      entries.push({ file, classificationText, kind, prepared, name: file.name, result });
    }
    if (!isCurrent(requestId)) return;
    const classificationFailed = entries.length !== files.length;
    const libraries = entries.filter(entry => entry.kind === "liberty");
    if (libraries.length > 1) {
      const error = Object.assign(new Error("Choose one Liberty file per batch"), { code: "MULTIPLE_LIBRARIES" });
      const reason = "Load failed: choose one Liberty file per batch";
      const logSequence = reportFailure(error, reason,
        { operation: "import-batch", libraryCount: libraries.length });
      for (const { result } of libraries) Object.assign(result, { status: "failed", logSequence });
      return { reason };
    }
    // An unreadable generic file may have been the Level file's intended
    // main design. Never apply its companion to an older active graph.
    if (classificationFailed && entries.some(entry => entry.kind === "level")) return;
    let pairs;
    try { pairs = planAigLevelBatch(entries); }
    catch (error) {
      const result = entries[error.entryIndex].result;
      result.status = "failed";
      result.logSequence = reportFailure(error, error.message,
        { kind: "level", fileName: error.fileName, operation: "pair-aig-level" });
      return { reason: error.message };
    }
    sortQuickInputBatch(entries, getInputPriority);
    const needsNetlist = batchNeedsNetlist(entries, files.length);
    const seenKind = { netlist: false, timing: false, aig: false };
    if (batchOptions.drop && chooseAigDrop) {
      const count = entries.filter(entry => entry.kind === "aig").length;
      const netlists = entries.filter(entry => entry.kind === "netlist").length;
      if (count || netlists) {
        const choice = await chooseAigDrop(count, importRequest.signal, netlists);
        if (!isCurrent(requestId) || !["append", "replace"].includes(choice)) return "cancelled";
        seenKind.aig = choice === "append";
      }
    }
    for (const entry of entries) {
      if (!isCurrent(requestId)) return;
      if (pairs.attachedLevels.has(entry)) continue;
      // A mixed batch must not send attachments to the previous design if
      // its main input was unreadable, failed to load, or was an AIG.
      if (needsNetlist && !seenKind.netlist && isNetlistAttachment(entry.kind)) {
        entry.result.status = "skipped";
        setStatus(`Skipped ${entry.name}: no netlist in this batch loaded successfully`);
        continue;
      }
      const companion = pairs.levelForAig.get(entry);
      const details = { fileName: entry.name, kind: entry.kind, operation: batchOptions.operation || "import-batch",
        ...(companion ? { levelFileName: companion.name, designFileName: entry.name } : {}) };
      try {
        checkFileSize(entry.file, entry.kind);
        const source = entry.kind === "liberty" && typeof entry.file.stream === "function" ? {
          size: entry.file.size, compressed: /\.gz$/i.test(entry.name), open: () => entry.file.stream()
        } : null;
        const text = source || entry.prepared ? undefined : await readEntry(entry);
        if (!isCurrent(requestId)) return;
        let levelFile;
        if (companion) {
          details.fileName = companion.name;
          details.operation = "aig.level.read";
          levelFile = { name: companion.name, text: await readEntry(companion) };
          if (!isCurrent(requestId)) return;
          details.fileName = entry.name;
          details.operation = "import-batch";
        }
        const appendable = ["netlist", "timing", "aig"].includes(entry.kind);
        const shouldAppend = appendable && (Boolean(batchOptions.append) || seenKind[entry.kind]);
        const extra = {
          ...(entry.prepared && { preparedAttachment: entry.prepared }),
          ...(netlistBatch && entry.kind === "netlist" ? { netlistBatch } : {}),
          ...(shouldAppend ? { append: true } : {}), ...(levelFile ? { levelFile } : {}), ...(source ? { source } : {}),
          ...(entry.kind === "level" && batchOptions.levelTarget !== undefined ? { levelTarget: batchOptions.levelTarget } : {}),
          ...(batchOptions.compareSide ? { compareSide: batchOptions.compareSide } : {})
        };
        const loaded = await loadText(text, { kind: entry.kind, label: entry.name, ...requestOptions(entry.kind, details), ...extra });
        if (!isCurrent(requestId)) return;
        // A domain route can reject an unavailable attachment without throwing.
        if (loaded === null || loaded === false) {
          entry.result.status = "skipped";
          if (companion) companion.result.status = "skipped";
          continue;
        }
        entry.result.status = "committed";
        if (companion) companion.result.status = "committed";
        if (appendable) seenKind[entry.kind] = true;
      } catch (error) {
        if (!isCurrent(requestId)) return;
        if (error?.name === "AbortError" || error?.code === "CANCELLED") return "cancelled";
        const levelFailed = companion && (details.operation === "aig.level.read" ||
          details.operation === "aig.level.import" || String(error?.code || "").startsWith("aig.level"));
        const failed = levelFailed ? companion : entry;
        if (companion) (levelFailed ? entry : companion).result.status = "skipped";
        failed.result.status = "failed";
        failed.result.logSequence = reportFailure(error, `Load failed ${failed.name}: ${errorMessage(error)}`,
          { ...details, fileName: failed.name });
      }
    }
  };
  const loadInputFile = async (event, preferredKind, extraOptions = {}) => {
    const input = event.target;
    const files = [...(input.files || [])];
    if (files.length === 0) return;
    try {
      await loadFiles(files, { preferredKind, operation: files.length === 1 ? "import-file" : "import-batch", ...extraOptions });
    } finally {
      input.value = "";
    }
  };
  let restoreDialogFocus;
  const closeDialog = () => {
    dialogSession += 1;
    textOptions = { append: false, compareSide: null };
    if (pendingSubmission) {
      const kind = pendingSubmission.kind;
      pendingSubmission.request.cancel();
      setStatus(kind === "aig" || kind === "level" ? "Paste cancelled" : "Drawing cancelled. Previous view retained.");
    }
    showTextStatus();
    if (elements.textDialog?.open) elements.textDialog.close();
    restoreDialogFocus?.();
    restoreDialogFocus = undefined;
  };
  const openDialog = (kind, extraOptions = {}) => {
    beginRequest();
    dialogSession += 1;
    textKind = ["timing", "aig", "level"].includes(kind) ? kind : "netlist";
    textOptions = {
      append: Boolean(extraOptions.append),
      compareSide: extraOptions.compareSide || null,
      ...(textKind === "level" && getLevelTarget ? { levelTarget: getLevelTarget() } : {})
    };
    showTextStatus();
    if (aigOptions) aigOptions.hidden = textKind !== "aig";
    if (textKind === "aig" && aigView) aigView.value = elements.aigSearchFirstInput?.checked ? "search-first" : pasteView;
    setSubmitting(false);
    const sideSuffix = textOptions.compareSide === "left" ? " for A" : textOptions.compareSide === "right" ? " for B" : "";
    elements.textTitle.textContent = { timing: "Paste timing", aig: "Paste AIG", level: "Paste levels", netlist: "Paste Verilog" }[textKind] + sideSuffix;
    elements.textDescription.textContent = {
      timing: "Paste tabular, CSV, or JSON timing data for the current design. Default columns are point, at, rt, and slack.",
      level: "Enter an input and its initial level on each line, for example a 3. CI tables start with ci and include newCiLv; other columns appear in Inspector. Use complete original input names, with any prefix. Reports use point, at_level, rt_level, and slack_level.",
      aig: "Paste ABC AIG DOT or two-input combinational BLIF (.model / .names). For large graphs, choose Search-first to find signals before layout.",
      netlist: "Paste structural Verilog to draw its schematic."
    }[textKind];
    if (!elements.textDialog.open) {
      restoreDialogFocus = captureDialogFocus(elements.textDialog.ownerDocument);
      elements.textDialog.showModal();
    }
    schedule(() => { if (elements.textDialog.open) elements.textInput.focus(); });
  };

  elements.libertyInput?.addEventListener("change", (event) => loadInputFile(event, "liberty"));
  // These actions also invalidate reads that have not reached the library service.
  elements.cancelLibertyButton?.addEventListener("click", cancelPendingLoad);
  elements.clearLibertyButton?.addEventListener("click", cancelPendingLoad);
  function bindLevelAwarePicker(input, preferredKind) {
    let target;
    input?.addEventListener("click", () => { target = getLevelTarget?.(); });
    input?.addEventListener("change", (event) => {
      const levelTarget = target === undefined ? getLevelTarget?.() : target;
      target = undefined;
      return loadInputFile(event, preferredKind, { levelTarget });
    });
  }
  bindLevelAwarePicker(elements.netlistInput);
  elements.addDesignInput?.addEventListener("change", (event) => loadInputFile(event, "netlist", { append: true }));
  elements.timingInput?.addEventListener("change", (event) => loadInputFile(event, "timing"));
  elements.addTimingInput?.addEventListener("change", (event) => loadInputFile(event, "timing", { append: true }));
  bindLevelAwarePicker(elements.levelInput, "level");
  elements.goldenInput?.addEventListener("change", (event) => loadInputFile(event, "golden"));
  elements.pasteNetlistButton?.addEventListener("click", () => openDialog("netlist"));
  elements.pasteAigButton?.addEventListener("click", () => openDialog("aig"));
  elements.textForm?.ownerDocument?.getElementById?.("addAigText")?.addEventListener("click", () => openDialog("aig", { append: true }));
  elements.pasteTimingButton?.addEventListener("click", () => openDialog("timing"));
  elements.pasteLevelButton?.addEventListener("click", () => openDialog("level"));
  elements.compareLeftNetlistInput?.addEventListener("change", (event) => loadInputFile(event, "netlist", { append: true, compareSide: "left" }));
  elements.compareRightNetlistInput?.addEventListener("change", (event) => loadInputFile(event, "netlist", { append: true, compareSide: "right" }));
  elements.compareLeftTimingInput?.addEventListener("change", (event) => loadInputFile(event, "timing", { compareSide: "left" }));
  elements.compareRightTimingInput?.addEventListener("change", (event) => loadInputFile(event, "timing", { compareSide: "right" }));
  elements.compareLeftPasteNetlistButton?.addEventListener("click", () => openDialog("netlist", { append: true, compareSide: "left" }));
  elements.compareRightPasteNetlistButton?.addEventListener("click", () => openDialog("netlist", { append: true, compareSide: "right" }));
  elements.compareLeftPasteTimingButton?.addEventListener("click", () => openDialog("timing", { compareSide: "left" }));
  elements.compareRightPasteTimingButton?.addEventListener("click", () => openDialog("timing", { compareSide: "right" }));
  elements.closeTextButton?.addEventListener("click", closeDialog);
  elements.cancelTextButton?.addEventListener("click", closeDialog);
  elements.textDialog?.addEventListener?.("cancel", (event) => { event.preventDefault(); closeDialog(); });
  elements.textDialog?.addEventListener?.("close", () => { if (!elements.textDialog.open) closeDialog(); });
  elements.textInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      elements.textForm.requestSubmit();
    }
  });
  async function submitDraft(fromCommand = false) {
    if (pendingSubmission) {
      if (fromCommand) throw Object.assign(new Error("A submission is running"), {code:"BUSY"});
      return;
    }
    const source = textBuffer.getValue();
    if (!source.trim()) {
      const message = `Paste failed: ${textKind} text is empty`;
      showTextStatus(message);
      if (fromCommand) throw Object.assign(new Error(message), {code:"EMPTY_INPUT"});
      reportFailure(Object.assign(new Error(message), { code: "EMPTY_INPUT" }), message, { kind: textKind, operation: "paste-text" });
      elements.textInput.focus();
      return;
    }
    const requestId = beginRequest(textKind);
    const submittedDialogSession = dialogSession;
    const kind = textKind;
    const details = { kind, operation: "paste-text" };
    const deferLayout = kind === "aig" && aigView?.value === "search-first";
    const presentationPolicy = kind === "aig" && aigView ? { viewStyle: deferLayout ? "abc" : aigView.value } : undefined;
    const submitExtra = {
      ...(textOptions.append ? { append: true } : {}),
      ...(textOptions.compareSide ? { compareSide: textOptions.compareSide } : {}),
      ...(textOptions.levelTarget !== undefined ? { levelTarget: textOptions.levelTarget } : {})
    };
    const submission = { request: importRequest, kind };
    pendingSubmission = submission;
    const finish = () => {
      submission.request.signal.removeEventListener("abort", onAbort);
      if (pendingSubmission !== submission) return false;
      pendingSubmission = null;
      setSubmitting(false);
      return true;
    };
    const onAbort = () => {
      if (finish() && submittedDialogSession === dialogSession && elements.textDialog?.open) showTextStatus("Cancelled. Edit the input and submit again.");
    };
    submission.request.signal.addEventListener("abort", onAbort, { once: true });
    setSubmitting(true);
    showTextStatus(kind === "aig" ? (deferLayout ? "Indexing AIG…" : "Parsing and laying out AIG… Select Cancel to stop.") : "Processing text…");
    try {
      await loadText(source, { kind, label: pastedLabel(kind), ...requestOptions(kind, details), ...(presentationPolicy ? { presentationPolicy, deferLayout } : {}), ...submitExtra });
      if (isCurrent(requestId) && submittedDialogSession === dialogSession) { finish(); closeDialog(); }
      else if (fromCommand) throw new DOMException("Submission superseded", "AbortError");
    } catch (error) {
      if (error?.name === "AbortError") onAbort();
      else if (isCurrent(requestId) && submittedDialogSession === dialogSession) {
        const message = `Paste failed: ${errorMessage(error)}`;
        const hint = error?.name === "TimeoutError" && kind === "aig"
          ? " Choose Search-first to find signals before layout, or retry in Logic View." : "";
        showTextStatus(message + hint);
        if (!fromCommand || kind === "level") reportFailure(error, message, details);
        finish();
        elements.textInput.focus();
      }
      if (fromCommand) {
        if (!isCurrent(requestId) || submittedDialogSession !== dialogSession)
          throw new DOMException("Submission superseded", "AbortError");
        throw error;
      }
    } finally {
      submission.request.finish?.();
      finish();
    }
  }
  elements.textForm?.addEventListener("submit", event => {
    event.preventDefault();
    return submitDraft();
  });

  const modalOpen = () => elements.textDialog?.open || windowTarget?.document?.querySelector?.("dialog[open]");
  windowTarget?.addEventListener("dragenter", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (modalOpen()) return clearDrag();
    dragDepth += 1;
    showDrag();
  });
  windowTarget?.addEventListener("dragover", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (modalOpen()) {
      event.dataTransfer.dropEffect = "none";
      return clearDrag();
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    showDrag();
  });
  windowTarget?.addEventListener("dragleave", () => {
    if (dragDepth === 0) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) clearDrag();
  });
  windowTarget?.addEventListener("drop", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    const files = [...(event.dataTransfer?.files || [])];
    clearDrag();
    if (!modalOpen() && files.length > 0) loadFiles(files, { drop: true }).catch((error) =>
      reportFailure(error, `Drop failed: ${errorMessage(error)}`, { operation: "drop-files" }));
  });
  windowTarget?.addEventListener("dragend", clearDrag);
  windowTarget?.addEventListener("paste", async (event) => {
    if (event.defaultPrevented || modalOpen() || isEditableInputTarget(event.target)) return;
    const files = [...(event.clipboardData?.files || [])];
    if (files.length > 0) {
      event.preventDefault();
      loadFiles(files).catch((error) => reportFailure(error, `Paste failed: ${errorMessage(error)}`, { operation: "paste-files" }));
      return;
    }
    const text = event.clipboardData?.getData("text/plain") || "";
    if (!text.trim()) return;
    let kind, preparedAttachment;
    if (parseJsonAttachmentFile && text.trimStart().startsWith("{")) {
      event.preventDefault();
      const probe = importRequests.probeClipboard();
      let target;
      const fail = (error, phase) => reportFailure(error, `Paste failed: ${errorMessage(error)}`, {
        ...target, operation: "paste-json", activityId: probe.activityId, phase, recovery: "retained-previous-view"
      });
      try {
        target = readClipboardTarget?.();
        let failure;
        try {
          ({ kind, prepared: preparedAttachment } = await parseJsonAttachmentFile({ text }, {
            clipboard: true, signal: probe.signal, onProgress: probe.update
          }));
        } catch (error) { failure = { error }; }
        if (!probe.isCurrent() || modalOpen() || kind === "unrelated") return;
        if (JSON.stringify(target) !== JSON.stringify(readClipboardTarget?.())) return;
        if (failure) {
          fail(failure.error, failure.error?.workerPhase || "parse");
          return;
        }
      } catch (error) {
        if (probe.isCurrent()) fail(error, "target");
        return;
      } finally { probe.finish(); }
    } else {
      try { kind = detectQuickInputKind(text); } catch { return; }
      event.preventDefault();
    }
    const requestId = beginRequest(kind);
    const ticket = importRequest;
    const label = pastedLabel(kind);
    const details = { kind, operation: "paste-text" };
    try { await loadText(preparedAttachment ? undefined : text, { kind, label, preparedAttachment, ...requestOptions(kind, details) }); }
    catch (error) {
      if (isCurrent(requestId)) reportFailure(error, `Paste failed: ${errorMessage(error)}`, details);
    } finally { ticket.finish?.(); }
  });

  function draftCommand({name,args,opts}) {
    if (name === "text open") {
      if (!["netlist","aig","timing","level"].includes(args[0]) || opts.action && !["open","add"].includes(opts.action)
        || args[0] === "level" && (opts.action === "add" || opts.side))
        throw Object.assign(new Error("Unknown paste kind or action"), {code:"INVALID_ARGUMENT"});
      openDialog(args[0], {append:opts.action === "add", compareSide:{A:"left",B:"right"}[opts.side]});
    } else {
      if (!elements.textDialog?.open) throw Object.assign(new Error("Open the paste editor first"), {code:"EDITOR_CLOSED"});
      if (name === "text submit") return submitDraft(true).then(() => ({submitted:true, kind:textKind}));
      if (name === "text cancel") closeDialog();
      else if (pendingSubmission) throw Object.assign(new Error("A submission is running"), {code:"BUSY"});
      else if (name === "text set") textBuffer.setValue(args[0]);
      else if (name === "text clear") textBuffer.clear();
      else if (name === "text expand") textBuffer.expand();
      else if (name === "text view") {
        if (textKind !== "aig" || !["logic","standard","search-first"].includes(args[0]))
          throw Object.assign(new Error("Choose an AIG paste view"), {code:"INVALID_ARGUMENT"});
        aigView.value = args[0] === "logic" ? "abc" : args[0];
        aigView.dispatchEvent(new windowTarget.Event("change", {bubbles:true}));
      }
    }
    return {open:Boolean(elements.textDialog?.open), kind:textKind, length:textBuffer.getValue().length, preview:elements.textInput.readOnly};
  }
  return Object.freeze({ openDialog, closeDialog, clearDrag, loadFiles, draftCommand });
}

export function isEditableInputTarget(target) {
  return Boolean(target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])"));
}

function carriesFiles(event) {
  return [...(event.dataTransfer?.types || [])].includes("Files") || (event.dataTransfer?.files?.length || 0) > 0;
}

function defaultSchedule(task) {
  globalThis.requestAnimationFrame?.(task) ?? setTimeout(task, 0);
}

function pastedLabel(kind) {
  return { liberty: "pasted Liberty", netlist: "pasted Verilog", aig: "pasted AIG", golden: "pasted Golden", timing: "pasted timing", level: "pasted Level" }[kind];
}
