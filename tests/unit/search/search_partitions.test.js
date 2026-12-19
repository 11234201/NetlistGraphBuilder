import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchSearchScope } from "../../../src/app/workbench_search_scope.js";
import { buildDesignSearchIndex, designSearchWindow, searchDesignIndex } from "../../../src/search/designSearch.js";
import { parseVerilog } from "../../../src/parser/verilogParser.js";
import { createSearchControls } from "../../../src/ui/searchControls.js";
import { createNavigationCommands } from "../../../src/app/remote_navigation_commands.js";
import { buildSchematicGraph } from "../../../src/netlist/graph.js";

function makeContext() {
  const document = { documentId: "design", sourceRevision: 1 };
  return { active: true, document, documents: { left: document, right: document },
    modules: { left: "alpha", right: "beta" },
    occurrences: { left: { rootModuleName: "root", occurrencePath: ["u1"] },
      right: { rootModuleName: "root", occurrencePath: ["u2"] } }, graphs: { left: {}, right: {} } };
}

const source = name => `module ${name}(input [7:0] bus, output y);
  wire n; BUF shared(.A(bus[2]),.Y(n)); BUF shared_next(.A(n),.Y(y)); endmodule`;
const rows = Object.freeze(buildDesignSearchIndex(parseVerilog(source("alpha") + "\n" + source("beta"))));
const all = window => Array.from({ length: window.length }, (_, i) => window.at(i));

test("bounded command search defers identity to the returned hits and preserves ranking", () => {
  const context = makeContext();
  const scope = createWorkbenchSearchScope({ readContext: () => context });
  const projected = new Set();
  const index = Object.freeze(Array.from({ length: 60 }, (_, i) => ({
    ...rows.find(row => row.kind === "instance"), moduleName: i % 2 ? "beta" : "alpha", id: String(i),
    get objectRef() { projected.add(i); }
  })));
  for (const query of ["absent", "shared"]) {
    const expected = searchDesignIndex(scope.scopeSearchIndex(index), query);
    projected.clear();
    const matches = searchDesignIndex(scope.scopeSearchIndex(index, { bounded: true }), query);
    assert.deepEqual(matches, expected);
    assert.equal(matches.length, query === "absent" ? 0 : 24);
    assert.deepEqual([...projected], matches.map(hit => Number(hit.id)));
  }
});

test("Compare search open validates an ID or result against its applied root, occurrence, side and pair before navigation", async () => {
  const context = makeContext();
  const scope = createWorkbenchSearchScope({ readContext: () => context });
  const full = buildSchematicGraph(parseVerilog(source("alpha")).modules[0]);
  const actions = [];
  const execute = createNavigationCommands({
    read: side => ({ ...context.document, compare: true, side, moduleName: context.modules[side], full, graph: full,
      occurrence: context.occurrences[side] }),
    domainWorkbench: { navigation: { read: () => null } },
    search: query => searchDesignIndex(scope.scopeSearchIndex(rows, { bounded: true }), query),
    actions: { acceptsCompareSearch: scope.accepts,
      selectCompareObject: (kind, name, _, side) => actions.push([kind, name, side]),
      focusSelectedCell: () => actions.push("zoom") },
    renderCompletion: { run: fn => fn() }
  });
  const find = async () => (await execute({ name: "search find", args: ["shared"], opts: {} }))[0];
  const open = (hit, side = "A") => execute({ name: "search open", args: [hit], opts: { side } });
  const stale = hit => assert.rejects(open(hit), { code: "STALE_REFERENCE" });
  for (const change of [
    () => { context.occurrences.left.occurrencePath = ["u3"]; },
    () => { context.occurrences.left.rootModuleName = "another"; },
    () => { context.modules.right = "alpha"; },
    () => { context.documents.right = { ...context.document }; }
  ]) {
    const hit = await find();
    await assert.rejects(open(hit, "B"), { code: "STALE_REFERENCE" });
    change();
    await stale(hit.id);
    await stale(hit);
    assert.deepEqual(actions, []);
  }
  const fresh = await find();
  // Both sides are now on alpha. A shared ID alone cannot choose an instance.
  await assert.rejects(execute({ name: "search open", args: [fresh.id], opts: {} }), { code: "SIDE_REQUIRED" });
  await stale({ ...fresh, searchScope: undefined });
  await stale({ ...fresh, searchScope: fresh.searchScope - 1 });
  await stale({ ...fresh, objectRef: { ...fresh.objectRef, occurrencePath: ["other"] } });
  context.pickerDraft = { left: "beta", right: "beta" };
  await open(fresh.id);
  await execute({ name: "search open", args: [fresh], opts: {} });
  assert.deepEqual(actions, [["cell", "shared", "left"], "zoom", ["cell", "shared", "left"], "zoom"]);
});

test("a lazy Compare window preserves every ranked row, side and selected signal identity", () => {
  const context = makeContext();
  const scope = createWorkbenchSearchScope({ readContext: () => context });
  const eager = scope.scopeSearchIndex(rows);
  const partitioned = scope.scopeSearchIndex(rows, { window: true }).readIndex();
  for (const query of ["a", "buf", "module", "shared", "n", "bus", "bus[2]", "bus[3:1]", "alpha", "missing"]) {
    const actual = all(designSearchWindow(partitioned, query, scope.readSearchGraph));
    assert.deepEqual(actual, searchDesignIndex(eager, query, 1000, scope.readSearchGraph), query);
    for (const hit of actual) assert.ok(scope.accepts(hit));
  }
  const slices = all(designSearchWindow(partitioned, "bus[3:1]", scope.readSearchGraph));
  assert.deepEqual(slices.map(hit => [hit.side, hit.objectRef.localId]), [["left", "bus[3:1]"], ["right", "bus[3:1]"]]);
});

test("applied Compare scopes reuse membership, defer references, and retire old rows on a document or occurrence change", () => {
  const context = makeContext();
  let modules = 0;
  const references = new Set();
  const index = Object.freeze(rows.map(entry => Object.freeze({ ...entry,
    get moduleName() { modules++; return entry.moduleName; },
    get objectRef() { references.add(entry.id); return entry.objectRef; }
  })));
  const scope = createWorkbenchSearchScope({ readContext: () => context });
  const reader = () => scope.scopeSearchIndex(index, { window: true });
  const first = reader();
  const window = designSearchWindow(first.readIndex(), "shared");
  assert.equal(window.length, 4);
  const reads = modules;
  assert.ok(reads > 0);
  assert.equal(designSearchWindow(reader().readIndex(), "absent").length, 0);
  assert.equal(modules, reads);
  assert.equal(references.size, 0);
  const item = window.at(1);
  assert.deepEqual([...references], [item.id]);
  assert.equal(item.side, "right");
  assert.deepEqual(item.objectRef.occurrencePath, ["u2"]);
  context.occurrences.right = { rootModuleName: "root", occurrencePath: ["u3"] };
  assert.equal(first.current(), false);
  assert.equal(scope.accepts(item), false);
  const next = reader();
  assert.deepEqual(designSearchWindow(next.readIndex(), "shared").at(1).objectRef.occurrencePath, ["u3"]);
  context.documents.right = { ...context.documents.right };
  assert.equal(next.current(), false);
  context.modules.right = "alpha";
  assert.equal(designSearchWindow(reader().readIndex(), "beta").length, 0);
});

test("Compare expression windows keep structural identities and the applied occurrence path", () => {
  const context = makeContext();
  for (const side of ["left", "right"]) {
    const moduleName = context.modules[side];
    context.graphs[side] = { moduleName, nodes: [{ kind: "cell", ref: { instance: "operator" },
      operatorInfo: { origin: "expression", symbol: "+", source: { target: "sum", text: "a + b" } } }] };
  }
  const scope = createWorkbenchSearchScope({ readContext: () => context });
  const reader = scope.scopeSearchIndex(rows, { window: true });
  const hits = all(designSearchWindow(reader.readIndex(), "a+b"));
  assert.deepEqual(hits.map(hit => [hit.side, hit.objectRef.kind, ...hit.objectRef.occurrencePath]),
    [["left", "expression", "u1"], ["right", "expression", "u2"]]);
  assert.ok(hits.every(hit => scope.accepts(hit)));
  const node = context.graphs.left.nodes[0];
  context.graphs.left = { moduleName: "alpha", nodes: [{ ...node, ref: { ...node.ref, occurrencePath: ["u2"] } }] };
  assert.equal(scope.accepts(hits[0]), false);
  assert.deepEqual(all(designSearchWindow(scope.scopeSearchIndex(rows, { window: true }).readIndex(), "a+b"))
    .map(hit => hit.side), ["right"]);
});

test("a broken lazy result preserves the original failure once per scope and retry", () => {
  const context = makeContext(), failure = new Error("unavailable", { cause: new Error("lookup") });
  const events = [];
  const scope = createWorkbenchSearchScope({ readContext: () => context, logProcess: (...args) => events.push(args.at(-1)) });
  const index = [{ ...rows.find(row => row.label === "shared"), get objectRef() { throw failure; } }];
  const elements = { searchInput: { value: "shared" }, searchResults: {}, searchClearButton: {} };
  const controls = createSearchControls({ elements, getIndex: () => scope.scopeSearchIndex(index, { window: true }),
    onChange() {}, onActivate: assert.fail });
  controls.handleSearchInput();
  controls.handleSearchInput();
  assert.match(elements.searchResults.innerHTML, /Retry/);
  assert.equal(events.length, 1);
  assert.equal(events[0].error, failure);
  assert.equal(events[0].code, "search.results-unavailable");
  assert.equal(events[0].view, "compare");
  assert.equal(events[0].leftModule, "alpha");
  assert.equal(events[0].documentId, "design");
});

test("collation ties keep source order across canonical Unicode forms", () => {
  const labels = ["wire_9", "wire_11", "wire_é", "wire_e\u0301", "wire_2", "wire_2"];
  const indexed = labels.map((label, id) => ({ id, label, kind: "net", normalizedLabel: label, normalizedDetail: "", normalizedModule: "" }));
  const expected = indexed.toSorted((a, b) => a.label.localeCompare(b.label));
  assert.deepEqual(all(designSearchWindow(indexed, "wire_")), expected);
  assert.deepEqual(indexed.map(item => item.label), labels);
});
