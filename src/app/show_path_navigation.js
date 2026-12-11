import { getCompareNodeName } from "../domains/netlist/compare_objects.js";
import { writeProcessLogSafely } from "./processLog.js";

export async function navigateShowPathSearchResult(result, preferred, { accept, read, selectModule, renderSingle, exitCompare, setStatus }) {
  if (!result?.target || !result.moduleName) return preferred;
  if (result.searchScope !== undefined && !accept(result)) {
    setStatus("Search scope changed. Search again in the applied Compare modules.");
    return null;
  }
  const { currentModule, compareSide, compareGraphs } = read();
  const switchModule = currentModule !== result.moduleName;
  if (compareGraphs) {
    const side = [result.side, preferred, compareSide, "left", "right"]
      .find(candidate => candidate && compareGraphs[candidate]?.moduleName === result.moduleName);
    if (side) return side;
    exitCompare({ deferSingleRender: true });
  } else if (!switchModule) return undefined;
  const rendered = await new Promise((resolve, reject) => {
    const callbacks = { onRendered: () => resolve(true), onFailed: reject, onCancelled: () => resolve(false) };
    if (switchModule) selectModule(result.moduleName, callbacks);
    else renderSingle(callbacks);
  });
  return rendered ? undefined : null;
}

export async function openPathObjectInModule(node, side, { readScope, openTarget, log, setStatus }) {
  const scope = readScope(side);
  if (!scope?.document || !scope.graph?.nodes.includes(node)) return;
  const { document, graph } = scope;
  const isCurrent = () => {
    const active = readScope(side);
    return active?.document === document && active.graph === graph;
  };
  const providerRef = node.providerObjectRef || node.ref?.providerObjectRef;
  const ref = node.objectRef || providerRef && { unitId: providerRef.moduleName, localId: providerRef.canonicalId,
    occurrencePath: providerRef.occurrencePath, kind: providerRef.kind };
  if (!ref) return;
  const { unitId, localId, occurrencePath = [] } = ref;
  const target = { moduleName: unitId, instance: localId, occurrencePath, rootModuleName: node.hierarchyRootModuleName || scope.rootModuleName,
    objectKind: ref.kind };
  try { await openTarget(target, side, isCurrent, "Open path object in module"); }
  catch (error) {
    if (!isCurrent() || error?.name === "AbortError") return;
    writeProcessLogSafely(log, "error", "navigation", "Could not open path object in module", {
      operation: "show-path.open-in-module", code: error.code || "show-path.open-in-module-failed", error,
      documentId: document.documentId, moduleName: unitId, occurrencePath, side
    });
    setStatus(error.message);
  }
}

export function locateNetlistPathNode(node, { side, selectSingle, selectCompare, focus }) {
  if (!node) return;
  if (side && node.hierarchyRootModuleName && node.objectRef) {
    return selectCompare("cross-path", node.id, true, side, true, { localOnly: true });
  }
  if (side && ["cell", "input", "output"].includes(node.kind)) {
    return selectCompare(node.kind === "cell" ? "cell" : "port", getCompareNodeName(node), true, side);
  }
  // Display boundaries have geometry, but no canonical Compare port identity.
  if (!side) selectSingle(node.id, false);
  return focus(node, side);
}
