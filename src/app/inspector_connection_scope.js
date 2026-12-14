import { sameOccurrence } from "./inspection_targets.js";
import { sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { writeProcessLogSafely } from "./processLog.js";
import { getOccurrenceConnectivityTemplate } from "../domains/netlist/hierarchy_connectivity.js";

// Scope belongs to the applied view. A projected target can have a different
// module and occurrence from the view that produced the link.
export function inspectorOrigin(side, source) {
  const { document, scope } = source;
  return JSON.stringify([side, document?.documentId, document?.sourceRevision,
    scope?.rootModuleName, scope?.moduleName ?? scope?.unitId, scope?.occurrencePath]);
}

export function createInspectorConnectionScope({ readSource, readGraph, readParentTemplates, openTarget, setStatus, logProcess }) {
  let latest = 0;
  function report(error, side, source, target, requestId, job) {
    const message = "Could not open the selected connection";
    writeProcessLogSafely(logProcess, "error", "navigation", message, {
      code: error?.code || "hierarchy.connection-unavailable", operation: "navigation.hierarchy.connection",
      sessionId: side ? "compare:" + side : "single:primary", side, requestId, ...job,
      documentId: source.document?.documentId, documentRevision: source.document?.sourceRevision,
      moduleName: source.scope?.moduleName, occurrencePath: source.scope?.occurrencePath,
      targetModuleName: target.moduleName, netName: target.name, error, outcome: "previous-workspace-retained"
    });
    setStatus(message);
  }
  return {
    accept(button, side, target, parseError) {
      let source = {};
      try {
        source = readSource(side);
        const header = button.closest?.("[data-inspector-section]")?.parentElement?.querySelector("[data-inspector-summary]");
        if (header?.dataset.inspectionOrigin && header.dataset.inspectionOrigin !== inspectorOrigin(side, source)) {
          setStatus("The connection belongs to a previous view. Select the object again.");
          return false;
        }
        if (parseError) throw parseError;
        if (!target.moduleName) return true;
        const { rootModuleName, occurrencePath } = target;
        if (!Array.isArray(occurrencePath) || !occurrencePath.every(name => typeof name === "string" && name.length)) {
          throw Object.assign(new Error("Invalid connection occurrence"), { code: "hierarchy.invalid-identity" });
        }
        if (sameOccurrence(target, source.scope)) return true;
        const path = source.scope.occurrencePath;
        if (target.kind === "net" && rootModuleName === source.scope.rootModuleName && path.length &&
            sameOccurrencePath(occurrencePath, path.slice(0, -1)) &&
            getOccurrenceConnectivityTemplate(readParentTemplates(side), rootModuleName, occurrencePath)?.moduleName === target.moduleName) {
          return true;
        }
        setStatus("The connection is outside this occurrence. Select the object again.");
      } catch (error) {
        report(error, side, source, target, ++latest);
      }
      return false;
    },
    // Return null only for an ordinary link in the applied occurrence.
    compare(target, side) {
      if (!target.moduleName) return null;
      const source = readSource(side), { scope } = source;
      if (sameOccurrence(target, scope)) return null;
      const graph = readGraph(side), requestId = ++latest;
      function current() {
        try {
          return latest === requestId && readGraph(side) === graph &&
            inspectorOrigin(side, readSource(side)) === inspectorOrigin(side, source);
        } catch { return false; }
      }
      return navigate();
      async function navigate() {
        if (!graph || target.kind !== "net" || target.rootModuleName !== scope.rootModuleName || graph.path ||
            graph?.view?.providerTrace) {
          setStatus("Open the source module to follow this connection");
          return false;
        }
        let job;
        try {
          const opened = await openTarget(target, side, current, "Open hierarchy connection", value => { job = value; });
          if (opened && latest === requestId &&
              inspectorOrigin(side, readSource(side)) === inspectorOrigin(side, { document: source.document, scope: target })) {
            setStatus("Focused connected object in " + target.moduleName);
          }
          return opened;
        } catch (error) {
          if (current() && error?.name !== "AbortError" && error?.code !== "CANCELLED") {
            report(error, side, source, target, requestId, job);
          }
          return false;
        }
      }
    }
  };
}
