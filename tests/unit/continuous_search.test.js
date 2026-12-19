import assert from "node:assert/strict";
import test from "node:test";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";
import { createProviderSearch } from "../../src/application/provider_search.js";
import { createWorkbenchSearchScope } from "../../src/app/workbench_search_scope.js";
import { buildAigSearchIndex, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { buildDesignSearchIndex, searchDesignIndex } from "../../src/search/designSearch.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createEndpointScan, findPathEndpoints } from "../../src/search/path_endpoint_search.js";
import { createPathSearch } from "../../src/ui/show_path_search.js";
import { createQueryStream } from "../../src/ui/query_stream.js";
import { createSearchControls } from "../../src/ui/searchControls.js";

const tick = () => new Promise(setImmediate);
const items = (n, prefix = "hit") => Array.from({ length: n }, (_, i) => ({ id: prefix + i, label: prefix + i }));

test("Netlist popup spans the ranked index while commands and typed Compare scopes stay isolated", () => {
  const cells = items(68).map(row => "BUF " + row.id + "(.A(a),.Y(y));").join(" ");
  const index = buildDesignSearchIndex(parseVerilog("module top(input a,output y); " + cells + " endmodule"));
  const doc = { documentId: "rev", sourceRevision: 4 };
  const ctx = { active: true, document: doc, modules: { left: "top", right: "top" }, graphs: { left: {}, right: {} } };
  const scope = createWorkbenchSearchScope({ readContext: () => ctx });
  const reader = scope.scopeSearchIndex(index, { window: true });
  const entries = reader.readIndex();
  const view = createDomainViewCommands({ readWorkspace: () => null });
  const command = view.search(entries, "hit");
  const rows = view.search(entries, "hit", { window: true });
  assert.equal(command.length, 24);
  assert.equal(rows.length, 136);
  assert.deepEqual(Array.from({ length: 24 }, (_, i) => rows.at(i)), command);
  assert.deepEqual(rows.at(24), searchDesignIndex(entries, "hit", 25)[24]);
  assert.equal(rows.at(25).side, "right");
  assert.equal(rows.at(25).label, rows.at(24).label);
  assert.ok(reader.current());
  ctx.graphs.right = {};
  assert.equal(reader.current(), false);
});

test("AIG window preserves named port priority, alias evidence, visibility, and command limit", () => {
  const nodes = items(132).map(row => ({ ...row, kind: "and", sourceRefs: [{ id: row.id }] }));
  nodes[100].nameMappings = [{ name: "mapped", signalId: "hit100", inverted: true }];
  nodes.push({ id: "final", label: "hit", kind: "po", sourceRefs: [] });
  const searchIndex = buildAigSearchIndex({ nodes });
  let ws = { searchIndex, visibleNodeIds: new Set(["final"]), search: (term, limit) => searchAigIndex(searchIndex, term, limit) };
  const view = createDomainViewCommands({ readWorkspace: () => ws });
  const rows = view.search([], "hit", { window: true });
  assert.equal(rows.length, nodes.length);
  assert.equal(rows.at(0).id, "final");
  assert.equal(rows.at(100).id, "hit99");
  assert.match(rows.at(101).detail, /Outside Focused/);
  assert.equal(view.search([], "hit").length, 100);
  assert.equal(view.search([], "mapped", { window: true }).at(0).bindings[0].inverted, true);
  ws = null;
  assert.equal(rows.current(), false);
});

test("Provider continuation preserves previous actions, serialises reads, supports retry and stops on cursor cycles", async () => {
  const pending = [], errors = [];
  const stream = createQueryStream({ current: () => true, onChange() {}, onFailure(error) { errors.push(error); throw new Error("sink"); },
    read(cursor, signal) { return new Promise((resolve, reject) => pending.push({ resolve, reject, cursor, signal })); } });
  stream.resume();
  pending[0].resolve({ items: items(30), nextCursor: "a" });
  await tick();
  const first = stream.at(0);
  for (let i = 0; i < 10; i++) stream.show(15, 29);
  assert.equal(pending.length, 2);
  assert.equal(stream.at(0), first);
  const failure = new Error("failed");
  for (const i of [1, 2]) {
    assert.equal(pending[i].cursor, "a");
    pending[i].reject(failure);
    await tick();
    assert.equal(stream.retryable, true);
    assert.equal(stream.at(0), first);
    stream.resume();
  }
  assert.deepEqual(errors, [failure]);
  pending[3].resolve({ items: items(30, "second"), nextCursor: "b" });
  await tick();
  assert.equal(stream.at(30).label, "second0");
  stream.show(50, 59);
  pending[4].resolve({ items: items(4, "tail"), nextCursor: "a" });
  await tick();
  assert.equal(stream.length, 64);
  assert.match(stream.status, /Partial/);
  stream.show(55, 64);
  assert.equal(pending.length, 5);
});

test("a non-advancing Provider rejects the invalid page once and retains the original actions", async () => {
  const logs = [];
  let requests = 0;
  const source = { info: { designId: "bank", sourceRevision: 1 }, documentId: "d", signal: new AbortController().signal,
    client: { async request() {
      return { designId: "bank", sourceRevision: 1, items: [{ canonicalId: "x" + ++requests, displayName: "label",
        escaped: false, kind: "cell", signalSpan: null, moduleName: "top", occurrencePath: [] }],
        truncated: true, nextCursor: "private-token" };
    } } };
  const search = createProviderSearch({ source, rootModuleName: "top", isCurrent: () => true,
    logProcess: (...args) => logs.push(args) });
  const rows = createQueryStream({ current: () => true, onChange() {},
    read: (cursor, signal) => search("private-word", { cursor, signal }) });
  rows.resume();
  await tick();
  const first = rows.at(0);
  assert.equal(first.target.name, "x1");
  rows.show(0, 1);
  await tick();
  rows.resume();
  assert.equal(rows.at(0), first);
  assert.equal(rows.length, 1);
  assert.equal(rows.retryable, false);
  assert.equal(rows.partial, true);
  assert.equal(requests, 2);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][3].error.path, "$.result.nextCursor");
  assert.doesNotMatch(JSON.stringify(logs), /private-word|private-token/);
});

test("truncated results, empty continuations and cancellation are distinct", async () => {
  for (const page of [{ items: [], nextCursor: "a" }, { items: [], nextCursor: null, truncated: true }]) {
    const rows = createQueryStream({ current: () => true, onChange() {}, read: () => page });
    rows.resume();
    assert.match(rows.status, /Partial/);
    assert.equal(rows.more, false);
  }
  let signal, finish, changes = 0;
  const stream = createQueryStream({ current: () => true, onChange: () => changes++,
    read(_, token) { signal = token; return new Promise(resolve => { finish = resolve; }); } });
  stream.resume();
  stream.destroy();
  assert.ok(signal.aborted);
  finish({ items: items(30) });
  await tick();
  assert.equal(changes, 1, "only loading was published");
});

test("tiny Live pages require a new scroll and reaching the forward-only budget retains every action", () => {
  const warnings = [];
  let calls = 0;
  const rows = createQueryStream({ current: () => true, onChange() {},
    onPartial(error, loaded) { warnings.push([error.message, loaded]); },
    read: () => ({ items: [{ id: "x" + ++calls }], nextCursor: "c" + calls }) });
  rows.resume();
  for (let i = 0; i < 10; i++) rows.show(0, 1, false);
  assert.equal(calls, 1);
  for (let i = 0; i < 20; i++) rows.show(0, rows.length);
  assert.equal(calls, 12);
  assert.equal(rows.at(0).id, "x1");
  assert.equal(rows.at(11).id, "x12");
  assert.deepEqual(warnings, [["Search limit reached · refine search", 12]]);
  assert.equal(rows.more, false);
});

test("a replacement query or graph aborts pending results and retires keyboard targets", async () => {
  let notify;
  const context = { active: false, document: { documentId: "doc", sourceRevision: 7 }, singleGraph: {} };
  const scope = createWorkbenchSearchScope({ readContext: () => context, subscribe: fn => { notify = fn; } });
  const elements = { searchInput: { value: "first" }, searchResults: {}, searchClearButton: {} };
  const calls = [];
  const controls = createSearchControls({ elements, onChange() {}, onActivate: assert.fail,
    getIndex: () => scope.scopeSearchIndex([], { window: true }),
    search: (_index, _term, { signal }) => new Promise(resolve => calls.push({ signal, resolve })) });
  controls.handleSearchInput();
  elements.searchInput.value = "second";
  controls.handleSearchInput();
  assert.equal(calls[0].signal.aborted, true);
  context.singleGraph = {};
  notify();
  await tick();
  assert.equal(calls[1].signal.aborted, true);
  for (const call of calls) call.resolve({ items: items(1) });
  await tick();
  assert.equal(elements.searchResults.hidden, true);
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
});

function endpointSource(n) {
  let visits = 0;
  function *entries() {
    for (let i = 0; i < n; i++) {
      visits++;
      yield { key: "port:" + i, label: "p" + i, kind: "port" };
    }
  }
  return { scope: "doc:A", graph: {}, index: () => ({ endpoints: { values: entries } }), visits: () => visits };
}

test("sequential endpoint scan carries lookahead and is independent of random reads and late releases", () => {
  const owner = endpointSource(61), scan = createEndpointScan();
  const query = { term: "port", page: 0, stream: 7 };
  assert.equal(scan.read(owner, query).length, 21);
  assert.equal(owner.visits(), 21);
  assert.equal(findPathEndpoints(owner, { ...query, page: 3 })[0].key, "port:60");
  const before = owner.visits();
  scan.release(6);
  assert.equal(scan.read(owner, { ...query, page: 1 })[0].key, "port:20");
  assert.equal(owner.visits() - before, 20);
  assert.equal(scan.read(owner, { ...query, page: 2 }).length, 21);
  assert.equal(scan.read(owner, { ...query, page: 3 }).length, 1);
  assert.equal(owner.visits() - before, 40);
});

test("a sequential replay after Home visits the prefix only once", () => {
  const owner = endpointSource(5000), scan = createEndpointScan();
  for (const n of [100, 88]) {
    const before = owner.visits();
    for (let page = 0; page < n; page++) {
      const batch = scan.read(owner, { term: "port", page, stream: 7 });
      assert.equal(batch[0].key, "port:" + page * 20);
    }
    assert.equal(owner.visits() - before, n * 20 + 1);
  }
});

test("Path ignores candidates and command completions for an obsolete draft root or mode", async () => {
  const owner = endpointSource(41);
  const draft = { acrossHierarchy: true, rootModuleName: "top" };
  const picker = createPathSearch({ context: () => owner, getDraft: () => draft, fail: assert.fail, display() {} });
  picker.refresh("port");
  assert.equal(picker.at(0).key, "port:0");
  delete draft.acrossHierarchy;
  assert.equal(picker.at(0), null);
  let resolve;
  owner.lookup = () => new Promise(done => { resolve = done; });
  const pending = picker.searchAt("port", 1);
  draft.rootModuleName = "other";
  resolve(items(3));
  await assert.rejects(pending, { name: "AbortError" });
  picker.clear();
});

test("Path retries only missing local labels after switching sides, cancellation or lookup failure", async () => {
  const key = '["pin","cell:U","Z"]', draft = { starts: [key], ends: ["hierarchy"] };
  for (const outcome of ["switch", "cancel", "failure"]) {
    const calls = [], errors = [];
    const left = { scope: "left", graph: {}, hierarchy: { label: id => id === "hierarchy" ? "top/leaf/y" : null },
      lookup: request => new Promise((resolve, reject) => calls.push({ request, resolve, reject })) };
    let owner = left, paints = 0;
    const search = createPathSearch({ context: () => owner, getDraft: () => draft, redraw: () => paints++,
      fail: (...args) => errors.push(args) });
    search.prepareLabels(owner, draft);
    search.prepareLabels(owner, draft);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].request, { kind: "labels", keys: [key] });
    assert.equal(search.label("hierarchy"), "top/leaf/y");
    const error = new Error("Lookup failed", { cause: new Error("Missing pin") });
    if (outcome === "switch") {
      owner = { scope: "right", graph: {} };
      calls[0].resolve(["inactive"]);
    } else calls[0].reject(outcome === "cancel" ? new DOMException("Cancelled", "AbortError") : error);
    await tick();
    assert.deepEqual(errors, outcome === "failure" ? [[error, "show-path.inspect", left]] : []);
    assert.equal(paints, 0);
    owner = left;
    search.prepareLabels(owner, draft);
    assert.equal(calls.length, 2);
    calls[1].resolve(["U.Z"]);
    await tick();
    assert.equal(search.label(key), "U.Z");
    assert.equal(paints, 1);
  }
});

test("removed draft endpoints cannot overwrite a newer label or surface stale failures", async () => {
  const pending = [], draft = { starts: ["pin"] };
  const owner = { scope: "left", graph: {}, lookup: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
  let redraws = 0;
  const search = createPathSearch({ context: () => owner, getDraft: () => draft, fail: assert.fail, redraw: () => redraws++ });
  for (let i = 0; i < 3; i++) {
    search.prepareLabels(owner, { starts: [] });
    search.prepareLabels(owner, draft);
  }
  pending[2].resolve(["new"]);
  await tick();
  pending[0].resolve(["old"]);
  pending[1].reject(new Error("obsolete"));
  await tick();
  assert.equal(redraws, 1);
  assert.equal(search.label("pin"), "new");
});

test("Path replays evicted batches, preserves command page semantics and rejects stale scopes", async () => {
  const owner = endpointSource(441);
  let rows;
  const picker = createPathSearch({ context: () => ({ ...owner }), getDraft: () => ({}), fail: assert.fail, display: value => { rows = value; } });
  picker.refresh("port");
  for (let i = 0; i < 20; i++) rows.show(rows.length - 5, rows.length);
  assert.equal(owner.visits(), 421);
  assert.equal(rows.at(0), undefined);
  rows.show(0, 5);
  assert.equal(rows.at(0).key, "port:0");
  rows.show(416, 420);
  assert.equal(picker.at(419).key, "port:419");
  const page = await picker.searchAt("port", 22, false);
  assert.equal(page.entries.length, 20);
  assert.equal(page.more, true);
  picker.refresh("port");
  assert.equal(picker.currentMode(), false, "panel refresh preserves explicit command mode");
  assert.equal(picker.at(420).key, "port:420");
  await assert.rejects(picker.searchAt("port", 24), { code: "PAGE_OUT_OF_RANGE" });
  assert.equal(picker.at(420).key, "port:420");
  owner.graph = {};
  assert.equal(picker.at(420), null);
  picker.clear();
});

test("the initial Path panel sync preserves an explicit command but typing or closing cancels it", async () => {
  const pending = [];
  const owner = { scope: "doc:A", graph: {}, lookup: (_, { signal }) => new Promise(resolve => pending.push({ resolve, signal })) };
  const picker = createPathSearch({ context: () => owner, getDraft: () => ({}), fail: assert.fail, display() {} });
  const command = picker.searchAt("port", 2);
  picker.refresh("");
  assert.equal(pending[0].signal.aborted, false);
  pending[0].resolve(items(21));
  assert.deepEqual(await command, { page: 2, entries: items(20), more: true });
  for (const index of [1, 2]) {
    const obsolete = picker.searchAt("port", 1);
    if (index === 1) picker.refresh("", true);
    else picker.clear();
    assert.ok(pending[index].signal.aborted);
    pending[index].resolve(items(1));
    await assert.rejects(obsolete, { name: "AbortError" });
    assert.equal(picker.at(0), null);
  }
});
