import { createProviderSnapshotCompare } from "../application/provider_snapshot_compare.js";
import { resolveSnapshotCatalogue } from "../application/provider_snapshot_catalogue.js";
import { PROVIDER_SNAPSHOT_EXTENSION_LIMITS } from "../contracts/provider_snapshot_extension.js";
import { loadProviderSnapshot } from "../application/provider_snapshot_loader.js";
import { providerDesignToDocument } from "../domains/netlist/provider_ir_adapter.js";
import { registerProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { timingOverlayToDataset } from "../domains/netlist/provider_timing_adapter.js";
import { compareMappedModules } from "../domains/netlist/mapping_compare.js";
import { compareSnapshotPathSlack } from "../domains/netlist/mapping_timing_compare.js";
import { normalizeCellMapping, normalizeSnapshotScope } from "../contracts/provider_snapshot.js";
import { createProviderSnapshotPanel } from "../ui/provider_snapshot_panel.js";
import { createMappingComparePanel } from "../ui/mapping_compare_panel.js";
import { createProviderSnapshotView } from "./provider_snapshot_view.js";
import { readNetlistViewSource } from "./compare_source_scope.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";
import { DEFAULT_FOCUSED_VIEW_POLICY } from "../foundation/view_policy.js";
import { compareModules } from "../analysis/moduleCompare.js";

const sides = ["left", "right"];
let sequence = 0;
const abort = () => Object.assign(new Error("Snapshot operation was cancelled"), { name: "AbortError", code: "CANCELLED" });

// Composition and explicit legacy state commands. Long-lived clients/leases
// belong to the application session, never IR, history, Session or artifacts.
export function createProviderSnapshotCommands({ state, getElements, services, actions, presentation, workspace, activity, compute }) {
  const identity = workspace.identity;
  const specifications = new Map(), selections = new Map();
  let configuration, activePair, panel, opening = null, listing = null;
  function report(error, details = {}, level = "warning") {
    if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
    try { services.logProcess(level, "navigation", "Snapshot comparison needs attention", {
      operation: "compare.snapshot", code: "compare.mapping-partial", ...details, error }, { onlyIfUnreported: true }); }
    catch { /* Diagnostics cannot mask the source operation. */ }
  }
  function closeClient(client, primary, context) {
    try { client.close(); }
    catch (error) {
      if (!primary) throw error;
      report(error, { ...context, operation: "compare.snapshot.release", code: "compare.snapshot-release-failed" });
    }
  }
  const analyze = ({ cellMapping, from, to, ...options }) => compareMappedModules({ ...options, from, to,
    cellMapping: cellMapping ?? { version: 1, from, to, groups: [] } });
  const prepareView = createProviderSnapshotView({ state, getElements, services, actions, presentation, analyze, workspace, compute });
  const operation = createProviderSnapshotCompare({ logProcess: (...args) => services.logProcess(...args), wasReported: wasProviderRequestReported,
    async loadSnapshot(scope, request) {
      const specification = specifications.get(request.requestId), config = specification.configuration;
      const row = specification.catalogue.revisions.find(row => row.info.sourceRevision === scope.sourceRevision && row.info.designId === scope.designId);
      if (!row) throw Object.assign(new Error("Requested historical metadata is unavailable"), { code: "compare.snapshot-unavailable" });
      const documentId = `${request.requestId}:${request.context.side}`;
      const context = { ...request.context, documentId };
      const client = config.createClient({ isCurrent: request.isCurrent });
      const releases = [];
      let document, stopped = false;
      const release = () => {
        if (stopped) return;
        stopped = true;
        const failures = [], attempt = action => { try { action(); } catch (error) { failures.push(error); } };
        attempt(() => client.close());
        for (const detach of releases) attempt(detach);
        if (document) {
          attempt(() => services.workspaceJobs.cancelDocument(document.documentId));
          attempt(() => services.viewSessions.closeByDocument(document.documentId));
          attempt(() => services.documents.close(document.documentId));
        }
        if (failures.length) throw failures[0];
      };
      try {
        const loaded = await loadProviderSnapshot({ client, info: row.info, scope, toDocument: providerDesignToDocument,
          documentId, signal: request.signal, isCurrent: request.isCurrent, context });
        document = services.documents.open(loaded.document);
        for (const module of document.model.modules) releases.push(registerProviderModuleSource(module, { client, info: row.info,
          documentId, signal: request.signal, isCurrent: request.isCurrent, capabilities: config.capabilities.capabilities,
          availableRevision: () => scope.sourceRevision }));
        let timing = null;
        if (config.capabilities.capabilities.includes("timing")) {
          request.onProgress({ phase: "fetching", detail: "Fetching timing from provider" });
          if (request.signal.aborted || !request.isCurrent()) throw abort();
          const analysis = config.capabilities.timingContexts?.[0] || { corner: "default", mode: "default", unit: "ns" };
          try {
            const overlay = await client.request("timing.getOverlay", { designId: scope.designId, revision: scope.sourceRevision,
              moduleName: scope.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: scope.occurrencePath,
              scope: scope.occurrencePath.length ? "occurrence" : "module", corner: analysis.corner, mode: analysis.mode }, { ...request, context });
            timing = timingOverlayToDataset(overlay, { current: row.info, expected: { ...scope, ...analysis }, rootModuleName: scope.rootModuleName });
          } catch (error) {
            if (request.signal.aborted || !request.isCurrent()) throw abort();
            if (!wasProviderRequestReported(error)) report(error, { ...context, code: "compare.snapshot-timing-unavailable" });
          }
        }
        return { document, scope: loaded.scope, timing, release };
      } catch (error) {
        if (error?.code === "provider.stale-revision" || error?.providerCode === "STALE_REVISION") {
          specification.unavailableRevision = scope.sourceRevision;
        }
        try { release(); } catch (cleanupError) { report(cleanupError, { ...context,
          operation: "compare.snapshot.release", code: "compare.snapshot-release-failed" }); }
        throw error;
      }
    },
    async loadMapping(scopes, request) {
      const config = specifications.get(request.requestId).configuration;
      if (!config.capabilities.capabilities.includes("cellMapping")) return null;
      const client = config.createClient({ isCurrent: request.isCurrent });
      let primary;
      try { return (await client.request("design.getRevisionMapping", scopes, request)).mapping; }
      catch (error) { primary = error; throw error; }
      finally { closeClient(client, primary, request.context); }
    },
    port: { async preparePair(pair, request) {
      const transaction = await prepareView(pair, request), install = transaction.install;
      return { ...transaction, get warning() { return transaction.warning; }, install() {
        if (!install()) return false;
        activePair = { ...pair, mapping: pair.cellMapping, origin: "provider", reported: new Set(), requestId: request.requestId };
        return true;
      } };
    } }
  });
  const source = side => readNetlistViewSource(state, side);
  function currentScopes() {
    return state.compare.sourceBindings ? Object.freeze(Object.fromEntries(sides.map(side => [side, state.compare.sourceBindings[side].scope]))) : null;
  }
  function analyzeCurrent(leftModule, rightModule, leftGraph, rightGraph) {
    if (!activePair || !state.compare.sourceBindings) return compareModules(leftModule, rightModule, leftGraph, rightGraph);
    return analyze({ leftModule, rightModule, leftGraph, rightGraph, from: source("left").scope, to: source("right").scope,
      cellMapping: activePair.mapping });
  }
  function refresh() {
    if (!state.compare.active || !state.compare.sourceBindings || !activePair) { panel?.render({}); return; }
    const mapping = state.compare.analysis?.mapping;
    for (const diagnostic of mapping?.diagnostics || []) {
      if (activePair.reported.has(diagnostic.reason)) continue;
      activePair.reported.add(diagnostic.reason);
      report(diagnostic.error || Object.assign(new Error("Mapping references do not match the current snapshot objects"), { code: diagnostic.code }), {
        operation: "compare.mapping", code: "compare.mapping-partial", requestId: activePair.requestId,
        fromRevision: source("left").scope.sourceRevision, toRevision: source("right").scope.sourceRevision,
        reason: diagnostic.reason, invalidGroupCount: diagnostic.invalidGroupCount });
    }
    panel?.render({ mapping: mapping && { ...mapping, origin: activePair.origin },
      direction: `A ${source("left").scope.sourceRevision} → B ${source("right").scope.sourceRevision}`,
      pairLabel: `${source("left").scope.designId} · A rev ${source("left").scope.sourceRevision} / B rev ${source("right").scope.sourceRevision}`,
      slackComparison: compareSnapshotPathSlack(state.compare.sideTiming.left, state.compare.sideTiming.right, source("left").scope, source("right").scope) });
  }
  async function afterCommit(recordHistory = true) {
    const elements = getElements();
    const pair = activePair, bindings = state.compare.sourceBindings, graphs = state.compare.graphs;
    const current = () => activePair === pair && state.compare.active && state.compare.sourceBindings === bindings && state.compare.graphs === graphs;
    if (!current()) throw abort();
    await Promise.all(sides.map(side => actions.renderGraphMount(elements[side + "Mount"], state.compare.graphs[side],
      { scene: state.compare.scenes[side], alreadyMounted: true, isCurrent: current })));
    if (!current()) throw abort();
    actions.renderCompareOutputOptions(actions.getCompareModule("left"), actions.getCompareModule("right"));
    for (const side of sides) actions.updateCompareSideStatus(side, actions.getCompareModule(side), "ready");
    actions.updateCompareSideTimingControls(); actions.applyCompareHighlights(); actions.applyCompareTransforms();
    actions.updateViewControls(); actions.renderStats(); actions.renderDiagnostics(); actions.updateModuleHierarchyPicker();
    refresh(); if (recordHistory) actions.recordViewHistory({ label: "Compare snapshots" });
    actions.setStatus("Live Snapshot Compare ready");
  }
  async function open(options = {}) {
    const parent = activity?.forSignal(options.signal);
    const task = parent || activity?.begin({ operation: "compare.snapshot.open", title: "Comparing live snapshots",
      signal: options.signal, phase: "connecting", detail: "Connecting to provider",
      context: { documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision } });
    try {
      return await openPair({ ...options, signal: task?.signal || options.signal, onProgress: task?.update });
    } catch (error) {
      if (task?.signal.aborted || error?.name === "AbortError" || error?.code === "CANCELLED") return { status: "cancelled" };
      throw error;
    } finally { if (!parent) task?.finish(); }
  }
  async function openPair({ from, to, catalogue, signal, onProgress, isCurrent, recordHistory = true }) {
    const config = configuration;
    if (!config) throw Object.assign(new Error("Live snapshots are unavailable"), { code: "compare.snapshot-unavailable" });
    if (signal?.aborted) throw abort();
    const requestId = `provider-snapshot:${globalThis.crypto?.randomUUID?.() || Date.now().toString(36)}:${++sequence}`;
    const previousDocument = state.document;
    const previousCompare = state.compare;
    const previousIdentity = state.compare.active ? identity.compare() : identity.single();
    const compareActive = state.compare.active;
    const current = () => configuration === config && state.document === previousDocument && state.compare.active === compareActive &&
      previousIdentity === (compareActive ? identity.compare() : identity.single()) &&
      isCurrent?.() !== false;
    if (!catalogue) catalogue = await list(signal, null, { from, to, isCurrent: current });
    else listing?.abort();
    if (signal?.aborted || !current()) throw abort();
    const specification = { configuration: config, catalogue };
    specifications.set(requestId, specification);
    opening = requestId;
    try {
      const result = await operation.open({ from, to, signal, onProgress, isCurrent: current,
        context: { requestId, documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision } });
      if (result.status === "failed" && specification.unavailableRevision)
        return { ...result, unavailableRevision: specification.unavailableRevision };
      if (result.status === "committed") {
        try {
          if (previousCompare.active && !previousCompare.sourceBindings) workspace.saveState?.(previousCompare);
          await afterCommit(recordHistory);
        } catch (error) {
          if (error?.name === "AbortError" || error?.code === "CANCELLED" || activePair?.requestId !== requestId) return { status: "cancelled" };
          report(error, { operation: "compare.snapshot.present", code: "compare.snapshot-presentation-partial", requestId, outcome: "committed" });
          return { ...result, partial: true, error, reported: true };
        }
      }
      return result;
    } finally { specifications.delete(requestId); if (opening === requestId) opening = null; }
  }
  async function list(signal, cursor = null, history = null) {
    const config = configuration;
    if (!config) throw new Error("No live snapshot source is configured");
    listing?.abort();
    const controller = new AbortController(); listing = controller;
    const current = () => configuration === config && !controller.signal.aborted && history?.isCurrent() !== false;
    const client = config.createClient({ isCurrent: current });
    const context = { documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
      ...(history && { fromRevision: history.from.sourceRevision, toRevision: history.to.sourceRevision }),
      designId: config.info.designId, requestId: "snapshot-list:" + ++sequence };
    const parent = activity?.forSignal(signal);
    const task = parent || activity?.begin({ operation: "compare.snapshot.list", title: "Listing revisions", signal, context });
    task?.update({ phase: "fetching", detail: "Fetching revisions from provider" });
    const cancel = () => controller.abort();
    const activeSignal = task?.signal || signal;
    activeSignal?.addEventListener("abort", cancel, { once: true });
    let primary;
    try {
      if (activeSignal?.aborted) throw abort();
      const readPage = async pageCursor => {
        const result = await client.request("design.listRevisions", { designId: config.info.designId,
          limit: PROVIDER_SNAPSHOT_EXTENSION_LIMITS.maximumSnapshotsPerPage, cursor: pageCursor },
        { signal: controller.signal, context });
        if (!current()) throw abort();
        return { revisions: result.snapshots, truncated: result.truncated, nextCursor: result.nextCursor, currentRevision: result.currentRevision };
      };
      if (!history) return await readPage(cursor);
      return await resolveSnapshotCatalogue({ ...history, designId: config.info.designId, readPage, signal: controller.signal });
    } catch (error) { primary = current() ? error : abort(); throw primary; }
    finally {
      activeSignal?.removeEventListener("abort", cancel);
      if (!parent) task?.finish();
      if (listing === controller) listing = null;
      closeClient(client, primary, context);
    }
  }
  function ensurePanel() {
    if (panel) return;
    panel = createMappingComparePanel({ parent: getElements().comparePanel, onFocus: focusGroup, onImport: importMapping,
      onFailure: (error, details) => report(error, details) });
  }
  function focusGroup(id) {
    const group = state.compare.analysis?.mapping?.groups.find(group => group.id === id);
    if (!group || !state.compare.sourceBindings) return Promise.reject(new Error("Mapping region is unavailable"));
    const roots = { left: group.leftNodeIds, right: group.rightNodeIds };
    if (sides.some(side => roots[side].length > DEFAULT_FOCUSED_VIEW_POLICY.maximumRoots))
      return Promise.reject(Object.assign(new Error("Mapping region exceeds the Focused root budget"), { code: "compare.mapping-focus-budget" }));
    const compare = state.compare, previousIdentity = identity.compare();
    const stillCurrent = () => state.compare === compare && state.compare.active &&
      identity.compare() === previousIdentity;
    const commands = Object.fromEntries(sides.map(side => [side, { type: "focus.replace", objectRefs: roots[side].map(nodeId =>
      services.compareViewSessions.objectRef(side, "cell", nodeId)), activeObjectRef: null }]));
    return new Promise((resolve, reject) => actions.renderCompareGraphs({
      focusCandidate: { sides, focusedRootNodeIds: roots, activeFocusedRootNodeId: Object.fromEntries(sides.map(side => [side, roots[side][0] || null])),
        viewModes: { left: "focused", right: "focused" }, outputName: null },
      pathCurrent: stillCurrent, commitPath() {
        for (const side of sides) {
          const result = services.compareViewSessions.dispatch(side, commands[side]);
          if (result.rejected) throw new Error("Mapping Focused command was rejected");
        }
        services.compareViewSessions.importQuery(services.singleViewSession.readQuery(), { left: { viewMode: "focused" }, right: { viewMode: "focused" } });
        state.compare.outputName = null;
      }, onCommitted() { refresh(); actions.recordViewHistory({ label: "Focus mapping region" }); resolve(); }, onFailed: reject, onCancelled: resolve }));
  }
  function importMapping(text) {
    if (!state.compare.sourceBindings || !activePair) throw new Error("Open a live snapshot pair before importing mapping");
    let mapping;
    try { mapping = normalizeCellMapping(text); }
    catch (error) { report(error, { operation: "compare.mapping.import", code: "compare.mapping-partial", outcome: "heuristic-fallback" }); }
    activePair.mapping = mapping || null; activePair.origin = "json"; activePair.reported.clear();
    state.compare.analysis = analyzeCurrent(actions.getCompareModule("left"), actions.getCompareModule("right"), state.compare.fullGraphs.left, state.compare.fullGraphs.right);
    actions.applyCompareHighlights(); refresh();
  }
  async function restoreHistory(entry, nextHistory, options = {}) {
    const scopes = entry.compare?.snapshotScopes;
    if (!scopes) return;
    try {
      const result = await open({ from: scopes.left, to: scopes.right, recordHistory: false, signal: options.signal });
      if (result.status !== "committed") {
        if (result.status === "failed") actions.setStatus("Historical snapshots are unavailable; previous view retained");
        return result;
      }
      const refs = (values, side) => (values || []).map(ref => ({ ...ref, documentId: source(side).document.documentId }));
      const compare = { ...entry.compare,
        focusedRootRefs: Object.fromEntries(sides.map(side => [side, refs(entry.compare.focusedRootRefs?.[side], side)])),
        selectedObjectRefs: Object.fromEntries(sides.map(side => [side, entry.compare.selectedObjectRefs?.[side] ?
          refs([entry.compare.selectedObjectRefs[side]], side)[0] : null])) };
      return await new Promise((resolve, reject) => actions.restoreViewHistoryEntry({ ...entry, compare }, nextHistory,
        { ...options, snapshotPrepared: true, onFinished(outcome = {}) {
          if (outcome.error) reject(outcome.error); else if (outcome.cancelled) reject(abort()); else resolve();
        } }));
    } catch (error) {
      if (error?.name === "AbortError" || error?.code === "CANCELLED") return { status: "cancelled" };
      if (!wasProviderRequestReported(error)) report(error, {
        operation: "history.restore", code: error?.code || "history.snapshot-unavailable",
        designId: scopes.left.designId, documentId: state.document?.documentId,
        fromRevision: scopes.left.sourceRevision, toRevision: scopes.right.sourceRevision
      });
      actions.setStatus("Historical snapshots are unavailable; previous view retained");
      return { status: "failed", error };
    }
  }
  return Object.freeze({ open, list, refresh, analyzeCurrent, currentScopes,
    restoreHistory,
    attach(options) {
      if (!options?.parent || !options.capabilities.capabilities.includes("revisionSnapshots")) return () => {};
      if (configuration && configuration !== options) { listing?.abort(); if (opening) void operation.cancel(); }
      configuration = options; ensurePanel();
      const current = () => configuration === options;
      const control = createProviderSnapshotPanel({ parent: options.parent, selections,
        onList: cursor => current() ? list(undefined, cursor) : Promise.reject(abort()),
        onCompare: input => current() ? open(input) : Promise.reject(abort()),
        onCancel: () => { if (current()) { listing?.abort(); if (opening) void operation.cancel(); } },
        onFailure: (error, details) => { if (current() && !wasProviderRequestReported(error)) report(error, details, "error"); } });
      const view = options.readView();
      control.setSource({ designId: options.info.designId, scope: normalizeSnapshotScope({ designId: options.info.designId,
        sourceRevision: options.info.sourceRevision, moduleName: view.moduleName, rootModuleName: view.rootModuleName, occurrencePath: view.occurrencePath }) });
      return () => { control.dispose(); if (configuration === options) configuration = null; };
    },
    close() {
      listing?.abort();
      activePair = null;
      if (state.compare.sourceBindings) {
        const previous = state.compare;
        state.compare = Object.assign(workspace.createState(previous), { layout: previous.layout,
          singleWorkspaceInvalidated: previous.singleWorkspaceInvalidated });
      }
      panel?.render({}); void operation.close();
    }
  });
}
