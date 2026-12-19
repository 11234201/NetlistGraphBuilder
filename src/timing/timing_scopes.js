import { unescapeSlashes, normalizeHierarchicalName, escapeRegExp } from "./timing_names.js";
import { timingNameSample } from "./timing_diagnostics.js";
import {
  MAX_PATH_SEGMENTS, createModuleNameIndex, createModulePointMatcher, pathSegments,
  matchesRootIdentifier, resolveScopeName, matchesModuleWrapper
} from "./timing_module_matcher.js";
import {
  normalizeOccurrenceInstance, formatOccurrencePath, segmentsEqual, indexModuleHierarchy, identifySharedOccurrence,
  traceExplicitOccurrences, resolveOccurrenceSteps, findOccurrencePathsToModule
} from "./timing_occurrence_index.js";

export { createModulePointMatcher };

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
