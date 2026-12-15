import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { placeNetlistBusJoins } from "../../src/domains/netlist/netlist_bus_adapter_placement.js";
import { finalizeLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getPort } from "../../src/layout/nodeGeometry.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { prepareInput, runProduct, verifyProduct } from "../../tools/anchor_1m_graph.mjs";
import { budgetSource, createJoinAudit, rankInitialJoins } from "../../tools/join_budget_audit.mjs";
import { obstructedJoinFixture } from "../helpers/join_translation_fixture.js";

// Each independent Join costs three incident edges, or two with one tap
// removed. Never charge for extra logical branches on the same adapter pin.
function batch(size, extraBranch = false) {
  const count = Math.ceil(size / 3);
  const graph = obstructedJoinFixture(30, count);
  graph.nodes = graph.nodes.filter(node => node.id !== "blocker");
  for (let i = 0; i < count * 3 - size; i++) {
    const join = graph.nodes.find(node => node.id === "0" + i + ":join");
    const pin = join.busAdapter.taps.pop().pin;
    join.ports = join.ports.filter(port => port.pin !== pin);
    graph.edges = graph.edges.filter(edge => edge.target !== join.id || edge.targetPin !== pin);
  }
  if (extraBranch) {
    const edge = graph.edges.find(item => item.id === "00:join:tap0");
    graph.edges.push({ ...edge, id: "shared-tap" });
  }
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}

for (const budget of [32, 64, 128]) {
  test("Join audit applies both edge budgets at " + budget + " without affecting the product", async () => {
    const audit = await createJoinAudit({ budgets: [budget], probe: true });
    for (const size of [budget - 1, budget, budget + 1]) {
      const graph = batch(size);
      const before = structuredClone(graph);
      const { candidates, results: [row] } = audit(graph, graph);
      const skipped = size > budget ? 1 : 0;
      assert.equal(row.stats.incidentRejected, skipped);
      assert.equal(row.stats.budgetRejected, 0);
      assert.equal(row.stats.selected, candidates - skipped);
      assert.equal(row.stats.reusedEdges, size - skipped * 3);
      assert.equal(row.closer, candidates - skipped);
      assert.equal(row.saved, row.closer * (180 - 18));
      assert.equal(row.quality.detour, 0);
      assert.deepEqual(graph, before);
      const product = placeNetlistBusJoins(graph, { initial: true });
      assert.equal(product.nodes.filter(node => node.gateKind === "join" && node.x !== 200).length,
        Math.min(candidates, Math.floor((64 + (candidates * 3 - size)) / 3)));
    }

    const graph = batch(budget, true);
    const { initialSha, candidates, results: [row] } = audit(graph, graph);
    assert.equal(row.stats.selected, candidates);
    assert.equal(row.stats.invalidated, budget + 1);
    assert.equal(row.stats.budgetRejected, 1);
    assert.equal(row.stats.reusedEdges, 0);
    assert.equal(row.stats.fallback, 1);
    assert.equal(row.closer, 0);
    assert.equal(row.sha, initialSha);
  });
}

test("expanding the same selection can hit the actual edge limit and undo useful moves", async () => {
  const graph = batch(64, true);
  const audit = await createJoinAudit({ budgets: [32, 64, 128], probe: true });
  const { initialSha, results: [small, current, large] } = audit(graph, graph);
  assert.equal(small.stats.invalidated, 32);
  assert.ok(small.closer > 0);
  assert.equal(current.stats.invalidated, 65);
  assert.equal(current.stats.budgetRejected, 1);
  assert.equal(current.sha, initialSha);
  assert.equal(current.closer, 0);
  assert.equal(large.stats.invalidated, 65);
  assert.equal(large.stats.budgetRejected, 0);
});

test("ranking indexes a shared consumer once and respects physical port precedence", () => {
  const ports = Array.from({ length: 64 }, (_, i) =>
    ({ id: "p" + i, pin: "p" + (i + 1), rawPin: "alias" + i, direction: "input" }));
  ports[2].direction = "output";
  ports[3].direction = "unknown";
  let reads = 0, proposals = 0;
  const target = { ports: new Proxy(ports, { get(values, key) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return values[key];
  } }) };
  const trunks = new Map(), joins = [...ports.map(p => p.id), "alias5", "missing"].map((targetPin, i) => {
    const id = "j" + i;
    trunks.set(id + ":trunk", { target: "cell", targetPin, points: [{ x: 0, y: 0 }, { x: 80, y: 0 }] });
    return { id, x: 0, y: 0, busAdapter: { taps: [{}, {}] } };
  });
  rankInitialJoins(joins, trunks, new Map([["cell", target]]), (join, consumer, trunk) => {
    proposals++;
    assert.equal(consumer.ports[0], getPort({ ports }, trunk.targetPin, "target"));
    return { x: 60, y: 0 };
  });
  assert.equal(proposals, joins.length);
  assert.ok(reads <= 4 * ports.length, "each consumer should be indexed once");
});

test("ranked 64 prefers a longer terminal saving and breaks all remaining ties by stable ID", async () => {
  const graph = batch(66);
  graph.nodes.find(n => n.id === "21:target").x += 120;
  graph.edges.find(e => e.id === "21:join:trunk").points.at(-1).x += 120;
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  const before = structuredClone(graph);
  const audit = await createJoinAudit({ ranked: true, probe: true });
  const { results: [base, ranked], candidateSha } = audit(graph, graph);
  const plain = (await createJoinAudit({ ranked: true }))(graph, graph);
  assert.equal(base.sha, verifyProduct(graph, placeNetlistBusJoins(graph, { initial: true })));
  assert.deepEqual(plain.results.map(row => row.sha), [base.sha, ranked.sha]);
  assert.equal(base.changes.at(-1).index, 20);
  assert.deepEqual(ranked.changes.slice(-2).map(item => item.index), [19, 21]);
  assert.equal(ranked.saved, base.saved + 120);
  const reverse = { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed(),
    wireRoutes: graph.wireRoutes.toReversed() };
  const permuted = audit(reverse, reverse);
  assert.equal(candidateSha, permuted.candidateSha);
  for (const [index, row] of [base, ranked].entries()) {
    assert.equal(row.budget, 64);
    assert.equal(row.stats.selected, 21);
    assert.equal(row.stats.invalidated, 63);
    assert.equal(row.stats.incidentRejected, 1);
    assert.equal(row.stats.adopted, 1);
    assert.deepEqual(row.byTaps, permuted.results[index].byTaps);
    assert.deepEqual(row.changes, permuted.results[index].changes);
    assert.deepEqual(row.quality, permuted.results[index].quality);
    assert.equal(plain.results[index].byTaps[0].closer, row.closer);
    assert.equal(plain.results[index].byTaps[0].selected, undefined);
  }
  assert.deepEqual(graph, before);
});

// One eight-tap Join and 21 two-tap Joins have identical initial gaps.
// Each tap is a separate physical terminal and costs one real edge.
function mixedWidths() {
  const graph = batch(66);
  graph.nodes = graph.nodes.filter(node => node.id !== "00:b");
  graph.edges = graph.edges.filter(edge => edge.target !== "00:join");
  const source = graph.nodes.find(n => n.id === "00:a");
  const join = graph.nodes.find(n => n.id === "00:join");
  Object.assign(source, { kind: "cell", height: 96, ports: [] });
  Object.assign(join, { y: source.y, height: 96, ports: [{ ...join.ports.at(-1), y: 48 }] });
  join.busAdapter.taps = [];
  graph.nodes.find(n => n.id === "00:target").y = source.y + 48 - 15;
  const trunk = graph.edges.find(e => e.id === "00:join:trunk");
  for (const point of trunk.points) point.y = source.y + 48;
  for (let i = 0; i < 8; i++) {
    const pin = "tap" + i, y = 6 + 12 * i, net = "00:branch" + i;
    source.ports.push({ pin, direction: "output", side: "right", x: source.width, y });
    join.ports.push({ pin, direction: "input", side: "left", x: 0, y });
    join.busAdapter.taps.push({ pin, net });
    graph.edges.push({ id: join.id + ":" + pin, source: source.id, target: join.id, sourcePin: pin, targetPin: pin,
      net, showLabel: false, routeStatus: "routed", points: [{ x: source.x + source.width, y: source.y + y },
        { x: join.x, y: join.y + y }] });
  }
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}

test("per-tap groups expose lost wide coverage even when total ranked movement improves", async () => {
  const graph = mixedWidths();
  const audit = await createJoinAudit({ ranked: true, probe: true });
  const { results: [base, ranked] } = audit(graph, graph);
  assert.equal(base.closer, 19);
  assert.equal(ranked.closer, 21);
  for (const row of [base, ranked]) {
    const [narrow, wide] = row.byTaps;
    assert.deepEqual([narrow.taps, narrow.candidates, narrow.candidateCost], [2, 21, 63]);
    assert.deepEqual([wide.taps, wide.candidates, wide.candidateCost], [8, 1, 9]);
    assert.equal(wide.selectedCost + narrow.selectedCost, 63);
    assert.equal(wide.movedCost + narrow.movedCost, 63);
    assert.equal(wide.saved + narrow.saved, row.saved);
    assert.equal(wide.closer + narrow.closer, row.closer);
  }
  assert.equal(base.byTaps[1].closer, 1);
  assert.equal(ranked.byTaps[1].incidentRejected, 1);
  assert.equal(ranked.byTaps[1].closer, 0);
});

test("ranking keeps the invalidation limit, mixed quality fallback, and strict trunk checks", async () => {
  const audit = await createJoinAudit({ ranked: true, probe: true });
  const over = batch(64, true), mixed = obstructedJoinFixture(30, 2);
  for (const row of audit(over, over).results) {
    assert.equal(row.byTaps.reduce((sum, group) => sum + group.selectedCost, 0), 64);
    assert.equal(row.stats.invalidated, 65);
    assert.equal(row.stats.budgetRejected, 1);
    assert.equal(row.stats.routeCalls, 0);
    assert.equal(row.stats.fallback, 1);
    assert.ok(row.byTaps.every(group => !group.moved));
  }
  for (const row of audit(mixed, mixed).results) {
    assert.equal(row.stats.qualityRejected, 1);
    assert.equal(row.stats.retainedBatch, 1);
    assert.equal(row.byTaps[0].selected, 2);
    assert.equal(row.byTaps[0].closer, 1);
    assert.equal(row.changes[0].index, 1);
  }
  const empty = { ...mixed, busProjection: false };
  assert.deepEqual(audit(empty, empty).results.map(row => row.byTaps), [[], []]);
  mixed.nodes.find(node => node.gateKind === "join").busAdapter.nodeId = "missing";
  assert.throws(() => audit(mixed, mixed), /trunk/);
  for (const budgets of [[32], [64, 128], [128]]) {
    await assert.rejects(createJoinAudit({ ranked: true, budgets }), /fixed budget of 64/);
  }
});

test("no projected bus candidates leave geometry intact and share one verified quality summary", async () => {
  const graph = { ...batch(3), busProjection: false };
  const audit = await createJoinAudit({ budgets: [32, 64, 128], probe: true });
  const snapshot = audit(graph, graph);
  assert.equal(snapshot.candidates, 0);
  for (const row of snapshot.results) {
    assert.equal(row.sha, snapshot.initialSha);
    assert.equal(row.quality, snapshot.initialQuality);
    assert.equal(row.stats.selected, 0);
    assert.equal(row.stats.unchanged, 1);
    assert.deepEqual(row.changes, []);
  }
});

test("Join audit counts actual final movements on mixed batches and quality fallback", async () => {
  const budgets = [64, 128, 32];
  const audit = await createJoinAudit({ budgets, probe: true });
  const plain = await createJoinAudit({ budgets });
  for (const count of [1, 2]) {
    const graph = obstructedJoinFixture(30, count);
    const original = plain(graph, graph);
    const measured = audit(graph, graph);
    const reverse = { ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed(),
      wireRoutes: graph.wireRoutes.toReversed() };
    const permuted = audit(reverse, reverse);
    assert.equal(measured.initialSha, original.initialSha);
    assert.equal(measured.candidateSha, permuted.candidateSha);
    assert.deepEqual(measured.results.map(row => row.budget), budgets);
    for (const [index, row] of measured.results.entries()) {
      assert.equal(row.stats.qualityRejected, 1);
      assert.equal(row.stats.retainedBatch, count - 1);
      assert.equal(row.stats.selected, count);
      assert.equal(row.stats.discardedCalls, 3);
      assert.equal(row.stats.fallback, 2 - count);
      assert.equal(row.closer, count - 1);
      assert.deepEqual(row.changes, count === 1 ? [] : [{ index: 1, taps: 2, before: 180, after: 18 }]);
      assert.deepEqual(row.changes, permuted.results[index].changes);
      assert.deepEqual(row.quality, permuted.results[index].quality);
      assert.equal(row.sha, original.results[index].sha);
      assert.equal(original.results[index].stats, undefined);
      assert.equal(row.quality.physicalCrossingCount, measured.initialQuality.physicalCrossingCount);
    }
  }
});

test("Join audit fails closed on policy drift, unknown budgets, invalid routing and missing trunks", async () => {
  const source = readFileSync(new URL("../../src/domains/netlist/netlist_bus_adapter_placement.js", import.meta.url), "utf8");
  assert.equal(budgetSource(source, 64), source);
  assert.throws(() => budgetSource(source + source, 64), /declaration/);
  assert.throws(() => budgetSource(source.replace("maximumRerouteEdges:", "other:"), 32), /consumers/);
  for (const budgets of [[], [128, 128], [0], [65]]) await assert.rejects(createJoinAudit({ budgets }), /budget/);
  const audit = await createJoinAudit();
  const graph = batch(3);
  assert.throws(() => audit(graph, { ...graph, layoutStatus: "failed" }), /routed/);
  graph.nodes.find(node => node.gateKind === "join").busAdapter.nodeId = "missing";
  assert.throws(() => audit(graph, graph), /trunk/);
});

function cli(...args) {
  return spawnSync(process.execPath, ["tools/join_budget_audit.mjs", ...args], {
    encoding: "utf8", timeout: 30000, env: { ...process.env, BENCHMARK_PROVIDER: DEFAULT_LAYOUT_PROVIDER_ID }
  });
}

test("Join CLI replays manifest and Whole Buses, preserving the product baseline and named inputs", async t => {
  const directory = mkdtempSync(join(tmpdir(), "ngb-join-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "fixture.v");
  const source = "module top(input a,b,output [2:0] y,z); assign y={a,b,a}; assign z={a,b,a}; endmodule";
  writeFileSync(file, source);
  const spec = { kind: "modules", file, fileSha256: createHash("sha256").update(source).digest("hex"),
    top: "top", stage: "mapped", names: ["top"], heapMiB: 512, rssMiB: 1024, timeoutMs: 20000,
    caseTimeoutMs: 10000, shards: 1 };
  const manifest = join(directory, "inputs.json");
  writeFileSync(manifest, JSON.stringify({ inputs: { mapped: spec } }));
  const { graph } = prepareInput(spec).build("top");
  const expected = verifyProduct(graph, await runProduct(graph));
  const result = cli("--manifest", manifest, "--key", "mapped", "--only", "top", "--probe");
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(result.stdout);
  assert.equal(row.entry, "anchor-1m");
  assert.equal(row.fileSha256, spec.fileSha256);
  assert.equal(row.provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(row.results[0].sha, expected);
  assert.equal(row.results[0].stats.candidates, 2);

  const direct = cli("--input", file, "--budgets", "32,64,128");
  assert.equal(direct.status, 0, direct.stderr);
  const whole = JSON.parse(direct.stdout);
  assert.equal(whole.entry, "whole");
  assert.equal(whole.candidates, 2);
  assert.equal(whole.probe, false);
  assert.equal(new Set(whole.results.map(result => result.sha)).size, 1);
  assert.ok(whole.results.every(item => !("order" in item) && !("byTaps" in item)));
  const ranked = cli("--input", file, "--ranked", "--probe");
  assert.equal(ranked.status, 0, ranked.stderr);
  const [base, alternative] = JSON.parse(ranked.stdout).results;
  assert.deepEqual([base.order, alternative.order], ["id", "gain-per-edge"]);
  assert.equal(base.sha, whole.results[1].sha);
  assert.equal(alternative.budget, 64);
  assert.equal(alternative.byTaps.reduce((sum, group) => sum + group.candidates, 0), 2);
  const invalid = cli("--input", file, "--ranked", "--budgets", "32,64");
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(JSON.parse(invalid.stderr).error.message, /fixed budget of 64/);
});

test("Join CLI reports one bounded failure with the original error and no success row", () => {
  const result = cli("--input", "missing-input-for-join-audit.v");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const failure = JSON.parse(result.stderr);
  assert.equal(failure.operation, "benchmark.join-budget");
  assert.equal(failure.phase, "prepare");
  assert.equal(failure.code, "ENOENT");
  assert.equal(failure.error.code, "ENOENT");
  assert.ok(failure.jobId > 0);
  assert.match(failure.error.stack, /wholeInput/);
  assert.equal(failure.provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(failure.fileName, "missing-input-for-join-audit.v");
});
