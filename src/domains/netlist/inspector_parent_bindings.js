import {
  buildModuleConnectivityTemplates, createHierarchyOccurrenceReader, getHierarchyTemplatePathFacts
} from "./hierarchy_connectivity.js";

// Views without a document service (including imported source snapshots) share
// one registry per library. createHierarchyOccurrenceReader validates the
// registry against changed modules and replaced/grown IR arrays before use.
const registries = new WeakMap();

function libraryTemplates(modules) {
  if (!registries.has(modules)) registries.set(modules, buildModuleConnectivityTemplates({ modules }));
  return registries.get(modules);
}

export function withInspectorParentBindings(context, { readTemplates, onFailure, onSuccess } = {}) {
  if (!context?.occurrencePath?.length || !context.currentModule || !context.design?.modules) return context;
  return { ...context, readParentBindings() {
    let bindings;
    try {
      const templates = readTemplates ? readTemplates() : libraryTemplates(context.design.modules);
      bindings = templates ? parentBindings(templates, context) : null;
    } catch (error) {
      if (!onFailure) throw error;
      if (error?.name !== "AbortError" && error?.code !== "CANCELLED") {
        try { onFailure(error); } catch { /* Diagnostics cannot replace the local inspection. */ }
      }
      return null;
    }
    onSuccess?.();
    return bindings;
  } };
}

function parentBindings(templates, { currentModule, rootModuleName, occurrencePath }) {
  const occurrence = createHierarchyOccurrenceReader(templates, rootModuleName);
  const child = occurrence(occurrencePath)?.template;
  const parent = occurrence(occurrencePath.slice(0, -1))?.template;
  const cell = parent?.cellByInstance.get(occurrencePath.at(-1));
  if (child?.moduleName !== currentModule.name || cell?.childModuleName !== child.moduleName || cell.blackbox) return null;

  // Match by the proven child net, never by the sorted order of parent pins.
  // Distinct child positions may legitimately connect to the same parent bit.
  const facts = getHierarchyTemplatePathFacts(parent);
  const childFacts = getHierarchyTemplatePathFacts(child);
  const references = new Map();
  for (const pin of cell.pins) {
    const key = pin.childNet;
    if (!key || !pin.childPortName) continue;
    const valid = facts.childNets.get(pin) === key && !facts.invalidOutputs.has(pin) && !pin.unresolved &&
      pin.directionVerified && pin.direction === child.portByName.get(pin.childPortName)?.direction;
    references.set(key, valid && !references.has(key) ? facts.references.get(pin.net) : null);
  }
  return {
    moduleName: parent.moduleName, moduleDisplayName: parent.moduleDisplayName,
    endpoints: child.portEndpoints, references, getSignalId: childFacts.getSignalId,
    getParentSignalId: facts.getSignalId
  };
}
