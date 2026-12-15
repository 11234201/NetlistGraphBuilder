import { inspectorOrigin } from "./inspector_connection_scope.js";
import { readInspectionTarget, resolveProviderInspectionTarget, scopeInspectionTargets } from "./inspection_targets.js";
import { projectConnectionInspection } from "../domains/netlist/connection_inspection.js";
import { inspectGraphNet, inspectGraphNode } from "../analysis/graphInspector.js";
import { renderObjectDetails, mountObjectDetails } from "../ui/objectDetailsPanel.js";
import { createAttributeInspectionLog, createInspectionDetailWarnings } from "./attribute_inspection_log.js";

const provenance = value => value?.providerObjectRef || value?.ref?.providerObjectRef;
const scopeKey = (scope, side) => inspectorOrigin(side, { document: scope, scope });
const failureKey = (operation, object, side, captured) => [operation, side, captured, object.id, object.net];

function sourceContext(object, side, scope) {
  const ref = provenance(object);
  return {
    documentId: scope?.documentId, documentRevision: scope?.sourceRevision,
    sessionId: side ? `compare:${side}` : "single:primary", view: side ? "compare" : "single", side,
    moduleName: ref?.moduleName, rootModuleName: scope?.rootModuleName, occurrencePath: ref?.occurrencePath,
    displayObjectId: object.id
  };
}

function unavailable(kind, message) {
  return { kind, attributeState: "unavailable", summary: [["Source inspection", message]], connections: [] };
}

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
  reportFailure = () => {}, onInspection = () => {}, openInModule, beginAttributes, reportIntervals, onSelect, setStatus = () => {} }) {
  const reportDetails = ({ error, ...details }) => reportFailure(error, details);
  const warnings = createInspectionDetailWarnings(reportDetails);
  beginAttributes ??= createAttributeInspectionLog(reportDetails);
  const captureFailureScope = {};
  function report(error, object, side, scope, graph, operation, dedupe = true) {
    const key = dedupe && failureKey(operation, object, side, scopeKey(scope, side));
    warnings.warn(graph || captureFailureScope, key, error, {
      ...sourceContext(object, side, scope), operation, code: error?.code || "provider.source-inspection-failed",
      retainedPreviousView: true
    });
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
      report(error, object, side, scope, graph, "provider.source.inspect");
      return true;
    }
    const captured = scopeKey(scope, side);
    const current = () => readDisplayGraph(side) === graph && scopeKey(readScope(side), side) === captured &&
      readConnectionMode?.(side) === connectionMode && contains();
    const currentAfterFailure = () => { try { return current(); } catch { return true; } };
    const options = { label: ref.displayName, canonicalName: ref.canonicalId,
      origin: captured, identity: inspectionIdentity(scope, side, connectionMode, ref),
      scope: `${side ? `${side === "left" ? "A" : "B"} · Compare` : "Single"} · ${ref.moduleName} · ${[scope.rootModuleName, ...(ref.occurrencePath || [])].join("/")}` };
    try {
      const source = query.snapshot(object, side);
      if (!current()) return true;
      const attributes = source && beginAttributes(graph, side, {
        ...sourceContext(object, side, scope), nodeId: source.node?.id, netName: source.netName, signalRange: ref.signalSpan
      });
      const queryOptions = { hierarchyContext: source?.hierarchyContext, onAttributesFailure: attributes?.onAttributesFailure };
      const inspection = source ? ref.kind === "net" ? inspectGraphNet(source.graph, source.netName,
        { ...queryOptions, signalRange: ref.signalSpan }) : inspectGraphNode(source.graph, source.node, queryOptions)
        : unavailable(ref.kind, "Unavailable for this source version");
      const origin = source && { documentId: scope.documentId, sourceRevision: scope.sourceRevision, side,
        moduleName: ref.moduleName, rootModuleName: source.root, occurrencePath: ref.occurrencePath || [] };
      const scoped = source ? projectConnectionInspection(scopeInspectionTargets(inspection, origin)) : inspection;
      if (!current()) return true;
      attributes?.finish();
      if (source && ref.kind === "net") reportIntervals?.(source.graph, side, scoped,
        { ...sourceContext(object, side, scope), providerSnapshot: true, netName: source.netName, signalRange: ref.signalSpan });
      onInspection(side);
      const details = readDetails();
      mountObjectDetails(details, scoped, { ...options,
        onListFailure: failure => warnings.warn(graph, null, failure.error, { ...sourceContext(object, side, scope), ...failure }),
        onOpenInModule: source && ref.kind === "cell" && openInModule && openSource
      });
      // The panel survives paging, but a new selection replaces it. Consume
      // projected links before the ordinary module click handler can run.
      async function follow(event) {
        const button = event.target.closest?.("[data-selection-target-kind]");
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        try {
          if (button.isConnected === false || !current()) return;
          const fresh = query.snapshot(object, side);
          if (!fresh || fresh.graph !== source.graph) {
            setStatus("The source connection has changed. Select the object again.");
            return;
          }
          const target = readInspectionTarget(button.dataset);
          if (!target) return;
          const result = resolveProviderInspectionTarget({ source: origin, target, full: source.graph,
            inspection, displayed: graph, accepts: candidate => query.accepts(candidate, scope, side) });
          if (!current()) return;
          if (!result.projected || !onSelect) setStatus(result.message || "Open the source module to follow this connection");
          else await onSelect(result.projected, side);
        } catch (error) {
          if (!currentAfterFailure() || error?.name === "AbortError" || error?.code === "CANCELLED") return;
          report(error, object, side, scope, graph, "provider.source.follow", false);
          setStatus("Could not follow this source connection");
        }
      }
      if (source) for (const selector of ["[data-object-connections]", "[data-object-analysis]"]) {
        details.querySelector(selector)?.addEventListener("click", follow, true);
      }
      async function openSource() {
        try { if (current()) await openInModule(object, side); }
        catch (error) { if (currentAfterFailure()) report(error, object, side, scope, graph, "provider.source.open-in-module", false); }
      }
      warnings.recover(graph, failureKey("provider.source.inspect", object, side, captured));
      const uncaptured = failureKey("provider.source.inspect", object, side, scopeKey(undefined, side));
      warnings.recover(graph, uncaptured);
      warnings.recover(captureFailureScope, uncaptured);
      return true;
    } catch (error) {
      if (!currentAfterFailure()) return true;
      report(error, object, side, scope, graph, "provider.source.inspect");
      try {
        const details = readDetails(); details.className = "details-block";
        details.innerHTML = renderObjectDetails(unavailable(ref.kind, "Unavailable; current view retained"), options);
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
        report(error, { net: name }, side, scope, graph, "provider.source.inspect-net");
        return true;
      }
    } });
}
