import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { aigPathContext } from "../../src/app/show_path_context.js";
import { copyPathReport } from "../../src/ui/show_path_report_model.js";
import { resolveLocalEndpoint, resolvePathEndpoint, resolveReportRow } from "../../src/search/path_endpoint_search.js";
import { parseNavigationList } from "../../src/contracts/remote_navigation.js";
import { matchesAigRoot } from "../../src/contracts/aig_identity.js";
import { aigPathLookupFor, createAigPathLookup } from "../../src/app/aig_path_lookup.js";
import { buildAigEndpoints, completeEndpointRead, needsSlicedAigEndpoints } from "../../src/domains/aig/path_endpoints.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";

const demo = readFileSync(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
const load = text => aigFeature.importSource({ text, name: "path.blif" });

function fixture(text) {
  const document = load(text);
  const { model, analysis } = document.model;
  const ws = { feature: aigFeature, document, query: createAigQuery(model, analysis), outsideRoots: [],
    displayModel: model, positionedNodes: new Map(model.nodes.map(n => [n.id, n])) };
  const context = (selected, mapping) => aigPathContext(ws, { selectedObjectRef: { localId: selected } },
    (id, focus, options) => ({ id, focus, ...options }), null, mapping);
  return { model, context, index: aigFeature.pathIndex(model) };
}

test("AIG Path round-trips mapped positive and inverted drivers, PI and output references", () => {
  const { model, context, index } = fixture(demo);
  for (const mapping of model.nameMappings) {
    const id = mapping.nodeId;
    const owner = context(id, structuredClone(mapping));
    const key = owner.resolveSelectedKey();
    assert.deepEqual(JSON.parse(key), [id, mapping.signalId, mapping.name, mapping.inverted, mapping.usage]);
    const path = index.query({ enabled: true, ends: [key] });
    const row = path.ends[0];
    assert.equal(row.copyName, mapping.name);
    assert.match(row.identity, new RegExp(mapping.usage + " · " + (mapping.inverted ? "inverted" : "positive")));
    const text = copyPathReport({ section: "ends", rows: [row] });
    assert.ok(text.includes(mapping.name));
    if (id === "n5" && !mapping.inverted) {
      assert.doesNotMatch(text, /demo\/either|inverted/);
      assert.equal(row.max, 1);
    }
    assert.deepEqual(owner.locate(id, row), { id, focus: true, mapping });
    assert.equal(context(id, { ...mapping, line: -1 }).resolveSelectedKey(), id);
    assert.equal(context(id).resolveSelectedKey(), id);
    assert.equal(owner.locate("stale", row).mapping, undefined);
  }
});

test("an unmapped AIG source keeps its phase and cannot claim the opposite reference", () => {
  const { model, context, index } = fixture(".model m\n.inputs b\n.outputs y\n.names b a\n0 1\n.names a y\n1 1\n.end");
  const pi = model.nodes.find(node => node.kind === "pi");
  const mapping = { ...pi.sourceRefs.find(ref => ref.id === "a"), nodeId: pi.id };
  const owner = context(pi.id, mapping);
  const key = owner.resolveSelectedKey();
  assert.equal(JSON.parse(key)[3], true);
  const row = index.query({ enabled: true, starts: [key] }).starts[0];
  assert.deepEqual(owner.locate(pi.id, row).mapping, mapping);
  assert.equal(context(pi.id, { ...mapping, inverted: false }).resolveSelectedKey(), pi.id);
});

test("read report items by key, then by ID, then by unambiguous name regardless of order and page", () => {
  const { index } = fixture(".model m\n.inputs n2 n3\n.outputs y\n.names n2 n3 y\n11 1\n.end");
  const report = index.query({ enabled: true, ends: ["po0"] });
  for (const rows of [report.starts, report.starts.toReversed()]) {
    assert.equal(resolveReportRow(rows, "n2").label, "n3");
  }
  const levels = [...report.levels.values()];
  assert.throws(() => resolveReportRow(levels, "y"), error => {
    assert.equal(error.code, "AMBIGUOUS_ENDPOINT");
    assert.deepEqual(error.candidates.map(row => row.kind), ["and · n3", "po · po0"]);
    return true;
  });
  const otherPage = [...Array(20).fill(report.starts[0]), report.starts[1]];
  assert.equal(resolveReportRow(otherPage, "n2", 0), null);
  assert.equal(resolveReportRow(otherPage, "n2", 1).id, "n2");
  const refs = [{ key: "explicit", id: "x" }, { key: "x", id: "x" }];
  assert.equal(resolveReportRow(refs, "x").key, "x");
  assert.equal(resolveReportRow(refs, "explicit").key, "explicit");
});

test("equivalent PI references have a unique default and still accept every explicit key", async () => {
  const { model, index } = fixture(".model m\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end");
  const resolve = name => resolvePathEndpoint({ index: () => index }, name);
  const rows = [...index.matches("a")].filter(row => row.label === "a");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].kind, rows[1].kind);
  assert.equal(resolve("a"), "n1");
  for (const { key } of rows) assert.equal(resolve(key), key);
  assert.throws(() => resolve("y"), { code: "AMBIGUOUS_ENDPOINT" });
  const lookup = createAigPathLookup(model, null, async () => {});
  assert.deepEqual(await lookup({ kind: "resolve", names: ["a", "b"] }), ["n1", "n2"]);
  await assert.rejects(lookup({ kind: "resolve", names: ["y"] }), { code: "AMBIGUOUS_ENDPOINT" });
});

test("path arguments accept explicit composite keys, lists of keys and embedded commas", () => {
  const key = JSON.stringify(["n5", "n3", "demo/neither,alias", false, "driver"]);
  assert.deepEqual(parseNavigationList(key), [key]);
  assert.deepEqual(parseNavigationList(JSON.stringify([key, "po0"])), [key, "po0"]);
  assert.deepEqual(parseNavigationList("n5"), ["n5"]);
  assert.throws(() => parseNavigationList('[["n1"]]'), /JSON.stringify/);
});

test("mapped PI short source and mapped name resolve to the same canonical endpoint", async () => {
  const { model, index } = fixture(demo);
  const key = JSON.stringify(["n1", "n0", "n0", false, "pi"]);
  const resolve = name => resolvePathEndpoint({ index: () => index }, name);
  assert.equal(resolve("n0"), "n1");
  assert.equal(resolve("demo/input_a"), "n1");
  assert.equal(resolve(key), key);
  const lookup = createAigPathLookup(model, null, async () => {});
  assert.deepEqual(await lookup({ kind: "resolve", names: ["n0", "demo/input_a", key] }), ["n1", "n1", key]);
});

test("AIG Focused matches by canonical ID, source, mapped names and kind", () => {
  const { model } = fixture(demo);
  const roots = model.nodes.filter(node => node.kind === "pi");
  for (const [term, n] of [[" n0 ", 1], ["demo/INPUT_b", 1], ["pi", 2], ["n1", 2], ["missing", 0]]) {
    assert.equal(roots.filter(node => matchesAigRoot(node, term)).length, n);
  }
});

test("a folded two-node AIG uses cooperative lookup for aliases and exact names", async () => {
  const chain = [".model aliases", ".inputs a", ".outputs x1200"];
  for (let i = 1; i <= 1200; i++) chain.push(`.names ${i === 1 ? "a" : "x" + (i - 1)} x${i}`, "1 1");
  const document = load([...chain, ".end"].join("\n"));
  const { model } = document.model;
  assert.equal(model.nodes.length, 2);
  const reader = aigPathLookupFor({ document });
  assert.ok(reader);
  const abort = new AbortController();
  const pending = reader({ kind: "find", term: "x1", page: 0 }, { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const first = await reader({ kind: "find", stream: 5, term: "x", page: 0 });
  const second = await reader({ kind: "find", stream: 5, term: "x", page: 1 });
  assert.deepEqual(first[20], second[0]);
  const endpoints = completeEndpointRead(buildAigEndpoints(model));
  const resolving = resolveLocalEndpoint(endpoints, "x1199");
  assert.equal(resolving.next().done, false);
  resolving.return();
  const [id] = await reader({ kind: "resolve", names: ["x1199"] });
  assert.equal(endpoints.get(id).label, "x1199");
  await assert.rejects(reader({ kind: "resolve", names: ["x1199"] }, { isCurrent: () => false }), { name: "AbortError" });

  let reads = 0;
  const manyMappings = { nodes: [{ get nameMappings() { reads++; return { length: 50000 }; } }], edges: [] };
  assert.equal(needsSlicedAigEndpoints(manyMappings), true);
  assert.equal(needsSlicedAigEndpoints(manyMappings), true);
  assert.equal(reads, 1);
  assert.equal(needsSlicedAigEndpoints({ nodes: { length: 30000 }, edges: [] }), true);
  assert.equal(needsSlicedAigEndpoints(load(demo).model.model), false);
});

test("Search-first cancels an unfinished distance index, then reuses only the completed document index", async () => {
  const names = Array.from({ length: 1200 }, (_, i) => "in" + i);
  const document = load(".model big\n.inputs " + names.join(" ") + "\n.outputs y\n.names in0 in1 y\n11 1\n.end");
  const session = { viewMode: "search-first", showPath: { enabled: true, ends: ["po0"] } };
  const lookup = aigPathLookupFor({ document });
  assert.equal((await lookup({ kind: "find", term: "po0", page: 0 }))[0].key, "po0");
  let runs = 0, scopes = [];
  const controller = new AbortController();
  const stages = aigFeature.createWorkspaceStages({
    reportScope: scope => scopes.push(scope),
    execute(iterator, { signal }) {
      if (++runs === 1) {
        assert.equal(iterator.next().done, false, "building vertices yields even after a warm endpoint lookup");
        controller.abort();
      }
      return runCooperativeTask(iterator, { signal });
    }
  });
  await assert.rejects(stages.query({ document, session, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(scopes, []);
  const first = await stages.query({ document, session });
  assert.equal(first.path.startCount, 2);
  assert.equal(first.path.nodeIds.size, 4);
  assert.deepEqual(first.path.starts.map(row => row.toTarget), [{ min: 1, max: 1 }, { min: 1, max: 1 }]);
  const oldPath = first.path;
  assert.throws(() => stages.query({ document, session: { showPath: { enabled: true, ends: ["missing"] } } }),
    { code: "show-path.stale-endpoint" });
  const repeat = stages.query({ document, session });
  assert.equal(repeat.path, oldPath);
  assert.equal(runs, 2);
  assert.equal(scopes.length, 2);
});
