import { getSignalConnectionQuery } from "../netlist/signal_connection_query.js";
import { foldedAttributeCoverage } from "./folded_attribute_coverage.js";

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

function resolveInterval(graph, name) {
  const declaration = own(graph.attributeDeclarations, name);
  if (declaration?.left !== undefined) return { signalId: name, left: declaration.left, right: declaration.right };
  const query = getSignalConnectionQuery(graph);
  if (query) return query.resolveRange(name) || { signalId: name, left: 0, right: 0 };
  // Legacy graphs may have only a bitTarget and a root table. An exact
  // declaration still takes precedence over interpreting a literal suffix.
  const suffix = !Object.hasOwn(graph.netAttributes, name) && name.match(/^(.*)\[(-?\d+)(?::(-?\d+))?\]$/);
  if (suffix && Object.hasOwn(graph.netAttributes, suffix[1])) {
    return { signalId: suffix[1], left: Number(suffix[2]), right: Number(suffix[3] ?? suffix[2]) };
  }
  return { signalId: name, left: 0, right: 0 };
}

// Store the covered positions once per declaration. Reaching the same
// position by several paths must not duplicate a row or hide repeated rows
// written in the source. Keep the original direction of the declaration.
function coveredRanges(ranges, declaration) {
  const spans = ranges.map(({ left, right }) => ({ left: Math.min(left, right), right: Math.max(left, right) }))
    .sort((a, b) => a.left - b.left);
  const merged = [];
  for (const span of spans) {
    const tail = merged.at(-1);
    if (tail && span.left <= tail.right + 1) tail.right = Math.max(tail.right, span.right);
    else merged.push(span);
  }
  const direction = declaration?.left !== undefined ? declaration : ranges[0];
  return direction?.left > direction?.right ? merged.reverse().map(({ left, right }) => ({ left: right, right: left })) : merged;
}

// Older annotation tables may carry a display name only. Prefer structural
// vector bounds when present. A scalar uses slot zero internally.
function coverageFor(graph, id, declaration, ranges) {
  const bounds = own(graph.signalConnections?.signalRanges, id);
  const direction = declaration?.left !== undefined ? declaration
    : bounds && { left: bounds.msb, right: bounds.lsb };
  const positions = coveredRanges(ranges, direction);
  const scalar = declaration && !direction && positions.length === 1 && positions[0].left === 0 && positions[0].right === 0;
  return { ranges: positions, ...(scalar && { scalar: true }) };
}

export function inspectNetAttributes(graph, selection, options = {}) {
  return readAttributes(options, selection, () => {
    const table = graph?.netAttributes;
    if (!table || !selection) return { attributes: [] };
    const folded = graph.aliases?.length > 0;
    const resolve = name => resolveInterval(graph, name);
    const selected = typeof selection === "string" ? resolve(selection) : selection;
    const wholeLegacySelection = typeof selection === "string" && selected.signalId === selection &&
      !graph.signalConnections && !own(graph.attributeDeclarations, selection);
    let coverage = new Map([[selected.signalId, [selected]]]), diagnostics = [], diagnosticsTruncated = false, failure;
    if (folded) {
      try { ({ coverage, diagnostics, diagnosticsTruncated } = foldedAttributeCoverage(graph, selected, resolve, wholeLegacySelection)); }
      catch (error) {
        if (!options.onAttributesFailure) throw error;
        failure = { error };
      }
    }
    if (wholeLegacySelection) coverage.set(selection, []);
    const attributes = [], attributeOrigins = [], attributeCoverage = [];
    for (const id of [...coverage.keys()].sort()) {
      try {
        const entries = matchingRows(rows(own(table, id)), coverage.get(id));
        if (!entries.length) continue;
        const declaration = own(graph.attributeDeclarations, id), name = declaration?.name || id;
        attributeCoverage.push({ signalId: id, name, primary: id === selected.signalId,
          ...coverageFor(graph, id, declaration, coverage.get(id)), start: attributes.length, count: entries.length });
        for (const entry of entries) {
          attributes.push(entry);
          attributeOrigins.push(name);
        }
      } catch (error) {
        if (!options.onAttributesFailure) throw error;
        failure ??= { error };
      }
    }
    const result = { attributes, attributeOrigins, attributeCoverage };
    if (!failure && !diagnostics.length) return result;
    const error = failure ? failure.error : Object.assign(new Error("Incomplete folded attribute mapping"), {
      code: "ATTRIBUTE_ALIAS_INCOMPLETE", diagnostics, diagnosticsTruncated
    });
    options.onAttributesFailure?.(error, selected, { partial: true, reason: diagnostics[0]?.code || "attribute-read-failed" });
    return { ...result, attributeState: "partial", attributeDiagnostics: diagnostics, attributeDiagnosticsTruncated: diagnosticsTruncated };
  });
}
