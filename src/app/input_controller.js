import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { isBuiltInSample, prepareDesignSources, snapshotModuleIdentity, findModuleByName,
  remapModule, pickAddedCompareModule } from "./design_source_identity.js";
import { initializeNetlist } from "./netlist_startup.js";
import { fetchStartupManifest, executeStartupManifest } from "./startupController.js";
import { sampleNetlist } from "./sampleNetlist.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../layout/providerDefaults.js";
import { parseCellConfig } from "../infer/cellConfig.js";
import { parseInput, prepareDesignCandidate, prepareMergeCandidate } from "./import_candidate.js";
import { importNetlistSources, indexNetlistDocument, parseGoldenInput } from "../domains/netlist/parse_runtime.js";
import { resetDesignWorkspace } from "./appState.js";
import { logDesignDiagnostics } from "./design_diagnostics.js";
import { createTimingInput, resolveSampleTiming } from "./timing_input_controller.js";
import { createDesignSourceIdentity, createSourceIdentity, designSourceRef } from "../persistence/source_identity.js";
import { FILE_SESSION_VERSION } from "../persistence/session_codec.js";
import { remapHistoryAfterAppend } from "./viewHistory.js";
import { restoreSessionCameraAndRouting, restoreSessionNavigation } from "./session_view_restore.js";
import { resolveImportedWorkspacePolicy, assertCurrentImport } from "./netlist_workspace_policy.js";
import { prepareProviderDocument, preparedDesignSources, providerInputIdentity, installInputDocument, assertProviderFileMerge, prepareProviderView } from "./prepared_design_input.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createInputController({ state, elements, services, activity, readPair, restoreComparePath, restoreSelection, showDesignWarnings,
  validateSavedPath, restoreComparePair, chooseSessionModule, compareSideActions = null }) {
  function initializeApplication(session) {
    return initializeNetlist(session, {
      request: services.importRequests.begin({ operation: "import.startup", title: "Opening workspace" }),
      fetchStartupManifest, executeStartupManifest,
      loadDesign, createStartupHandlers, chooseSessionModule, restoreComparePair, restoreComparePath,
      hasModule: () => !!state.currentModule, readFingerprint: () => state.sourceIdentity?.fingerprint,
      logProcess: services.logProcess, setStatus: services.setStatus
    });
  }

  function createStartupHandlers(signal) {
    return {
      configureTarget(target) {
        state.layoutProviderId = DEFAULT_LAYOUT_PROVIDER_ID;
        state.layoutFallbackFromProviderId = null;
        elements.layoutProviderSelect.value = state.layoutProviderId;
        services.singleViewSession.importQuery({ faninDepth: target.faninDepth, fanoutDepth: target.fanoutDepth });
        elements.faninDepthInput.value = String(state.faninDepth);
        elements.fanoutDepthInput.value = String(state.fanoutDepth);
      },
      loadCellConfig(input) {
        state.cellConfig = input.preparedAttachment ?? parseCellConfig(input.text);
        emitImportLog("info", "launcher", `Applied Cell Config ${input.name}`, {
          definitionCount: Object.keys(state.cellConfig.cells).length
        });
      },
      loadNetlist(input, target) {
        return loadDesign(input.text, input.name, { moduleName: target.module }, { signal, preparedNetlist: input.preparedNetlist });
      },
      loadTiming(input) {
        return loadTimingText(input.text, input.name, { signal, preparedAttachment: input.preparedAttachment });
      },
      ensureDesign() {
        if (state.currentModule) return undefined;
        return loadDesign(sampleNetlist, "built-in sample", null, { signal });
      },
      // Startup navigation belongs to the import until the final view commits.
      selectModule: name => services.selectStartupModule(name, { signal }),
      focusCell: target => services.focusStartupCell(target, { signal }),
      focusCells: targets => services.focusStartupCells(targets, { signal }),
      ready(manifest) {
        const detail = {
          module: state.currentModule?.name || null,
          focus: manifest.target.focus || null,
          faninDepth: state.faninDepth,
          fanoutDepth: state.fanoutDepth
        };
        globalThis.__NGB_STARTUP_READY__ = detail;
        globalThis.dispatchEvent?.(new CustomEvent("ngb-startup-ready", { detail }));
        emitImportLog("info", "launcher", `EDA startup ready: ${detail.module}`, detail);
      }
    };
  }

  function loadQuickInputText(text, options = {}) {
    const kind = options.kind;
    const label = options.label || options.name || "quick input";
    const signal = options.request?.signal;
    const append = Boolean(options.append);
    const compareSide = options.compareSide || null;
    if (signal?.aborted) return Promise.reject(createStartupCancellationError("Input cancelled"));
    if (kind === "netlist") {
      return loadDesign(text, label, prepareProviderView(options.preparedDocument, options.preparedView), { signal, append, compareSide, onDesignParsed: options.onDesignParsed,
        preparedDocument: options.preparedDocument, preparedNetlist: options.preparedNetlist,
        netlistBatch: options.netlistBatch }).then(() => kind);
    }
    if (kind === "golden") {
      const task = activity?.forSignal(signal);
      return Promise.resolve().then(() => options.preparedAttachment ?? parseGoldenInput(text, { signal, onProgress: task?.update }))
        .then(imported => { assertCurrentImport(signal); return services.loadLayoutGolden(imported, label, { signal }); })
        .then(() => kind, error => {
          if (!signal?.aborted && error?.name !== "AbortError") {
            writeProcessLogSafely(services.logProcess, "error", "import", `Golden load failed: ${errorMessage(error)}`, {
              operation: "import.golden", code: error?.code || "golden.load-failed", fileName: label,
              documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
              activityId: task?.activityId, phase: task?.read().phase || "parse", recovery: "retained-previous-view", error
            }, { onlyIfUnreported: true });
          }
          throw error;
        });
    }

    return Promise.resolve(loadTimingText(text, label, {
      signal, append, compareSide, preparedAttachment: options.preparedAttachment
    })).then(() => kind);
  }

  const loadTimingText = createTimingInput({ state, services, compareSideActions, activity });

  function emitImportLog(level, phase, message, details) {
    return writeProcessLogSafely(services.logProcess, level, phase, message, details);
  }

  function loadDesign(source, label, restore = null, { signal, append = false, compareSide = null, onDesignParsed,
    archiveRestore = false, recoverModule, preparedDocument = null, preparedNetlist, netlistBatch } = {}) {
    assertCurrentImport(signal);
    emitImportLog("info", "import", `Loading design ${label}`);
    const { nextSourceFiles: inputs, restoreMulti, canAppend, effectiveLabel } =
      preparedDocument ? preparedDesignSources(label) : prepareDesignSources(state, source, label, restore, append, compareSide, preparedNetlist);
    let nextSourceFiles = [];
    const revision = (state.document?.sourceRevision || 0) + 1;

    function reportRestoreFailure(error) {
      emitImportLog("error", "persistence", `Stored design could not be restored: ${errorMessage(error)}`, {
        operation: "session.restore", code: "session.restore-failed", fileCount: inputs.length,
        moduleName: restore?.moduleName, error, recovery: "retained-saved-session",
        activityId: task?.activityId, phase: task?.read().phase, documentId: restore?.documentId
      });
    }
    const task = activity?.forSignal(signal);
    const parseOptions = { documentId: "document:primary", sourceRevision: revision, signal, onProgress: task?.update,
      appendFrom: canAppend ? state.document : null };
    return parseInput(() => {
      assertProviderFileMerge(state.document, append, compareSide);
      if (preparedNetlist && (preparedDocument || source !== undefined || label !== preparedNetlist.name ||
          !preparedNetlist.serverRef || !preparedNetlist.parsed))
        throw Object.assign(new TypeError("Invalid remote netlist input"), { code: "netlist.invalid-source" });
      const documentEnvelope = prepareProviderDocument(preparedDocument, { append, compareSide, source });
      if (!documentEnvelope) {
        nextSourceFiles = Array.from(inputs, designSourceRef);
        if (archiveRestore && (restore?.version === FILE_SESSION_VERSION || nextSourceFiles.some(file => file.serverRef))) {
          const identity = createDesignSourceIdentity(effectiveLabel, nextSourceFiles);
          if (inputs.some(file => file.serverRef && !file.parsed) ||
              identity.fingerprint !== restore?.sourceIdentity?.fingerprint || identity.size !== restore.sourceIdentity.size)
            throw Object.assign(new Error("Saved design inputs could not be verified"), { code: "session.invalid-files" });
        }
        return (netlistBatch?.importSources || importNetlistSources)(inputs, parseOptions);
      }
      if (documentEnvelope.model.lazy) return { documentEnvelope, searchIndex: [] };
      return Promise.resolve(indexNetlistDocument(documentEnvelope, parseOptions)).then(searchIndex => ({ documentEnvelope, searchIndex }));
    }, prepare, error => {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      const providerFailure = readErrorField(error, "code")?.startsWith("provider.");
      if (restoreMulti || archiveRestore) reportRestoreFailure(error);
      else emitImportLog("error", providerFailure ? "import" : "parse", `Design ${providerFailure ? "import" : "parse"} failed: ${errorMessage(error)}`, {
        operation: canAppend ? "import.merge-netlist" : "import.netlist",
        code: readErrorField(error, "code") || (canAppend ? "netlist.merge-parse-failed" : "netlist.parse-failed"),
        fileName: label, domainId: "netlist", compareSide, append: canAppend, error,
        recovery: "retained-previous-view", phase: task?.read().phase || "parse", activityId: task?.activityId,
        documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision
      });
      services.setStatus(`${providerFailure ? "Import" : "Parse"} failed: ${errorMessage(error)}`);
      throw error;
    });

    function prepare({ documentEnvelope, searchIndex }) {
      try {
        assertCurrentImport(signal);
        task?.update({ phase: "view", detail: "Preparing view" });
        const design = documentEnvelope.model;
        const restoredModule = findModuleByName(design.modules, restore?.moduleName || preparedDocument?.model.provider.topModules?.[0]);
        if (restore?.moduleName && !restoredModule) {
          const error = new Error(`Startup module not found: ${restore.moduleName}`);
          if (!archiveRestore || !recoverModule) throw error;
          reportRestoreFailure(Object.assign(error, { code: "session.module-unavailable" }));
          return recoverModule(design.modules.map(module => module.name)).then(moduleName => {
            assertCurrentImport(signal);
            if (!moduleName) return;
            // Reuse the parsed document. No saved camera, selection, path,
            // comparison or geometry belongs to the replacement module.
            restore = { moduleName, timingDisabled: restore.timingDisabled };
            return prepare({ documentEnvelope, searchIndex });
          });
        }
        if (!activity) onDesignParsed?.();
        assertCurrentImport(signal);
        const diagnostics = logDesignDiagnostics(emitImportLog, design, effectiveLabel, nextSourceFiles.length,
          compareSide, canAppend, documentEnvelope);

        const prevCurrentSnapshot = snapshotModuleIdentity(state.currentModule);
        const prevLeftSnapshot = snapshotModuleIdentity(
          state.design?.modules.find((m) => m.name === state.compare.leftModuleName)
        );
        const prevRightSnapshot = snapshotModuleIdentity(
          state.design?.modules.find((m) => m.name === state.compare.rightModuleName)
        );
        const preservedTiming = canAppend ? state.timing : null;

        if (canAppend && (compareSide || state.compare.active)) {
          return applyCompareDesignMerge({
            design, documentEnvelope, searchIndex, nextSourceFiles, effectiveLabel, compareSide, onDesignParsed,
            prevCurrentSnapshot, prevLeftSnapshot, prevRightSnapshot, signal, diagnostics
          });
        }

        const sourceIdentity = preparedDocument ? createSourceIdentity(effectiveLabel, providerInputIdentity(documentEnvelope))
          : createDesignSourceIdentity(effectiveLabel, nextSourceFiles);
        if ((restore?.showPath || restore?.comparePathView) && (restore.pathSourceUnverified || restore.sourceIdentity?.fingerprint !== sourceIdentity.fingerprint)) {
          emitImportLog("warning", "persistence", "Source changed; saved Show Path endpoints cleared", {
            operation: "show-path.restore", code: "show-path.source-mismatch", moduleName: restore.moduleName, documentId: documentEnvelope.documentId });
          restore = { ...restore, showPath: null, comparePathView: null, occurrenceContext: null };
        }
        const compareSync = restore?.compareSync ?? restore?.comparePathView?.compare ??
          (canAppend ? normalizeCompareSyncSettings(state.compare) : null);
        const layoutPolicy = resolveImportedWorkspacePolicy(services.singleViewSession.readState().layoutPolicy,
          { archiveRestore, canAppend, storedPolicy: restore?.layoutPolicy });
        let timing = restore?.timing || preservedTiming;
        try { timing = resolveSampleTiming(nextSourceFiles, timing, restore?.timingDisabled); }
        catch (error) { emitImportLog("warning", "timing", "Built-in sample timing could not be loaded", {
          operation: "timing.sample", code: "timing.sample-failed", documentId: documentEnvelope.documentId, error
        }); }
        const firstModule = (canAppend && remapModule(design.modules, prevCurrentSnapshot))
          || restoredModule
          || design.modules[0];
        const reloadTiming = archiveRestore && restore?.timingDisabled && !timing &&
          nextSourceFiles.length === 1 && isBuiltInSample(nextSourceFiles[0]);
        const reloadHint = "Reload your Timing report. Sample timing is off.";
        const readyMessage = timing
          ? `Loaded ${effectiveLabel}: ${design.modules.length} module(s), timing: ${timing.instanceCount} instance(s)`
          : reloadTiming ? reloadHint
          : `Loaded ${effectiveLabel}: ${design.modules.length} module(s)`;
        if (restore?.showPath) {
          try { validateSavedPath?.(restore.showPath, firstModule, restore.occurrenceContext, undefined, undefined, documentEnvelope); }
          catch (error) {
            emitImportLog("warning", "persistence", "Saved Show Path could not be restored", {
              operation: "show-path.restore", code: readErrorField(error, "code"), error, documentId: documentEnvelope.documentId, moduleName: firstModule.name });
            restore = { ...restore, showPath: null };
          }
        }
        // The live refresh path is validated remotely against the new
        // revision before publication. Its directory has no local endpoints.
        if (preparedDocument?.model.lazy && restore?.providerPath)
          restore = { ...restore, showPath: restore.providerPath };
        const commit = () => {
          if (activity) onDesignParsed?.();
          if (state.compare.active) services.exitCompareView({ deferSingleRender: true });
          if (state.document?.documentId) services.workspaceJobs.cancelDocument(state.document.documentId);
          state.document = installInputDocument(services.documents, services.viewSessions, state.document, documentEnvelope);
          state.design = design;
          state.currentSource = nextSourceFiles.length === 1 ? nextSourceFiles[0].text ?? null : null;
          state.currentSourceLabel = effectiveLabel;
          state.sourceIdentity = sourceIdentity;
          resetDesignWorkspace(state, () => services.singleViewSession.resetNavigation(), compareSync);
          state.sourceFiles = nextSourceFiles;
          services.compareViewSessions.resetState();
          state.currentModule = null;
          services.singleViewSession.importState({ layoutPolicy });
          state.searchIndex = searchIndex;
          services.clearSearch();
          state.timing = timing;
          compareSideActions?.updateCompareSideTimingControls?.();
          if (restore?.searchQuery) {
            state.searchQuery = restore.searchQuery;
            elements.searchInput.value = restore.searchQuery;
            services.handleSearchInput({ openResults: false });
          }
          services.renderModuleOptions();
          services.selectModule(firstModule.name, { historyMode: "restore", deferRender: true,
            ...(restore?.occurrenceContext || {}) });
          restoreSessionNavigation(restore, services.singleViewSession);
          elements.coneDepthInput.value = String(state.coneDepth);
          elements.faninDepthInput.value = String(state.faninDepth);
          elements.fanoutDepthInput.value = String(state.fanoutDepth);
          restoreSessionCameraAndRouting(restore, { bridge: services.singleViewSession, setOverrides: services.setSingleOverrides,
            overrides: { nodePositions: state.nodePositions, nodeSizes: state.nodeSizes, graphOverrides: state.graphOverrides },
            logProcess: services.logProcess, documentId: state.document.documentId, documentRevision: state.document.sourceRevision, moduleName: firstModule.name });
          services.renderStats();
        };
        const viewCandidate = activity && prepareDesignCandidate({ document: documentEnvelope,
          sourceIdentity, module: firstModule, restore, timing, layoutPolicy,
          query: services.singleViewSession.readQuery(), commit });
        if (!viewCandidate) commit();
        return new Promise((resolve, reject) => services.renderCurrentModuleGraph({
          signal, viewCandidate,
          readyMessage: readyMessage + diagnostics.summary,
          onRendered: (graph) => {
            showDesignWarnings?.(diagnostics);
            if (reloadTiming) emitImportLog("warning", "persistence", reloadHint, {
              operation: "session.restore", code: "session.timing-reload-required", recovery: "restored-without-timing",
              documentId: documentEnvelope.documentId, documentRevision: documentEnvelope.sourceRevision, moduleName: firstModule.name
            });
            if (archiveRestore && restore?.selectedObjectRef) restoreSelection?.(restore, graph);
            services.recordViewHistory({ label: "Open document" });
            restore?.onRendered?.(graph);
            resolve(graph);
          },
          onFailed: (error) => {
            restore?.onFailed?.(error);
            reject(error);
          },
          onCancelled: () => {
            restore?.onCancelled?.();
            reject(createStartupCancellationError());
          }
        }));
      } catch (error) {
        if (error?.name === "AbortError" || signal?.aborted) throw error;
        if (restoreMulti || archiveRestore) reportRestoreFailure(error);
        else emitImportLog("error", "import", `Load failed: ${errorMessage(error)}`, {
          operation: canAppend ? "import.merge-netlist" : "import.netlist", code: "netlist.load-failed",
          label, fileName: label, error, compareSide, documentId: state.document?.documentId,
          documentRevision: state.document?.sourceRevision, recovery: "retained-previous-view"
        });
        services.setStatus(`Load failed: ${errorMessage(error)}`);
        throw error;
      }
    }
  }

  function applyCompareDesignMerge({
    design, documentEnvelope, searchIndex, nextSourceFiles, effectiveLabel, compareSide, onDesignParsed,
    prevCurrentSnapshot, prevLeftSnapshot, prevRightSnapshot, signal, diagnostics
  }) {
    const sourceIdentity = createDesignSourceIdentity(effectiveLabel, nextSourceFiles);
    const clearDemoTiming = state.timing?.builtInSample;
    const commit = () => {
      if (activity) onDesignParsed?.();
      if (state.document?.documentId) services.workspaceJobs.cancelDocument(state.document.documentId);
      state.document = services.documents.open(documentEnvelope);
      services.viewSessions.closeByDocument(documentEnvelope.documentId);
      state.viewHistory = remapHistoryAfterAppend(state.viewHistory, state.design.modules, design.modules);
      state.design = design;
      state.sourceFiles = nextSourceFiles;
      state.currentSource = null;
      state.currentSourceLabel = effectiveLabel;
      state.sourceIdentity = sourceIdentity;
      if (clearDemoTiming) state.timing = null;
      state.searchIndex = searchIndex;
      services.clearSearch();
      const remappedCurrent = remapModule(design.modules, prevCurrentSnapshot) || design.modules[0];
      state.currentModule = remappedCurrent;
      services.renderModuleOptions();
    };
    const latestSourceFile = design.modules[design.modules.length - 1]?.sourceFile || null;
    const addedModules = latestSourceFile
      ? design.modules.filter((m) => m.sourceFile === latestSourceFile)
      : [];
    let leftModule = remapModule(design.modules, prevLeftSnapshot);
    let rightModule = remapModule(design.modules, prevRightSnapshot);
    if (compareSide === "left") {
      leftModule = pickAddedCompareModule(addedModules, rightModule) || leftModule;
    } else if (compareSide === "right") {
      rightModule = pickAddedCompareModule(addedModules, leftModule) || rightModule;
    }
    const readyMessage = `Loaded ${effectiveLabel}: ${design.modules.length} module(s)` +
      (clearDemoTiming ? " · Sample timing cleared" : "") + diagnostics.summary;
    const pair = activity && readPair?.(leftModule, rightModule, design, compareSide);

    return new Promise((resolve, reject) => {
      const callbacks = {
        signal, readyMessage,
        onCommitted: (graphs) => {
          showDesignWarnings?.(diagnostics);
          services.renderStats();
          services.setStatus(readyMessage);
          services.commitViewHistory({ label: "Merge Compare design" });
          resolve(graphs);
        },
        onFailed: reject,
        onCancelled: () => reject(createStartupCancellationError("Compare merge render was cancelled"))
      };
      if (pair) {
        const viewCandidate = prepareMergeCandidate({
          document: documentEnvelope, sourceIdentity, left: leftModule, right: rightModule,
          pair, commit() {
            commit();
            compareSideActions.applyMergedCompareModules({ deferRender: true,
              merged: viewCandidate.compare, retainWorkspace: pair.retainWorkspace,
              leftModuleName: leftModule.name, rightModuleName: rightModule.name });
          }
        });
        if (clearDemoTiming) viewCandidate.compare.timing = null;
        services.renderCompareGraphs({ ...callbacks, viewCandidate });
        return;
      }
      commit();
      if (compareSideActions?.applyMergedCompareModules) {
        compareSideActions.applyMergedCompareModules({
          ...callbacks, leftModuleName: leftModule?.name || null, rightModuleName: rightModule?.name || null
        });
        return;
      }
      if (leftModule) state.compare.leftModuleName = leftModule.name;
      if (rightModule) state.compare.rightModuleName = rightModule.name;
      services.renderCompareGraphs(callbacks);
    });
  }

  return Object.freeze({ initializeApplication, createStartupHandlers, loadQuickInputText, loadTimingText, loadDesign });
}

function createStartupCancellationError(message = "Startup render was cancelled") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export const inputPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "cellConfig", "compare",
    "compareWorkspaces", "coneDepth", "coneRootNodeId", "currentModule", "currentSource", "currentSourceLabel",
    "design", "document", "faninDepth", "fanoutDepth", "focusedRootNodeIds",
    "focusedRootRefs", "fullGraph", "graph", "graphOverrides", "layoutFallbackFromProviderId",
    "layoutProviderId", "moduleWorkspaces", "nodePositions", "nodeSizes", "occurrenceContext",
    "restoringViewHistory", "scene", "searchIndex", "searchQuery", "searchResults", "selectedNet",
    "selectedNodeId", "singleWorkspaceIdentity", "sourceFiles", "sourceIdentity", "timing", "timingBadgeChoices", "timingBadgePositions",
    "viewHistory", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "coneDepthInput", "faninDepthInput", "fanoutDepthInput", "layoutProviderSelect", "searchInput"
  ],
  services: [
    "compareViewSessions",
    "clearSearch", "documents", "focusStartupCell", "focusStartupCells", "importRequests",
    "singleViewSession", "exitCompareView", "handleSearchInput", "loadLayoutGolden", "logProcess", "netlistFeature", "renderCompareGraphs",
    "commitViewHistory", "recordViewHistory", "renderCurrentModuleGraph", "renderModuleOptions", "renderStats", "rerenderPreservingView",
    "selectModule", "selectStartupModule", "setSingleOverrides", "setSingleTransform", "setStatus", "viewSessions",
    "workspaceJobs"
  ]
});
