import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLargeCorpusProvider } from "../../tools/large_corpus_provider.mjs";

const token = "offline-gate-index-test";
const scope = { designId: "bp_quad", rootModuleName: "top", revision: 1 };

async function fixture(t, { large = false, siblings = 0, fanout = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ngb-gates-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const netlist = [
    "module top();",
    "  lane \\u[1]/part  (.in(link), .out(q));",
    "  lane u2 (.in(d), .out(link));",
    ...Array.from({ length: siblings }, (_, i) => "  lane sibling" + i + " ();"),
    ...(large ? Array.from({ length: 2050 }, (_, i) => "  BUF x" + i + " ();") : []),
    "endmodule",
    "module lane(in, out);",
    "  input wire signed [0:0] in; // declared after both parent instances",
    "  output out;",
    "  BUF first (.A(in), .Z(a));",
    "  BUF \\x[2]/g  (.A(a), .Z(b));",
    ...Array.from({ length: fanout }, (_, i) => "  BUF branch" + i + " (.A(b), .Z(side" + i + "));"),
    ...(fanout ? ["  BLACKBOX mystery (.B(b));"] : []),
    "  BUF last (.A(b), .Z(out));",
    "  BUF unused (.A(1'b1), .Z(tie));",
    "endmodule"
  ].join("\n");
  const entry = { name: scope.designId, path: "input.v", topModule: "top", expectedMinCells: 8, hierarchical: true,
    sha256: createHash("sha256").update(netlist).digest("hex") };
  const manifest = join(dir, "manifest.json"), lib = join(dir, "pins.lib"), indexPath = join(dir, "gates.sqlite");
  await writeFile(join(dir, entry.path), netlist);
  await writeFile(manifest, JSON.stringify({ version: 1, cases: [entry] }));
  await writeFile(lib, "cell(BUF) { pin(A) { direction : input; } pin(Z) { direction : output; } }\n");
  const indexArgs = ["tools/index_large_corpus.py", manifest, entry.name, indexPath, "--lib", lib];
  const index = JSON.parse(execFileSync("python3", indexArgs));
  assert.equal(index.expandedCells, (large ? 2050 : 0) + (2 + siblings) * (4 + fanout + Number(Boolean(fanout))));
  assert.equal(index.boundaries.nonScalarOrConstant, 1);
  return { token, entry, indexPath, dir, indexArgs };
}

test("indexed gates preserve escaped hierarchy, repeated definitions, real fanin and fanout, and partial boundaries", async t => {
  const setup = await fixture(t);
  const provider = await createLargeCorpusProvider(setup);
  try {
    assert.equal(provider.expandedCells, 8);
    assert.equal((await provider.dispatch("design.getInfo", {})).moduleCount, 2);
    const caps = await provider.dispatch("provider.getCapabilities", {});
    assert.ok(caps.capabilities.includes("lazyModuleGraph"));
    assert.ok(caps.capabilities.includes("tracePath"));
    assert.ok(!caps.capabilities.includes("traceOrderedPath"));
    const directory = { ...scope, parentOccurrencePath: [], depth: 1, limit: 1, cursor: null };
    const first = await provider.dispatch("design.getHierarchy", directory);
    const second = await provider.dispatch("design.getHierarchy", { ...directory, cursor: first.nextCursor });
    assert.equal(first.truncated, true);
    assert.equal(second.nextCursor, null);
    assert.deepEqual([first, second].map(page => page.nodes[0].leafCount), [4, 4]);
    const query = { ...scope, query: "X[2]/G", limit: 1, cursor: null, requestId: "search" };
    const hits = await provider.dispatch("design.searchObjects", query);
    const next = await provider.dispatch("design.searchObjects", { ...query, cursor: hits.nextCursor });
    assert.equal(next.truncated, false);
    assert.deepEqual([hits, next].map(page => page.items[0].occurrencePath), [["u2"], ["u[1]/part"]]);
    assert.deepEqual(hits.items[0], provider.sampleTarget());
    const ref = next.items[0];
    assert.equal(ref.displayName, "\\x[2]/g ");
    const local = { ...scope, moduleName: "lane", occurrencePath: ref.occurrencePath };
    const graph = await provider.dispatch("design.getModuleGraph", { ...local, includeLeafCells: true });
    assert.equal(graph.diagnostics[0].code, "corpus.scalar-boundary");
    assert.equal(graph.connections.find(pin => pin.cellId === "unused" && pin.pinId === "A").signal, null);
    const overview = await provider.dispatch("design.getModuleGraph",
      { ...scope, moduleName: "top", occurrencePath: [], includeLeafCells: false });
    assert.ok(overview.cells.every(c => c.isHinst && c.moduleName === "lane"));
    assert.deepEqual(overview.cells.map(cell => cell.pins.map(pin => pin.direction)),
      [["input", "output"], ["input", "output"]]);
    const params = { ...local, roots: [ref], queryKind: "cone", maxNodes: 3, requestId: "focus",
      faninDepth: 1, fanoutDepth: 1, crossHierarchy: false };
    const trace = extra => provider.dispatch("design.traceSubgraph", { ...params, ...extra });
    const full = await trace();
    assert.deepEqual(full.module.cells.map(cell => cell.canonicalId).sort(), ["first", "last", ref.canonicalId]);
    assert.equal(full.truncated, false);
    assert.deepEqual((await trace({ fanoutDepth: 0 })).module.cells.map(cell => cell.canonicalId), [ref.canonicalId, "first"]);
    assert.deepEqual((await trace({ maxNodes: 1 })).boundaries, [{ objectRef: ref, reason: "budget" }]);
    const pair = provider.samplePath(ref);
    assert.equal(pair.ends[0].canonicalId, "last");
    const path = extra => provider.dispatch("design.traceSubgraph", { ...local, ...pair, queryKind: "path",
      maxNodes: 4, requestId: "path", crossHierarchy: false, ...extra });
    const linked = await path();
    assert.deepEqual(linked.module.cells.map(cell => cell.canonicalId), [ref.canonicalId, "last"]);
    assert.equal(linked.truncated, false);
    const from = { ...ref, canonicalId: "first", escaped: false, displayName: "first" };
    assert.deepEqual((await path({ starts: [from] })).module.cells.map(cell => cell.canonicalId), ["first", ref.canonicalId, "last"]);
    assert.equal((await path({ starts: pair.ends, ends: pair.starts })).module.cells.length, 0);
    assert.equal((await path({ starts: [from], maxNodes: 2 })).truncated, true);
    await assert.rejects(path({ through: [ref] }), { code: "OBJECT_NOT_FOUND" });
    for (const extra of [{ moduleName: "top" }, { occurrencePath: ["u2"] }, { crossHierarchy: true }])
      await assert.rejects(trace(extra), { code: "OBJECT_NOT_FOUND" });
    await assert.rejects(trace({ revision: 2 }), { code: "STALE_REVISION" });
  } finally { await provider.close(); }
});

test("the indexed directory excludes leaves and an over-budget Whole never replaces a queryable ROI", async t => {
  const provider = await createLargeCorpusProvider(await fixture(t, { large: true }));
  try {
    const root = { ...scope, moduleName: "top", occurrencePath: [] };
    await assert.rejects(provider.dispatch("design.getModuleGraph", { ...root, includeLeafCells: true }), { code: "BUDGET_EXCEEDED" });
    const directory = await provider.dispatch("design.getModuleGraph", { ...root, includeLeafCells: false });
    assert.equal(directory.cells.length, 2);
    const query = { ...scope, query: "x", limit: 3, cursor: null, requestId: "search", kinds: ["cell"] };
    const page = await provider.dispatch("design.searchObjects", query);
    assert.equal(page.items.length, 3);
    assert.equal(page.truncated, true);
    const local = await provider.dispatch("design.searchObjects", { ...query, occurrencePath: ["u2"] });
    assert.deepEqual(local.items, [provider.sampleTarget()]);
    await assert.rejects(provider.dispatch("design.searchObjects", { ...query, cursor: "xx" }), { code: "OBJECT_NOT_FOUND" });
  } finally { await provider.close(); }
});

test("direct paths fit two cells even when a sibling net has high fanout, unknown directions are explicit", async t => {
  const provider = await createLargeCorpusProvider(await fixture(t, { fanout: 48 }));
  try {
    const ref = canonicalId => ({ canonicalId, escaped: false, displayName: canonicalId, kind: "cell",
      moduleName: "lane", occurrencePath: ["u2"], signalSpan: null });
    const source = { ...ref("x[2]/g"), escaped: true, displayName: "\\x[2]/g " };
    const path = (starts, ends, maxNodes = 2) => provider.dispatch("design.traceSubgraph", {
      ...scope, moduleName: "lane", occurrencePath: ["u2"], requestId: "fanout", queryKind: "path",
      starts, ends, maxNodes, crossHierarchy: false });
    const direct = await path([ref("first"), source], [ref("last")]);
    assert.deepEqual(direct.module.cells.map(cell => cell.canonicalId), [source.canonicalId, "last"]);
    assert.equal(direct.truncated, false);
    assert.equal((await path([source], [ref("last")], 1)).truncated, true);
    const unknown = await path([source], [ref("mystery")], 64);
    assert.deepEqual(unknown.boundaries, [{ objectRef: ref("mystery"), reason: "unsupported" }]);
    assert.deepEqual(unknown.module.cells, []);
  } finally { await provider.close(); }
});

test("the indexed directory continues across multiple sibling batches without skipping repeated module instances", async t => {
  const provider = await createLargeCorpusProvider(await fixture(t, { siblings: 259 }));
  try {
    const ids = [];
    let cursor = null;
    do {
      const page = await provider.dispatch("design.getHierarchy", {
        ...scope, parentOccurrencePath: [], depth: 1, limit: 129, cursor });
      assert.ok(page.nodes.length <= 129);
      ids.push(...page.nodes.map(row => row.canonicalId));
      cursor = page.nextCursor;
    } while (cursor && ids.length < 300);
    assert.equal(ids.length, 261);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes("u[1]/part"));
  } finally { await provider.close(); }
});

test("failed index builds leave the target available for retry and never overwrite a published index", async t => {
  const { dir, indexArgs, entry } = await fixture(t);
  const input = join(dir, entry.path), manifest = indexArgs[1], output = join(dir, "retry.sqlite");
  const source = await readFile(input, "utf8");
  const build = () => execFileSync("python3", indexArgs.with(3, output), { stdio: "pipe" });
  const rewrite = async text => {
    await writeFile(input, text);
    const sha256 = createHash("sha256").update(text).digest("hex");
    await writeFile(manifest, JSON.stringify({ version: 1, cases: [{ ...entry, sha256 }] }));
  };
  await rewrite(source.replace(".A(in)", ".A(in), .A(secret_input)"));
  assert.throws(build, error => {
    const diagnostic = JSON.parse(error.stderr);
    assert.equal(diagnostic.operation, "corpus.index");
    assert.equal(diagnostic.code, "corpus.index-failed");
    assert.match(diagnostic.error.message, /Duplicate named pin/);
    assert.ok(diagnostic.error.stack.some(row => row.function === "index_netlist"));
    assert.doesNotMatch(error.stderr.toString(), /secret_input|ngb-gates-/);
    return true;
  });
  await assert.rejects(access(output), { code: "ENOENT" });
  await rewrite(source);
  assert.equal(JSON.parse(build()).expandedCells, 8);
  const published = await readFile(output);
  assert.throws(build, error => JSON.parse(error.stderr).error.name === "FileExistsError");
  assert.deepEqual(await readFile(output), published);
});

test("indexed gates reject mismatched metadata and unsupported methods with scoped diagnostics", async t => {
  const setup = await fixture(t);
  const logs = [];
  const log = { error(event, error, details) { logs.push({ event, error, details }); throw new Error("sink failed"); } };
  await assert.rejects(createLargeCorpusProvider({ ...setup, entry: { ...setup.entry, expectedMinCells: 9 }, log }),
    error => error.code === "corpus.index-mismatch" && logs[0].error === error);
  assert.equal(logs[0].details.operation, "corpus.index.open");
  assert.doesNotMatch(JSON.stringify(logs), /offline-gate-index-test|input\.v|gates\.sqlite/);
  const provider = await createLargeCorpusProvider({ ...setup, log });
  try {
    const { port } = await provider.listen();
    const response = await fetch("http://127.0.0.1:" + port + "/rpc", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "timing.getOverlay",
        params: { ...scope, moduleName: "top", occurrencePath: [], scope: "module", mode: "functional", corner: "typ" } })
    });
    const { error } = await response.json();
    assert.equal(error.data.code, "OBJECT_NOT_FOUND");
    assert.equal(logs.length, 2);
    assert.equal(logs[1].details.method, "timing.getOverlay");
    assert.match(logs[1].error.stack, /large_corpus_provider/);
    assert.doesNotMatch(JSON.stringify(error), /offline-gate-index-test|input\.v|gates\.sqlite/);
  } finally { await provider.close(); }
});
