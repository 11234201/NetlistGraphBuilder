import { normalizeHierarchicalName, unescapeSlashes } from "./timing_names.js";
import { matchesRootIdentifier } from "./timing_module_matcher.js";

export function normalizeOccurrenceInstance(value) {
  return unescapeSlashes(normalizeHierarchicalName(value));
}

export function formatOccurrencePath(segments) {
  return segments.map((name) => name.replaceAll("/", "\\/")).join("/");
}

export function timingOccurrenceKey(root, segments) {
  return JSON.stringify([root, segments]);
}

export function timingOccurrenceLabel(key) {
  const [root, segments] = JSON.parse(key);
  const path = formatOccurrencePath(segments);
  return root.includes("::") || path.includes("::") || root.endsWith(":") || path.startsWith(":") ? key : root + "::" + path;
}

export function segmentsEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function indexModuleHierarchy(moduleLibrary, moduleNames) {
  const modules = moduleLibrary.filter((mod) => Boolean(mod?.name));
  const moduleSet = new Set(modules);
  const moduleByName = new Map();
  const sameSourceMap = new Map();
  const originalModules = new Map();
  for (const mod of modules) {
    moduleByName.set(mod.name, mod);
    if (mod.sourceFile) {
      const rawName = mod.originalName || mod.name;
      if (!sameSourceMap.has(mod.sourceFile)) sameSourceMap.set(mod.sourceFile, new Map());
      const local = sameSourceMap.get(mod.sourceFile);
      local.set(rawName, mod);
      local.set(mod.name, mod);
    }
    const originalName = normalizeHierarchicalName(mod.originalName || mod.name);
    if (!originalModules.has(originalName)) originalModules.set(originalName, []);
    originalModules.get(originalName).push(mod);
  }

  const resolveChild = (typeName, ownerMod) => {
    if (!typeName) return null;
    if (ownerMod?.sourceFile) {
      const local = sameSourceMap.get(ownerMod.sourceFile)?.get(typeName);
      if (local) return local;
    }
    const direct = moduleByName.get(typeName);
    if (direct) return direct;
    const candidates = (originalModules.get(normalizeHierarchicalName(typeName)) || []).filter((mod) =>
      ownerMod?.sourceFile ? mod.sourceFile === ownerMod.sourceFile : !mod.sourceFile
    );
    return candidates.length === 1 ? candidates[0] : null;
  };

  const instantiated = new Set();
  const instancesByModule = new Map();
  for (const mod of modules) {
    const children = new Map();
    const slashPrefixes = new Set();
    const references = [];
    instancesByModule.set(mod, { children, slashPrefixes, references });
    for (const cell of mod.cells || []) {
      const child = resolveChild(cell.type, mod);
      if (child) {
        instantiated.add(child.name);
        const instance = normalizeOccurrenceInstance(cell.instance || cell.instanceDisplayName);
        children.set(instance, child);
        references.push({ instance, child });
        for (let i = instance.indexOf("/"); i >= 0; i = instance.indexOf("/", i + 1)) {
          slashPrefixes.add(instance.slice(0, i));
        }
      }
    }
  }
  const roots = modules.filter((mod) => !instantiated.has(mod.name));
  const startModules = roots.length > 0 ? roots : modules;
  return { modules, moduleSet, startModules, resolveChild, instancesByModule, moduleNames };
}

export function identifySharedOccurrence(context, hierarchyIndex, diagnostics) {
  if (!context.currentMod) return null;
  const paths = findOccurrencePathsToModule(hierarchyIndex.startModules, hierarchyIndex, context, null, diagnostics);
  if (paths.length !== 1 || diagnostics.details.hierarchyDepthLimitReached || diagnostics.details.hierarchyVisitLimitReached) return null;
  return traceOccurrence(paths[0].rootMod, paths[0].pathSegments, hierarchyIndex, context.currentMod);
}

export function traceExplicitOccurrences(roots, context, hierarchyIndex) {
  const segments = context.explicitPathSegments;
  if (context.providerAncestors) {
    const rootMod = context.selectedRoot, rootModuleName = context.explicitRootModuleName;
    if (!rootMod) return [];
    const startByModule = new Map();
    for (const [offset, name] of context.providerAncestors.entries()) {
      if (!name) continue;
      const owner = context.moduleNames.modulesByName.get(normalizeHierarchicalName(name));
      if (!owner || startByModule.has(owner) || owner === context.currentMod) return [];
      startByModule.set(owner, offset);
    }
    return [{ rootMod, rootModuleName, pathSegments: segments, startByModule, providerPath: true,
      key: timingOccurrenceKey(rootMod.name, segments) }];
  }
  const trace = allowLabels => roots.map((root) => {
    const traced = traceOccurrence(root, segments, hierarchyIndex, context.currentMod, allowLabels);
    if (traced || context.explicitRootModuleName || segments.length < 2) return traced;
    const rootName = normalizeHierarchicalName(root.originalName || root.name);
    return matchesRootIdentifier(segments[0], rootName, context.moduleNames)
      ? traceOccurrence(root, segments.slice(1), hierarchyIndex, context.currentMod, allowLabels) : null;
  }).filter(Boolean);
  // A colon is legal in an escaped identifier. Only try old instance:type
  // display paths if no root proves the complete identity as written.
  const exact = trace(false);
  return exact.length || !segments.some(segment => segment.includes(":")) ? exact : trace(true);
}

// A live path contains complete instance names. Older navigation state may
// have split one of those names at a slash. Prefer the supplied boundaries
// whenever they lead to the target, trying only prefixes present in the IR.
export function resolveOccurrenceSteps(rootMod, segments, hierarchyIndex, targetModule, allowLabels = false) {
  const pending = [{ mod: rootMod, offset: 0 }];
  const visited = new Map();
  while (pending.length) {
    const step = pending.pop();
    if (step.offset === segments.length) {
      if (!targetModule || step.mod === targetModule) return step;
      continue;
    }
    if (!visited.has(step.mod)) visited.set(step.mod, new Set());
    const offsets = visited.get(step.mod);
    if (offsets.has(step.offset)) continue;
    offsets.add(step.offset);
    const { children, slashPrefixes } = hierarchyIndex.instancesByModule.get(step.mod);
    const candidates = [];
    let instance = segments[step.offset];
    for (let i = step.offset + 1; ; i++) {
      const child = children.get(instance);
      if (child) candidates.push({ mod: child, offset: i, instance, parent: step });
      else if (allowLabels) {
        const colon = instance.lastIndexOf(":");
        const name = colon > 0 && instance.slice(0, colon);
        const legacy = name && children.get(name);
        if (legacy && [legacy.name, legacy.originalName].some(type =>
          type && normalizeOccurrenceInstance(type) === instance.slice(colon + 1))) {
          candidates.push({ mod: legacy, offset: i, instance: name, parent: step });
        }
      }
      const prefix = instance.replace(/\\+$/, "");
      if (i === segments.length || !slashPrefixes.has(prefix)) break;
      instance = prefix + "/" + segments[i];
    }
    for (let i = candidates.length - 1; i >= 0; i--) pending.push(candidates[i]);
  }
  return null;
}

function traceOccurrence(rootMod, segments, hierarchyIndex, targetModule, allowLabels) {
  let step = resolveOccurrenceSteps(rootMod, segments, hierarchyIndex, targetModule, allowLabels);
  if (!step) return null;
  const steps = [];
  while (step.parent) {
    steps.push(step);
    step = step.parent;
  }
  const startByModule = new Map();
  const pathSegments = [];
  for (const { instance, parent } of steps.reverse()) {
    if (startByModule.has(parent.mod)) return null;
    startByModule.set(parent.mod, pathSegments.length);
    pathSegments.push(instance);
  }
  const rootModuleName = normalizeHierarchicalName(rootMod.originalName || rootMod.name);
  return { rootMod, rootModuleName, pathSegments, key: timingOccurrenceKey(rootMod.name, pathSegments), startByModule };
}

export function findOccurrencePathsToModule(startModules, hierarchyIndex, context, scopeModules, diagnostics) {
  const key = JSON.stringify([Boolean(scopeModules), startModules.map((mod) => mod.name)]);
  if (!context.occurrencePaths.has(key)) {
    context.occurrencePaths.set(key, collectOccurrencePaths(startModules, hierarchyIndex, context, scopeModules, diagnostics));
  }
  return context.occurrencePaths.get(key);
}

function collectOccurrencePaths(startModules, hierarchyIndex, context, scopeModules, diagnostics) {
  const { currentMod, normModule, hasExplicitOccurrence, explicitPathSegments, explicitRootModuleName } = context;
  const hasCurrentMod = Boolean(currentMod && hierarchyIndex.moduleSet.has(currentMod));
  const paths = [];
  const MAX_DEPTH = 16;
  const MAX_VISITS = 4000;
  let visits = 0;

  const matchesCurrentModule = (typeName, childMod) => {
    if (hasCurrentMod) {
      return childMod === currentMod;
    }
    if (childMod) {
      const normChild = normalizeHierarchicalName(childMod.originalName || childMod.name);
      if (normChild === normModule) return true;
    }
    const normType = normalizeHierarchicalName(typeName);
    if (normType === normModule) return true;
    return false;
  };

  const visit = (rootMod, mod, pathSegments, ancestry) => {
    if (!mod) return;
    if (visits >= MAX_VISITS || pathSegments.length >= MAX_DEPTH) {
      if (visits >= MAX_VISITS) diagnostics.details.hierarchyVisitLimitReached = MAX_VISITS;
      if (pathSegments.length >= MAX_DEPTH) diagnostics.details.hierarchyDepthLimitReached = MAX_DEPTH;
      return;
    }
    visits += 1;
    // For a known target only resolved module instances can match. Keep the
    // original order and multiplicity, even if the child-name map has ties.
    // Unloaded targets still need the legacy unresolved-type lookup.
    const references = hasCurrentMod ? hierarchyIndex.instancesByModule.get(mod).references : mod.cells || [];
    for (const entry of references) {
      const inst = hasCurrentMod ? entry.instance : normalizeOccurrenceInstance(entry.instance || entry.instanceDisplayName);
      if (!inst) continue;
      const nextPath = [...pathSegments, inst];
      const childMod = hasCurrentMod ? entry.child : hierarchyIndex.resolveChild(entry.type, mod);
      if (matchesCurrentModule(hasCurrentMod ? null : entry.type, childMod)) {
        paths.push({
          rootMod,
          rootModuleName: normalizeHierarchicalName(rootMod.originalName || rootMod.name),
          pathSegments: nextPath
        });
      }
      if (childMod && !ancestry.has(childMod.name)) {
        const nextAncestry = new Set(ancestry);
        nextAncestry.add(childMod.name);
        visit(rootMod, childMod, nextPath, nextAncestry);
      }
    }
  };

  for (const rootMod of startModules) {
    visit(rootMod, rootMod, [], new Set([rootMod.name]));
  }

  if (!hasExplicitOccurrence) {
    return paths;
  }

  const relativeExplicitTargets = scopeModules && explicitRootModuleName
    ? resolveRelativeExplicitPathUnderScopes(hierarchyIndex, explicitRootModuleName, explicitPathSegments, scopeModules)
    : [];

  return paths.filter((entry) => {
    if (
      relativeExplicitTargets.some((target) =>
        entry.rootMod === target.scopeMod && segmentsEqual(entry.pathSegments, target.pathSegments)
      )
    ) {
      return true;
    }
    if (explicitRootModuleName && !matchesRootIdentifier(explicitRootModuleName, entry.rootModuleName, context.moduleNames)) {
      return false;
    }
    if (segmentsEqual(entry.pathSegments, explicitPathSegments)) {
      return true;
    }
    if (
      !explicitRootModuleName &&
      scopeModules &&
      explicitPathSegments.length > 1 &&
      scopeModules.some((mod) => matchesRootIdentifier(
        explicitPathSegments[0],
        normalizeHierarchicalName(mod.originalName || mod.name), context.moduleNames
      )) &&
      segmentsEqual(entry.pathSegments, explicitPathSegments.slice(1))
    ) {
      return true;
    }
    return false;
  });
}

function resolveRelativeExplicitPathUnderScopes(hierarchyIndex, explicitRootModuleName, explicitPathSegments, scopeModules) {
  const scopeSet = new Set(scopeModules);
  const startRoots = hierarchyIndex.modules.filter((mod) =>
    matchesRootIdentifier(explicitRootModuleName, normalizeHierarchicalName(mod.originalName || mod.name), hierarchyIndex.moduleNames)
  );
  const allowed = [];
  const walk = (mod, stepIndex, ancestry) => {
    if (!mod) return;
    if (scopeSet.has(mod) && stepIndex < explicitPathSegments.length) {
      allowed.push({
        scopeMod: mod,
        pathSegments: explicitPathSegments.slice(stepIndex)
      });
    }
    if (stepIndex >= explicitPathSegments.length) return;
    const expectedInst = explicitPathSegments[stepIndex];
    for (const cell of mod.cells || []) {
      const inst = normalizeOccurrenceInstance(cell.instance || cell.instanceDisplayName);
      if (inst !== expectedInst) continue;
      const childMod = hierarchyIndex.resolveChild(cell.type, mod);
      if (childMod && !ancestry.has(childMod.name)) {
        const nextAncestry = new Set(ancestry);
        nextAncestry.add(childMod.name);
        walk(childMod, stepIndex + 1, nextAncestry);
      }
    }
  };
  for (const rootMod of startRoots) {
    walk(rootMod, 0, new Set([rootMod.name]));
  }
  return allowed;
}
