import { unescapeSlashes, normalizeHierarchicalName, escapeRegExp, findLastUnescapedSlash } from "./timing_names.js";
import { timingNameSample } from "./timing_diagnostics.js";

const MAX_NAME_CANDIDATES = 256;
const MAX_PATH_SEGMENTS = 64;
const NO_MODULE_MATCH = Object.freeze({ names: Object.freeze([]), limited: false });

// Only report-side wrappers are relaxed. Module definitions and instance
// identities stay exact and case-sensitive, including source-file ownership.
function createModuleNameIndex(moduleLibrary, targetName = "", targetIdentity = targetName) {
  const names = new Map();
  const modulesByName = new Map();
  const cache = new Map();
  for (const mod of moduleLibrary) {
    if (!mod?.name) continue;
    const identity = normalizeHierarchicalName(mod.name);
    modulesByName.set(identity, mod);
    for (const value of [mod.name, mod.originalName]) {
      const name = normalizeHierarchicalName(value);
      if (name) {
        if (!names.has(name)) names.set(name, new Set());
        names.get(name).add(identity);
      }
    }
  }
  if (targetName && !names.has(targetName)) names.set(targetName, new Set([targetIdentity]));
  let shortest = Infinity, longest = 0;
  for (const name of names.keys()) {
    shortest = Math.min(shortest, name.length);
    longest = Math.max(longest, name.length);
  }
  const onlyName = names.size === 1 ? names.keys().next().value : null;
  return {
    targetName: targetIdentity,
    modulesByName,
    resolve(value) {
      if (cache.has(value)) return cache.get(value);
      const exact = names.get(value) || (value.includes("\\") && names.get(unescapeSlashes(value)));
      if (exact) return { names: [...exact], limited: false, exact: true };
      if (value.includes("/") || value.includes("\\")) return NO_MODULE_MATCH;
      const impossible = value.length < shortest || (onlyName && !value.includes(onlyName));
      // A negative lookup can bypass the delimiter scan only if even the
      // upper bound on all candidate pairs fits the diagnostic budget.
      if (impossible && (value.length + 1) * (value.length + 2) / 2 <= MAX_NAME_CANDIDATES) return NO_MODULE_MATCH;
      const starts = [0];
      let attempts = 0;
      for (let end = 0; end <= value.length; end++) {
        if (end < value.length && !"_-.:".includes(value[end])) continue;
        // Each end pairs with all preceding starts except an empty token.
        // Count before length pruning, preserving the exact budget cutoff.
        attempts += starts.length - (starts.at(-1) === end ? 1 : 0);
        if (attempts > MAX_NAME_CANDIDATES) return { names: [], limited: true };
        starts.push(end + 1);
      }
      if (impossible || starts.length === 2) return NO_MODULE_MATCH;
      let found;
      for (let i = 0; i < starts.length - 1; i++) {
        const start = starts[i];
        for (let j = i + 1; j < starts.length; j++) {
          const end = starts[j] - 1;
          if (end - start > longest) break;
          if (end - start < shortest) continue;
          const matches = names.get(value.slice(start, end));
          if (!matches) continue;
          found ??= new Set();
          for (const identity of matches) found.add(identity);
        }
      }
      const result = found ? { names: [...found], limited: false } : NO_MODULE_MATCH;
      // Reuse nearby instance prefixes even after the first window fills.
      if (cache.size === MAX_NAME_CANDIDATES) cache.clear();
      cache.set(value, result);
      return result;
    }
  };
}

function pathSegments(point) {
  const segments = [];
  let start = 0, backslashes = 0;
  for (let i = 0; i <= point.length; i++) {
    if (i === point.length || (point[i] === "/" && backslashes % 2 === 0)) {
      if (segments.length === MAX_PATH_SEGMENTS) return null;
      segments.push({ text: point.slice(start, i), start, end: i });
      start = i + 1;
    }
    backslashes = point[i] === "\\" ? backslashes + 1 : 0;
  }
  return segments;
}

export function createModulePointMatcher(moduleName, moduleNames = createModuleNameIndex([], normalizeHierarchicalName(moduleName))) {
  const normModule = normalizeHierarchicalName(moduleName);
  const targetIdentity = moduleNames.targetName || normModule;
  return {
    normModule,
    match(point) {
      const result = { module: [], port: [], ambiguous: false, limited: false };
      if (!point.includes("/") && !point.includes("__")) return result;
      const evidence = { module: [], port: [] };
      const segments = pathSegments(point);
      if (!segments) return { ...result, limited: true };
      const add = (name, value, kind) => {
        const resolved = moduleNames.resolve(name);
        if (resolved.limited) result.limited = true;
        if (resolved.names.includes(targetIdentity)) {
          evidence[kind].push({ value, exact: Boolean(resolved.exact), ambiguous: resolved.names.length > 1 });
        }
      };
      for (const segment of segments) {
        if (segment.end < point.length) add(segment.text, point.slice(segment.end + 1), "module");
      }
      const last = segments.at(-1);
      let attempts = 0;
      for (let at = last.text.indexOf("__"); at >= 0; at = last.text.indexOf("__", at + 2)) {
        if (++attempts > MAX_NAME_CANDIDATES) { result.limited = true; break; }
        add(last.text.slice(0, at), last.text.slice(at + 2), "port");
      }
      for (const kind of ["module", "port"]) {
        if (!evidence[kind].length) continue;
        const exact = evidence[kind].filter((item) => item.exact);
        const chosen = exact.length ? exact : evidence[kind];
        for (const item of chosen) {
          if (item.ambiguous) result.ambiguous = true;
          else result[kind].push(item.value);
        }
        if (result[kind].some(value => value !== result[kind][0])) result.ambiguous = true;
      }
      return result;
    }
  };
}

export function createHierarchyTimingContext(graph, targetModuleName, options = {}) {
  const moduleLibrary = Array.isArray(options.moduleLibrary) ? options.moduleLibrary : [];
  const normModule = normalizeHierarchicalName(targetModuleName);
  const currentMod = moduleLibrary.find((mod) => mod?.name === graph.moduleName) || null;
  const knownModuleNames = new Set();
  for (const mod of moduleLibrary) {
    if (mod?.name) knownModuleNames.add(mod.name);
    if (mod?.originalName) knownModuleNames.add(mod.originalName);
  }
  const rawOccurrencePath = Array.isArray(options.occurrencePath) ? options.occurrencePath : [];
  // A lazy ModuleGraph or ROI has already been validated against the
  // requested root and exact path. Only that projection can establish an
  // occurrence without a loaded chain of parent cell arrays.
  const providerPath = currentMod?.providerBinding && currentMod.providerRootModuleName &&
    currentMod.providerRootModuleName === options.occurrenceRootModuleName &&
    rawOccurrencePath.length > 0 && rawOccurrencePath.length <= MAX_PATH_SEGMENTS &&
    Array.isArray(currentMod.occurrencePath) && segmentsEqual(rawOccurrencePath, currentMod.occurrencePath) &&
    options.timingAncestors?.length === rawOccurrencePath.length && options.timingAncestors[0] === currentMod.providerRootModuleName;
  const explicitPathSegments = rawOccurrencePath
    .map((segment) => {
      if (providerPath) return normalizeOccurrenceInstance(segment);
      const text = String(segment || "").trim();
      const colonIndex = text.lastIndexOf(":");
      if (colonIndex > 0) {
        const suffix = text.slice(colonIndex + 1);
        const isModuleSuffix = knownModuleNames.size > 0
          ? knownModuleNames.has(suffix)
          : (!text.startsWith("\\") && /^[A-Za-z_][\w$]*(?:\s+\[[^\]]+\])?(?:\s+#\d+)?$/.test(suffix));
        if (isModuleSuffix) {
          return normalizeOccurrenceInstance(text.slice(0, colonIndex));
        }
      }
      return normalizeOccurrenceInstance(text);
    })
    .filter(Boolean);

  const selectedRoot = moduleLibrary.find((mod) => mod?.name === options.occurrenceRootModuleName);
  const explicitRootModuleName = selectedRoot?.originalName || options.occurrenceRootModuleName || null;
  const scopeModules = providerPath
    ? [...moduleLibrary, ...options.timingAncestors.filter(name => name && !knownModuleNames.has(name)).map(name => ({ name }))]
    : moduleLibrary;

  return {
    occurrencePaths: new Map(),
    moduleNames: createModuleNameIndex(scopeModules, normModule, normalizeHierarchicalName(currentMod?.name || normModule)),
    providerAncestors: providerPath ? options.timingAncestors : null,
    normModule,
    currentMod,
    moduleLibrary,
    hasExplicitOccurrence: explicitPathSegments.length > 0,
    explicitPathSegments,
    selectedRoot,
    explicitRootModuleName: explicitRootModuleName ? normalizeHierarchicalName(explicitRootModuleName) : null
  };
}

export function selectModuleRecords(timing, context, diagnostics) {
  const allRecords = Array.isArray(timing.records) ? timing.records : [];
  if (allRecords.length === 0) return [];

  const { normModule, moduleLibrary } = context;
  const scopes = timing.scopes && typeof timing.scopes === "object" && !Array.isArray(timing.scopes)
    ? timing.scopes
    : null;

  if (!normModule) {
    return allRecords.map((record) => ({
      record,
      stripPrefixes: [],
      allowModulePattern: true,
      allowPortPrefix: true
    }));
  }

  const hierarchyIndex = moduleLibrary.length > 0 ? indexModuleHierarchy(moduleLibrary, context.moduleNames) : null;
  if (context.hasExplicitOccurrence && hierarchyIndex && context.currentMod) {
    const roots = context.selectedRoot ? [context.selectedRoot] : context.explicitRootModuleName
      ? findMatchingScopeModules(context.explicitRootModuleName, context.moduleNames) : hierarchyIndex.startModules;
    const occurrences = traceExplicitOccurrences(roots, context, hierarchyIndex);
    if (occurrences.length || (roots.length && context.explicitRootModuleName)) context = { ...context, occurrences };
    if (occurrences.length === 1) {
      context.explicitRootModuleName = occurrences[0].rootModuleName;
      diagnostics.details.occurrenceRoot = timingNameSample(context.explicitRootModuleName);
      diagnostics.details.occurrencePath = timingNameSample(formatOccurrencePath(occurrences[0].pathSegments));
    }
  }

  if (scopes) {
    const namedScopeKeys = Object.keys(scopes).filter((key) => key !== "__default__");
    const exactScopeKeys = namedScopeKeys.filter((key) => {
      const resolved = resolveScopeName(normalizeHierarchicalName(key), context.moduleNames);
      return resolved.exact && resolved.names.length === 1 && resolved.names[0] === context.moduleNames.targetName;
    });
    const matchedScopeKeys = exactScopeKeys.length > 0
      ? exactScopeKeys
      : namedScopeKeys.filter((key) => matchesModuleWrapper(normalizeHierarchicalName(key), context.moduleNames.targetName, context.moduleNames));

    if (matchedScopeKeys.length > 0) {
      const selected = [];
      if (Array.isArray(scopes.__default__)) {
        for (const item of filterRecordsForScope(scopes.__default__, "__default__", context, hierarchyIndex, diagnostics)) selected.push(item);
      }
      const chosen = new Set(matchedScopeKeys);
      for (const key of namedScopeKeys) {
        if (!chosen.has(key) && Array.isArray(scopes[key])) {
          diagnostics.exclude("other-named-scope", scopes[key], null);
        }
      }
      for (const key of matchedScopeKeys) {
        for (const record of scopes[key]) {
          selected.push({
            record,
            stripPrefixes: [],
            allowModulePattern: true,
            allowPortPrefix: true
          });
        }
      }
      return selected;
    }

    const selected = [];
    // Reports can describe one physical instance from different ancestors.
    // Normalize its identity only when the loaded hierarchy proves the path.
    const occurrence = !context.hasExplicitOccurrence && Object.keys(scopes).length > 1 && hierarchyIndex
      ? identifySharedOccurrence(context, hierarchyIndex, diagnostics) : null;
    for (const [scopeKey, scopeRecords] of Object.entries(scopes)) {
      if (!Array.isArray(scopeRecords) || scopeRecords.length === 0) continue;
      for (const item of filterRecordsForScope(scopeRecords, scopeKey, context, hierarchyIndex, diagnostics, occurrence)) selected.push(item);
    }
    return selected;
  }

  return filterRecordsForScope(allRecords, "__default__", context, hierarchyIndex, diagnostics);
}

function identifySharedOccurrence(context, hierarchyIndex, diagnostics) {
  if (!context.currentMod) return null;
  const paths = findOccurrencePathsToModule(hierarchyIndex.startModules, hierarchyIndex, context, null, diagnostics);
  if (paths.length !== 1 || diagnostics.details.hierarchyDepthLimitReached || diagnostics.details.hierarchyVisitLimitReached) return null;
  return traceOccurrence(paths[0].rootMod, paths[0].pathSegments, hierarchyIndex, context.currentMod);
}

function traceExplicitOccurrences(roots, context, hierarchyIndex) {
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
      key: rootMod.name + "::" + formatOccurrencePath(segments) }];
  }
  return roots.map((root) => {
    const traced = traceOccurrence(root, segments, hierarchyIndex, context.currentMod);
    if (traced || context.explicitRootModuleName || segments.length < 2) return traced;
    const rootName = normalizeHierarchicalName(root.originalName || root.name);
    return matchesRootIdentifier(segments[0], rootName, context.moduleNames)
      ? traceOccurrence(root, segments.slice(1), hierarchyIndex, context.currentMod) : null;
  }).filter(Boolean);
}

// A live path contains complete instance names. Older navigation state may
// have split one of those names at a slash. Prefer the supplied boundaries
// whenever they lead to the target, trying only prefixes present in the IR.
function resolveOccurrenceSteps(rootMod, segments, hierarchyIndex, targetModule) {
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
      const prefix = instance.replace(/\\+$/, "");
      if (i === segments.length || !slashPrefixes.has(prefix)) break;
      instance = prefix + "/" + segments[i];
    }
    for (let i = candidates.length - 1; i >= 0; i--) pending.push(candidates[i]);
  }
  return null;
}

function traceOccurrence(rootMod, segments, hierarchyIndex, targetModule) {
  let step = resolveOccurrenceSteps(rootMod, segments, hierarchyIndex, targetModule);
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
  return { rootMod, rootModuleName, pathSegments, key: `${rootMod.name}::${formatOccurrencePath(pathSegments)}`, startByModule };
}

function filterRecordsForScope(records, scopeKey, context, hierarchyIndex, diagnostics, occurrence) {
  const { normModule } = context;
  const isDefaultScope = scopeKey === "__default__";
  const normScopeKey = isDefaultScope ? "" : normalizeHierarchicalName(scopeKey);
  const resolution = !isDefaultScope && resolveScopeName(normScopeKey, context.moduleNames);
  if (resolution && (resolution.limited || resolution.names.length > 1)) {
    diagnostics.exclude(resolution.limited ? "module-name-budget" : "ambiguous-module-name", records, normModule);
    return [];
  }
  const scopeModules = !isDefaultScope && hierarchyIndex
    ? findMatchingScopeModules(normScopeKey, context.moduleNames)
    : [];

  if (context.occurrences?.length === 0) {
    diagnostics.exclude(scopeModules.length ? "no-occurrence-under-scope" : "root-path-mismatch", records, null);
    return [];
  }
  if (scopeModules.length > 0) {
    return filterRecordsUnderScopeModules(records, normScopeKey, scopeModules, context, hierarchyIndex, diagnostics, occurrence);
  }

  const knownRootPaths = context.knownRootPaths ??= resolveKnownRootPaths(context, hierarchyIndex, diagnostics);
  if (knownRootPaths.length > 0) {
    return filterRecordsByKnownRootPaths(records, scopeKey, normScopeKey, knownRootPaths, hierarchyIndex, diagnostics, context);
  }

  const matcher = createModulePointMatcher(normModule, context.moduleNames);

  const matched = [];
  for (const record of records) {
    const normPoint = normalizeHierarchicalName(record.point);
    const candidate = matcher.match(normPoint);
    if (candidate.limited || candidate.ambiguous) {
      diagnostics.exclude(candidate.limited ? "module-name-budget" : "ambiguous-module-name", record, normModule);
    } else if (candidate.module.length || candidate.port.length) {
      matched.push({
        record,
        stripPrefixes: [],
        allowModulePattern: true,
        allowPortPrefix: true
      });
    } else {
      diagnostics.exclude("module-prefix-mismatch", record, normModule);
    }
  }
  return matched;
}

function findMatchingScopeModules(normScopeKey, moduleNames) {
  const resolved = resolveScopeName(normScopeKey, moduleNames);
  if (resolved.names.length !== 1 || resolved.limited) return [];
  const mod = moduleNames.modulesByName.get(resolved.names[0]);
  return mod ? [mod] : [];
}

function filterRecordsUnderScopeModules(records, normScopeKey, scopeModules, context, hierarchyIndex, diagnostics, occurrence) {
  let occurrences = occurrence ? [occurrence] : context.occurrences;
  if (!occurrences && context.hasExplicitOccurrence && context.currentMod && !context.explicitRootModuleName) {
    occurrences = traceExplicitOccurrences(scopeModules, context, hierarchyIndex);
  }
  const paths = occurrences
    ? occurrences.flatMap((owner) => scopeModules.filter((mod) => owner.startByModule.has(mod))
      .map((mod) => ({ rootMod: mod, pathSegments: owner.pathSegments.slice(owner.startByModule.get(mod)),
        key: owner.key, providerPath: owner.providerPath })))
    : findOccurrencePathsToModule(scopeModules, hierarchyIndex, context, scopeModules, diagnostics);
  if (!paths.length) {
    diagnostics.exclude("no-occurrence-under-scope", records, null);
    return [];
  }

  const matcher = createModulePointMatcher(context.normModule, context.moduleNames);
  const modulePortPrefixPattern = { test(point) {
    const result = matcher.match(point);
    return !result.ambiguous && !result.limited && result.port.length > 0;
  } };
  const pathEntries = paths.map((entry) =>
    createOccurrencePrefixMatcher(entry, hierarchyIndex,
      normalizeHierarchicalName(entry.rootMod.originalName || entry.rootMod.name), true, context.moduleNames, true)
  ).sort((a, b) => b.fullPath.length - a.fullPath.length || a.fullPath.localeCompare(b.fullPath));
  const hasDirectChild = paths.some(({ pathSegments }) => pathSegments.length === 1);
  return matchOccurrencePrefixes(records, indexOccurrencePatterns(pathEntries), diagnostics, "occurrence-path-mismatch",
    pathEntries[0].fullPath, hasDirectChild ? modulePortPrefixPattern : null, context.moduleNames);
}

function resolveKnownRootPaths(context, hierarchyIndex, diagnostics) {
  if (context.occurrences?.length) return context.occurrences;
  if (context.hasExplicitOccurrence) {
    return [{
      rootModuleName: context.explicitRootModuleName,
      pathSegments: context.explicitPathSegments
    }];
  }
  if (!hierarchyIndex) return [];
  return findOccurrencePathsToModule(hierarchyIndex.startModules, hierarchyIndex, context, null, diagnostics);
}

function normalizeOccurrenceInstance(value) {
  return unescapeSlashes(normalizeHierarchicalName(value));
}

function formatOccurrencePath(segments) {
  return segments.map((name) => name.replaceAll("/", "\\/")).join("/");
}

function createOccurrencePrefixMatcher(entry, hierarchyIndex, rootName, allowBare, moduleNames, rootIsScoped = false) {
  const fullPath = formatOccurrencePath(entry.pathSegments);
  const rootIdentity = normalizeHierarchicalName(entry.rootMod?.name || rootName);
  // A qualified report scope (or explicitly selected root) already owns this
  // occurrence. Its exact original name is safe here; report wrappers still
  // require global disambiguation, and another file's identity cannot match.
  const scopedRootName = rootIsScoped && entry.rootMod
    ? unescapeSlashes(normalizeHierarchicalName(entry.rootMod.originalName || entry.rootMod.name)) : null;
  let mod = entry.rootMod;
  const pathPattern = entry.pathSegments.map((name) => {
    const children = hierarchyIndex?.instancesByModule.get(mod)?.children;
    mod = children?.get(name);
    if (!name.includes("/")) return escapeRegExp(name);
    // If the plain spelling enters a sibling module, its slash is a hierarchy
    // boundary. Only the escaped spelling selects the slash-bearing instance.
    const [first, ...rest] = name.split("/");
    let prefix = first;
    let pattern = escapeRegExp(first);
    for (const [i, part] of rest.entries()) {
      const sibling = children?.get(prefix);
      // On a partial directory the absence of a nested sibling cannot be
      // proven. Require the report to escape slashes inside instance names.
      const nested = entry.providerPath || sibling && resolveOccurrenceSteps(sibling, rest.slice(i), hierarchyIndex);
      pattern += (nested ? "\\\\+/" : "\\\\*/") + escapeRegExp(part);
      prefix += "/" + part;
    }
    return pattern;
  }).join("/");
  const path = new RegExp("^(" + pathPattern + ")/");

  return {
    fullPath,
    firstPart: entry.pathSegments[0]?.split("/")[0] || "",
    occurrenceKey: entry.key || [entry.rootMod?.name || rootName || "", fullPath].join("::"),
    match(point, segmentStarts) {
      const bare = allowBare && path.exec(point);
      if (bare) return bare[1];
      for (const start of segmentStarts) {
        let offset = start;
        if (rootName) {
          const segment = pathSegments(point.slice(start))?.[0];
          if (!segment || !(scopedRootName && unescapeSlashes(segment.text) === scopedRootName) &&
              !matchesRootIdentifier(segment.text, rootIdentity, moduleNames)) continue;
          offset += segment.end + 1;
        }
        const matched = path.exec(point.slice(offset));
        if (matched) return point.slice(0, offset + matched[1].length);
      }
      return null;
    }
  };
}

function filterRecordsByKnownRootPaths(records, scopeKey, normScopeKey, paths, hierarchyIndex, diagnostics, context) {
  context.rootNames ??= [...new Set(paths.map((path) => path.rootModuleName))];
  const allowAll = scopeKey === "__default__";
  const bareRoots = new Set(allowAll ? context.rootNames :
    context.rootNames.filter((name) => matchesRootIdentifier(normScopeKey, name, context.moduleNames)));
  const key = JSON.stringify([...bareRoots]);
  context.rootIndexes ??= new Map();
  if (!context.rootIndexes.has(key)) {
    const patterns = paths.map((entry) => createOccurrencePrefixMatcher(entry, hierarchyIndex,
      entry.rootModuleName, allowAll || bareRoots.has(entry.rootModuleName), context.moduleNames,
      Boolean(context.selectedRoot && context.selectedRoot === entry.rootMod)));
    context.rootIndexes.set(key, indexOccurrencePatterns(patterns));
  }
  const first = paths[0];
  const expected = [first.rootModuleName, formatOccurrencePath(first.pathSegments)].filter(Boolean).join("/");
  return matchOccurrencePrefixes(records, context.rootIndexes.get(key), diagnostics, "root-path-mismatch", expected, null, context.moduleNames);
}

function indexOccurrencePatterns(patterns) {
  const byFirstPart = new Map();
  for (const pattern of patterns) {
    if (!byFirstPart.has(pattern.firstPart)) byFirstPart.set(pattern.firstPart, []);
    byFirstPart.get(pattern.firstPart).push(pattern);
  }
  return byFirstPart;
}

function matchOccurrencePrefixes(records, byFirstPart, diagnostics, mismatchReason, expectedPrefix, portPattern = null, moduleNames) {
  const matched = [];
  for (const record of records) {
    const normPoint = normalizeHierarchicalName(record.point);
    const candidates = new Set();
    const starts = [0];
    let start = 0, slashes = 0;
    for (let i = 0; i <= normPoint.length; i++) {
      const c = normPoint[i];
      if (c === "/" || i === normPoint.length) {
        const part = normPoint.slice(start, i - slashes);
        for (const pattern of byFirstPart.get(part) || []) candidates.add(pattern);
        if (c === "/" && slashes % 2 === 0) starts.push(i + 1);
        start = i + 1;
      }
      slashes = c === "\\" ? slashes + 1 : 0;
    }
    const stripPrefixes = [];
    const owners = new Map();
    let ambiguous = false;
    for (const pattern of candidates) {
      const prefix = pattern.match(normPoint, starts);
      if (!prefix) continue;
      if (owners.has(prefix)) {
        if (owners.get(prefix) !== pattern.occurrenceKey) ambiguous = true;
        continue;
      }
      owners.set(prefix, pattern.occurrenceKey);
      stripPrefixes.push({ prefix, occurrenceKey: pattern.occurrenceKey });
    }
    const allowPortPrefix = Boolean(portPattern?.test(normPoint));
    if (ambiguous) {
      diagnostics.exclude("ambiguous-root-path", record, null);
    } else if (stripPrefixes.length > 0 || allowPortPrefix) {
      stripPrefixes.sort((left, right) => right.prefix.length - left.prefix.length || left.prefix.localeCompare(right.prefix));
      matched.push({
        record,
        stripPrefixes,
        allowModulePattern: false,
        allowPortPrefix
      });
    } else {
      const segments = pathSegments(normPoint);
      const issue = !segments ? "module-name-budget" : segments.map(({ text }) => moduleNames.resolve(text))
        .reduce((reason, item) => reason || (item.limited ? "module-name-budget" : item.names.length > 1 ? "ambiguous-module-name" : null), null);
      diagnostics.exclude(issue || mismatchReason, record, expectedPrefix);
    }
  }
  return matched;
}

function findOccurrencePathsToModule(startModules, hierarchyIndex, context, scopeModules, diagnostics) {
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
    for (const cell of mod.cells || []) {
      const inst = normalizeOccurrenceInstance(cell.instance || cell.instanceDisplayName);
      if (!inst) continue;
      const nextPath = [...pathSegments, inst];
      const childMod = hierarchyIndex.resolveChild(cell.type, mod);
      if (matchesCurrentModule(cell.type, childMod)) {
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

function matchesRootIdentifier(candidateRoot, expectedRoot, moduleNames) {
  if (!candidateRoot || !expectedRoot) return false;
  return matchesModuleWrapper(candidateRoot, expectedRoot, moduleNames);
}

function segmentsEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function resolveScopeName(scopeName, moduleNames) {
  const direct = moduleNames.resolve(scopeName);
  if (direct.names.length || direct.limited) return direct;
  const split = findLastUnescapedSlash(scopeName);
  return split < 0 ? direct : moduleNames.resolve(scopeName.slice(split + 1));
}

function matchesModuleWrapper(scopeName, normModule, moduleNames) {
  if (!normModule) return false;
  const resolved = resolveScopeName(scopeName, moduleNames);
  return !resolved.limited && resolved.names.length === 1 && resolved.names[0] === normModule;
}

function indexModuleHierarchy(moduleLibrary, moduleNames) {
  const modules = moduleLibrary.filter((mod) => Boolean(mod?.name));
  const moduleSet = new Set(modules);
  const moduleByName = new Map();
  const sameSourceMap = new Map();
  const originalModules = new Map();
  for (const mod of modules) {
    moduleByName.set(mod.name, mod);
    if (mod.sourceFile) {
      const rawName = mod.originalName || mod.name;
      sameSourceMap.set(`${mod.sourceFile}::${rawName}`, mod);
      sameSourceMap.set(`${mod.sourceFile}::${mod.name}`, mod);
    }
    const originalName = normalizeHierarchicalName(mod.originalName || mod.name);
    if (!originalModules.has(originalName)) originalModules.set(originalName, []);
    originalModules.get(originalName).push(mod);
  }

  const resolveChild = (typeName, ownerMod) => {
    if (!typeName) return null;
    if (ownerMod?.sourceFile) {
      const local = sameSourceMap.get(`${ownerMod.sourceFile}::${typeName}`);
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
    instancesByModule.set(mod, { children, slashPrefixes });
    for (const cell of mod.cells || []) {
      const child = resolveChild(cell.type, mod);
      if (child) {
        instantiated.add(child.name);
        const instance = normalizeOccurrenceInstance(cell.instance || cell.instanceDisplayName);
        children.set(instance, child);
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
