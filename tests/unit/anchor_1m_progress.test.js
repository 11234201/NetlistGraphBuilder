import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createDetails, instrumentDetails } from "../../tools/anchor_1m_details.mjs";

// Keep real loader hooks in a fresh process for each mode.
async function exercise(mode) {
  const { default: assert } = await import("node:assert/strict");
  const { createHash } = await import("node:crypto");
  const rows = [];
  let probe, failAt;
  const failure = new Error("stage write", { cause: new Error("full") });
  if (mode !== "plain") {
    const { installMillionProbe } = await import("./tools/anchor_1m_probe.mjs");
    probe = installMillionProbe(({ phase, state, progress }) => {
      if (state !== "sample" || !["orderAnchorLayers", "routeEdges"].includes(phase)) return;
      rows.push(progress);
      if (failAt && progress.step === failAt && progress.mostEdges) throw failure;
    }, { timeline: mode === "timeline" });
  }
  const { createCanonicalGraph } = await import("./src/layout/anchor_layered/ir.js");
  const { buildProperGraph } = await import("./src/layout/anchor_layered/proper_graph.js");
  const { orderAnchorLayers } = await import("./src/layout/anchor_layered/anchor_profile.js");
  const { routeEdges } = await import("./src/layout/anchor_layered/p5_routing.js");
  probe?.hooks.deregister();

  // Two tied widest boundaries outside the dense prefix. One node per layer
  // fixes two crossings, forcing two sweeps in each of forty attempts.
  const nodes = Array.from({ length: 20 }, (_, i) =>
    ({ id: "n" + (100 + i), width: 40, height: 120, ports: [] }));
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    const crossing = i === 9 || i === 12;
    for (const y of crossing ? [20, 100] : [20]) {
      const id = "e" + edges.length;
      nodes[i].ports.push({ id: "s" + id, side: "EAST", x: 40, y });
      nodes[i + 1].ports.push({ id: "t" + id, side: "WEST", x: 0, y: crossing ? 120 - y : y });
      edges.push({ id, physicalNetId: id, sourcePortId: "s" + id, targetPortId: "t" + id });
    }
  }
  const graph = createCanonicalGraph({ nodes, edges }, { thoroughness: 40 });
  const input = buildProperGraph({ ...graph, phaseData: { objectiveWeightedSpan: edges.length },
    layers: graph.nodes.map(({ id }, index) => ({ index, nodeIds: [id] })),
    nodes: graph.nodes.map((node, layer) => ({ ...node, layer, y: 0, order: 0 })) });
  const ordered = orderAnchorLayers(input, { observe: false }, { groups: [] });
  const route = () => routeEdges({ ...ordered, phase: "p4" }, { observe: false, physicalAnchors: true });
  const routed = route();
  const sha = createHash("sha256").update(JSON.stringify([ordered, routed])).digest("hex");
  const result = JSON.stringify({ sha, rows, details: probe?.snapshot().details.p5 });
  if (mode === "timeline") {
    for (failAt of ["adjacency", "dependencies", "slots"]) {
      rows.length = 0;
      probe.reset();
      assert.throws(route, error => error === failure && error.cause.message === "full");
      assert.equal(rows.at(-1).step, failAt);
      assert.equal(globalThis.__anchor1mDetails.routeWork, null);
      assert.equal(globalThis.__anchor1mDetails.arcAccess, null);
      assert.equal(probe.snapshot().details.p5, undefined);
      assert.equal(probe.snapshot().details.routingCost, undefined);
    }
    failAt = null;
    probe.reset();
    assert.deepEqual(route(), routed);
  }
  console.log(result);
}

test("1M timeline traces sweep decisions and boundary work without changing P3 or P5", () => {
  function run(mode) {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
      "await (" + exercise + ")(" + JSON.stringify(mode) + ")"], { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    return JSON.parse(child.stdout);
  }
  const ordinary = run("trace"), { sha, rows, details } = run("timeline");
  assert.equal(sha, run("plain").sha);
  assert.equal(sha, ordinary.sha);
  assert.deepEqual(details, ordinary.details);
  const at = step => rows.filter(row => row.step === step);
  const prefix = n => Array.from({ length: n }, (_, i) => i + 1);
  assert.deepEqual(ordinary.rows.filter(x => x.step === "sweep").map(x => x.passSweeps), [1, 2, 4, 8, 16, 32, 64]);
  assert.deepEqual(at("sweep").map(x => x.passSweeps), [...prefix(32), 64]);
  for (const row of at("sweep")) {
    assert.equal(row.crossings, 2);
    assert.equal(row.completed, row.passSweeps);
    assert.equal(row.previousRetained, row.passSweeps % 2 ? null : 2);
    assert.equal(row.retained, !!(row.passSweeps % 2));
    assert.ok(row.scoreMs >= 0 && row.scanMs >= 0);
  }
  assert.deepEqual(at("attempt").map(x => x.attempt + 1), prefix(32));
  assert.ok(at("attempt").every(x => !x.retained && x.crossings === 2 && x.previousBest === 2));
  const selected = [...prefix(8), 11, 16, 21];
  assert.deepEqual(at("boundary").map(x => x.completed), selected);
  for (const step of ["prepareStart", "adjacency", "anchors", "segments", "threshold",
    "boundaryStart", "place", "dependencies", "split", "slots", "boundary"]) {
    const samples = at(step);
    assert.deepEqual(samples.map(x => x.ordinal), selected, step);
    assert.deepEqual(samples.filter(x => x.firstNonempty).map(x => x.ordinal), [2]);
    assert.deepEqual(samples.filter(x => x.mostEdges).map(x => x.ordinal), [11]);
    assert.ok(samples.every(x => x.sourceLayerIndex === x.ordinal - 2 && x.total === 21));
    if (!step.endsWith("Start") && step !== "boundary") {
      assert.ok(samples.every((x, i) => x.cumulativeMs >= (samples[i - 1]?.cumulativeMs ?? 0)));
    }
  }
  const widest = step => at(step).find(x => x.mostEdges);
  assert.equal(widest("segments").boundarySegments, 2);
  assert.equal(widest("dependencies").boundaryPairs, 1);
  assert.equal(widest("dependencies").boundaryArcs, 2);
  assert.equal(widest("split").boundarySplits, 1);
  assert.equal(widest("slots").assignedSegments, 3);
  assert.equal(at("boundary").at(-1).pairs, details.pairs);
  assert.deepEqual(rows.slice(-3).map(x => x.step), ["nodeWriteMs", "edgeWriteMs", "freezeMs"]);
});

test("1M timeline excludes synchronous progress work and rejects missing or repeated sites", () => {
  let time = 0;
  const details = createDetails(undefined, { onStage() { time += 10; } });
  const meter = details.routeWork = details.meter(false, () => time);
  const boundary = { sourceLayerIndex: -1, edges: [] };
  const trace = details.watchBoundaries([boundary]);
  time += 2;
  trace.begin(boundary, "prepareStart");
  time += 3;
  meter.step("adjacencyMs");
  trace.mark("adjacency");
  assert.equal(meter.values.sampleMs, 20);
  assert.equal(meter.values.adjacencyMs, 5);
  for (const [file, site] of [["p3_ordering.js", "const score = scoreLayers(current);"],
    ["routing_segments.js", "for(const boundary of boundaries) {"],
    ["p5_routing.js", "const left=boundary.sourceLayerIndex,right=left+1;"]]) {
    const source = readFileSync("src/layout/anchor_layered/" + file, "utf8");
    for (const drift of [source.replace(site, ""), source + site]) {
      assert.throws(() => instrumentDetails(file, drift, { timeline: true }), /Missing or ambiguous 1M detail probe/);
    }
  }
});
