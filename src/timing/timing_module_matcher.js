import { unescapeSlashes, normalizeHierarchicalName, findLastUnescapedSlash, prepareTimingPoint } from "./timing_names.js";

const MAX_NAME_CANDIDATES = 256;
export const MAX_PATH_SEGMENTS = 64;
const NO_MODULE_MATCH = Object.freeze({ names: Object.freeze([]), limited: false });

// Only report-side wrappers are relaxed. Module definitions and instance
// identities stay exact and case-sensitive, including source-file ownership.
export function createModuleNameIndex(moduleLibrary, targetName = "", targetIdentity = targetName) {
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

export function pathSegments(point) {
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

export function matchesRootIdentifier(candidateRoot, expectedRoot, moduleNames) {
  if (!candidateRoot || !expectedRoot) return false;
  return matchesModuleWrapper(candidateRoot, expectedRoot, moduleNames);
}

export function resolveScopeName(scopeName, moduleNames) {
  const direct = moduleNames.resolve(scopeName);
  if (direct.names.length || direct.limited) return direct;
  const split = findLastUnescapedSlash(scopeName);
  return split < 0 ? direct : moduleNames.resolve(scopeName.slice(split + 1));
}

export function matchesModuleWrapper(scopeName, normModule, moduleNames) {
  if (!normModule) return false;
  const resolved = resolveScopeName(scopeName, moduleNames);
  return !resolved.limited && resolved.names.length === 1 && resolved.names[0] === normModule;
}

export function getPointCandidates(rawPoint, moduleMatcher, stripPrefixes = [], allowModulePattern = true, allowPortPrefix = true,
  point = prepareTimingPoint(rawPoint)) {
  const { normalized: normPoint, written: writtenPoint } = point;
  if (!normPoint) return [];
  const candidates = [];
  const candidateMap = new Map();
  const addCandidate = (value, occurrenceKey = "") => {
    if (!value) return;
    if (!candidateMap.has(value)) {
      const entry = { text: value, occurrenceKey };
      candidateMap.set(value, entry);
      candidates.push(entry);
    } else if (occurrenceKey && !candidateMap.get(value).occurrenceKey) {
      candidateMap.get(value).occurrenceKey = occurrenceKey;
    }
  };

  for (const { prefix, occurrenceKey } of stripPrefixes) {
    if (writtenPoint !== normPoint && writtenPoint.startsWith(`${prefix}/`)) {
      addCandidate(writtenPoint.slice(prefix.length + 1), occurrenceKey);
    }
    addCandidate(normPoint.slice(prefix.length + 1), occurrenceKey);
  }

  const normModule = moduleMatcher?.normModule || "";
  if (normModule && (allowModulePattern || allowPortPrefix)) {
    const matched = moduleMatcher.match(normPoint);
    const exactModulePrefix = allowModulePattern && normPoint.startsWith(`${normModule}/`);
    if (!stripPrefixes.length && !exactModulePrefix && (allowModulePattern || allowPortPrefix)) {
      candidates.moduleNameIssue = matched.limited ? "module-name-budget" : matched.ambiguous ? "ambiguous-module-name" : null;
    }
    if (allowModulePattern) {
      if (exactModulePrefix) {
        if (writtenPoint.startsWith(`${normModule}/`)) addCandidate(writtenPoint.slice(normModule.length + 1), "");
        addCandidate(normPoint.slice(normModule.length + 1), "");
      }
      if (!matched.ambiguous && !matched.limited) for (const candidate of matched.module) addCandidate(candidate, "");
    }
    if (allowPortPrefix) {
      if (!matched.ambiguous && !matched.limited) for (const candidate of matched.port) addCandidate(candidate, "");
    }
  }

  if (writtenPoint !== normPoint) addCandidate(writtenPoint, "");
  addCandidate(normPoint, "");
  return candidates;
}
