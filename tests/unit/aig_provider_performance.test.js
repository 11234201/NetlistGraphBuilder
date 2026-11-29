import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { runProviderPipeline } from "../../tools/research/aig_provider_performance/pipeline.mjs";
import { captureProviderCase } from "../../tools/research/aig_provider_performance/worker.mjs";
import { runCaseWorker } from "../../tools/research/aig_dot_baseline/worker_runner.mjs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { graphvizJsonToGeometry } from "../../src/layout/graphviz_geometry.js";
import { instance } from "../../src/platform/graphviz_vendor.js";
import { createMeasuredDag } from "../../tools/research/aig_fast_layout/measurement.mjs";
import { layoutMeasuredDag } from "../../tools/research/aig_fast_layout/layout.mjs";
import { experimentWorkProfile } from "../../tools/research/aig_fast_layout/work_profiles.mjs";
import { normalizeOptions } from "../../tools/research/aig_fast_layout/core_graph.mjs";
import { deepHash } from "../../tools/research/aig_fast_layout/performance.mjs";

const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };

function stubPipeline() {
  const input = {
    model: { nodes: [{ id: "p", kind: "pi", label: "input\\label", level: 0 },
      { id: "c", kind: "constant", label: "0", level: 0 }, { id: "g", kind: "and", label: "1", level: 1 }],
    edges: [{ id: "g:0", source: "p", target: "g", slot: 0, inverted: false },
      { id: "g:1", source: "c", target: "g", slot: 1, inverted: true }] },
    presentation: { viewStyle: "abc" }, measurementPresentation: { viewStyle: "standard" },
    layoutOptions: { viewStyle: "abc", routingPolicy: "dot-corridor", dotCorridorEndpointPolicy: "dot-box" }
  };
  // These are deliberately unavailable: a timed invocation must acquire its
  // own measurement, even if an integration caller also owns frozen evidence.
  for (const key of ["measured", "geometry"]) Object.defineProperty(input, key, {
    get() { throw new Error(`Pipeline must not borrow ${key}`); }
  });
  freeze(input);
  let now = 0, serial = 0;
  const events = [], converted = { kind: "curve-geometry.v1", nodes: [], edges: [], bounds: { width: 100, height: 100 } };
  const resultGeometry = { ...converted, bounds: { width: 200, height: 100 } }, stats = { work: 7 };
  const deps = {
    clock: () => now,
    projectDot(model, presentation) {
      events.push("projection"); now += 3;
      assert.strictEqual(model, input.model); assert.equal(model.edges.length, 2);
      return `full-graph:${presentation.viewStyle}`;
    },
    viz: { render(dot, options) {
      events.push("render"); now += 5;
      assert.match(dot, /^full-graph:(abc|standard)$/);
      assert.equal(options.engine, "dot"); assert.equal(options.format, "json");
      return { status: "success", errors: [{ type: "warning", message: "test engine warning" }],
        get output() { events.push("read-json"); now += 7; return JSON.stringify({ dot, serial: ++serial }); } };
    } },
    convertGeometry(raw, options) {
      events.push("conversion"); now += 11;
      assert.ok(raw && typeof raw.serial === "number");
      assert.equal(options.nodeLabels.get("p"), "input\\label");
      return converted;
    },
    createMeasured(model, geometry) {
      events.push("measurement"); now += 13;
      assert.strictEqual(model, input.model); assert.strictEqual(geometry, converted);
      return { nodes: [], edges: [], sample: serial };
    },
    layout(measured, options) {
      events.push("candidate-layout"); now += 17;
      assert.equal(measured.sample, serial); assert.deepEqual(options, input.layoutOptions);
      return { geometry: resultGeometry, stats, timingsMs: { total: 999 } };
    }
  };
  return { input, deps, events, converted, resultGeometry, stats };
}

test("provider timing includes full projection, render/JSON consumption, conversion, measurement and candidate layout", () => {
  for (const engine of ["dot", "candidate"]) {
    const f = stubPipeline(), before = JSON.stringify(f.input);
    const originalProjection = f.deps.projectDot;
    f.deps.projectDot = (model, presentation) => {
      assert.strictEqual(presentation, engine === "candidate" ? f.input.measurementPresentation : f.input.presentation);
      return originalProjection(model, presentation);
    };
    const result = runProviderPipeline(engine, f.input, f.deps);
    const candidate = engine === "candidate";
    assert.deepEqual(result.geometry, candidate ? f.resultGeometry : f.converted);
    assert.deepEqual(result.timingsMs, { total: candidate ? 56 : 26,
      projection: 3, renderAndParse: 12, conversion: 11, measurement: candidate ? 13 : 0, candidateLayout: candidate ? 17 : 0 });
    assert.deepEqual(f.events, ["projection", "render", "read-json", "conversion", ...(candidate ? ["measurement", "candidate-layout"] : [])]);
    assert.equal(result.warnings.length, 1); assert.match(JSON.stringify(result.warnings), /test engine warning/);
    if (candidate) { assert.equal(result.measured.sample, 1); assert.deepEqual(result.stats, f.stats); }
    else { assert.equal(result.measured, undefined); assert.equal(result.stats, undefined); }
    assert.equal(JSON.stringify(f.input), before);
  }
});

test("each candidate sample reacquires a full graph measurement instead of reusing previous measured input", () => {
  const f = stubPipeline();
  const first = runProviderPipeline("candidate", f.input, f.deps);
  const second = runProviderPipeline("candidate", f.input, f.deps);
  assert.notStrictEqual(first.measured, second.measured);
  assert.equal(first.measured.sample, 1); assert.equal(second.measured.sample, 2);
  assert.equal(first.timingsMs.total, 56); assert.equal(second.timingsMs.total, 56);
  assert.equal(f.events.filter(name => name === "render").length, 2);
  assert.equal(f.events.filter(name => name === "measurement").length, 2);
  assert.equal(f.events.filter(name => name === "candidate-layout").length, 2);
});

test("failed or malformed measurement render never reaches conversion or candidate layout", () => {
  for (const engine of ["dot", "candidate"]) {
    const failed = stubPipeline();
    failed.deps.viz.render = () => ({ status: "failure", errors: [{ message: "measurement engine failed" }], output: "{}" });
    assert.throws(() => runProviderPipeline(engine, failed.input, failed.deps), error =>
      error.code === "AIG_PROVIDER_RENDER" && error.diagnostic.engine === engine && /measurement engine failed/.test(JSON.stringify(error.diagnostic.errors)));
    assert.deepEqual(failed.events, ["projection"]);
    const malformed = stubPipeline();
    malformed.deps.viz.render = () => ({ status: "success", errors: [], output: "{broken-json" });
    assert.throws(() => runProviderPipeline(engine, malformed.input, malformed.deps), SyntaxError);
    assert.deepEqual(malformed.events, ["projection"]);
  }
});

test("pipeline preserves original projection, render, conversion, measurement and layout exceptions with their causes", () => {
  for (const stage of ["projectDot", "render", "convertGeometry", "createMeasured", "layout"]) {
    const f = stubPipeline(), before = JSON.stringify(f.input);
    const cause = new Error(`${stage} cause`), original = Object.assign(new Error(`${stage} failed`, { cause }), { code: "TEST_ORIGINAL" });
    const thrown = () => { throw original; };
    if (stage === "render") f.deps.viz.render = thrown; else f.deps[stage] = thrown;
    assert.throws(() => runProviderPipeline("candidate", f.input, f.deps), error => error === original && error.cause === cause && error.code === "TEST_ORIGINAL");
    assert.equal(JSON.stringify(f.input), before);
    assert.equal(f.events.includes("candidate-layout"), false);
  }
});

test("real pinned WASM provider pipelines equal direct dot and fresh measured P1 layout in both views", async () => {
  const text = await readFile(new URL("../fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
  const { model } = importAigSource(text, { format: "blif", name: "shared_cone.blif" });
  const viz = await instance();
  for (const viewStyle of ["standard", "abc"]) {
    const presentation = { viewStyle }, measurementPresentation = { viewStyle: viewStyle === "abc" ? "standard" : "abc" };
    const layoutOptions = { ...experimentWorkProfile("quality"), viewStyle, orderingPolicy: "dot-source",
      coordinatePolicy: "dot-ns", logicRankPolicy: "dot-ns", dotCoordinateTraversal: "source",
      routingPolicy: "dot-corridor", portalPolicy: "rank-plane", dotCorridorEndpointPolicy: "dot-box" };
    const input = freeze({ model, presentation, measurementPresentation, layoutOptions }), before = JSON.stringify(input);
    const direct = style => {
      const rendered = viz.render(projectAigDot(model, style), { engine: "dot", format: "json" });
      assert.equal(rendered.status, "success", JSON.stringify(rendered.errors));
      return graphvizJsonToGeometry(JSON.parse(rendered.output), { nodeLabels: new Map(model.nodes.map(n => [n.id, n.label])) });
    };
    const dot = runProviderPipeline("dot", input, { viz });
    assert.deepEqual(dot.geometry, direct(presentation));
    const measured = freeze(createMeasuredDag(model, direct(measurementPresentation)));
    const expected = layoutMeasuredDag(measured, layoutOptions);
    const candidate = runProviderPipeline("candidate", input, { viz, layout: layoutMeasuredDag });
    assert.deepEqual(candidate.measured, measured);
    assert.deepEqual(candidate.geometry, expected.geometry); assert.deepEqual(candidate.stats, expected.stats);
    assert.equal(candidate.measured.measurement.independentFontMeasurement, false);
    const permuted = { ...input, model: { ...model, nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() } };
    assert.deepEqual(runProviderPipeline("dot", permuted, { viz }).geometry, dot.geometry);
    const reordered = runProviderPipeline("candidate", permuted, { viz, layout: layoutMeasuredDag });
    assert.deepEqual(reordered.measured, candidate.measured); assert.deepEqual(reordered.geometry, candidate.geometry);
    assert.deepEqual(reordered.stats, candidate.stats);
    assert.equal(JSON.stringify(input), before);
    for (const result of [dot, candidate]) for (const value of Object.values(result.timingsMs)) assert.ok(Number.isFinite(value) && value >= 0);
    assert.ok(candidate.timingsMs.total >= candidate.timingsMs.candidateLayout);
  }
});

async function providerDefinition(output) {
  const text = await readFile(new URL("../fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
  const { model } = importAigSource(text, { format: "blif", name: "shared_cone.blif" });
  const presentation = { viewStyle: "abc" }, measurementPresentation = { viewStyle: "standard" };
  const layoutOptions = normalizeOptions({ ...experimentWorkProfile("quality"), viewStyle: "abc", orderingPolicy: "dot-source",
    coordinatePolicy: "dot-ns", logicRankPolicy: "dot-ns", dotCoordinateTraversal: "source",
    routingPolicy: "dot-corridor", portalPolicy: "rank-plane", dotCorridorEndpointPolicy: "dot-box" });
  const viz = await instance(), nodeLabels = new Map(model.nodes.map(n => [n.id, n.label]));
  const geometry = dot => {
    const rendered = viz.render(dot, { engine: "dot", format: "json" });
    assert.equal(rendered.status, "success", JSON.stringify(rendered.errors));
    return graphvizJsonToGeometry(JSON.parse(rendered.output), { nodeLabels });
  };
  const dot = projectAigDot(model, presentation), measurementDot = projectAigDot(model, measurementPresentation);
  const dotGeometry = geometry(dot), measured = createMeasuredDag(model, geometry(measurementDot));
  const candidate = layoutMeasuredDag(measured, layoutOptions);
  return { id: "provider-shared", viewStyle: "abc", key: "provider-shared--abc",
    root: fileURLToPath(new URL("../../", import.meta.url)), output, repeats: 3, warmups: 1,
    candidateModuleDir: fileURLToPath(new URL("../../tools/research/aig_fast_layout/", import.meta.url)),
    graphvizVersion: viz.graphvizVersion, model, presentation, measurementPresentation, layoutOptions,
    modelHash: deepHash(model), presentationHash: deepHash(presentation), measurementPresentationHash: deepHash(measurementPresentation),
    optionsHash: deepHash(layoutOptions), acceptedStatsHash: deepHash(candidate.stats), expectedMeasuredHash: deepHash(measured),
    candidateGeometryHash: deepHash(candidate.geometry), dotGeometryHash: deepHash(dotGeometry),
    expectedDotHash: deepHash(dot), measurementDotHash: deepHash(measurementDot) };
}

const providerWorker = (data, options = {}) => runCaseWorker(data, {
  operation: "aig-provider-performance", codePrefix: "AIG_PROVIDER_PERFORMANCE", timeoutMs: 5000,
  workerFactory: workerData => new Worker(new URL("../../tools/research/aig_provider_performance/worker.mjs", import.meta.url), { workerData }),
  ...options
});

function assertProviderFailure(result, data, code, phase) {
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.error.code, code); assert.equal(result.failurePhase, phase);
  const entries = result.logs.trim().split("\n").map(JSON.parse);
  assert.equal(entries.length, 1, "The operation owns exactly one failure log");
  const details = entries[0].details;
  assert.equal(details.operation, "aig-provider-performance"); assert.equal(details.code, code);
  assert.equal(details.caseId, data.id); assert.equal(details.viewStyle, data.viewStyle);
  assert.equal(details.jobId, `${data.id}:${data.viewStyle}`); assert.equal(details.workerPhase, phase);
  assert.equal(details.error.code, code); assert.ok(details.error.stack);
  return details;
}

test("real provider Worker uses independent instances, ABBAAB pairs and complete accepted-input checks", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-provider-success-"));
  try {
    const data = await providerDefinition(output), before = deepHash(data);
    const phases = [], result = await providerWorker(data, { onPhase: phase => phases.push(phase) });
    assert.equal(result.status, "completed", JSON.stringify(result.error)); assert.equal(result.logs, "");
    assert.equal(deepHash(data), before); assert.equal(result.sampleCount, 6); assert.equal(result.excludedWarmupCount, 2);
    assert.deepEqual(result.invocationOrder.filter(row => !row.warmup).map(row => row.engine),
      ["candidate", "dot", "dot", "candidate", "candidate", "dot"]);
    assert.deepEqual(result.invocationOrder.filter(row => row.warmup).map(row => row.engine), ["candidate", "dot"]);
    assert.equal(result.timings.candidate.count, 3); assert.equal(result.timings.dot.count, 3);
    assert.equal(result.pairedRatios.length, 3); assert.ok(result.pairedRatios.every(ratio => Number.isFinite(ratio) && ratio > 0));
    assert.deepEqual(result.checks, { candidateMatchesAcceptedGeometry: true, dotMatchesOwnFrozenGeometry: true,
      liveMeasuredInputMatchesAccepted: true, allCandidateStatsIdentical: true, sourceInputsImmutable: true, distinctWasmInstances: true });
    assert.equal(phases.filter(p => p === "initialize-candidate-wasm").length, 1);
    assert.equal(phases.filter(p => p === "initialize-dot-wasm").length, 1);
    assert.equal(phases.filter(p => p.startsWith("layout-api-")).length, 8);
    for (const row of [...result.rawSamples, ...result.excludedWarmups]) {
      const candidate = row.engine === "candidate";
      assert.equal(row.geometryHash, candidate ? data.candidateGeometryHash : data.dotGeometryHash);
      assert.equal(row.projectionHash, candidate ? data.measurementDotHash : data.expectedDotHash);
      assert.equal(row.inputImmutable, true); assert.equal(row.apiMs, row.stagesMs.total);
      assert.ok(row.apiMs >= row.stagesMs.candidateLayout);
      if (candidate) { assert.equal(row.measurementIdentity, true); assert.equal(row.allStatsIdentical, true); }
    }
    const samples = (await readFile(join(output, "samples.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(samples, result.rawSamples);
    const persisted = JSON.parse(await readFile(join(output, "result.json"), "utf8"));
    assert.deepEqual(persisted.checks, result.checks); assert.deepEqual(persisted.invocationOrder, result.invocationOrder);
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("capture refuses a shared WASM instance before any sample starts", async () => {
  const shared = { graphvizVersion: "16.1.0", render() { assert.fail("Shared instances must not render"); } };
  const phases = []; let calls = 0;
  await assert.rejects(captureProviderCase({ graphvizVersion: shared.graphvizVersion }, {
    instanceFactory: async () => { calls++; return shared; },
    layout() { assert.fail("Shared instances must not reach candidate layout"); }, phase: value => phases.push(value)
  }), error => error.code === "AIG_PROVIDER_ISOLATION");
  assert.equal(calls, 2); assert.deepEqual(phases, ["import-candidate", "initialize-candidate-wasm", "initialize-dot-wasm"]);
});

test("real provider Worker rejects measurement drift with scoped original error and one JSONL failure", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-provider-drift-"));
  try {
    const data = await providerDefinition(output); data.expectedMeasuredHash = "0".repeat(64);
    const result = await providerWorker(data);
    const details = assertProviderFailure(result, data, "AIG_PROVIDER_MEASUREMENT_DRIFT", "verify-warmup-0-candidate");
    assert.match(details.error.stack, /aig_provider_performance[\\/]worker\.mjs/);
    assert.equal(await readFile(join(output, "samples.jsonl"), "utf8"), "");
    assert.equal(await readFile(join(output, "warmups.jsonl"), "utf8"), "");
    await assert.rejects(readFile(join(output, "result.json")), { code: "ENOENT" });
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("real provider Worker retains an original candidate layout stack and cause", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-provider-layout-error-"));
  try {
    const data = await providerDefinition(output), moduleDirectory = join(output, "candidate"); await mkdir(moduleDirectory);
    await writeFile(join(moduleDirectory, "layout.mjs"), `export function layoutMeasuredDag() {
      const cause = new Error("provider original cause");
      throw Object.assign(new Error("provider original layout failure", { cause }), { code: "TEST_PROVIDER_LAYOUT", diagnostic: { stage: "layout" } });
    }\n`);
    data.candidateModuleDir = moduleDirectory;
    const result = await providerWorker(data);
    const details = assertProviderFailure(result, data, "TEST_PROVIDER_LAYOUT", "layout-api-warmup-0-candidate");
    assert.equal(details.error.message, "provider original layout failure");
    assert.match(details.error.stack, /candidate[\\/]layout\.mjs/);
    assert.equal(details.error.cause.message, "provider original cause");
    assert.match(details.error.cause.stack, /candidate[\\/]layout\.mjs/);
    assert.equal(result.error.cause.message, "provider original cause");
    assert.equal(await readFile(join(output, "warmups.jsonl"), "utf8"), "");
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("the real Worker watchdog covers the whole API and attributes a stalled layout after WASM initialization", async () => {
  const output = await mkdtemp(join(tmpdir(), "aig-provider-timeout-"));
  try {
    const data = await providerDefinition(output), moduleDirectory = join(output, "candidate"); await mkdir(moduleDirectory);
    // Leave startup/WASM a generous per-phase allowance, then exceed that
    // allowance finitely inside the synchronous API. A late error must not
    // replace the timeout or emit a duplicate failure after termination.
    await writeFile(join(moduleDirectory, "layout.mjs"), `export function layoutMeasuredDag() {
      const stop = performance.now() + 2500;
      while (performance.now() < stop) {}
      throw new Error("late error after API deadline");
    }\n`);
    data.candidateModuleDir = moduleDirectory;
    const phases = [], result = await providerWorker(data, { timeoutMs: 1500, onPhase: phase => phases.push(phase) });
    assertProviderFailure(result, data, "AIG_PROVIDER_PERFORMANCE_TIMEOUT", "layout-api-warmup-0-candidate");
    assert.ok(phases.includes("initialize-candidate-wasm") && phases.includes("initialize-dot-wasm"));
    assert.ok(phases.includes("prepare-warmup-0-candidate"));
    assert.equal(result.error.name, "TimeoutError");
    assert.equal(await readFile(join(output, "warmups.jsonl"), "utf8"), "");
    await assert.rejects(readFile(join(output, "result.json")), { code: "ENOENT" });
  } finally { await rm(output, { recursive: true, force: true }); }
});
