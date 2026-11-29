import { parentPort, workerData } from "node:worker_threads";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { layoutMeasuredDag } from "./layout.mjs";
import { createMeasuredDag } from "./measurement.mjs";
import { evaluateCurveQuality } from "./quality.mjs";
import { verifyGeometry, verifyScene, sampleSummary, sha256, hashJson } from "../aig_dot_baseline/validation.mjs";
import { analyzeAig } from "../../../src/domains/aig/aig_analysis.js";
import { projectAigDot } from "../../../src/domains/aig/aig_projection.js";
import { createAigScene } from "../../../src/domains/aig/aig_scene.js";
import { graphvizJsonToGeometry } from "../../../src/layout/graphviz_geometry.js";
import { renderSvgScene } from "../../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../../src/render/svgExport.js";
import { serializeWorkerError } from "../../../src/foundation/worker_error.js";
import { sanitizeLogDetails } from "../../../src/foundation/log_details.js";
import { experimentWorkProfile, experimentQualityCapacity } from "./work_profiles.mjs";

let sequence = 0;
const phase = name => parentPort.postMessage({ type: "phase", phase: name, sequence: ++sequence });
const save = (name, value) => writeFile(join(workerData.output, name), JSON.stringify(value, null, 2) + "\n");
// Fixed offline evaluation capacity, shared by both engines. Initial lower
// screening budgets remain archived in adder_v02; this does not alter layout.
let qualityOptions;
const corridorOptionKeys = ["maxDotCorridorWork", "maxDotCorridorRouteWork", "dotCorridorProofDepth",
  "dotCorridorMaxGates", "dotCorridorInset", "dotCorridorCornerReserve", "maxDotRankSearchWork",
  "dotRankIterationsPerNode", "dotSourceReorderPolicy", "dotCoordinateTraversal", "dotCorridorEndpointPolicy"];
const corridorOptions = definition => ({ ...experimentWorkProfile(definition.workProfile), ...Object.fromEntries(corridorOptionKeys
  .filter(key => definition[key] !== undefined).map(key => [key, definition[key]])) });
try { parentPort.postMessage({ type: "result", result: await capture(workerData) }); }
catch (error) { parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) }); }

async function capture(definition) {
  phase("prepare-measurement");
  qualityOptions = experimentQualityCapacity(definition.workProfile);
  if (!definition.measurementDirectory) throw experimentError("AIG_FAST_MEASUREMENT_UNAVAILABLE",
    "No completed frozen view supplies node measurements", { caseId: definition.id, viewStyle: definition.viewStyle });
  const artifacts = verifiedArtifacts();
  const baselineJson = name => artifacts.json(definition.baselineDirectory, name);
  const model = await baselineJson("model.json");
  const request = await baselineJson("request.json");
  const dot = await artifacts.text(definition.baselineDirectory, "input.dot");
  checkRequest(request, definition.id, definition.viewStyle);
  if (sha256(dot) !== request.dotSha256 || projectAigDot(model, request.presentation) !== dot) {
    throw experimentError("AIG_FAST_BASELINE_REQUEST_MISMATCH", "Frozen model, presentation and DOT disagree",
      { caseId: definition.id, viewStyle: definition.viewStyle });
  }
  const referenceOutcome = await baselineJson("outcome.json");
  checkOutcome(referenceOutcome, definition.id, definition.viewStyle);
  const measurementRequest = await artifacts.json(definition.measurementDirectory, "request.json");
  checkRequest(measurementRequest, definition.id, measurementRequest.definition?.viewStyle);
  const measurementOutcome = await artifacts.json(definition.measurementDirectory, "outcome.json");
  checkOutcome(measurementOutcome, definition.id, measurementRequest.definition.viewStyle);
  if (measurementOutcome.status !== "completed") throw experimentError("AIG_FAST_MEASUREMENT_UNAVAILABLE",
    "Selected measurement view did not complete", { caseId: definition.id, measurementStatus: measurementOutcome.status });
  if (measurementRequest.inputSha256 !== request.inputSha256 || measurementRequest.levelSha256 !== request.levelSha256) {
    throw experimentError("AIG_FAST_BASELINE_REQUEST_MISMATCH", "Measurement view belongs to a different input",
      { caseId: definition.id });
  }
  const measurementGeometry = await artifacts.json(definition.measurementDirectory, "geometry.json");
  checkGeometryHash(measurementGeometry, measurementOutcome.geometrySha256, "measurement");
  const measured = createMeasuredDag(model, measurementGeometry);
  const inputHash = hashJson(measured);
  await save("measured.json", measured);
  const samples = [], phaseSamples = [];
  let reference;
  for (let i = 0; i <= definition.repeats; i++) {
    phase(i ? `candidate-warm-${i}` : "candidate-cold");
    const start = performance.now();
    const result = layoutMeasuredDag(measured, { viewStyle: definition.viewStyle, ...corridorOptions(definition),
      ...(definition.sweeps !== undefined && { sweeps: definition.sweeps }),
      ...(definition.routingPolicy && { routingPolicy: definition.routingPolicy }),
      ...(definition.portalPolicy && { portalPolicy: definition.portalPolicy }),
      ...(definition.tautCornerRadius !== undefined && { tautCornerRadius: definition.tautCornerRadius }),
      ...(definition.coordinatePolicy && { coordinatePolicy: definition.coordinatePolicy }),
      ...(definition.dotCoordinateIterationsPerNode !== undefined && { dotCoordinateIterationsPerNode: definition.dotCoordinateIterationsPerNode }),
      ...(definition.dotCoordinateSearchSize !== undefined && { dotCoordinateSearchSize: definition.dotCoordinateSearchSize }),
      ...(definition.maxDotCoordinateSearchWork !== undefined && { maxDotCoordinateSearchWork: definition.maxDotCoordinateSearchWork }),
      ...(definition.endpointClearance !== undefined && { endpointClearance: definition.endpointClearance }),
      ...(definition.orderingPolicy && { orderingPolicy: definition.orderingPolicy }),
      ...(definition.transposePasses !== undefined && { transposePasses: definition.transposePasses }),
      ...(definition.attachmentPolicy && { attachmentPolicy: definition.attachmentPolicy }),
      ...(definition.logicRankPolicy && { logicRankPolicy: definition.logicRankPolicy }) });
    samples.push(performance.now() - start);
    phaseSamples.push(result.timingsMs);
    verifyGeometry(model, result.geometry, definition.viewStyle);
    if (!reference) reference = result;
    else assert.deepEqual(result.geometry, reference.geometry, "Candidate repeated geometry changed");
  }
  assert.equal(hashJson(measured), inputHash, "Candidate mutated measured input");
  phase("candidate-permutation");
  const permuted = { ...measured, nodes: [...measured.nodes].reverse(), edges: [...measured.edges].reverse() };
  assert.deepEqual(layoutMeasuredDag(permuted, { viewStyle: definition.viewStyle, ...corridorOptions(definition),
    ...(definition.sweeps !== undefined && { sweeps: definition.sweeps }),
    ...(definition.routingPolicy && { routingPolicy: definition.routingPolicy }),
    ...(definition.portalPolicy && { portalPolicy: definition.portalPolicy }),
    ...(definition.tautCornerRadius !== undefined && { tautCornerRadius: definition.tautCornerRadius }),
    ...(definition.coordinatePolicy && { coordinatePolicy: definition.coordinatePolicy }),
    ...(definition.dotCoordinateIterationsPerNode !== undefined && { dotCoordinateIterationsPerNode: definition.dotCoordinateIterationsPerNode }),
    ...(definition.dotCoordinateSearchSize !== undefined && { dotCoordinateSearchSize: definition.dotCoordinateSearchSize }),
    ...(definition.maxDotCoordinateSearchWork !== undefined && { maxDotCoordinateSearchWork: definition.maxDotCoordinateSearchWork }),
    ...(definition.endpointClearance !== undefined && { endpointClearance: definition.endpointClearance }),
    ...(definition.orderingPolicy && { orderingPolicy: definition.orderingPolicy }),
    ...(definition.transposePasses !== undefined && { transposePasses: definition.transposePasses }),
    ...(definition.attachmentPolicy && { attachmentPolicy: definition.attachmentPolicy }),
    ...(definition.logicRankPolicy && { logicRankPolicy: definition.logicRankPolicy }) }).geometry,
    reference.geometry, "Candidate depends on input array order");
  await save("geometry.json", reference.geometry);
  phase("candidate-quality");
  const quality = evaluateCurveQuality(reference.geometry, qualityOptions);
  await save("quality.json", quality);
  phase("candidate-scene");
  const scene = createAigScene(model, analyzeAig(model), reference.geometry, request.presentation);
  const checks = { ...verifyGeometry(model, reference.geometry, definition.viewStyle), ...verifyScene(model, scene) };
  await writeFile(join(definition.output, "scene.svg"), createStandaloneSvg(renderSvgScene(scene)));
  const candidateResult = { id: definition.id, viewStyle: definition.viewStyle,
    workProfile: definition.workProfile ?? 'bounded',
    provider: "aig-layered-experiment-v1", measurement: measured.measurement,
    measurementDirectory: definition.measurementDirectory, measurementSha256: inputHash,
    graphvizVersion: definition.graphvizVersion, sourceSha256: request.inputSha256, dotSha256: request.dotSha256,
    stats: reference.stats, quality,
    timingsMs: { layoutCold: samples[0], layoutWarm: sampleSummary(samples.slice(1)), phaseSamples },
    checks: { ...checks, permutationGeometry: true, repeatGeometry: true, inputImmutable: true },
    bounds: reference.geometry.bounds, geometrySha256: hashJson(reference.geometry),
    baselineArtifacts: artifacts.provenance(),
    limitations: ["Candidate timing starts from measured nodes; font measurement is excluded. Graphviz render includes measurement and JSON output.",
      "Quality metrics approximate curves at declared tolerance; visual review and browser acceptance remain separate.",
      "A faster candidate that fails visual quality is not an accepted replacement."] };
  // Preserve completed candidate evidence even if the optional reference work
  // fails or the parent terminates this Worker on a reference phase timeout.
  await save("candidate_result.json", candidateResult);
  let baselineQuality = null, baselineTimings = null, frozenGeometry;
  const referenceWarnings = [], referenceGeometryHashes = [];
  if (referenceOutcome.status === "completed") {
    phase("reference-quality");
    frozenGeometry = await baselineJson("geometry.json");
    checkGeometryHash(frozenGeometry, referenceOutcome.geometrySha256, "reference");
    verifyGeometry(model, frozenGeometry, definition.viewStyle);
    baselineQuality = evaluateCurveQuality(frozenGeometry, qualityOptions);
    await save("reference_quality.json", baselineQuality);
    await writeFile(join(definition.output, "reference.svg"), await artifacts.text(definition.baselineDirectory, "scene.svg"));
  }
  if (definition.remeasureReference) {
    phase("reference-initialize");
    if (!frozenGeometry) throw experimentError("AIG_FAST_REFERENCE_UNAVAILABLE", "Reference remeasurement requires completed frozen geometry");
    const { instance } = await import("../../../src/platform/graphviz_vendor.js");
    const viz = await instance();
    assert.equal(viz.graphvizVersion, definition.graphvizVersion);
    const timings = [];
    const nodeLabels = new Map(model.nodes.map(node => [node.id, node.label]));
    for (let i = 0; i <= definition.repeats; i++) {
      phase(i ? `reference-warm-${i}` : "reference-cold");
      const start = performance.now();
      const raw = viz.render(dot, { engine: "dot", format: "json" });
      if (raw.status !== "success") throw new Error(raw.errors.map(error => error.message).join("\n"));
      const parsed = JSON.parse(raw.output);
      timings.push(performance.now() - start);
      // Geometry validation and warning capture occur outside the render+parse clock.
      phase(i ? `reference-validation-warm-${i}` : "reference-validation-cold");
      if (raw.errors.length) referenceWarnings.push({ invocation: i ? `warm-${i}` : "cold",
        warnings: sanitizeLogDetails(raw.errors.map(error => error.message)) });
      const geometry = graphvizJsonToGeometry(parsed, { nodeLabels });
      verifyGeometry(model, geometry, definition.viewStyle);
      checkGeometryHash(geometry, referenceOutcome.geometrySha256, "remeasured-reference");
      referenceGeometryHashes.push(hashJson(geometry));
    }
    baselineTimings = { engineCold: timings[0], engineWarm: sampleSummary(timings.slice(1)) };
  }
  const result = { ...candidateResult, baselineArtifacts: artifacts.provenance(),
    baseline: { directory: definition.baselineDirectory, status: referenceOutcome.status,
      error: referenceOutcome.error || null, quality: baselineQuality,
      timingsMs: baselineTimings || referenceOutcome.timingsMs, timingSource: baselineTimings ? "remeasured" : "frozen-baseline",
      engineWarnings: baselineTimings ? referenceWarnings : referenceOutcome.engineWarnings || [],
      remeasurementChecks: baselineTimings ? { geometryIdentity: true, geometryHashes: referenceGeometryHashes } : null } };
  await save("result.json", result);
  return result;
}

function experimentError(code, message, diagnostic = {}, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }),
    { name: "AigFastExperimentError", code, diagnostic });
}
function checkRequest(request, id, viewStyle) {
  if (!["standard", "abc"].includes(viewStyle) || request.definition?.id !== id ||
      request.definition?.viewStyle !== viewStyle || request.presentation?.viewStyle !== viewStyle) {
    throw experimentError("AIG_FAST_BASELINE_REQUEST_MISMATCH", "Frozen request case or view does not match",
      { caseId: id, viewStyle });
  }
}
function checkOutcome(outcome, id, viewStyle) {
  if (outcome.id !== id || outcome.viewStyle !== viewStyle) throw experimentError("AIG_FAST_BASELINE_REQUEST_MISMATCH",
    "Frozen outcome case or view does not match", { caseId: id, viewStyle });
}
function checkGeometryHash(geometry, expected, geometryRole) {
  if (hashJson(geometry) !== expected) throw experimentError("AIG_FAST_REFERENCE_GEOMETRY_MISMATCH",
    "Geometry differs from the frozen outcome", { geometryRole });
}
function verifiedArtifacts() {
  const manifests = new Map(), cache = new Map();
  async function text(directory, name) {
    const path = resolve(directory, name);
    if (cache.has(path)) return cache.get(path);
    const root = dirname(resolve(directory)), key = relative(root, path).replaceAll("\\", "/");
    try {
      if (!manifests.has(root)) {
        const bytes = await readFile(join(root, "artifacts.sha256.json"));
        manifests.set(root, { hashes: JSON.parse(bytes), sha256: sha256(bytes), consumed: {} });
      }
      const manifest = manifests.get(root), expected = manifest.hashes[key];
      if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Artifact has no frozen SHA-256 entry");
      const bytes = await readFile(path), actual = sha256(bytes);
      if (actual !== expected) throw new Error("Artifact SHA-256 differs from the frozen manifest");
      manifest.consumed[key] = actual;
      const value = bytes.toString("utf8");
      cache.set(path, value);
      return value;
    } catch (error) {
      throw experimentError("AIG_FAST_BASELINE_ARTIFACT_INVALID", `Frozen artifact validation failed: ${key}`,
        { artifact: key }, error);
    }
  }
  return { text, json: async (directory, name) => JSON.parse(await text(directory, name)),
    provenance: () => [...manifests].map(([directory, manifest]) => ({ directory,
      manifestSha256: manifest.sha256, consumed: { ...manifest.consumed } })) };
}
