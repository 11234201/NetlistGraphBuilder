import { compareModules } from "../../analysis/moduleCompare.js";
import { getPinConnectionStructure, getStructuralReference } from "../../netlist/connection_resolver.js";
import { normalizeCellMapping, normalizeSnapshotScope, ProviderSnapshotError, CELL_MAPPING_CHANGES } from "../../contracts/provider_snapshot.js";

export const MAPPING_COMPARE_LIMITS = Object.freeze({ maximumCellsPerSide: 100000, maximumSignatureValues: 16000000,
  maximumIdentityCharacters: 8 * 1024 * 1024, maximumSignatureCharacters: 32 * 1024 * 1024,
  maximumSignatureDepth: 128, maximumReportedInvalidGroups: 32 });
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const samePath = (a, b) => a.length === b.length && a.every((part, index) => part === b[index]);
// Every index/group side already has one validated snapshot scope. Keeping
// repeated root paths out of keys prevents long paths multiplying by cell count.
const refKey = ref => JSON.stringify([ref.canonicalId, ref.escaped]);
const metadata = new Set(["span", "displayName", "rootDisplayName", "pinDisplayName", "netDisplayName", "literalOrigin"]);

// Stable structural data only. Syntax locations and display spellings cannot
// decide matching; concat/positional order and canonical signal names can.
function signatures(modules) {
  let values = 0, characters = 0;
  function value(input, depth = 0, ancestors = new Set(), declarations = null) {
    if (++values > MAPPING_COMPARE_LIMITS.maximumSignatureValues || depth > MAPPING_COMPARE_LIMITS.maximumSignatureDepth)
      throw Object.assign(new Error("Mapping comparison exceeds its structural signature budget"), { code: "compare.mapping-budget" });
    if (typeof input === "string" && (characters += input.length) > MAPPING_COMPARE_LIMITS.maximumSignatureCharacters)
      throw Object.assign(new Error("Mapping comparison exceeds its structural signature text budget"), { code: "compare.mapping-budget" });
    if (input === null || input === undefined || ["string", "number", "boolean"].includes(typeof input)) return input ?? null;
    if (typeof input !== "object" || ancestors.has(input))
      throw Object.assign(new Error("Mapping comparison requires acyclic structural source data"), { code: "compare.mapping-source-invalid" });
    ancestors.add(input);
    try {
      if (declarations && input.kind === "reference") {
        const reference = getStructuralReference(input);
        if (reference.literal) return ["literal", value(reference.name, depth + 1, ancestors)];
        const name = reference.rootName || reference.name;
        return ["reference", value(name, depth + 1, ancestors), reference.escapedRoot === true || reference.escaped === true,
          reference.selector ? ["selected", value(reference.selector, depth + 1, ancestors)] : ["whole", declarations.get(name) ?? null]];
      }
      if (Array.isArray(input)) return input.map(item => value(item, depth + 1, ancestors, declarations));
      return Object.keys(input).filter(key => !metadata.has(key)).sort(compareText).map(key => [key, value(input[key], depth + 1, ancestors, declarations)]);
    } finally { ancestors.delete(input); }
  }
  // Both sides share one sorted shape table. References keep a short stable
  // table ID, never a repeated scope or symbolic declaration expression.
  const rawTables = modules.map(module => new Map([...(module.nets || []), ...(module.ports || [])].map(declaration => [declaration.name,
    JSON.stringify([declaration.range ? ["range", declaration.range.msb, declaration.range.lsb]
      : declaration.rangeExpression ? ["symbolic", value(declaration.rangeExpression)] : ["scalar"], declaration.signed === true])])));
  const shapeIds = new Map([...new Set(rawTables.flatMap(table => [...table.values()]))].sort(compareText).map((key, index) => [key, index]));
  const tables = new Map(modules.map((module, index) => [module, new Map([...rawTables[index]].map(([name, shape]) => [name, shapeIds.get(shape)]))]));
  return (cell, module) => {
    const parameters = cell.parameterBinding
      ? [...cell.parameterBinding].sort((a, b) => compareText(a.canonicalId, b.canonicalId)).map(row => [value(row.canonicalId), value(row.value)])
      : cell.parameterOverrides?.kind === "named"
        ? [...cell.parameterOverrides.entries].sort((a, b) => compareText(a.name, b.name)).map(row => [value(row.name), value(row.expression)])
        : value(cell.parameterOverrides || null);
    const type = JSON.stringify([value(cell.providerCellType || cell.type), cell.isHinst === true,
      cell.isHinst ? cell.type : null, cell.blackbox === true, parameters]);
    const connection = JSON.stringify((cell.pins || []).map(pin => [value(pin.pin), pin.direction || null,
      pin.range ? [pin.range.msb, pin.range.lsb] : null, value(getPinConnectionStructure(pin), 0, new Set(), tables.get(module))])
      .sort((a, b) => compareText(a[0], b[0])));
    return { type, connection, full: JSON.stringify([type, connection]) };
  };
}

function cellIndex(module, graph, scope, signature) {
  if (module.cells.length > MAPPING_COMPARE_LIMITS.maximumCellsPerSide)
    throw Object.assign(new Error("Mapping comparison exceeds its source cell budget"), { code: "compare.mapping-budget" });
  const cells = new Map(), nodeIds = new Map();
  let identityCharacters = 0;
  for (const cell of module.cells) {
    if (typeof cell.instance !== "string" || !cell.instance ||
        (identityCharacters += cell.instance.length) > MAPPING_COMPARE_LIMITS.maximumIdentityCharacters)
      throw Object.assign(new Error("Mapping comparison exceeds its canonical identity budget"), { code: "compare.mapping-budget" });
    cells.set(cell.instance, cells.has(cell.instance) ? null : cell);
  }
  for (const node of graph.nodes) {
    if (node.kind !== "cell") continue;
    const source = node.providerObjectRef || node.ref?.providerObjectRef;
    if (source && (source.moduleName !== scope.moduleName || !samePath(source.occurrencePath || [], scope.occurrencePath))) continue;
    const name = source?.canonicalId || node.ref?.instance;
    if (!name) continue;
    if (!nodeIds.has(name)) nodeIds.set(name, []);
    nodeIds.get(name).push(node.id);
  }
  const records = new Map();
  for (const [name, cell] of cells) if (cell) records.set(name, { cell, signature: signature(cell, module),
    ref: Object.freeze({ kind: "cell", canonicalId: name, displayName: cell.instanceDisplayName || name,
      escaped: cell.escaped === true, moduleName: scope.moduleName, occurrencePath: scope.occurrencePath, signalSpan: null }),
    nodeIds: (nodeIds.get(name) || []).sort(compareText) });
  return records;
}

function compatibleScope(module, scope, side) {
  if (module.name !== scope.moduleName || module.providerBinding && (module.providerBinding.designId !== scope.designId ||
      module.providerBinding.sourceRevision !== scope.sourceRevision))
    throw new ProviderSnapshotError(`$.${side}`, "snapshot scope does not match the source module");
}
function resolve(ref, records, scope) {
  const row = records.get(ref.canonicalId);
  return row && ref.moduleName === scope.moduleName && samePath(ref.occurrencePath, scope.occurrencePath) &&
    ref.escaped === row.ref.escaped ? row : null;
}
function classify(left, right) {
  if (!left.length) return right.length ? "added" : undefined;
  if (!right.length) return "removed";
  if (left.length !== 1 || right.length !== 1) return "restructured";
  if (left[0].signature.type !== right[0].signature.type) return "replaced";
  return left[0].signature.connection === right[0].signature.connection ? null : "rewired";
}
function acceptsChange(declared, computed, left, right) {
  if (computed === undefined) return false;
  if (declared === undefined || declared === computed) return true;
  return declared === "restructured" && left.length === 1 && right.length === 1 && computed !== null && !["added", "removed"].includes(computed);
}
function groupResult(id, left, right, change, source, providerGroupId) {
  const order = records => [...records].sort((a, b) => compareText(refKey(a.ref), refKey(b.ref)));
  const from = order(left), to = order(right);
  return Object.freeze({ id, source, change, ...(providerGroupId !== undefined && { providerGroupId }),
    from: Object.freeze(from.map(row => row.ref)), to: Object.freeze(to.map(row => row.ref)),
    leftNodeIds: Object.freeze([...new Set(from.flatMap(row => row.nodeIds))].sort(compareText)),
    rightNodeIds: Object.freeze([...new Set(to.flatMap(row => row.nodeIds))].sort(compareText)),
    fromCount: from.length, toCount: to.length });
}
function partial(reason, invalidGroups = [], error) {
  return Object.freeze({ severity: "warning", code: "compare.mapping-partial", operation: "compare.mapping",
    message: "Some mapping information is unavailable; unmatched cells use structural heuristics", reason,
    invalidGroupIds: Object.freeze([...new Set(invalidGroups)].sort(compareText).slice(0, MAPPING_COMPARE_LIMITS.maximumReportedInvalidGroups)),
    invalidGroupCount: new Set(invalidGroups).size,
    ...(error && { error }) });
}

// Optional composition over the original analysis. No mapping leaves that
// result untouched. Every new correspondence is structural, never equivalence.
export function compareMappedModules({ leftModule, rightModule, leftGraph, rightGraph, from, to, cellMapping } = {}) {
  const base = compareModules(leftModule, rightModule, leftGraph, rightGraph);
  if (cellMapping === null || cellMapping === undefined) return base;
  const leftScope = normalizeSnapshotScope(from), rightScope = normalizeSnapshotScope(to);
  compatibleScope(leftModule, leftScope, "from"); compatibleScope(rightModule, rightScope, "to");
  const signature = signatures([leftModule, rightModule]), left = cellIndex(leftModule, leftGraph, leftScope, signature),
    right = cellIndex(rightModule, rightGraph, rightScope, signature);
  const diagnostics = [], results = [], claimedLeft = new Set(), claimedRight = new Set();
  let mapping;
  try { mapping = normalizeCellMapping(cellMapping); }
  catch (error) {
    if (!(error instanceof ProviderSnapshotError)) throw error;
    diagnostics.push(partial("invalid-contract", [], error));
  }
  if (mapping && (JSON.stringify(mapping.from) !== JSON.stringify(leftScope) || JSON.stringify(mapping.to) !== JSON.stringify(rightScope))) {
    diagnostics.push(partial("snapshot-scope-mismatch")); mapping = null;
  }
  if (mapping) {
    const ids = new Map(), claims = new Map(), invalid = new Set(), candidates = [];
    for (const group of mapping.groups) ids.set(group.id, (ids.get(group.id) || 0) + 1);
    for (const group of mapping.groups) {
      const before = group.from.map(ref => resolve(ref, left, leftScope)), after = group.to.map(ref => resolve(ref, right, rightScope));
      const change = before.every(Boolean) && after.every(Boolean) ? classify(before, after) : undefined;
      if (ids.get(group.id) !== 1 || !before.every(Boolean) || !after.every(Boolean) || !acceptsChange(group.change, change, before, after)) {
        invalid.add(group.id); continue;
      }
      const keys = [...group.from.map(ref => "A:" + refKey(ref)), ...group.to.map(ref => "B:" + refKey(ref))];
      if (new Set(keys).size !== keys.length) { invalid.add(group.id); continue; }
      for (const key of keys) {
        if (claims.has(key)) { invalid.add(claims.get(key)); invalid.add(group.id); }
        else claims.set(key, group.id);
      }
      candidates.push({ group, before, after, change: group.change ?? change });
    }
    for (const { group, before, after, change } of candidates) if (!invalid.has(group.id)) {
      before.forEach(row => claimedLeft.add(row.ref.canonicalId)); after.forEach(row => claimedRight.add(row.ref.canonicalId));
      results.push(groupResult("provider:" + group.id, before, after, change, "provider", group.id));
    }
    if (invalid.size) diagnostics.push(partial("invalid-or-overlapping-groups", [...invalid]));
  }
  const heuristic = (before, after) => {
    const change = classify(before, after);
    const identity = JSON.stringify([before.map(row => refKey(row.ref)), after.map(row => refKey(row.ref))]);
    results.push(groupResult("heuristic:" + identity, before, after, change, "heuristic"));
    before.forEach(row => claimedLeft.add(row.ref.canonicalId)); after.forEach(row => claimedRight.add(row.ref.canonicalId));
  };
  for (const name of [...left.keys()].sort(compareText)) if (!claimedLeft.has(name) && !claimedRight.has(name) && right.has(name)) heuristic([left.get(name)], [right.get(name)]);
  function uniqueSignatures(records, claimed) {
    const index = new Map();
    for (const [name, row] of records) if (!claimed.has(name)) {
      const key = row.signature.full; index.set(key, index.has(key) ? null : row);
    }
    return index;
  }
  const leftUnique = uniqueSignatures(left, claimedLeft), rightUnique = uniqueSignatures(right, claimedRight);
  for (const [key, row] of leftUnique) if (row && rightUnique.get(key)) heuristic([row], [rightUnique.get(key)]);
  for (const [name, row] of left) if (!claimedLeft.has(name)) heuristic([row], []);
  for (const [name, row] of right) if (!claimedRight.has(name)) heuristic([], [row]);
  results.sort((a, b) => compareText(a.id, b.id));
  const changes = Object.fromEntries(CELL_MAPPING_CHANGES.map(change => [change, Object.freeze(results.filter(group => group.change === change))]));
  const providerCount = results.filter(group => group.source === "provider").length;
  const source = providerCount ? providerCount === results.length ? "provider" : "mixed" : "heuristic";
  return { ...base, mapping: Object.freeze({ source,
    label: source === "provider" ? "Provider Mapping (structural mapping; not formal equivalence)" :
      source === "mixed" ? "Provider Mapping + structural heuristics (not formal equivalence)" : "Structural heuristics (not formal equivalence)",
    from: leftScope, to: rightScope, groups: Object.freeze(results), changes: Object.freeze(changes),
    matchedPairs: Object.freeze(results.filter(group => group.fromCount === 1 && group.toCount === 1).map(group => Object.freeze({
      from: group.from[0], to: group.to[0], source: group.source, change: group.change }))),
    diagnostics: Object.freeze(diagnostics) }) };
}
