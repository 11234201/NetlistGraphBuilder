import { createModuleHierarchyLookup, DEFAULT_MODULE_HIERARCHY_LIMITS } from "../domains/netlist/module_hierarchy.js";

// Resolve only the archived chain. A bounded tree for display cannot prove
// that a later sibling is absent. Segments may contain literal slashes.
export function matchesArchivedOccurrence(design, { rootModuleName, occurrencePath }, moduleName) {
  if (!Array.isArray(occurrencePath) || occurrencePath.length > DEFAULT_MODULE_HIERARCHY_LIMITS.maximumDepth) return false;
  const lookup = createModuleHierarchyLookup(design.modules);
  let module = lookup.root(rootModuleName);
  const visited = new Set();
  for (const instance of occurrencePath) {
    if (!module || visited.has(module)) return false;
    visited.add(module);
    let match;
    for (const cell of module.cells || []) {
      if (cell.instance !== instance) continue;
      if (match) return false;
      match = cell;
    }
    if (!match) return false;
    module = lookup.child(module, match);
  }
  return module?.name === moduleName;
}
