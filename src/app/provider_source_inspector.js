import { inspectorOrigin } from "./inspector_connection_scope.js";
import { shouldReportInspectionFailure } from "./inspection_failures.js";
import { readInspectionTarget, resolveProviderInspectionTarget, scopeInspectionTargets } from "./inspection_targets.js";
import { projectConnectionInspection } from "../domains/netlist/connection_inspection.js";
import { inspectGraphNet, inspectGraphNode } from "../analysis/graphInspector.js";
import { renderObjectDetails, mountObjectDetails } from "../ui/objectDetailsPanel.js";

const provenance = value => value?.providerObjectRef || value?.ref?.providerObjectRef;

// Inspector owns this synchronous source-query lifecycle. The query owns no
// DOM/logging and never replaces the workspace's original fullGraph.
export function createProviderSourceInspector({ query, readScope, readDisplayGraph, readDetails,
  reportFailure = () => {}, onInspection = () => {}, openInModule, onSelect, setStatus = () => {} }) {
  const failures = new WeakMap(), captureFailureScope = {};
  const failureKey = (object, side, operation) => JSON.stringify([side, operation, object.id, object.net]);
  function report(error, object, side, scope, graph, operation, dedupe = true, list) {
    if (!shouldReportInspectionFailure(failures, graph, dedupe && failureKey(object, side, operation), error)) return;
    const ref = provenance(object);
    try { reportFailure(error, { operation, code: list?.code || error?.code || "provider.source-inspection-failed",
      ...(list && { tab: list.tab, group: list.group, outcome: list.outcome }),
      documentId: scope?.documentId, documentRevision: scope?.sourceRevision, sessionId: side ? `compare:${side}` : "single:primary",
      side, moduleName: ref?.moduleName, rootModuleName: scope?.rootModuleName, occurrencePath: ref?.occurrencePath,
      displayObjectId: object.id, retainedPreviousView: true }); }
    catch { /* Diagnostics cannot replace the original inspection failure. */ }
  }
  function render(object, side) {
    const ref = provenance(object);
    if (!ref) return false;
    let graph, scope;
    try { graph = readDisplayGraph(side); scope = readScope(side); }
    catch (error) { report(error, object, side, scope, graph || captureFailureScope, "provider.source.inspect"); return true; }
    if (!graph || !scope) return true;
    const scopeKey = scope => inspectorOrigin(side, { document: scope, scope });
    const captured = scopeKey(scope);
    const contains = () => graph.view?.providerTrace && (ref.kind === "net" ? graph.edges : graph.nodes)?.includes(object);
    if (!contains()) return true;
    const current = () => readDisplayGraph(side) === graph && scopeKey(readScope(side)) === captured && contains();
    const currentAfterFailure = () => { try { return current(); } catch { return true; } };
    const options = { label: ref.displayName, canonicalName: ref.canonicalId,
      origin: captured,
      identity: JSON.stringify([captured, ref.moduleName,
        ref.occurrencePath, ref.kind, ref.canonicalId, ref.signalSpan, scope.connectionMode, graph.view?.mode]),
      scope: `${side ? `${side === "left" ? "A" : "B"} · Compare` : "Single"} · ${ref.moduleName} · ${[scope.rootModuleName, ...ref.occurrencePath].join("/")}` };
    try {
      const source = query.snapshot(object, side);
      if (!current()) return true;
      const inspection = source ? ref.kind === "net" ? inspectGraphNet(source.graph, source.netName,
        { hierarchyContext: source.hierarchyContext, signalRange: ref.signalSpan }) : inspectGraphNode(source.graph, source.node,
        { hierarchyContext: source.hierarchyContext }) : { kind: ref.kind, summary: [["Source inspection", "Unavailable for this source version"]], connections: [] };
      const origin = source && { documentId: scope.documentId, sourceRevision: scope.sourceRevision, side,
        moduleName: ref.moduleName, rootModuleName: source.root, occurrencePath: ref.occurrencePath };
      const scoped = source ? projectConnectionInspection(scopeInspectionTargets({
        ...inspection, summary: [...inspection.summary, ["Module", ref.moduleName], ["Occurrence", [source.root, ...ref.occurrencePath].join("/")]]
      }, origin)) : inspection;
      if (!current()) return true;
      onInspection(side);
      const details = readDetails();
      mountObjectDetails(details, scoped, { ...options,
        onListFailure: failure => report(failure.error, object, side, scope, graph, failure.operation, false, failure),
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
      const key = failureKey(object, side, "provider.source.inspect");
      failures.get(graph)?.delete(key);
      failures.get(captureFailureScope)?.delete(key);
      return true;
    } catch (error) {
      if (!currentAfterFailure()) return true;
      report(error, object, side, scope, graph, "provider.source.inspect");
      try {
        const details = readDetails(); details.className = "details-block";
        details.innerHTML = renderObjectDetails({ kind: ref.kind,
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
