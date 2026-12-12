import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";
import { prepareCompareTimingImport } from "./compare_side_timing.js";
import { normalizeCompareSyncSettings } from "./compare_sync_settings.js";
import { prepareDesignSources, sourcePayloadForIdentity, snapshotModuleIdentity, findModuleByName, remapModule, pickAddedCompareModule } from "./design_source_identity.js";
import { fetchStartupManifest, executeStartupManifest } from "./startupController.js";
import { sampleNetlist } from "./sampleNetlist.js";
import { sampleTiming } from "./sampleTiming.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../layout/providerDefaults.js";
import { parseCellConfig } from "../infer/cellConfig.js";
import { getLayoutGoldenState } from "../domains/netlist/layout_golden.js";
import { importTimingSource, mergeImportedTiming } from "../domains/netlist/timing_import.js";
import { mergeNetlistSources } from "../domains/netlist/design_merge.js";
import {
  resetTimingPresentation,
  resetDesignWorkspace
} from "./appState.js";
import { logDesignDiagnostics } from "./design_diagnostics.js";
import { importDesignSource } from "./designInput.js";
import { createSourceIdentity } from "../persistence/source_identity.js";
import { writeTimingLog } from "./timing_match_log.js";
import { remapHistoryAfterAppend } from "./viewHistory.js";
import { restoreSessionCameraAndRouting, restoreSessionNavigation } from "./session_view_restore.js";
import { resolveImportedWorkspacePolicy, assertCurrentImport } from "./netlist_workspace_policy.js";
import { prepareProviderDocument, preparedDesignSources, providerInputIdentity, installInputDocument, assertProviderFileMerge, prepareProviderView } from "./prepared_design_input.js";

function formatImportedTimingCount({ instanceCount, pathCount }) {
  return `${instanceCount} instance(s)${pathCount ? ` · ${pathCount} critical path(s)` : ""}`;
}

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createInputController({ state, elements, services, restoreComparePath, validateSavedPath, compareSideActions = null }) {
  async function initializeApplication(session) {
    const request = services.importRequests.begin();
    let restoringSession = false;
    try {
      const manifest = await fetchStartupManifest(globalThis.location?.search || "", undefined, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!manifest) {
        restoringSession = Boolean(session);
        const firstRestoredFile = Array.isArray(session?.sourceFiles)
          ? session.sourceFiles.find((entry) => entry && typeof entry.text === "string")
          : null;
        const startupSource = firstRestoredFile?.text || session?.source || sampleNetlist;
        const startupLabel = firstRestoredFile?.name || session?.sourceLabel || "built-in sample";
        await loadDesign(startupSource, startupLabel, session, { archiveRestore: Boolean(session), signal: request.signal });
        restoringSession = false;
        if (session?.comparePathView && !session.pathSourceUnverified && request.isCurrent() && session.sourceIdentity?.fingerprint === state.sourceIdentity?.fingerprint) await restoreComparePath?.(session.comparePathView);
        return;
      }
      emitImportLog("info", "launcher", "Applying EDA startup manifest");
      await executeStartupManifest(manifest, createStartupHandlers(request.signal), { signal: request.signal });
    } catch (error) {
      if (!request.isCurrent() || readErrorField(error, "name") === "AbortError") return;
      if (!restoringSession) emitImportLog("error", "launcher", `Startup failed: ${errorMessage(error)}`, {
        operation: "startup.apply", code: "startup.failed", error
      });
      if (!state.currentModule) {
        try { await loadDesign(sampleNetlist, "built-in sample", null, { signal: request.signal }); }
        catch (fallbackError) {
          if (!request.isCurrent() || readErrorField(fallbackError, "name") === "AbortError") return;
          throw fallbackError;
        }
      }
    }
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
        state.cellConfig = parseCellConfig(input.text);
        emitImportLog("info", "launcher", `Applied Cell Config ${input.name}`, {
          definitionCount: Object.keys(state.cellConfig.cells).length
        });
      },
      loadNetlist(input, target) {
        return loadDesign(input.text, input.name, { moduleName: target.module }, { signal });
      },
      loadTiming(input) {
        return loadTimingText(input.text, input.name);
      },
      ensureDesign() {
        if (state.currentModule) return undefined;
        return loadDesign(sampleNetlist, "built-in sample", null, { signal });
      },
      selectModule: services.selectStartupModule,
      focusCell: services.focusStartupCell,
      focusCells: services.focusStartupCells,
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
        preparedDocument: options.preparedDocument }).then(() => kind);
    }
    if (kind === "golden") {
      return Promise.resolve(services.loadLayoutGolden(getLayoutGoldenState(text), label)).then(() => kind);
    }

    return Promise.resolve(loadTimingText(text, label, { signal, append, compareSide })).then(() => kind);
  }

  function loadTimingText(text, label, { signal, append = false, compareSide = null } = {}) {
    const context = { operation: "timing.import", fileName: label, compareSide, append,
      documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision };
    writeTimingLog(services.logProcess, "info", `Parsing timing ${label}`, { ...context, code: "timing.parse-started" });
    let imported;
    try {
      imported = importTimingSource(text, { name: label });
    } catch (error) {
      writeTimingLog(services.logProcess, "error", `Timing parse failed: ${errorMessage(error)}`,
        { ...context, code: "timing.parse-failed", error });
      throw error;
    }
    const { recordCount, scopeCount, diagnosticCount, pathCount } = imported.summary;
    writeTimingLog(services.logProcess, diagnosticCount ? "warning" : "info",
      `Parsed ${recordCount} timing record(s) in ${scopeCount} scope(s) from ${label}${pathCount ? ` · ${pathCount} critical path(s)` : ""}`,
      { ...context, code: diagnosticCount ? "timing.parsed-with-warnings" : "timing.parsed", ...imported.summary });
    if (compareSide === "left" || compareSide === "right") {
      const { viewCandidate, sideTiming } = prepareCompareTimingImport(
        state.compare, compareSideActions, compareSide, imported.timing, label, append);
      const sideLabel = compareSide === "left" ? "A" : "B";
      const count = formatImportedTimingCount(sideTiming || imported.summary);
      if (state.compare.active) {
        return new Promise((resolve, reject) => services.renderCompareGraphs({
          signal,
          viewCandidate,
          activityOptions: { operation: "compare.timing.import", title: `Loading ${sideLabel} timing` },
          onCommitted: (graphs) => {
            services.renderStats();
            compareSideActions?.refreshCompareSelection?.();
            services.setStatus(`Loaded ${sideLabel} timing ${label}: ${count}`);
            resolve(graphs);
          },
          onFailed: reject,
          onCancelled: () => reject(createStartupCancellationError("Timing render was cancelled"))
        }));
      }
      services.setStatus(`Loaded ${sideLabel} timing ${label}: ${count}`);
      return Promise.resolve(null);
    }

    state.timing = append ? mergeImportedTiming(state.timing, imported.timing) : imported.timing;
    compareSideActions?.updateCompareSideTimingControls?.();
    resetTimingPresentation(state);
    if (state.compare.active) {
      return new Promise((resolve, reject) => services.renderCompareGraphs({
        signal,
        onCommitted: (graphs) => {
          services.renderStats();
          compareSideActions?.refreshCompareSelection?.();
          services.setStatus(`Loaded timing ${label}: ${formatImportedTimingCount(state.timing)}`);
          resolve(graphs);
        },
        onFailed: reject,
        onCancelled: () => reject(createStartupCancellationError("Timing render was cancelled"))
      }));
    }
    if (state.currentModule) {
      return new Promise((resolve, reject) => services.rerenderPreservingView(state.selectedNodeId, {
        signal,
        onRendered: (graph) => {
          services.renderStats();
          services.setStatus(`Loaded timing ${label}: ${formatImportedTimingCount(state.timing)}`);
          resolve(graph);
        },
        onFailed: reject,
        onCancelled: () => reject(createStartupCancellationError("Timing render was cancelled"))
      }));
    }
    services.setStatus(`Loaded timing ${label}: ${formatImportedTimingCount(state.timing)}`);
    return Promise.resolve(null);
  }

  function emitImportLog(level, phase, message, details) {
    writeProcessLogSafely(services.logProcess, level, phase, message, details);
  }

  function loadDesign(source, label, restore = null, { signal, append = false, compareSide = null, onDesignParsed, archiveRestore = false, preparedDocument = null } = {}) {
    assertCurrentImport(signal);
    emitImportLog("info", "import", `Loading design ${label}`);
    const { nextSourceFiles, restoreMulti, canAppend, effectiveLabel } =
      preparedDocument ? preparedDesignSources(label) : prepareDesignSources(state, source, label, restore, append, compareSide);
    const revision = (state.document?.sourceRevision || 0) + 1;

    function reportRestoreFailure(error) {
      emitImportLog("error", "persistence", `Stored design could not be restored: ${errorMessage(error)}`, {
        operation: "session.restore", code: "session.restore-failed", fileCount: nextSourceFiles.length,
        moduleName: restore?.moduleName, error
      });
    }
    let documentEnvelope;
    try {
      assertProviderFileMerge(state.document, append, compareSide);
      documentEnvelope = prepareProviderDocument(preparedDocument, { append, compareSide, source }) || (nextSourceFiles.length > 1
        ? mergeNetlistSources(nextSourceFiles, { documentId: "document:primary", sourceRevision: revision })
        : importDesignSource(source, { name: label, documentId: "document:primary", sourceRevision: revision }));
    } catch (error) {
      const providerFailure = readErrorField(error, "code")?.startsWith("provider.");
      if (restoreMulti) reportRestoreFailure(error);
      else emitImportLog("error", providerFailure ? "import" : "parse", `Design ${providerFailure ? "import" : "parse"} failed: ${errorMessage(error)}`, {
        operation: canAppend ? "import.merge-netlist" : "import.netlist",
        code: readErrorField(error, "code") || (canAppend ? "netlist.merge-parse-failed" : "netlist.parse-failed"),
        fileName: label, domainId: "netlist", compareSide, append: canAppend, error,
        documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision
      });
      services.setStatus(`${providerFailure ? "Import" : "Parse"} failed: ${errorMessage(error)}`);
      throw error;
    }

    try {
      const design = documentEnvelope.model;
      const restoredModule = findModuleByName(design.modules, restore?.moduleName || preparedDocument?.model.provider.topModules?.[0]);
      if (restore?.moduleName && !restoredModule) {
        throw new Error(`Startup module not found: ${restore.moduleName}`);
      }
      onDesignParsed?.();
      assertCurrentImport(signal);
      logDesignDiagnostics(emitImportLog, design, effectiveLabel, nextSourceFiles.length, compareSide, canAppend);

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
          design, documentEnvelope, nextSourceFiles, effectiveLabel, compareSide,
          prevCurrentSnapshot, prevLeftSnapshot, prevRightSnapshot, signal
        });
      }

      if (state.compare.active) services.exitCompareView({ deferSingleRender: true });
      if (state.document?.documentId) services.workspaceJobs.cancelDocument(state.document.documentId);
      state.document = installInputDocument(services.documents, services.viewSessions, state.document, documentEnvelope);
      state.design = design;
      state.currentSource = nextSourceFiles.length === 1 ? source : null;
      state.currentSourceLabel = effectiveLabel;
      state.sourceIdentity = createSourceIdentity(effectiveLabel, preparedDocument ? providerInputIdentity(documentEnvelope) : sourcePayloadForIdentity(nextSourceFiles, source));
      if ((restore?.showPath || restore?.comparePathView) && (restore.pathSourceUnverified || restore.sourceIdentity?.fingerprint !== state.sourceIdentity.fingerprint)) {
        emitImportLog("warning", "persistence", "Source changed; saved Show Path endpoints cleared", {
          operation: "show-path.restore", code: "show-path.source-mismatch", moduleName: restore.moduleName, documentId: state.document.documentId });
        restore = { ...restore, showPath: null, comparePathView: null, occurrenceContext: null };
      }
      const compareSync = restore?.compareSync ?? restore?.comparePathView?.compare ??
        (canAppend ? normalizeCompareSyncSettings(state.compare) : null);
      resetDesignWorkspace(state, () => services.singleViewSession.resetNavigation(), compareSync);
      state.sourceFiles = nextSourceFiles;
      services.compareViewSessions.resetState();
      state.currentModule = null;
      services.singleViewSession.importState({ layoutPolicy: resolveImportedWorkspacePolicy(services.singleViewSession.readState().layoutPolicy,
        { archiveRestore, canAppend, storedPolicy: restore?.layoutPolicy }) });
      state.searchIndex = services.netlistFeature.buildSearchIndex(documentEnvelope);
      services.clearSearch();
      if (restore?.timing) {
        state.timing = restore.timing;
      } else if (preservedTiming) {
        state.timing = preservedTiming;
      } else if (label === "built-in sample" && !restore?.timingDisabled) {
        try {
          const imported = importTimingSource(sampleTiming, { name: "built-in sample timing" });
          state.timing = imported.timing;
        } catch (error) {
          emitImportLog("warning", "timing", "Built-in sample timing could not be loaded", { error });
          state.timing = null;
        }
      }
      compareSideActions?.updateCompareSideTimingControls?.();
      if (restore?.searchQuery) {
        state.searchQuery = restore.searchQuery;
        elements.searchInput.value = restore.searchQuery;
        services.handleSearchInput({ openResults: false });
      }
      services.renderModuleOptions();
      const firstModule = (canAppend && remapModule(design.modules, prevCurrentSnapshot))
        || restoredModule
        || state.design.modules[0];
      const readyMessage = state.timing
        ? `Loaded ${effectiveLabel}: ${state.design.modules.length} module(s), timing: ${state.timing.instanceCount} instance(s)`
        : `Loaded ${effectiveLabel}: ${state.design.modules.length} module(s)`;
      services.selectModule(firstModule.name, { historyMode: "restore", deferRender: true,
        ...(restore?.occurrenceContext || {}) });
      if (restore?.showPath) {
        try { validateSavedPath?.(restore.showPath, firstModule, restore.occurrenceContext); }
        catch (error) {
          emitImportLog("warning", "persistence", "Saved Show Path could not be restored", {
            operation: "show-path.restore", code: readErrorField(error, "code"), error, documentId: state.document.documentId, moduleName: firstModule.name });
          restore = { ...restore, showPath: null };
        }
      }
      restoreSessionNavigation(restore, services.singleViewSession);
      elements.coneDepthInput.value = String(state.coneDepth);
      elements.faninDepthInput.value = String(state.faninDepth);
      elements.fanoutDepthInput.value = String(state.fanoutDepth);
      restoreSessionCameraAndRouting(restore, { bridge: services.singleViewSession, setOverrides: services.setSingleOverrides,
        overrides: { nodePositions: state.nodePositions, nodeSizes: state.nodeSizes, graphOverrides: state.graphOverrides },
        logProcess: services.logProcess, documentId: state.document.documentId, documentRevision: state.document.sourceRevision, moduleName: firstModule.name });
      const completion = new Promise((resolve, reject) => services.renderCurrentModuleGraph({
        signal,
        readyMessage,
        onRendered: (graph) => {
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
      services.renderStats();
      return completion;
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error;
      if (restoreMulti) reportRestoreFailure(error);
      else emitImportLog("error", "import", `Load failed: ${errorMessage(error)}`, {
        operation: "import.netlist", code: "netlist.load-failed", label, fileName: label, error
      });
      services.setStatus(`Load failed: ${errorMessage(error)}`);
      throw error;
    }
  }

  function applyCompareDesignMerge({
    design, documentEnvelope, nextSourceFiles, effectiveLabel, compareSide,
    prevCurrentSnapshot, prevLeftSnapshot, prevRightSnapshot, signal
  }) {
    if (state.document?.documentId) services.workspaceJobs.cancelDocument(state.document.documentId);
    state.document = services.documents.open(documentEnvelope);
    services.viewSessions.closeByDocument(documentEnvelope.documentId);
    state.viewHistory = remapHistoryAfterAppend(state.viewHistory, state.design.modules, design.modules);
    state.design = design;
    state.sourceFiles = nextSourceFiles;
    state.currentSource = null;
    state.currentSourceLabel = effectiveLabel;
    state.sourceIdentity = createSourceIdentity(effectiveLabel, sourcePayloadForIdentity(nextSourceFiles, ""));
    state.searchIndex = services.netlistFeature.buildSearchIndex(documentEnvelope);
    services.clearSearch();
    const remappedCurrent = remapModule(design.modules, prevCurrentSnapshot) || design.modules[0];
    state.currentModule = remappedCurrent;
    services.renderModuleOptions();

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
    const readyMessage = `Loaded ${effectiveLabel}: ${design.modules.length} module(s)`;

    return new Promise((resolve, reject) => {
      const callbacks = {
        signal, readyMessage,
        onCommitted: (graphs) => {
          services.renderStats();
          services.setStatus(readyMessage);
          services.commitViewHistory({ label: "Merge Compare design" });
          resolve(graphs);
        },
        onFailed: reject,
        onCancelled: () => reject(createStartupCancellationError("Compare merge render was cancelled"))
      };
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
