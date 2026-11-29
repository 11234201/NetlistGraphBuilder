// Research-only model -> curve-geometry comparison. Candidate acquisition is
// live full Graphviz, as required to preserve the accepted measurement exactly.
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { resolve, dirname, basename, join, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { cpus, platform, release, loadavg, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { runCaseWorker } from "../aig_dot_baseline/worker_runner.mjs";
import { sha256, hashJson } from "../aig_dot_baseline/validation.mjs";
import { deepHash } from "../aig_fast_layout/performance.mjs";
import { projectAigDot } from "../../../src/domains/aig/aig_projection.js";
import { createProcessLog, writeProcessLogSafely } from "../../../src/app/processLog.js";
import { serializeWorkerError } from "../../../src/foundation/worker_error.js";

const self = fileURLToPath(import.meta.url);
const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const schema = "aig-provider-performance.v1";
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const json = value => JSON.stringify(value, null, 2) + "\n";
const fail = (code, message, diagnostic = {}) => Object.assign(new Error(message), {
  name: "AigProviderPerformanceError", code, diagnostic
});
const epflCases = Object.freeze(["epfl-adder", "epfl-bar", "epfl-cavlc", "epfl-ctrl", "epfl-dec",
  "epfl-i2c", "epfl-int2float", "epfl-priority", "epfl-router"]);
const argumentCode = "AIG_PROVIDER_PERFORMANCE_ARGUMENT";

export function parseProviderPerformanceArgs(args) {
  const value = { cases: [], views: [], referenceOverrides: {}, repeats: 3, warmups: 1, timeoutMs: 180000 };
  const seen = new Set();
  const names = { "--accepted": "accepted", "--dot-baseline": "dotBaseline", "--candidate-module-dir": "candidateModuleDir",
    "--candidate-freeze-manifest": "candidateFreezeManifest", "--output": "output",
    "--repeats": "repeats", "--warmups": "warmups", "--timeout-ms": "timeoutMs" };
  for (let i = 0; i < args.length; i++) {
    const key = args[i], item = args[++i];
    if (!item || item.startsWith("--")) throw fail(argumentCode, `Missing value for ${key}`);
    if (key === "--case") value.cases.push(item);
    else if (key === "--view") value.views.push(item);
    else if (key === "--reference-override") {
      const at = item.indexOf("="), identity = item.slice(0, at), directory = item.slice(at + 1);
      if (at < 1 || !directory || !/^[a-z0-9_-]+--(?:standard|abc)$/.test(identity)
        || Object.hasOwn(value.referenceOverrides, identity)) throw fail(argumentCode, "Invalid or duplicate reference override: expected case--view=/absolute/directory");
      value.referenceOverrides[identity] = resolve(directory);
    } else if (names[key]) {
      const name = names[key];
      if (seen.has(key)) throw fail(argumentCode, `Duplicate argument: ${key}`);
      seen.add(key);
      value[name] = ["repeats", "warmups", "timeoutMs"].includes(name) ? (/^\d+$/.test(item) ? Number(item) : NaN) : resolve(item);
    } else throw fail(argumentCode, `Unknown argument: ${key}`);
  }
  return normalizeOptions(value);
}

function normalizeOptions(requested) {
  const value = { cases: [], views: [], referenceOverrides: {}, repeats: 3, warmups: 1, timeoutMs: 180000, ...requested };
  for (const key of ["accepted", "dotBaseline", "candidateModuleDir", "candidateFreezeManifest", "output"]) {
    if (typeof value[key] !== "string" || !value[key]) throw fail(argumentCode, `Required argument: ${key}`);
    value[key] = resolve(value[key]);
  }
  for (const [key, low, high] of [["repeats", 1, 20], ["warmups", 1, 10], ["timeoutMs", 50, 3600000]]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < low || value[key] > high) throw fail(argumentCode, `Invalid ${key}`);
  }
  if (!Array.isArray(value.cases) || !Array.isArray(value.views)) throw fail(argumentCode, "Case/view selections must be arrays");
  if (!value.cases.length) value.cases = [...epflCases];
  if (!value.views.length) value.views = ["standard", "abc"];
  if (value.cases.some(id => typeof id !== "string" || !/^[a-z0-9_-]+$/.test(id))
    || value.views.some(view => !["standard", "abc"].includes(view))) throw fail(argumentCode, "Invalid case/view");
  value.cases = [...new Set(value.cases)].sort(compare);
  value.views = [...new Set(value.views)].sort(compare);
  if (!value.referenceOverrides || typeof value.referenceOverrides !== "object" || Array.isArray(value.referenceOverrides)) throw fail(argumentCode, "Invalid reference overrides");
  value.referenceOverrides = Object.fromEntries(Object.entries(value.referenceOverrides).map(([key, directory]) => {
    if (!/^[a-z0-9_-]+--(?:standard|abc)$/.test(key) || typeof directory !== "string" || !directory) throw fail(argumentCode, "Invalid reference override");
    return [key, resolve(directory)];
  }));
  return value;
}

async function frozen(directory) {
  const bytes = await readFile(join(directory, "artifacts.sha256.json")), hashes = JSON.parse(bytes), consumed = {};
  async function read(name, parseJson = true) {
    const path = resolve(directory, name), local = relative(directory, path);
    if (!local || local.startsWith("..") || isAbsolute(local)) throw fail("AIG_PROVIDER_PERFORMANCE_ARTIFACT", "Artifact escapes frozen directory", { directory, artifact: name });
    const data = await readFile(path), digest = sha256(data);
    if (!Object.hasOwn(hashes, name) || hashes[name] !== digest) throw fail("AIG_PROVIDER_PERFORMANCE_ARTIFACT", "Frozen artifact hash mismatch or missing entry", { directory, artifact: name });
    consumed[name] = digest;
    return parseJson ? JSON.parse(data) : data;
  }
  return { read, provenance: () => ({ directory, manifestSha256: sha256(bytes), consumed: { ...consumed } }),
    async recheck() {
      if (sha256(await readFile(join(directory, "artifacts.sha256.json"))) !== sha256(bytes)) throw fail("AIG_PROVIDER_PERFORMANCE_ARTIFACT_CHANGED", "Frozen artifact manifest changed during capture", { directory });
      for (const name of Object.keys(consumed)) await read(name, false);
    } };
}

async function fingerprint(directory) {
  const files = {};
  async function walk(path) {
    for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))) {
      if ([".git", "node_modules", "dc_runs"].includes(item.name)) continue;
      const target = join(path, item.name);
      if (item.isDirectory()) await walk(target);
      else if (item.isFile()) files[relative(directory, target).replaceAll("\\", "/")] = sha256(await readFile(target));
      else throw fail("AIG_PROVIDER_PERFORMANCE_MODULE", "Candidate source must contain regular files/directories only", { file: target });
    }
  }
  await walk(directory);
  if (!files["layout.mjs"] || !files["measurement.mjs"]) throw fail("AIG_PROVIDER_PERFORMANCE_MODULE", "Candidate directory lacks layout/measurement modules");
  return { directory, files, sha256: deepHash(files) };
}

function verifyRequest(model, dotBytes, request, id, viewStyle) {
  if (request.definition?.id !== id || request.definition?.viewStyle !== viewStyle || request.presentation?.viewStyle !== viewStyle
    || request.dotSha256 !== sha256(dotBytes) || projectAigDot(model, request.presentation) !== dotBytes.toString("utf8")) {
    throw fail("AIG_PROVIDER_PERFORMANCE_REQUEST", "Frozen model, presentation and DOT disagree", { id, viewStyle });
  }
}

function verifyFreeze(candidateCode, freezeManifest) {
  const expected = freezeManifest.variants?.candidate;
  if (freezeManifest.schema !== "aig-fast-paired-performance.v1" || !expected?.files
    || Object.keys(expected.files).length !== 48 || expected.sha256 !== deepHash(expected.files)
    || candidateCode.sha256 !== expected.sha256 || deepHash(candidateCode.files) !== deepHash(expected.files)) {
    throw fail("AIG_PROVIDER_PERFORMANCE_FREEZE", "Candidate source does not match the complete frozen P1 48-file fingerprint", {
      expectedHash: expected?.sha256, actualHash: candidateCode.sha256, actualFileCount: Object.keys(candidateCode.files).length
    });
  }
}

// Only the coordinator reads accepted measurements/reference geometry. Workers
// receive immutable inputs and expected hashes, never frozen measured values.
export async function runProviderPerformance(requested, dependencies = {}) {
  const root = dependencies.root || projectRoot;
  const log = dependencies.log || createProcessLog({ capacity: 20 });
  const emit = dependencies.stdout || (line => process.stdout.write(line));
  const emitError = dependencies.stderr || (line => process.stderr.write(line));
  const start = performance.now();
  let options, created = false, context = { workerPhase: "arguments", caseId: null, viewStyle: null };
  const save = (name, value) => writeFile(join(options.output, name), json(value));
  try {
    options = Array.isArray(requested) ? parseProviderPerformanceArgs(requested) : normalizeOptions(requested);
    context.workerPhase = "exclusive-output";
    await mkdir(dirname(options.output), { recursive: true });
    await mkdir(options.output); created = true;
    const environment = { node: process.version, execArgv: process.execArgv, cpu: cpus()[0]?.model,
      cpuCount: cpus().length, platform: platform(), release: release(), totalMemoryBytes: totalmem(), loadAverage: loadavg() };
    const policy = {
      apiBoundary: "Immutable AIG model plus selected presentation to complete curve-geometry.v1. Imports/WASM initialization, validation, cloning and I/O excluded and separately recorded; no quality evaluator in the timed API.",
      candidateClock: "Current hybrid API model-to-geometry: live full-dot acquisition using the accepted measurementDirectory presentation, curve-geometry conversion, createMeasuredDag, then frozen P1 layoutMeasuredDag. The entire acquisition cost is included every sample; candidate core is also reported separately.",
      candidateDependency: "Candidate still depends on a complete production Graphviz layout to reproduce accepted measurements. This is neither node-only measurement nor a fully independent backend. No cached or frozen measured input is passed to a Worker.",
      dotClock: "Same immutable model and selected presentation: projectAigDot, production Graphviz dot/JSON render and JSON.parse, then graphvizJsonToGeometry with canonical labels.",
      pairing: "A=candidate, B=Graphviz. Stable case/view order; one persistent real Worker per case; excluded serial A/B warmup round(s), then strictly serial AB/BA alternating measured rounds.",
      wasmIsolation: "Two separately initialized Graphviz instances per Worker, one for candidate acquisition and one for dot. Initialization is excluded and recorded; each engine receives its own warmup and cache.",
      verification: "Every invocation must reproduce its entire frozen geometry deepHash; candidate fresh measurement and complete deterministic stats must also match accepted hashes. Hashing/verification follows the API timer.",
      timeout: "One phase/deadline covers each whole model-to-geometry API call, including candidate acquisition and core. Verification is a separate phase. New independent diagnosis does not replace or erase original frozen timeout outcomes.",
      originalFrozenDeadlineMs: 20000, newPerApiDeadlineMs: options.timeoutMs,
      memoryScope: "Both engines share one Worker JS heap and process; RSS/resourceUsage include the coordinator and preceding cases. Snapshots are context, not attributable per-engine peaks; no memory-reduction claim is supported.",
      hashes: "All semantic input/output and stats hashes use deepHash. Legacy artifact fields and file fingerprints retain explicitly named SHA-256 byte hashes/hashJson solely for frozen provenance verification."
    };
    let manifest = { schema, createdAt: new Date().toISOString(), options, environment, policy };
    await save("manifest.json", manifest);
    context.workerPhase = "verify-vendor-and-source-freeze";
    const scripts = {};
    for (const name of ["run.mjs", "worker.mjs", "pipeline.mjs"]) scripts[name] = sha256(await readFile(new URL(`./${name}`, import.meta.url)));
    const freezeBytes = await readFile(options.candidateFreezeManifest), freezeManifest = JSON.parse(freezeBytes);
    const candidateCode = await fingerprint(options.candidateModuleDir);
    verifyFreeze(candidateCode, freezeManifest);
    const { createMeasuredDag } = await import(pathToFileURL(join(options.candidateModuleDir, "measurement.mjs")).href);
    const vendorBytes = await readFile(join(root, "vendor/graphviz/manifest.json")), vendor = JSON.parse(vendorBytes), vendorFiles = {};
    if (vendor.graphvizVersion !== "16.1.0") throw fail("AIG_PROVIDER_PERFORMANCE_VENDOR", "This comparison requires production Graphviz 16.1.0");
    for (const file of vendor.files) {
      const digest = sha256(await readFile(join(root, "vendor/graphviz", file.path)));
      if (digest !== file.sha256) throw fail("AIG_PROVIDER_PERFORMANCE_VENDOR", "Pinned vendor file hash mismatch", { file: file.path });
      vendorFiles[file.path] = digest;
    }
    const productionFiles = {};
    for (const name of ["src/platform/graphviz_vendor.js", "src/layout/graphviz_geometry.js", "src/domains/aig/aig_projection.js",
      "src/domains/aig/abc_projection.js", "src/domains/aig/aig_presentation.js", "src/domains/aig/dot_attributes.js",
      "src/app/processLog.js", "src/foundation/worker_error.js", "src/foundation/log_details.js",
      "tools/research/aig_fast_layout/performance.mjs", "tools/research/aig_fast_layout/measurement.mjs",
      "tools/research/aig_dot_baseline/validation.mjs", "tools/research/aig_dot_baseline/worker_runner.mjs"]) {
      productionFiles[name] = sha256(await readFile(join(root, name)));
    }
    manifest = { ...manifest, scripts, vendor, vendorManifestSha256: sha256(vendorBytes), vendorFiles, productionFiles, candidateCode,
      candidateFreeze: { path: options.candidateFreezeManifest, fileSha256: sha256(freezeBytes), sourceFingerprint: freezeManifest.variants.candidate.sha256, fileCount: 48 } };
    // Preserve the verified source identity even if a later frozen input or
    // reference fails its provenance check before any Worker can be launched.
    await save("manifest.json", manifest);
    const frozenRoots = new Map();
    async function getFrozen(directory) {
      directory = resolve(directory);
      if (!frozenRoots.has(directory)) frozenRoots.set(directory, await frozen(directory));
      return frozenRoots.get(directory);
    }
    const accepted = await getFrozen(options.accepted), original = await getFrozen(options.dotBaseline);
    const acceptedManifest = await accepted.read("manifest.json"), acceptedSummary = await accepted.read("summary.json");
    await original.read("manifest.json"); const originalSummary = await original.read("summary.json");
    const definitions = [], seenOverrides = new Set(), extendedFiles = {};
    for (const id of options.cases) for (const viewStyle of options.views) {
      context = { workerPhase: "verify-frozen-case", caseId: id, viewStyle };
      const key = `${id}--${viewStyle}`;
      const candidateEntry = acceptedSummary.cases.find(item => item.id === id && item.viewStyle === viewStyle);
      const originalEntry = originalSummary.cases.find(item => item.id === id && item.viewStyle === viewStyle);
      if (candidateEntry?.status !== "completed" || candidateEntry.directory !== key || !originalEntry || originalEntry.directory !== key) throw fail("AIG_PROVIDER_PERFORMANCE_CASE", "Missing accepted or original case", { key });
      const [modelBytes, dotBytes, request, originalOutcome, measured, result, candidateGeometry] = await Promise.all([
        original.read(`${key}/model.json`, false), original.read(`${key}/input.dot`, false), original.read(`${key}/request.json`), original.read(`${key}/outcome.json`),
        accepted.read(`${key}/measured.json`), accepted.read(`${key}/candidate_result.json`), accepted.read(`${key}/geometry.json`)
      ]);
      const model = JSON.parse(modelBytes);
      verifyRequest(model, dotBytes, request, id, viewStyle);
      if (originalOutcome.id !== id || originalOutcome.viewStyle !== viewStyle) throw fail("AIG_PROVIDER_PERFORMANCE_REQUEST", "Original outcome case/view does not match", { key });
      if (result.id !== id || result.viewStyle !== viewStyle || result.sourceSha256 !== request.inputSha256 || result.dotSha256 !== request.dotSha256
        || result.measurementSha256 !== hashJson(measured) || result.geometrySha256 !== hashJson(candidateGeometry)
        || candidateEntry.geometrySha256 !== result.geometrySha256) throw fail("AIG_PROVIDER_PERFORMANCE_ACCEPTED", "Accepted measurement/options/geometry belongs to a different frozen case", { key });
      if (!result.stats?.options || !Number.isSafeInteger(result.stats.options.maxWork) || result.stats.options.maxWork < 1
        || result.stats.options.viewStyle !== viewStyle || result.quality?.incomplete !== false
        || ["curveNodeCollisionCount", "arrowNodeCollisionCount", "overlapAmbiguityCount", "nodeBoundingBoxOverlapCount"].some(name => result.quality[name] !== 0)) {
        throw fail("AIG_PROVIDER_PERFORMANCE_ACCEPTED", "Accepted case lacks matching bounded options and complete zero-hard-violation evidence", { key });
      }
      if (measured.nodes.some(node => ["center", "x", "y"].some(name => Object.hasOwn(node, name)))
        || measured.edges.some(edge => ["paths", "arrows", "points"].some(name => Object.hasOwn(edge, name)))) throw fail("AIG_PROVIDER_PERFORMANCE_INPUT", "Accepted measurement contains placement or routes", { key });
      const hashes = { modelHash: deepHash(model), presentationHash: deepHash(request.presentation), optionsHash: deepHash(result.stats.options),
        acceptedStatsHash: deepHash(result.stats), expectedMeasuredHash: deepHash(measured), candidateGeometryHash: deepHash(candidateGeometry), expectedDotHash: deepHash(dotBytes.toString("utf8")) };
      const frozenCase = freezeManifest.cases?.find(item => item.key === key && item.id === id && item.viewStyle === viewStyle);
      if (!frozenCase || frozenCase.measuredHash !== hashes.expectedMeasuredHash || frozenCase.optionsHash !== hashes.optionsHash
        || frozenCase.acceptedGeometryHash !== hashes.candidateGeometryHash) throw fail("AIG_PROVIDER_PERFORMANCE_FREEZE", "Selected accepted case differs from the P1 freeze measurement/options/geometry", { key });

      context.workerPhase = "verify-live-measurement-source";
      if (typeof result.measurementDirectory !== "string" || !isAbsolute(result.measurementDirectory)) throw fail("AIG_PROVIDER_PERFORMANCE_MEASUREMENT_SOURCE", "Accepted case has no absolute measurementDirectory", { key });
      const measurementDirectory = resolve(result.measurementDirectory), measurementKey = basename(measurementDirectory);
      const measurementRoot = await getFrozen(dirname(measurementDirectory));
      const [measurementRequest, measurementModel, measurementDotBytes, measurementOutcome, measurementGeometry] = await Promise.all([
        measurementRoot.read(`${measurementKey}/request.json`), measurementRoot.read(`${measurementKey}/model.json`),
        measurementRoot.read(`${measurementKey}/input.dot`, false), measurementRoot.read(`${measurementKey}/outcome.json`), measurementRoot.read(`${measurementKey}/geometry.json`)
      ]);
      const measurementView = measurementRequest.presentation?.viewStyle;
      verifyRequest(measurementModel, measurementDotBytes, measurementRequest, id, measurementView);
      if (!["standard", "abc"].includes(measurementView) || measurementKey !== `${id}--${measurementView}`
        || measurementOutcome.id !== id || measurementOutcome.viewStyle !== measurementView || measurementOutcome.status !== "completed"
        || measurementOutcome.graphvizVersion !== vendor.graphvizVersion || measurementOutcome.geometrySha256 !== hashJson(measurementGeometry)
        || measurementRequest.inputSha256 !== request.inputSha256 || measurementRequest.levelSha256 !== request.levelSha256
        || deepHash(measurementModel) !== hashes.modelHash || deepHash(createMeasuredDag(model, measurementGeometry)) !== hashes.expectedMeasuredHash) {
        throw fail("AIG_PROVIDER_PERFORMANCE_MEASUREMENT_SOURCE", "Live acquisition source cannot exactly reproduce the accepted measurement from the same immutable model", { key, measurementDirectory });
      }
      Object.assign(hashes, { measurementPresentationHash: deepHash(measurementRequest.presentation),
        measurementDotHash: deepHash(measurementDotBytes.toString("utf8")), measurementGeometryHash: deepHash(measurementGeometry) });

      context.workerPhase = "verify-dot-reference";
      let dotGeometry, reference;
      const override = options.referenceOverrides[key];
      if (override) {
        seenOverrides.add(key);
        const reportBytes = await readFile(join(override, "result.json")), geometryBytes = await readFile(join(override, "geometry.json")), report = JSON.parse(reportBytes);
        dotGeometry = JSON.parse(geometryBytes);
        if (report.schema !== "aig-e3-extended-reference.v1" || report.status !== "completed" || report.oraclePhase !== "full"
          || report.graphvizVersion !== vendor.graphvizVersion || report.inputUnchanged !== true || report.originalBaselineOutcomeChanged !== false
          || Object.keys(report.graphAttributes || {}).length || report.dotSha256 !== request.dotSha256 || report.modelSha256 !== sha256(modelBytes)
          || report.vendorSha256 !== vendorFiles["viz.js"] || report.geometrySha256 !== hashJson(dotGeometry)
          || typeof report.baseline !== "string" || resolve(report.baseline) !== resolve(options.dotBaseline, key)) {
          throw fail("AIG_PROVIDER_PERFORMANCE_REFERENCE", "Extended full reference does not match original request/vendor/geometry", { key });
        }
        extendedFiles[join(override, "result.json")] = sha256(reportBytes);
        extendedFiles[join(override, "geometry.json")] = sha256(geometryBytes);
        reference = { kind: "extended-full-frozen", directory: override, reportSha256: sha256(reportBytes), geometryFileSha256: sha256(geometryBytes),
          originalBaselineTimeoutMs: report.originalBaselineTimeoutMs, previousDiagnosticDeadlineMs: report.hardWorkerDeadlineMs };
      } else {
        if (originalOutcome.status !== "completed") throw fail("AIG_PROVIDER_PERFORMANCE_REFERENCE", "Original reference did not complete; supply an explicit same-input full reference override", { key, originalStatus: originalOutcome.status });
        dotGeometry = await original.read(`${key}/geometry.json`);
        if (hashJson(dotGeometry) !== originalOutcome.geometrySha256 || originalOutcome.graphvizVersion !== vendor.graphvizVersion) throw fail("AIG_PROVIDER_PERFORMANCE_REFERENCE", "Original completed reference geometry/version mismatch", { key });
        reference = { kind: "original-completed-frozen", directory: join(options.dotBaseline, key) };
      }
      hashes.dotGeometryHash = deepHash(dotGeometry);
      definitions.push({ id, viewStyle, key, model, presentation: request.presentation, measurementPresentation: measurementRequest.presentation,
        layoutOptions: result.stats.options, repeats: options.repeats, warmups: options.warmups, root,
        candidateModuleDir: options.candidateModuleDir, graphvizVersion: vendor.graphvizVersion, ...hashes,
        evidence: { originalOutcome, reference, measurementDirectory, measurementView, sourceInputSha256: request.inputSha256,
          dotSha256: request.dotSha256, measurementDotSha256: measurementRequest.dotSha256, modelFileSha256: sha256(modelBytes),
          presentation: request.presentation, measurementPresentation: measurementRequest.presentation, layoutOptions: result.stats.options, ...hashes } });
    }
    if (Object.keys(options.referenceOverrides).some(key => !seenOverrides.has(key))) throw fail(argumentCode, "Reference override does not match a selected case/view");
    manifest = { ...manifest,
      acceptedSourceTreeSha256: acceptedManifest.sourceTreeSha256,
      acceptedProvenance: accepted.provenance(), originalProvenance: original.provenance(),
      measurementProvenance: [...frozenRoots.values()].map(item => item.provenance()),
      cases: definitions.map(item => ({ id: item.id, viewStyle: item.viewStyle, key: item.key, ...item.evidence })) };
    await save("manifest.json", manifest);
    const cases = [];
    for (const definition of definitions) {
      context = { workerPhase: "paired-worker", caseId: definition.id, viewStyle: definition.viewStyle };
      const output = join(options.output, definition.key); await mkdir(output);
      const { evidence, ...data } = definition;
      const result = await (dependencies.runCaseWorker || runCaseWorker)({ ...data, output }, {
        operation: "aig-provider-performance", codePrefix: "AIG_PROVIDER_PERFORMANCE", timeoutMs: options.timeoutMs,
        workerFactory: dependencies.workerFactory || (workerInput => new Worker(new URL("./worker.mjs", import.meta.url), { workerData: workerInput }))
      });
      const { logs, ...record } = result;
      await writeFile(join(output, "failure.jsonl"), logs ? logs + "\n" : "");
      await writeFile(join(output, "outcome.json"), json(record));
      cases.push({ ...record, directory: definition.key });
      await save("summary.json", { schema, status: cases.some(item => item.status !== "completed") ? "failed" : "running", totalWallMs: performance.now() - start, cases });
      emit(JSON.stringify({ case: definition.id, view: definition.viewStyle, status: record.status, failurePhase: record.failurePhase, timings: record.timings }) + "\n");
    }
    context = { workerPhase: "final-provenance-check", caseId: null, viewStyle: null };
    const finalCandidateCode = await fingerprint(options.candidateModuleDir);
    verifyFreeze(finalCandidateCode, freezeManifest);
    if (sha256(await readFile(options.candidateFreezeManifest)) !== sha256(freezeBytes)) throw fail("AIG_PROVIDER_PERFORMANCE_CODE_CHANGED", "P1 freeze manifest changed during capture");
    for (const [name, digest] of Object.entries(productionFiles)) if (sha256(await readFile(join(root, name))) !== digest) throw fail("AIG_PROVIDER_PERFORMANCE_CODE_CHANGED", "Production/harness source changed during capture", { file: name });
    for (const [name, digest] of Object.entries(vendorFiles)) if (sha256(await readFile(join(root, "vendor/graphviz", name))) !== digest) throw fail("AIG_PROVIDER_PERFORMANCE_CODE_CHANGED", "Vendor changed during capture", { file: name });
    if (sha256(await readFile(join(root, "vendor/graphviz/manifest.json"))) !== sha256(vendorBytes)) throw fail("AIG_PROVIDER_PERFORMANCE_CODE_CHANGED", "Vendor manifest changed during capture");
    for (const [name, digest] of Object.entries(scripts)) if (sha256(await readFile(new URL(`./${name}`, import.meta.url))) !== digest) throw fail("AIG_PROVIDER_PERFORMANCE_CODE_CHANGED", "Provider comparison script changed during capture", { file: name });
    for (const [path, digest] of Object.entries(extendedFiles)) if (sha256(await readFile(path)) !== digest) throw fail("AIG_PROVIDER_PERFORMANCE_ARTIFACT_CHANGED", "Extended reference changed during capture", { file: path });
    for (const frozenRoot of frozenRoots.values()) await frozenRoot.recheck();
    manifest.finalVerification = { completedAt: new Date().toISOString(), candidateCode: finalCandidateCode, sourcesAndConsumedArtifactsUnchanged: true };
    await save("manifest.json", manifest);
    const status = cases.every(item => item.status === "completed") ? "completed" : "failed";
    const summary = { schema, status, totalWallMs: performance.now() - start, processMemory: process.memoryUsage(), processResourceUsage: process.resourceUsage(), cases };
    await save("summary.json", summary);
    return summary;
  } catch (error) {
    writeProcessLogSafely(entry => log.append(entry), { level: "error", phase: "layout", message: "AIG provider performance capture failed", details: {
      operation: "aig-provider-performance", code: error.code || "AIG_PROVIDER_PERFORMANCE_FAILED", ...context,
      documentId: context.caseId ? `performance:${context.caseId}` : null,
      jobId: context.caseId ? `${context.caseId}:${context.viewStyle}` : null, error
    } });
    let logs = ""; try { logs = log.toJsonLines(); } catch { /* Logging must not mask the source failure. */ }
    try { if (logs) emitError(logs + "\n"); } catch { /* Preserve original failure if the reporting sink fails. */ }
    let partial;
    if (created) {
      await writeFile(join(options.output, "failure.jsonl"), logs ? logs + "\n" : "").catch(() => {});
      try { partial = JSON.parse(await readFile(join(options.output, "summary.json"))); } catch { /* No cases completed yet. */ }
    }
    const summary = { ...partial, schema, status: "failed", totalWallMs: performance.now() - start, failureContext: context, error: serializeWorkerError(error) };
    if (created) await save("summary.json", summary).catch(() => {});
    return summary;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  const summary = await runProviderPerformance(process.argv.slice(2));
  if (summary.status !== "completed") process.exitCode = 1;
}
