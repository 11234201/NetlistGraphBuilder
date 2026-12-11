import assert from "node:assert/strict";
import test from "node:test";
import { compareModules } from "../../src/analysis/moduleCompare.js";
import { normalizeCellMapping, normalizeSnapshotScope, ProviderSnapshotError } from "../../src/contracts/provider_snapshot.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";

const scope = revision => ({ designId: "chip", sourceRevision: revision, moduleName: "top", rootModuleName: "chip_top", occurrencePath: ["u_left"] });
const ref = name => ({ kind: "cell", canonicalId: name, displayName: "display " + name, escaped: false,
  moduleName: "top", occurrencePath: ["u_left"], signalSpan: null });
const cell = (instance, type = "BUF", input = "a", output = instance + "_net") => ({ instance, type, pins: [
  { pin: "A", direction: "input", net: input }, { pin: "Y", direction: "output", net: output } ] });
const module = cells => ({ name: "top", ports: [], portOrder: [], nets: [], cells, assigns: [] });
const graph = module => ({ moduleName: module.name, nodes: module.cells.map(cell => ({ id: "cell:" + encodeURIComponent(cell.instance),
  kind: "cell", gateKind: cell.type, ref: cell })), edges: [] });
const group = (id, from, to, change) => ({ id, from: from.map(ref), to: to.map(ref), ...(change && { change }) });
function fixture() {
  const leftModule = module([cell("keep"), cell("gone"), cell("swap"), cell("wire"), cell("split0"), cell("split1"), cell("old_name", "BUF", "p", "q")]);
  const rightModule = module([cell("keep"), cell("fresh"), cell("swap", "INV"), cell("wire", "BUF", "b"),
    cell("merge0", "AND"), cell("merge1", "OR"), cell("merge2", "INV"), cell("new_name", "BUF", "p", "q")]);
  const cellMapping = { version: 1, from: scope(1), to: scope(2), groups: [
    group("add", [], ["fresh"], "added"), group("remove", ["gone"], [], "removed"),
    group("replace", ["swap"], ["swap"], "replaced"), group("rewire", ["wire"], ["wire"], "rewired"),
    group("restructure", ["split0", "split1"], ["merge0", "merge1", "merge2"], "restructured") ] };
  return { leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule), from: scope(1), to: scope(2), cellMapping };
}

test("mapping contract copies, freezes and preserves canonical source scopes and N:M groups", () => {
  const f = fixture(), dto = normalizeCellMapping(f.cellMapping);
  assert.notEqual(dto, f.cellMapping); assert.ok(Object.isFrozen(dto.groups[0].to));
  assert.deepEqual(normalizeSnapshotScope(scope(1)), scope(1));
  assert.equal(dto.groups.at(-1).from.length, 2); assert.equal(dto.groups.at(-1).to.length, 3);
  f.cellMapping.groups[0].to[0].displayName = "changed";
  assert.equal(dto.groups[0].to[0].displayName, "display fresh");
});

test("explicit mapping classifies all five changes and keeps many-to-many groups without Cartesian pairs", () => {
  const f = fixture(), before = JSON.stringify(f), result = compareMappedModules(f);
  for (const type of ["added", "removed", "replaced", "rewired", "restructured"]) assert.equal(result.mapping.changes[type].length, 1);
  const restructure = result.mapping.changes.restructured[0];
  assert.deepEqual(restructure.leftNodeIds, ["cell:split0", "cell:split1"]);
  assert.equal(restructure.toCount, 3); assert.equal(result.mapping.matchedPairs.some(pair => pair.from.canonicalId === "split0"), false);
  assert.equal(result.mapping.source, "mixed"); assert.match(result.mapping.label, /not formal equivalence/);
  assert.ok(result.mapping.matchedPairs.some(pair => pair.from.canonicalId === "old_name" && pair.to.canonicalId === "new_name"));
  assert.deepEqual(result.mapping.diagnostics, []); assert.equal(JSON.stringify(f), before);
});

test("without a mapping the original Compare result is unchanged", () => {
  const f = fixture(), result = compareMappedModules({ ...f, cellMapping: undefined, from: undefined, to: undefined });
  assert.deepEqual(result, compareModules(f.leftModule, f.rightModule, f.leftGraph, f.rightGraph));
  assert.equal(Object.hasOwn(result, "mapping"), false);
});

test("an explicit rename wins over the heuristic canonical-name match", () => {
  const f = fixture(); f.cellMapping.groups = [group("rename-keep", ["keep"], ["fresh"])];
  const result = compareMappedModules(f).mapping;
  const explicit = result.groups.find(row => row.source === "provider");
  assert.equal(explicit.from[0].canonicalId, "keep"); assert.equal(explicit.to[0].canonicalId, "fresh");
  assert.equal(result.matchedPairs.some(pair => pair.from.canonicalId === "keep" && pair.to.canonicalId === "keep"), false);
});

test("invalid references or asserted classes fall back per-group while good mapping remains active", () => {
  const f = fixture();
  f.cellMapping.groups.push(group("missing", ["not-in-source"], ["keep"], "rewired"));
  f.cellMapping.groups.push(group("fake-change", ["keep"], ["keep"], "replaced"));
  const result = compareMappedModules(f).mapping;
  assert.equal(result.changes.restructured.length, 1); assert.equal(result.changes.restructured[0].source, "provider");
  assert.deepEqual(result.diagnostics[0].invalidGroupIds, ["fake-change", "missing"]);
  assert.equal(result.diagnostics[0].severity, "warning"); assert.equal(result.diagnostics[0].code, "compare.mapping-partial");
  assert.ok(result.matchedPairs.some(pair => pair.from.canonicalId === "keep" && pair.to.canonicalId === "keep" && pair.source === "heuristic"));
});

test("stale snapshot scopes and unsupported mapping versions produce warning data and heuristic fallback", () => {
  for (const damage of [f => { f.cellMapping.to.sourceRevision = 3; }, f => { f.cellMapping.version = 2; },
    f => { f.cellMapping.from.rootModuleName = "different_root"; }]) {
    const f = fixture(); damage(f); const result = compareMappedModules(f);
    assert.equal(result.mapping.source, "heuristic"); assert.equal(result.mapping.diagnostics[0].code, "compare.mapping-partial");
    assert.equal(result.mapping.groups.some(group => group.source === "provider"), false);
  }
});

test("overlapping explicit groups are all quarantined instead of picking the first record", () => {
  const f = fixture(); f.cellMapping.groups = [group("first", ["swap"], ["swap"]), group("second", ["swap"], ["fresh"])];
  const a = compareMappedModules(f).mapping;
  const b = compareMappedModules({ ...f, cellMapping: { ...f.cellMapping, groups: [...f.cellMapping.groups].reverse() } }).mapping;
  assert.deepEqual(a, b); assert.deepEqual(a.diagnostics[0].invalidGroupIds, ["first", "second"]);
  assert.equal(a.source, "heuristic");
});

test("duplicate signatures never choose a renamed peer by input order", () => {
  const leftModule = module([cell("a0", "BUF", "a", "y"), cell("a1", "BUF", "a", "y")]);
  const rightModule = module([cell("b0", "BUF", "a", "y"), cell("b1", "BUF", "a", "y")]);
  const result = compareMappedModules({ leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule),
    from: scope(1), to: scope(2), cellMapping: { version: 1, from: scope(1), to: scope(2), groups: [] } }).mapping;
  assert.equal(result.matchedPairs.length, 0); assert.equal(result.changes.added.length, 2); assert.equal(result.changes.removed.length, 2);
});

test("source, pin, graph, group and many-to-many member permutations keep the mapping result identical", () => {
  const f = fixture(), expected = compareMappedModules(f).mapping;
  const reverse = module => ({ ...module, cells: [...module.cells].reverse().map(cell => ({ ...cell, pins: [...cell.pins].reverse() })) });
  const leftModule = reverse(f.leftModule), rightModule = reverse(f.rightModule);
  const actual = compareMappedModules({ ...f, leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule),
    cellMapping: { ...f.cellMapping, groups: [...f.cellMapping.groups].reverse().map(group => ({ ...group, from: [...group.from].reverse(), to: [...group.to].reverse() })) } }).mapping;
  assert.deepEqual(actual, expected);
});

test("display labels cannot establish an identity and escaped source facts must match", () => {
  const f = fixture(); f.cellMapping.groups = [group("wrong-canonical", ["fake"], ["fresh"])];
  f.cellMapping.groups[0].from[0].displayName = "keep";
  const result = compareMappedModules(f).mapping;
  assert.equal(result.source, "heuristic"); assert.deepEqual(result.diagnostics[0].invalidGroupIds, ["wrong-canonical"]);
  f.cellMapping.groups = [group("wrong-escape", ["swap"], ["swap"])]; f.cellMapping.groups[0].from[0].escaped = true;
  assert.equal(compareMappedModules(f).mapping.source, "heuristic");
});

test("mapping JSON failures retain SyntaxError cause and safe frames without leaking input in JSONL", () => {
  const f = fixture(); f.cellMapping = '{"PRIVATE_MAPPING_SENTINEL": invalid';
  const result = compareMappedModules(f).mapping, error = result.diagnostics[0].error;
  assert.ok(error instanceof ProviderSnapshotError); assert.ok(error.cause instanceof SyntaxError);
  const text = JSON.stringify(sanitizeLogDetails({ operation: "compare.mapping", error }));
  assert.equal(text.includes("PRIVATE_MAPPING_SENTINEL"), false); assert.match(text, /SyntaxError/); assert.match(text, /mapping_compare/);
});

test("closed mapping DTO rejects accessors, sparse arrays, unknown keys and shared reference overbudget", () => {
  const f = fixture(); let reads = 0;
  const accessor = { ...f.cellMapping }; Object.defineProperty(accessor, "groups", { enumerable: true, get() { reads++; return []; } });
  assert.throws(() => normalizeCellMapping(accessor), ProviderSnapshotError); assert.equal(reads, 0);
  const sparse = { ...f.cellMapping, groups: new Array(1) }; assert.throws(() => normalizeCellMapping(sparse), ProviderSnapshotError);
  assert.throws(() => normalizeCellMapping(JSON.parse('{"version":1,"__proto__":{}}')), ProviderSnapshotError);
  assert.throws(() => normalizeCellMapping(f.cellMapping, { limits: { maxReferences: 2 } }), /reference budget/);
  assert.throws(() => normalizeSnapshotScope({ ...scope(1), sourceRevision: 0 }), ProviderSnapshotError);
});

test("mapping budgets reject array length before enumeration and preserve revoked proxy failures", () => {
  const f = fixture(); let enumerated = 0;
  const groups = new Proxy(f.cellMapping.groups, { ownKeys() { enumerated++; throw new Error("must not enumerate overbudget array"); } });
  assert.throws(() => normalizeCellMapping({ ...f.cellMapping, groups }, { limits: { maxGroups: 1 } }), ProviderSnapshotError);
  assert.equal(enumerated, 0);
  const { proxy, revoke } = Proxy.revocable([], {}); revoke();
  assert.throws(() => normalizeCellMapping({ ...f.cellMapping, groups: proxy }), error => error instanceof ProviderSnapshotError && error.cause instanceof TypeError);
});

test("forged newline frames and token excerpts cannot enter the safe mapping JSON exception snapshot", () => {
  const parse = JSON.parse, original = new SyntaxError("PRIVATE_MAPPING_BODY\n    at PRIVATE_TOKEN_SENTINEL");
  original.stack = "SyntaxError: PRIVATE_MAPPING_BODY\n    at PRIVATE_TOKEN_SENTINEL\n    at forged (private:1:1)";
  let failure;
  try { JSON.parse = () => { throw original; }; normalizeCellMapping("bad JSON"); }
  catch (error) { failure = error; }
  finally { JSON.parse = parse; }
  assert.equal(failure.cause, original);
  const text = JSON.stringify(sanitizeLogDetails({ operation: "compare.mapping", error: failure }));
  assert.equal(text.includes("PRIVATE_MAPPING_BODY"), false); assert.equal(text.includes("PRIVATE_TOKEN_SENTINEL"), false);
  assert.equal(text.includes("private:1:1"), false); assert.match(text, /normalizeCellMapping/);
});

test("whole references include declared width, signedness and scalar versus packed-one-bit identity", () => {
  for (const [before, after] of [
    [{ range: { msb: 3, lsb: 0 } }, { range: { msb: 7, lsb: 0 } }],
    [{}, { range: { msb: 0, lsb: 0 } }],
    [{ range: { msb: 3, lsb: 0 } }, { range: { msb: 3, lsb: 0 }, signed: true }]
  ]) {
    const leftModule = module([cell("u", "BUF", "a", "y")]), rightModule = structuredClone(leftModule);
    leftModule.nets = [{ name: "a", ...before }]; rightModule.nets = [{ name: "a", ...after }];
    const result = compareMappedModules({ leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule), from: scope(1), to: scope(2),
      cellMapping: { version: 1, from: scope(1), to: scope(2), groups: [group("width", ["u"], ["u"], "rewired")] } }).mapping;
    assert.equal(result.changes.rewired.length, 1); assert.equal(result.changes.rewired[0].source, "provider");
    assert.deepEqual(result.diagnostics, []);
  }
});

test("selected spans remain different from whole references and an unrelated declaration cannot change a pair", () => {
  const leftModule = module([cell("u", "BUF", "a", "y")]), rightModule = structuredClone(leftModule);
  leftModule.nets = [{ name: "a", range: { msb: 3, lsb: 0 } }]; rightModule.nets = structuredClone(leftModule.nets);
  const run = () => compareMappedModules({ leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule), from: scope(1), to: scope(2),
    cellMapping: { version: 1, from: scope(1), to: scope(2), groups: [] } }).mapping;
  rightModule.nets.push({ name: "unrelated", range: { msb: -5, lsb: 12 }, signed: true });
  assert.equal(run().matchedPairs[0].change, null);
  leftModule.cells[0].pins[0].connection = { kind: "reference", name: "a[3:0]", rootName: "a", selector: { kind: "range", left: 3, right: 0 } };
  assert.equal(run().matchedPairs[0].change, "rewired");
  rightModule.cells[0].pins[0].connection = structuredClone(leftModule.cells[0].pins[0].connection);
  rightModule.nets[0].range.msb = 7;
  assert.equal(run().matchedPairs[0].change, null, "the same selected bits do not become the full expanded bus");
});

test("concat and repeat order remains semantic instead of sorting connection operands", () => {
  const reference = name => ({ kind: "reference", name, rootName: name });
  const leftModule = module([cell("u")]), rightModule = structuredClone(leftModule);
  const run = () => compareMappedModules({ leftModule, rightModule, leftGraph: graph(leftModule), rightGraph: graph(rightModule), from: scope(1), to: scope(2),
    cellMapping: { version: 1, from: scope(1), to: scope(2), groups: [] } }).mapping;
  leftModule.cells[0].pins[0].connection = { kind: "concat", items: [reference("a"), reference("b")] };
  rightModule.cells[0].pins[0].connection = { kind: "concat", items: [reference("b"), reference("a")] };
  assert.equal(run().matchedPairs[0].change, "rewired");
  leftModule.cells[0].pins[0].connection = { kind: "repeat", count: 2, item: reference("a") };
  rightModule.cells[0].pins[0].connection = { kind: "repeat", count: 3, item: reference("a") };
  assert.equal(run().matchedPairs[0].change, "rewired");
});
