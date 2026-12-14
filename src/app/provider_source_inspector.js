import { inspectorOrigin } from "./inspector_connection_scope.js";
import { resolveProviderInspectionTarget, scopeInspectionTargets } from "./inspection_targets.js";
import { projectConnectionInspection } from "../domains/netlist/connection_inspection.js";
import { inspectGraphNet, inspectGraphNode } from "../analysis/graphInspector.js";
import { renderObjectDetails, bindObjectDetailsPanel } from "../ui/objectDetailsPanel.js";

const provenance = value => value?.providerObjectRef || value?.ref?.providerObjectRef;
const scopeKey = scope => JSON.stringify(scope && [scope.documentId, scope.sourceRevision, scope.unitId, scope.rootModuleName, scope.occurrencePath || []]);

// Inspector owns this synchronous source-query lifecycle. The query owns no
// DOM/logging and never replaces the workspace's original fullGraph.
export function createProviderSourceInspector({ query, readScope, readDisplayGraph, readDetails,
  reportFailure = () => {}, onInspection = () => {}, openInModule, onSelect, setStatus = () => {} }) {
  const failures = new WeakMap(), captureFailureScope = {};
  function report(error, object, side, scope, graph, operation, dedupe = true, list) {
    if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
    const key = JSON.stringify([operation, object.id, object.net]);
    let seen = failures.get(graph); if (!seen) { seen = new Set(); failures.set(graph, seen); }
    if (dedupe && seen.has(key)) return;
    seen.add(key); if (seen.size > 32) seen.delete(seen.values().next().value);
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
    const captured = scopeKey(scope);
    if (!graph || !scope) return true;
    const contains = () => graph.view?.providerTrace && (ref.kind === "net" ? graph.edges : graph.nodes)?.includes(object);
    if (!contains()) return true;
    const current = () => readDisplayGraph(side) === graph && scopeKey(readScope(side)) === captured && contains();
    const currentAfterFailure = () => { try { return current(); } catch { return true; } };
    const options = { label: ref.displayName, canonicalName: ref.canonicalId, deferPinTable: true,
      origin: inspectorOrigin(side, { document: scope, scope: { ...scope, moduleName: scope.unitId } }),
      identity: JSON.stringify([scope.documentId, scope.sourceRevision, side, scope.rootModuleName, ref.moduleName,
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
      const details = readDetails(); details.className = "details-block";
      details.innerHTML = renderObjectDetails(scoped, options) + (source && ref.kind === "cell" && openInModule
        ? '<button type="button" data-inspector-action="open-in-module">Open in module</button>' : "");
      bindObjectDetailsPanel(details, scoped, failure =>
        report(failure.error, object, side, scope, graph, failure.operation, false, failure));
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
          const data = button.dataset;
          const target = { kind: data.selectionTargetKind, id: data.selectionTargetId, name: data.selectionTargetName,
            moduleName: data.selectionTargetModule, rootModuleName: data.selectionTargetRootModule,
            terminalId: data.selectionTargetTerminal,
            signalRange: data.selectionTargetSignalRange === undefined ? undefined : JSON.parse(data.selectionTargetSignalRange),
            occurrencePath: JSON.parse(data.selectionTargetOccurrence) };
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
      details.querySelector('[data-inspector-action="open-in-module"]')?.addEventListener("click", async () => {
        try { if (current()) await openInModule(object, side); }
        catch (error) { if (currentAfterFailure()) report(error, object, side, scope, graph, "provider.source.open-in-module", false); }
      });
      failures.get(graph)?.delete(JSON.stringify(["provider.source.inspect", object.id, object.net]));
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
