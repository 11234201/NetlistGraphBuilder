import { getSignalConnectionQuery } from "../netlist/signal_connection_query.js";
import { createSignalIntervalIndex } from "../netlist/signal_interval_index.js";
import { createGraphAliasIndex, expandGraphAliases } from "./aliasNormalizer.js";

const rows = value => Array.isArray(value) ? value : [];
const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;

function readAttributes(options, selection, read) {
  if (options.skipAttributes) return {};
  try { return read(); }
  catch (error) {
    if (!options.onAttributesFailure) throw error;
    options.onAttributesFailure(error, selection);
    return { attributes: [], attributeState: "unavailable" };
  }
}

export function inspectNodeAttributes(node, context, options) {
  return readAttributes(options, node.id, () => {
    const name = node.referencedModuleName;
    return { attributes: rows(node.ref?.attributes), moduleAttributes: name
      ? rows(node.referencedModuleAttributes ?? context?.moduleByName?.get(name)?.attributes) : [] };
  });
}

export function inspectPortAttributes(graph, name, members, options) {
  return readAttributes(options, name, () => {
    const declaration = own(graph.portAttributes, name);
    // Older graphs carry only the terminal lists. A shared declaration
    // entry can appear on many terminals, even when two source rows agree.
    const entries = declaration ?? [...new Set(members.flatMap(node => rows(node.ref?.attributes)))]
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    const range = members[0].ref?.range;
    return { attributes: range ? matchingRows(rows(entries), [{ left: range.msb, right: range.lsb }]) : rows(entries) };
  });
}

function targetRange(entry) {
  if (entry.targetRange) return entry.targetRange;
  const legacy = entry.bitTarget?.match(/\[(-?\d+)\]$/);
  return legacy ? { left: Number(legacy[1]), right: Number(legacy[1]) } : null;
}

// Each declaration is read once, including when many alias lanes reach it.
// Search normalized coverage, but retain the original direction on the row.
function matchingRows(entries, ranges) {
  if (!ranges.length || !entries.length) return entries;
  const spans = ranges.map(({ left, right }) => [Math.min(left, right), Math.max(left, right)])
    .sort(([a], [b]) => a - b);
  for (let i = 1; i < spans.length; i++) spans[i][1] = Math.max(spans[i][1], spans[i - 1][1]);
  return entries.filter(entry => {
    const target = targetRange(entry);
    if (!target) return true;
    const end = Math.max(target.left, target.right);
    let low = 0, high = spans.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (spans[mid][0] <= end) low = mid + 1;
      else high = mid;
    }
    return low > 0 && spans[low - 1][1] >= Math.min(target.left, target.right);
  });
}

function resolveInterval(graph, query, name) {
  const declaration = own(graph.attributeDeclarations, name);
  if (declaration?.left !== undefined) return { signalId: name, left: declaration.left, right: declaration.right };
  if (query) return query.resolveRange(name) || { signalId: name, left: 0, right: 0 };
  // Legacy graphs may have only a bitTarget and a root table. An exact
  // declaration still takes precedence over interpreting a literal suffix.
  const suffix = !own(graph.netAttributes, name) && name.match(/^(.*)\[(-?\d+)(?::(-?\d+))?\]$/);
  if (suffix && own(graph.netAttributes, suffix[1])) {
    return { signalId: suffix[1], left: Number(suffix[2]), right: Number(suffix[3] ?? suffix[2]) };
  }
  return { signalId: name, left: 0, right: 0 };
}

// Build from the actual folded pairs, never all assign facts. A direct
// interval lookup in either direction maps only positions in the selection.
function foldedCoverage(graph, query, selected) {
  const neighbors = createGraphAliasIndex(graph, { foldedOnly: true });
  if (!query) return new Map([...expandGraphAliases([selected.signalId], neighbors)]
    .map(name => [name, name === selected.signalId ? [selected] : []]));
  const drivers = [], loads = [];
  for (const { lhs, rhs, nodeId } of graph.aliases) {
    if (!neighbors.has(lhs) || !neighbors.has(rhs)) continue;
    const a = resolveInterval(graph, query, lhs), b = resolveInterval(graph, query, rhs);
    const id = nodeId || JSON.stringify([lhs, rhs]);
    drivers.push({ ...a, id, source: b });
    loads.push({ ...b, id, source: a });
  }
  const index = createSignalIntervalIndex({ drivers, loads });
  const pending = [], seen = new Set(), coverage = new Map();
  function add(range) {
    const { signalId, left, right } = range;
    const key = JSON.stringify([signalId, Math.min(left, right), Math.max(left, right)]);
    if (seen.has(key)) return;
    seen.add(key);
    pending.push(range);
    if (!coverage.has(signalId)) coverage.set(signalId, []);
    coverage.get(signalId).push(range);
  }
  add(selected);
  let remaining = index.policy.maximumQuerySteps;
  for (let i = 0; i < pending.length; i++) {
    for (const kind of ["drivers", "loads"]) {
      const result = remaining && index.queryDirect(pending[i], { kind, maximumQuerySteps: remaining });
      if (!result || result.partial) throw Object.assign(new Error("Incomplete folded attribute mapping"), {
        code: "ATTRIBUTE_ALIAS_INCOMPLETE", diagnostics: result?.diagnostics || []
      });
      remaining -= result.stats.steps;
      for (const match of result.matches) add(match.source);
    }
  }
  return coverage;
}

export function inspectNetAttributes(graph, selection, options = {}) {
  return readAttributes(options, selection, () => {
    const table = graph?.netAttributes;
    if (!table || !selection) return { attributes: [] };
    const folded = graph.aliases?.length > 0;
    const query = folded || typeof selection === "string" ? getSignalConnectionQuery(graph) : null;
    const selected = typeof selection === "string"
      ? resolveInterval(graph, query, selection) : selection;
    const coverage = folded ? foldedCoverage(graph, query, selected) : new Map([[selected.signalId, [selected]]]);
    if (!query && typeof selection === "string" && selected.signalId === selection &&
        !own(graph.attributeDeclarations, selection)) coverage.set(selection, []);
    const attributes = [], attributeOrigins = [];
    for (const id of [...coverage.keys()].sort()) {
      const entries = matchingRows(rows(own(table, id)), coverage.get(id));
      for (const entry of entries) {
        attributes.push(entry);
        attributeOrigins.push(own(graph.attributeDeclarations, id)?.name || id);
      }
    }
    return { attributes, attributeOrigins };
  });
}
