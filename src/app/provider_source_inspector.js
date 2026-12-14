import { inspectGraphNet, inspectGraphNode } from "../analysis/graphInspector.js";
import { renderObjectDetails, bindObjectDetailsPanel } from "../ui/objectDetailsPanel.js";
import { createAttributeInspectionLog } from "./attribute_inspection_log.js";

const provenance = value => value?.providerObjectRef || value?.ref?.providerObjectRef;
const scopeKey = scope => JSON.stringify(scope && [scope.documentId, scope.sourceRevision, scope.unitId, scope.rootModuleName, scope.occurrencePath || []]);
const failureKey = (operation, object, side, scope) => JSON.stringify([operation, side, scopeKey(scope), object.id, object.net]);

// Ordinary and projected selections share the same ephemeral Inspector key.
// Keep occurrence segments and range direction intact, even for escaped IDs.
export function inspectionIdentity(scope, side, connectionMode, ref) {
  const { signalId, left, right } = ref.signalSpan || {};
  return JSON.stringify([scope.documentId, scope.sourceRevision, side, scope.rootModuleName, ref.moduleName,
    ref.occurrencePath || [], connectionMode, ref.kind, ref.canonicalId, ref.terminalId, signalId, left, right]);
}

// Inspector owns this synchronous source-query lifecycle. The query owns no
// DOM/logging and never replaces the workspace's original fullGraph.
export function createProviderSourceInspector({ query, readScope, readDisplayGraph, readDetails, readConnectionMode,
  reportFailure = () => {}, onInspection = () => {}, openInModule,
  beginAttributes = createAttributeInspectionLog(({ error, ...details }) => reportFailure(error, details)) }) {
  const failures = new WeakMap(), captureFailureScope = {};
  function report(error, object, side, scope, graph, operation, dedupe = true) {
    if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
    const key = failureKey(operation, object, side, scope);
    let seen = failures.get(graph); if (!seen) { seen = new Set(); failures.set(graph, seen); }
    if (dedupe && seen.has(key)) return;
    seen.add(key); if (seen.size > 32) seen.delete(seen.values().next().value);
    const ref = provenance(object);
    try { reportFailure(error, { operation, code: error?.code || "provider.source-inspection-failed",
      documentId: scope?.documentId, documentRevision: scope?.sourceRevision, sessionId: side ? `compare:${side}` : "single:primary",
      side, moduleName: ref?.moduleName, rootModuleName: scope?.rootModuleName, occurrencePath: ref?.occurrencePath,
      displayObjectId: object.id, retainedPreviousView: true }); }
    catch { /* Diagnostics cannot replace the original inspection failure. */ }
  }
  function render(object, side) {
    const ref = provenance(object);
    if (!ref) return false;
    let graph, scope, connectionMode;
    const contains = () => graph?.view?.providerTrace && (ref.kind === "net" ? graph.edges : graph.nodes)?.includes(object);
    try {
      graph = readDisplayGraph(side);
      scope = readScope(side);
      if (!scope || !contains()) return true;
      connectionMode = readConnectionMode?.(side);
    } catch (error) {
      report(error, object, side, scope, graph || captureFailureScope, "provider.source.inspect");
      return true;
    }
    const captured = scopeKey(scope);
    const current = () => readDisplayGraph(side) === graph && scopeKey(readScope(side)) === captured &&
      readConnectionMode?.(side) === connectionMode && contains();
    const currentAfterFailure = () => { try { return current(); } catch { return true; } };
    const options = { label: ref.displayName, canonicalName: ref.canonicalId, deferLists: true,
      identity: inspectionIdentity(scope, side, connectionMode, ref),
      scope: `${side ? `${side === "left" ? "A" : "B"} · Compare` : "Single"} · ${ref.moduleName} · ${[scope.rootModuleName, ...(ref.occurrencePath || [])].join("/")}` };
    try {
      const source = query.snapshot(object, side);
      if (!current()) return true;
      const attributes = source && beginAttributes(graph, side, {
        documentId: scope.documentId, documentRevision: scope.sourceRevision, sessionId: side ? `compare:${side}` : "single:primary",
        moduleName: ref.moduleName, rootModuleName: scope.rootModuleName, occurrencePath: ref.occurrencePath,
        view: side ? "compare" : "single", displayObjectId: object.id, nodeId: source.node?.id, netName: source.netName,
        signalRange: ref.signalSpan
      });
      const queryOptions = { hierarchyContext: source?.hierarchyContext, onAttributesFailure: attributes?.onAttributesFailure };
      const inspection = source ? ref.kind === "net" ? inspectGraphNet(source.graph, source.netName,
        { ...queryOptions, signalRange: ref.signalSpan }) : inspectGraphNode(source.graph, source.node, queryOptions)
        : { kind: ref.kind, attributeState: "unavailable", summary: [["Source inspection", "Unavailable for this source version"]], connections: [] };
      const scoped = source ? scopeInspection(inspection, { moduleName: ref.moduleName, rootModuleName: source.root, occurrencePath: ref.occurrencePath }) : inspection;
      if (!current()) return true;
      attributes?.finish();
      onInspection(side);
      const details = readDetails(); details.className = "details-block";
      details.innerHTML = renderObjectDetails(scoped, options) + (source && ref.kind === "cell" && openInModule
        ? '<button type="button" data-inspector-action="open-in-module">Open in module</button>' : "");
      bindObjectDetailsPanel(details, scoped);
      details.querySelector('[data-inspector-action="open-in-module"]')?.addEventListener("click", async () => {
        try { if (current()) await openInModule(object, side); }
        catch (error) { if (currentAfterFailure()) report(error, object, side, scope, graph, "provider.source.open-in-module", false); }
      });
      failures.get(graph)?.delete(failureKey("provider.source.inspect", object, side, scope));
      return true;
    } catch (error) {
      if (!currentAfterFailure()) return true;
      report(error, object, side, scope, graph, "provider.source.inspect");
      try {
        const details = readDetails(); details.className = "details-block";
        details.innerHTML = renderObjectDetails({ kind: ref.kind, attributeState: "unavailable",
          summary: [["Source inspection", "Unavailable; current view retained"]], connections: [] }, options);
      } catch { /* A failed fallback cannot replace the original owned failure. */ }
      return true;
    }
  }
  return Object.freeze({ renderNode: render,
    renderNet(name, side = null) {
      let graph, scope;
      try {
        graph = readDisplayGraph(side);
        const edge = graph?.view?.providerTrace && graph.edges?.find(edge => edge.net === name && provenance(edge));
        return edge ? render(edge, side) : false;
      } catch (error) {
        try { scope = readScope(side); } catch { /* Preserve the original graph-query error. */ }
        report(error, { net: name }, side, scope, graph || captureFailureScope, "provider.source.inspect-net");
        return true;
      }
    } });
}

function scopeInspection(inspection, scope) {
  const target = value => value ? { ...scope, ...value } : value;
  return { ...inspection,
    connections: (inspection.connections || []).map(row => ({ ...row, netTarget: target(row.netTarget), peerTargets: row.peerTargets?.map(target) })),
    hierarchyConnections: (inspection.hierarchyConnections || []).map(row => ({ ...row, target: target(row.target) })),
    traversal: (inspection.traversal || []).map(row => ({ ...row, immediateTargets: row.immediateTargets?.map(target) })) };
}
