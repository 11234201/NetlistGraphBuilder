import { writeProcessLogSafely } from "./processLog.js";
import { getOccurrenceConnectivityTemplate } from "../domains/netlist/hierarchy_connectivity.js";

// Scope belongs to the applied view. A projected target can have a different
// module and occurrence from the view that produced the link.
export function inspectorOrigin(side, source) {
  const { document, scope } = source;
  return JSON.stringify([side, document?.documentId, document?.sourceRevision,
    scope?.rootModuleName, scope?.moduleName, scope?.occurrencePath]);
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
      let source;
      try { source = readSource(side); }
      catch (error) { report(error, side, {}, target, ++latest); return false; }
      const header = button.closest?.("[data-inspector-section]")?.parentElement?.querySelector("[data-inspector-summary]");
      if (header?.dataset.inspectionOrigin && header.dataset.inspectionOrigin !== inspectorOrigin(side, source)) {
        setStatus("The connection belongs to a previous view. Select the object again.");
        return false;
      }
      if (parseError || (target.moduleName && (!Array.isArray(target.occurrencePath) ||
          !target.occurrencePath.every(name => typeof name === "string" && name.length)))) {
        report(parseError || Object.assign(new Error("Invalid connection occurrence"), { code: "hierarchy.invalid-identity" }),
          side, source, target, ++latest);
        return false;
      }
      if (target.moduleName) {
        const { scope } = source;
        const path = scope.occurrencePath;
        const same = target.moduleName === scope.moduleName && target.rootModuleName === scope.rootModuleName &&
          JSON.stringify(target.occurrencePath) === JSON.stringify(path);
        if (same) return true;
        try {
          if (target.kind !== "net" || target.rootModuleName !== scope.rootModuleName || !path.length ||
              JSON.stringify(target.occurrencePath) !== JSON.stringify(path.slice(0, -1)) ||
              getOccurrenceConnectivityTemplate(readParentTemplates(side), target.rootModuleName, target.occurrencePath)
                ?.moduleName !== target.moduleName) {
            setStatus("The connection is outside this occurrence. Select the object again.");
            return false;
          }
        } catch (error) { report(error, side, source, target, ++latest); return false; }
      }
      return true;
    },
    // Return null only for an ordinary link in the applied occurrence.
    compare(target, side) {
      if (!target.moduleName) return null;
      const source = readSource(side), { scope } = source;
      if (target.moduleName === scope.moduleName && target.rootModuleName === scope.rootModuleName &&
          JSON.stringify(target.occurrencePath) === JSON.stringify(scope.occurrencePath)) return null;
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
