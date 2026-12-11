import test from "node:test";
import assert from "node:assert/strict";
import { createMockMappingModule, createMockCellMapping } from "../../tools/mock_provider_mapping_fixture.mjs";
import { normalizeProviderResult } from "../../src/contracts/data_provider.js";
import { normalizeCellMapping, CELL_MAPPING_CHANGES } from "../../src/contracts/provider_snapshot.js";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { traceMockSubgraph } from "../../tools/mock_eda_provider.mjs";

const scope = revision => ({ designId: "mock-chip", sourceRevision: revision, moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [] });
function compare(left, right, cellMapping) {
  const leftModule = providerModuleToIr(left), rightModule = providerModuleToIr(right);
  return compareMappedModules({ leftModule, rightModule, leftGraph: buildWorkspaceGraph(leftModule), rightGraph: buildWorkspaceGraph(rightModule),
    from: scope(left.sourceRevision), to: scope(right.sourceRevision), cellMapping }).mapping;
}

test("optional mapping modules are valid immutable DTOs with a real stable critical branch", () => {
  for (const revision of [1, 2]) {
    const dto = createMockMappingModule(revision); assert.deepEqual(normalizeProviderResult("design.getModuleGraph", dto), dto);
    assert.equal(dto.cells[0].canonicalId, "keep"); assert.equal(dto.cells[0].type, "BUF"); assert.equal(dto.rootModuleName, "mapping_top");
    assert.deepEqual(dto.occurrencePath, []); assert.ok(Object.isFrozen(dto.cells[0].pins));
    const endpoint = name => ({ kind: "port", canonicalId: name, displayName: name, escaped: false, moduleName: "mapping_top", occurrencePath: [], signalSpan: null });
    const path = traceMockSubgraph(dto, { designId: "mock-chip", revision, moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [],
      queryKind: "path", starts: [endpoint("a")], ends: [endpoint("y")], maxNodes: 10, crossHierarchy: false, requestId: "critical" });
    assert.deepEqual(path.module.cells.map(cell => cell.canonicalId), ["keep"]); assert.equal(path.truncated, false);
  }
  assert.equal(createMockMappingModule(1, "another-fictional-chip").designId, "another-fictional-chip");
});

test("forward mapping states all five actual changes and preserves the 2:3 group without Cartesian pairs", () => {
  const left = createMockMappingModule(1), right = createMockMappingModule(2), cellMapping = createMockCellMapping(scope(1), scope(2));
  const before = JSON.stringify([left, right, cellMapping]), result = compare(left, right, cellMapping);
  assert.deepEqual(normalizeCellMapping(cellMapping), cellMapping); assert.equal(result.source, "provider");
  for (const kind of CELL_MAPPING_CHANGES) assert.equal(result.changes[kind].length, 1, kind);
  assert.equal(result.changes.restructured[0].fromCount, 2); assert.equal(result.changes.restructured[0].toCount, 3);
  assert.ok(result.matchedPairs.every(pair => !pair.from.canonicalId.startsWith("split") && !pair.to.canonicalId.startsWith("merge")));
  assert.ok(result.matchedPairs.some(pair => pair.from.canonicalId === "keep" && pair.change === null));
  assert.deepEqual(result.diagnostics, []); assert.equal(JSON.stringify([left, right, cellMapping]), before);
});

test("reverse mapping inverts additions/removals, keeps real type/wire changes and reports a 3:2 group", () => {
  const result = compare(createMockMappingModule(2), createMockMappingModule(1), createMockCellMapping(scope(2), scope(1)));
  for (const kind of CELL_MAPPING_CHANGES) assert.equal(result.changes[kind].length, 1);
  assert.equal(result.changes.added[0].to[0].canonicalId, "gone"); assert.equal(result.changes.removed[0].from[0].canonicalId, "fresh");
  assert.equal(result.changes.restructured[0].fromCount, 3); assert.equal(result.changes.restructured[0].toCount, 2); assert.deepEqual(result.diagnostics, []);
});

test("same-revision mappings are complete identities and source permutations cannot alter classified groups", () => {
  for (const revision of [1, 2]) {
    const dto = createMockMappingModule(revision), result = compare(dto, dto, createMockCellMapping(scope(revision), scope(revision)));
    for (const kind of CELL_MAPPING_CHANGES) assert.equal(result.changes[kind].length, 0);
    assert.equal(result.matchedPairs.length, dto.cells.length); assert.deepEqual(result.diagnostics, []);
  }
  const left = createMockMappingModule(1), right = createMockMappingModule(2), mapping = createMockCellMapping(scope(1), scope(2));
  const permute = dto => ({ ...dto, ports: [...dto.ports].reverse(), nets: [...dto.nets].reverse(),
    cells: [...dto.cells].reverse().map(cell => ({ ...cell, pins: [...cell.pins].reverse() })), connections: [...dto.connections].reverse() });
  const reordered = { ...mapping, groups: [...mapping.groups].reverse().map(group => ({ ...group, from: [...group.from].reverse(), to: [...group.to].reverse() })) };
  assert.deepEqual(compare(permute(left), permute(right), reordered), compare(left, right, mapping));
});

test("mapping fixtures reject unavailable revision/root/path and keep detached canonical scopes", () => {
  const from = scope(1), to = scope(2), mapping = createMockCellMapping(from, to); from.sourceRevision = 99; to.occurrencePath.push("not-a-root");
  assert.equal(mapping.from.sourceRevision, 1); assert.deepEqual(mapping.to.occurrencePath, []);
  assert.ok(Object.isFrozen(mapping.groups[0].from[0])); assert.equal(mapping.groups[0].from[0].moduleName, "mapping_top");
  assert.equal(mapping.groups[0].from[0].signalSpan, null);
  assert.throws(() => createMockMappingModule(3), { code: "STALE_REVISION" });
  assert.throws(() => createMockCellMapping(scope(1), scope(3)), { code: "STALE_REVISION" });
  assert.throws(() => createMockCellMapping({ ...scope(1), rootModuleName: "other" }, scope(2)), { code: "OBJECT_NOT_FOUND" });
  assert.throws(() => createMockCellMapping(scope(1), { ...scope(2), occurrencePath: ["u"] }), { code: "OBJECT_NOT_FOUND" });
});
