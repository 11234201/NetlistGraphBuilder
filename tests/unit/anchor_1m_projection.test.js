import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { instrumentProjection } from "../../tools/anchor_1m_projection.mjs";

test("1M projection instrumentation rejects missing, ambiguous and repeated sites", () => {
  const file = new URL("../../src/domains/netlist/netlist_bus_projection.js", import.meta.url);
  const source = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  assert.equal(instrumentProjection("file:///other/netlist_bus_projection.js", source), source);
  const measured = instrumentProjection(file.href, source);
  assert.equal(instrumentProjection(file, source), measured);
  assert.equal(instrumentProjection(file.href, source.replaceAll("\n", "\r\n")), measured);
  const skippedTable = source.replace("displayNodeIds: Object.fromEntries(displayNodeIds)", "displayNodeIds: {}");
  for (const drift of [skippedTable, measured]) {
    assert.throws(() => instrumentProjection(file.href, drift), { code: "ANCHOR_1M_PROJECTION_ANCHOR" });
  }
  for (const [name, site] of [["bus_overlap_refinement", "const replacements = new Map();"],
    ["bus_port_bundling", "const edges = scalars;"], ["bus_projection_policy", "return widths;"],
    ["bus_terminal_adapters", "byOutput.clear();"]]) {
    const child = new URL(name + ".js", file);
    const raw = readFileSync(child, "utf8");
    const probe = instrumentProjection(child, raw);
    assert.notEqual(probe, raw);
    for (const drift of [raw.replace(site, ""), raw + site, probe]) {
      assert.throws(() => instrumentProjection(child, drift), { code: "ANCHOR_1M_PROJECTION_ANCHOR" });
    }
  }
});

// Keep the Node load hook and probe out of the shared runner's module cache.
async function exercise() {
  const { default: assert } = await import("node:assert/strict");
  const { readFileSync } = await import("node:fs");
  const { registerHooks } = await import("node:module");
  const { instrumentProjection } = await import("./tools/anchor_1m_projection.mjs");
  const { buildSchematicGraph } = await import("./src/netlist/graph.js");
  const { parseVerilog } = await import("./src/parser/verilogParser.js");
  const { normalizeGraphAliases } = await import("./src/analysis/aliasNormalizer.js");
  const path = "./src/domains/netlist/netlist_bus_projection.js";
  const { projectNetlistBuses: plain } = await import(path);
  const hook = registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (context.parentURL?.endsWith("?probe") && /\/bus_(port_bundling|projection_policy|overlap_refinement|terminal_adapters)\.js$/.test(resolved.url))
      return { ...resolved, url: resolved.url + "?probe" };
    return resolved;
  }, load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith("?probe")) return module;
    const text = instrumentProjection(url.split("?")[0], String(module.source));
    // Exercise every loop's prefix counter on a real, small fixture.
    return { ...module, source: text.replace(/(__\w+Next) = 65536;/g, "$1 = 4;") };
  } });
  const { projectNetlistBuses: measured } = await import(path + "?probe");
  hook.deregister();
  const stages = [];
  globalThis.__anchor1mProjection = (step, counts) => {
    assert.ok(Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0));
    stages.push({ step, ...counts });
  };
  const expectedSteps = ["eligible", "primaryPorts", "lanes", "terminals", "buckets", "runs", "overlapWidths",
    "sourceGroups", "carriers", "intervals", "clusters", "overlap", "adapterWidths", "adapterGroups",
    "splits", "joinGroups", "joins", "displayIndex", "nodeTable"];
  const source = readFileSync("tests/fixtures/multibit/01_vector_mux.v", "utf8");
  const raw = buildSchematicGraph(parseVerilog(source).modules[0]);
  const visible = normalizeGraphAliases(raw, { showAliases: false });
  function compare(input, full = input) {
    stages.length = 0;
    const before = structuredClone([input, full]);
    const reads = [];
    function run(project) {
      const access = [];
      reads.push(access);
      return project(new Proxy(input, { get(target, key) {
        access.push(key);
        return target[key];
      } }), full);
    }
    const expected = run(plain), output = run(measured);
    assert.deepEqual(reads[0], reads[1]);
    assert.deepEqual(output, expected);
    assert.deepEqual([input, full], before);
    const final = stages.filter(row => !row.step.endsWith("Progress"));
    assert.deepEqual(final.map(row => row.step), expectedSteps);
    const at = Object.fromEntries(final.map(row => [row.step, row]));
    assert.equal(at.lanes.completed, input.nodes.length);
    assert.equal(at.terminals.completed, input.nodes.length);
    assert.equal(at.buckets.completed, input.edges.length);
    assert.equal(at.runs.completed, at.buckets.buckets);
    assert.equal(at.sourceGroups.completed, at.runs.edges);
    assert.equal(at.carriers.completed, at.sourceGroups.groups);
    assert.equal(at.intervals.completed, at.runs.edges);
    assert.equal(at.clusters.completed, at.intervals.groups);
    assert.equal(at.adapterWidths.completed, at.terminals.nodes);
    assert.equal(at.adapterWidths.nodes, at.overlapWidths.nodes);
    assert.ok(at.adapterWidths.indexedNodes <= at.adapterWidths.nodes);
    assert.equal(at.adapterGroups.completed, at.overlap.edges);
    assert.equal(at.splits.completed, at.adapterGroups.outputs);
    assert.equal(at.joinGroups.completed, at.overlap.edges);
    assert.equal(at.joins.completed, at.joinGroups.inputs);
    const splits = output.nodes.filter(node => node.gateKind === "split").length;
    const joins = output.nodes.filter(node => node.gateKind === "join").length;
    assert.ok(splits && joins);
    assert.ok(at.joinGroups.inputs >= joins);
    assert.equal(at.splits.nodes - at.terminals.nodes, splits);
    assert.equal(at.joins.nodes - at.splits.nodes, joins);
    assert.equal(at.displayIndex.completed, output.edges.length);
    assert.equal(at.displayIndex.logicalEdges, Object.keys(output.busProjection.displayEdgeIds).length);
    assert.equal(at.primaryPorts.displayNodes, Object.keys(output.busProjection.displayNodeIds).length);
    for (const { step, completed } of final) {
      if (completed === undefined) continue;
      const expected = [];
      for (let n = 4; n < completed; n += Math.floor(n / 4)) expected.push(n);
      const actual = stages.filter(row => row.step === step + "Progress").map(row => row.completed);
      assert.deepEqual(actual, expected, step);
    }
    assert.ok(stages.some(row => row.step === "bucketsProgress"));
  }
  compare(visible);
  compare({ ...visible, edges: visible.edges.toReversed(), nodes: visible.nodes.toReversed() }, raw);
  stages.length = 0;
  const empty = { nodes: [], edges: [] };
  assert.equal(measured(empty), empty);
  assert.deepEqual(stages, [{ step: "identity" }]);

  const cause = new Error("broken field"), failure = new Error("endpoint", { cause });
  const stack = failure.stack;
  for (const completed of [0, 4]) {
    const edges = Array.from({ length: completed }, (_, id) => ({ id }));
    edges.push({ signalSpan: { width: 1 }, get source() { throw failure; } });
    const broken = { ...visible, edges };
    stages.length = 0;
    for (const run of [plain, measured]) {
      assert.throws(() => run(broken), error => error === failure && error.stack === stack && error.cause === cause);
    }
    if (completed) {
      assert.deepEqual(stages.at(-1), { step: "bucketsProgress", completed, buckets: 0, scalars: completed });
    } else assert.equal(stages.at(-1).step, "terminals");
    assert.ok(!stages.some(({ step }) => step === "buckets"));
  }
  compare(visible);
}

test("1M projection probes count completed groups and preserve graph, identity and errors", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "await (" + exercise + ")()"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test("1M projection probe drift is logged once by the worker load boundary", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    import { instrumentProjection } from "./tools/anchor_1m_projection.mjs";
    registerHooks({ load(url, context, next) {
      if (url.endsWith("/netlist_bus_projection.js")) instrumentProjection(url, "");
      return next(url, context);
    } });
    await import("./tools/anchor_1m_worker.mjs");
  `, "worker", JSON.stringify({ plain: true })], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 1, child.stderr || child.error?.message);
  assert.equal(child.stdout, "");
  const details = JSON.parse(child.stderr);
  assert.equal(details.operation, "benchmark.anchor-1m.load");
  assert.equal(details.code, "worker-failed");
  assert.equal(details.error.code, "ANCHOR_1M_PROJECTION_ANCHOR");
  assert.match(details.error.stack, /instrumentProjection/);
});
