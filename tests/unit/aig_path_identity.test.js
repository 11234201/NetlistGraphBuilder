import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { aigEmptyView } from "../../src/domains/aig/empty_view.js";
import { createAigPathLookup } from "../../src/app/aig_path_lookup.js";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";
import { projectPathReport, copyPathReport } from "../../src/ui/show_path_report_model.js";
import { pathDisplayExplanation, pathReferenceSummary } from "../../src/contracts/show_path.js";
import { findPathEndpoints, resolvePathEndpoint } from "../../src/search/path_endpoint_search.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";

const demo = readFileSync(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
const source = text => aigFeature.importSource({ text, name: "case.blif" }).model.model;
const owner = model => ({ index: () => aigFeature.pathIndex(model) });
const find = (model, term) => findPathEndpoints(owner(model), { term, page: 0 });

test("AIG endpoints separate exact source, mapping and canonical matches without indexing serialized keys", () => {
  const model = source(demo);
  for (const term of ["true", "false", '","']) assert.deepEqual(find(model, term), []);
  const matches = find(model, "N1");
  assert.equal(matches[0].displayId, "n2");
  assert.match(matches[0].kind, /Source ID/);
  assert.equal(matches.find(row => row.kind.includes("Internal ID")).displayId, "n1");
  assert.equal(resolvePathEndpoint(owner(model), "n1"), "n1");
  assert.match(find(model, "demo/input_a")[0].kind, /Mapped name/);
  assert.ok(find(model, "inverted").length);
  const real = source(".model m\n.inputs true b\n.outputs out\n.names true b out\n11 1\n.end");
  assert.equal(find(real, "true")[0].label, "true");
  const aliases = source(".model m\n.inputs a\n.outputs z\n.names a z\n1 1\n.end");
  assert.match(find(aliases, "z")[0].kind, /^po/);
});

test("same-tail path rows preserve full signals, role, distinct IDs, aliases and AND levels through TSV and SVG", () => {
  const model = source(".model m\n.inputs data42 ctrl42\n.outputs out42\n.names data42 ctrl42 out42\n11 1\n.end");
  const index = owner(model).index();
  const path = index.query({ enabled: true, ends: ["po0"] });
  const entries = [...path.levels.values()];
  assert.deepEqual(entries.map(row => row.min).sort(), [0, 0, 1, 1]);
  const projected = filter => projectPathReport({ entries, section: "levels", filter }).rows;
  assert.equal(projected("ctrl42").length, 1);
  assert.equal(projected("out42").length, 2);
  const tsv = copyPathReport({ rows: entries, section: "levels" });
  assert.match(tsv, /out42 · and · n\d+/);
  assert.match(tsv, /out42 · po · po0/);
  const svg = createStandaloneSvg('<svg viewBox="0 0 300 300"></svg>', path, "AIG");
  assert.match(svg, /data42 · pi · n\d+/);
  const starts = find(model, "ctrl42").map(row => row.key);
  const explicit = index.query({ enabled: true, starts, ends: ["po0"] });
  assert.equal(pathReferenceSummary(explicit.starts.map(row => row.id)), "2 endpoint references · 1 canonical node");
  assert.equal(pathReferenceSummary(path.starts.map(row => row.id)), "");
});

test("cut reasons distinguish path inputs, depth and budget, independently of logical stops", () => {
  const path = [{ cutReason: "path", description: "Outside input", label: "b" }];
  assert.doesNotMatch(pathDisplayExplanation(path), /Focused/);
  const mixed = [...path, { cutReason: "depth" }, { cutReason: "budget" }];
  assert.match(pathDisplayExplanation(mixed), /Show Path.*depth.*budget/);
  assert.match(copyPathReport({ section: "boundaries", rows: path }), /Show Path input boundaries/);
});

test("empty AIG projections reject capture before building SVG and retain the UI error once", () => {
  const ws = { document: { source: { name: "input.blif" } }, geometry: { nodes: [] } };
  const failures = [], commands = createDomainViewCommands({ readWorkspace: () => ws,
    canvas: {}, focused: {}, diagnostics: { context: () => ({ documentId: "A" }), failure: (...args) => failures.push(args) } });
  for (const [reason, fields] of [["indexed", { searchFirst: true }], ["disconnected", { path: { nodeIds: new Set() } }],
    ["outside", { path: { nodeIds: new Set(["n1"]) } }], ["budget", { truncated: true }]]) {
    Object.assign(ws, { path: null, truncated: false, searchFirst: false }, fields);
    assert.equal(aigEmptyView(ws).reason, reason);
    assert.throws(() => commands.routeCommand("exportCurrentSvg", null, [null, true]), { code: "AIG_EMPTY_VIEW" });
  }
  commands.routeCommand("exportCurrentSvg", null, []);
  assert.equal(failures.length, 1);
  assert.equal(failures[0][0].code, "AIG_EMPTY_VIEW");
  assert.equal(failures[0][2], "aig.svg.export");
  assert.equal(failures[0][5].documentId, "A");
  ws.geometry.nodes.push({ id: "isolated" });
  assert.equal(aigEmptyView(ws), null);
});

test("sliced AIG endpoint catalog cancels stale reads and reuses ranked rows across continuation and independent seeks", async () => {
  const model = { nodes: Array.from({ length: 900 }, (_, i) => ({ id: "n" + i, label: "data_" + i, kind: "pi" })), edges: [] };
  let resume;
  const lookup = createAigPathLookup(model, null, () => new Promise(resolve => { resume = resolve; }));
  const request = { kind: "find", stream: 3, term: "data", page: 0 };
  const controller = new AbortController();
  const cancelled = lookup(request, { signal: controller.signal });
  controller.abort(); resume();
  await assert.rejects(cancelled, { name: "AbortError" });
  const stale = lookup(request, { isCurrent: () => false });
  resume(); await assert.rejects(stale, { name: "AbortError" });
  const read = createAigPathLookup(model, null, async () => {});
  const first = await read(request);
  assert.equal(first.length, 21);
  assert.deepEqual(await read({ ...request, stream: undefined, term: "none" }), []);
  assert.deepEqual((await read({ ...request, page: 1 }))[0], first.at(-1));
  assert.deepEqual(await read({ kind: "resolve", names: ["n1"] }), ["n1"]);
  assert.deepEqual(await read({ kind: "labels", keys: ["n1"] }), ["data_1"]);
  await assert.rejects(read({ kind: "resolve", names: ["unknown"] }), { code: "ENDPOINT_NOT_FOUND" });
  await read.releaseScan(3);
});
