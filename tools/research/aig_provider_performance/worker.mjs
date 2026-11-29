import { parentPort, workerData, threadId, isMainThread } from "node:worker_threads";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { instance } from "../../../src/platform/graphviz_vendor.js";
import { serializeWorkerError } from "../../../src/foundation/worker_error.js";
import { deepHash } from "../aig_fast_layout/performance.mjs";
import { verifyGeometry, sampleSummary } from "../aig_dot_baseline/validation.mjs";
import { runProviderPipeline } from "./pipeline.mjs";

const fail = (code, message, diagnostic = {}) => Object.assign(new Error(message), {
  name: "AigProviderPerformanceError", code, diagnostic
});

export async function captureProviderCase(data, dependencies = {}) {
  const { phase = () => {}, instanceFactory = instance } = dependencies;
  const started = performance.now();
  phase("import-candidate");
  const layout = dependencies.layout || (await import(pathToFileURL(join(data.candidateModuleDir, "layout.mjs")).href)).layoutMeasuredDag;
  const engines = {}, initializeMs = {};
  for (const engine of ["candidate", "dot"]) {
    phase(`initialize-${engine}-wasm`);
    const time = performance.now(); engines[engine] = await instanceFactory(); initializeMs[engine] = performance.now() - time;
    if (engines[engine].graphvizVersion !== data.graphvizVersion) throw fail("AIG_PROVIDER_VENDOR", "Running Graphviz version differs from the pinned vendor", { engine });
  }
  if (engines.candidate === engines.dot) throw fail("AIG_PROVIDER_ISOLATION", "Each provider needs its own WASM instance");
  const raw = [], warmups = [], invocationOrder = [], warnings = [];
  for (const name of ["samples.jsonl", "warmups.jsonl"]) await writeFile(join(data.output, name), "");
  async function sample(engine, iteration, warmup) {
    const invocation = `${warmup ? "warmup" : "sample"}-${iteration}-${engine}`;
    phase(`prepare-${invocation}`);
    const input = structuredClone({ model: data.model, presentation: data.presentation,
      measurementPresentation: data.measurementPresentation, layoutOptions: data.layoutOptions });
    const memoryBefore = process.memoryUsage();
    invocationOrder.push({ engine, iteration, warmup });
    // A single watchdog phase covers the WHOLE API. Internal clocks cannot
    // reset a candidate's allowance between full-dot acquisition and layout.
    phase(`layout-api-${invocation}`);
    const result = runProviderPipeline(engine, input, { viz: engines[engine], layout });
    const memoryAfterApi = process.memoryUsage();
    phase(`verify-${invocation}`);
    for (const [field, expected] of [["model", data.modelHash], ["presentation", data.presentationHash],
      ["measurementPresentation", data.measurementPresentationHash], ["layoutOptions", data.optionsHash]]) {
      if (deepHash(input[field]) !== expected) throw fail("AIG_PROVIDER_MUTATION", "Provider mutated an input", { engine, field });
    }
    const projectionHash = deepHash(result.dot), expectedProjection = engine === "candidate" ? data.measurementDotHash : data.expectedDotHash;
    if (projectionHash !== expectedProjection) throw fail("AIG_PROVIDER_PROJECTION", "Generated projection differs from the frozen request", { engine });
    if (engine === "candidate") {
      if (deepHash(result.measured) !== data.expectedMeasuredHash) throw fail("AIG_PROVIDER_MEASUREMENT_DRIFT", "Live acquisition changed the accepted measured input");
      if (deepHash(result.stats) !== data.acceptedStatsHash) throw fail("AIG_PROVIDER_STATS_DRIFT", "Candidate changed accepted search decisions, work or options");
    }
    verifyGeometry(data.model, result.geometry, data.viewStyle);
    const geometryHash = deepHash(result.geometry), expectedGeometry = engine === "candidate" ? data.candidateGeometryHash : data.dotGeometryHash;
    if (geometryHash !== expectedGeometry) throw fail("AIG_PROVIDER_GEOMETRY_DRIFT", "Provider differs from its frozen geometry", { engine, expectedGeometry, geometryHash });
    if (!Object.values(result.timingsMs).every(value => Number.isFinite(value) && value >= 0)) throw fail("AIG_PROVIDER_TIMINGS", "Provider returned invalid timings");
    if (result.warnings?.length) warnings.push({ invocation, warnings: result.warnings });
    const record = { caseId: data.id, viewStyle: data.viewStyle, engine, iteration, warmup, invocation,
      apiMs: result.timingsMs.total, stagesMs: result.timingsMs, coreTimingsMs: result.coreTimingsMs || null,
      geometryHash, projectionHash, inputImmutable: true,
      ...(engine === "candidate" ? { measurementIdentity: true, allStatsIdentical: true, work: result.stats.work } : {}),
      memoryBefore, memoryAfterApi, memoryAfterVerification: process.memoryUsage() };
    (warmup ? warmups : raw).push(record);
    phase(`persist-${invocation}`);
    await appendFile(join(data.output, warmup ? "warmups.jsonl" : "samples.jsonl"), JSON.stringify(record) + "\n");
  }
  for (let i = 0; i < data.warmups; i++) for (const engine of ["candidate", "dot"]) await sample(engine, i, true);
  for (let i = 0; i < data.repeats; i++) for (const engine of i % 2 ? ["dot", "candidate"] : ["candidate", "dot"]) await sample(engine, i, false);
  phase("summarize");
  const timings = Object.fromEntries(["candidate", "dot"].map(engine => [engine, sampleSummary(raw.filter(row => row.engine === engine).map(row => row.apiMs))]));
  const stagesMs = Object.fromEntries(["candidate", "dot"].map(engine => [engine, Object.fromEntries(
    Object.keys(raw.find(row => row.engine === engine).stagesMs).map(key => [key,
      sampleSummary(raw.filter(row => row.engine === engine).map(row => row.stagesMs[key]))]))]));
  const result = { id: data.id, viewStyle: data.viewStyle, schema: "aig-provider-api-performance.v1", threadId,
    graphvizVersion: data.graphvizVersion, initializeMs, sampleCount: raw.length, excludedWarmupCount: warmups.length,
    timings, stagesMs, invocationOrder, rawSamples: raw, excludedWarmups: warmups, warnings,
    pairedRatios: Array.from({ length: data.repeats }, (_, iteration) => {
      const rows = raw.filter(row => row.iteration === iteration);
      return rows.find(row => row.engine === "dot").apiMs / rows.find(row => row.engine === "candidate").apiMs;
    }),
    checks: { candidateMatchesAcceptedGeometry: true, dotMatchesOwnFrozenGeometry: true,
      liveMeasuredInputMatchesAccepted: true, allCandidateStatsIdentical: true, sourceInputsImmutable: true,
      distinctWasmInstances: true },
    timingScope: "Same model-to-curve-geometry API. Candidate includes live FULL Graphviz acquisition from its frozen measurement view and own layout; dot includes projection, render, parse and geometry conversion. No file/measurement/result cache; initialization, input clone, validation and IO excluded for both.",
    memoryScope: "Separate WASM instances; shared JS Worker heap and process RSS. No per-provider peak-memory claim.",
    workerTotalWallMs: performance.now() - started };
  await writeFile(join(data.output, "result.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}

if (!isMainThread && parentPort) {
  let sequence = 0;
  try { parentPort.postMessage({ type: "result", result: await captureProviderCase(workerData, {
    phase: name => parentPort.postMessage({ type: "phase", phase: name, sequence: ++sequence }) }) }); }
  catch (error) { parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) }); }
}
