import { buildModuleHierarchy, findModuleOccurrences } from "../domains/netlist/module_hierarchy.js";

export function findReferencedModule(design, node) {
  const moduleName = node?.referencedModuleName;
  if (!moduleName) return null;
  return design?.modules?.find((module) => module.name === moduleName) || null;
}

// Unrelated branches can be truncated even when the source is itself a
// verified top-level module. A lone non-root match needs a complete tree.
export function hasUniqueParent(occurrences, truncated) {
  return occurrences.length === 1 && (!truncated || !occurrences[0].occurrencePath.length);
}

export function resolveParentOccurrence(context) {
  if (context.occurrencePath?.length) return { ok: true, parent: context };
  const roots = buildModuleHierarchy(context.document.model);
  const occurrences = findModuleOccurrences(roots, context.moduleName);
  if (hasUniqueParent(occurrences, roots.truncated)) return { ok: true, parent: occurrences[0] };
  return { ok: false, reason: occurrences.length ? "ambiguous-parent" : "occurrence-limit", occurrences, truncated: roots.truncated };
}

export function resolveChildOccurrence(context, node, resolution = resolveParentOccurrence(context)) {
  const module = findReferencedModule(context.document.model, node);
  const instance = node.ref?.instance || node.ref?.localId || node.id?.replace(/^cell:/, "");
  if (!module || !instance) throw Object.assign(new Error("Submodule definition is unavailable"), {
    code: "hierarchy.module-unavailable"
  });
  function child(parent) {
    return { ok: true, kind: "module", moduleName: module.name, rootModuleName: parent.rootModuleName || context.moduleName,
      occurrencePath: [...parent.occurrencePath, instance] };
  }
  return resolution.ok ? child(resolution.parent) : resolution;
}
