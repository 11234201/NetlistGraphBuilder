import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { cpus, platform, release, loadavg } from "node:os";
import { runCaseWorker } from "../aig_dot_baseline/worker_runner.mjs";
import { sha256, hashJson } from "../aig_dot_baseline/validation.mjs";
import { createProcessLog } from "../../../src/app/processLog.js";
import { escapeHtml } from "../../../src/ui/html.js";
import { screenComparison } from "./comparison.mjs";
import { experimentObservations } from "./observations.mjs";
import { experimentPhaseTimeout } from "./work_profiles.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const options = { repeats: 5, workProfile: "bounded", logicRankPolicy: "latest-feasible", attachmentPolicy: "ordered",
  orderingPolicy: "dot", transposePasses: 4, coordinatePolicy: "rank-median", routingPolicy: "visible", portalPolicy: "row-slab",
  endpointClearance: 0.001, baselines: [], views: ["standard", "abc"], remeasureReference: false };
const log = createProcessLog({ capacity: 100 });
let output, created = false;
try {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--remeasure-reference") { options.remeasureReference = true; continue; }
    const value = args[++i];
    if (!value) throw new Error(`Missing argument for ${key}`);
    if (key === "--baseline") options.baselines.push(resolve(value));
    else if (key === "--output") options.output = resolve(value);
    else if (key === "--case") options.case = value;
    else if (key === "--work-profile" && ["bounded", "quality"].includes(value)) options.workProfile = value;
    else if (key === "--logic-rank-policy" && ["latest-feasible", "input-only", "dot-ns"].includes(value)) options.logicRankPolicy = value;
    else if (key === "--attachment-policy" && ["ordered", "fixed"].includes(value)) options.attachmentPolicy = value;
    else if (key === "--ordering-policy" && ["dot", "dot-source", "prototype"].includes(value)) options.orderingPolicy = value;
    else if (key === "--coordinate-policy" && ["dot-ns", "rank-median", "isotonic"].includes(value)) options.coordinatePolicy = value;
    else if (key === "--dot-coordinate-traversal" && ["canonical", "source"].includes(value)) options.dotCoordinateTraversal = value;
    else if (key === "--dot-coordinate-iterations-per-node" && /^\d+(\.\d+)?$/.test(value)) options.dotCoordinateIterationsPerNode = Number(value);
    else if (key === "--dot-coordinate-search-size" && /^\d+$/.test(value)) options.dotCoordinateSearchSize = Number(value);
    else if (key === "--max-dot-coordinate-search-work" && /^\d+$/.test(value)) options.maxDotCoordinateSearchWork = Number(value);
    else if (key === "--routing-policy" && ["taut", "smooth", "visible-all", "visible-portal", "visible-taut", "dot-spline", "dot-corridor", "visible", "corridor"].includes(value)) options.routingPolicy = value;
    else if (key === "--dot-corridor-endpoint-policy" && ["serialized", "center-fan", "center-clip", "dot-box"].includes(value)) options.dotCorridorEndpointPolicy = value;
    else if (key === "--taut-corner-radius" && /^\d+(\.\d+)?$/.test(value)) options.tautCornerRadius = Number(value);
    else if (key === "--portal-policy" && ["rank-plane", "row-slab"].includes(value)) options.portalPolicy = value;
    else if (key === "--endpoint-clearance" && /^\d+(\.\d+)?$/.test(value)) options.endpointClearance = Number(value);
    else if (key === "--transpose-passes" && /^\d+$/.test(value)) options.transposePasses = Number(value);
    else if (key === "--view" && ["standard", "abc"].includes(value)) options.views = [value];
    else if (["--repeats", "--sweeps"].includes(key) && /^\d+$/.test(value)) options[key.slice(2)] = Number(value);
    else throw new Error(`Invalid argument: ${key}`);
  }
  if (!options.baselines.length || !options.output) throw new Error("--baseline and --output are required");
  if (options.repeats < 1 || options.repeats > 20 || options.sweeps < 0 || options.sweeps > 32 || options.transposePasses > 32) throw new Error("Invalid repeats/sweeps/transpose budget");
  output = options.output;
  await mkdir(dirname(output), { recursive: true }); await mkdir(output); created = true;
  const files = {};
  for (const base of ["src", "vendor/graphviz", "tools/research/aig_fast_layout", "tools/research/aig_dot_baseline"]) {
    for (const path of await walk(join(root, base))) files[relative(root, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  }
  const vendor = JSON.parse(await readFile(join(root, "vendor/graphviz/manifest.json")));
  for (const file of vendor.files) if (sha256(await readFile(join(root, "vendor/graphviz", file.path))) !== file.sha256) throw new Error(`Vendor hash mismatch: ${file.path}`);
  const manifest = { schema: "aig-fast-layout-experiment.v1", createdAt: new Date().toISOString(), options,
    environment: { node: process.version, cpu: cpus()[0]?.model, platform: platform(), release: release(), loadAverage: loadavg() },
    vendor, sourceFiles: files, sourceTreeSha256: hashJson(files), baselines: [] };
  const entries = [], seen = new Set();
  for (const directory of options.baselines) {
    const summary = JSON.parse(await readFile(join(directory, "summary.json")));
    manifest.baselines.push({ directory, sha256: sha256(await readFile(join(directory, "manifest.json"))), sourceTreeSha256: summary.sourceTreeSha256 });
    for (const item of summary.cases) {
      if (options.case && item.id !== options.case) continue;
      if (!options.views.includes(item.viewStyle)) continue;
      const key = `${item.id}--${item.viewStyle}`;
      if (!/^[a-z0-9_-]+$/.test(key) || seen.has(key)) throw new Error(`Duplicate or invalid case: ${key}`);
      seen.add(key);
      const measurement = item.status === "completed" ? item : summary.cases.find(other => other.id === item.id && other.status === "completed");
      entries.push({ ...item, baselineDirectory: join(directory, item.directory),
        measurementDirectory: measurement ? join(directory, measurement.directory) : null, directory: key });
    }
  }
  if (!entries.length) throw new Error("No matching cases");
  await save("manifest.json", manifest);
  const cases = [];
  for (const item of entries) {
    const caseOutput = join(output, item.directory); await mkdir(caseOutput);
    const result = await runCaseWorker({ id: item.id, viewStyle: item.viewStyle, workProfile: options.workProfile, baselineDirectory: item.baselineDirectory,
      measurementDirectory: item.measurementDirectory, output: caseOutput, repeats: options.repeats, sweeps: options.sweeps,
      logicRankPolicy: options.logicRankPolicy, attachmentPolicy: options.attachmentPolicy,
      orderingPolicy: options.orderingPolicy, transposePasses: options.transposePasses,
      coordinatePolicy: options.coordinatePolicy, routingPolicy: options.routingPolicy, portalPolicy: options.portalPolicy,
      dotCorridorEndpointPolicy: options.dotCorridorEndpointPolicy,
      dotCoordinateTraversal: options.dotCoordinateTraversal,
      dotCoordinateIterationsPerNode: options.dotCoordinateIterationsPerNode,
      dotCoordinateSearchSize: options.dotCoordinateSearchSize, maxDotCoordinateSearchWork: options.maxDotCoordinateSearchWork,
      tautCornerRadius: options.tautCornerRadius, endpointClearance: options.endpointClearance,
      remeasureReference: options.remeasureReference && item.status === "completed", graphvizVersion: vendor.graphvizVersion }, {
      operation: "aig-fast-layout-experiment", codePrefix: "AIG_FAST_EXPERIMENT",
      timeoutMs: experimentPhaseTimeout(options.workProfile),
      workerFactory: data => new Worker(new URL("./worker.mjs", import.meta.url), { workerData: data }) });
    const { logs, ...record } = result;
    if (record.status === "completed") {
      record.candidateStatus = "completed";
      record.screening = screenComparison(record.quality, record.baseline?.quality);
    } else if (record.failurePhase?.startsWith("reference-")) {
      try {
        record.preservedCandidate = JSON.parse(await readFile(join(caseOutput, "candidate_result.json")));
        record.candidateStatus = "completed";
        record.referenceStatus = "failed";
      } catch { record.candidateStatus = "unknown"; }
    } else record.candidateStatus = record.error?.code === "AIG_FAST_MEASUREMENT_UNAVAILABLE" ? "measurement-unavailable" : "failed";
    const caseLogs = [logs, experimentObservations(record, item)].filter(Boolean).join("\n");
    await writeFile(join(caseOutput, "failure.jsonl"), caseLogs ? caseLogs + "\n" : "");
    await writeFile(join(caseOutput, "outcome.json"), JSON.stringify(record, null, 2) + "\n");
    cases.push({ ...record, directory: item.directory });
    process.stdout.write(JSON.stringify({ case: item.id, view: item.viewStyle, status: record.status,
      medianMs: record.timingsMs?.layoutWarm.median, failure: record.error?.message }) + "\n");
    await save("summary.json", { schema: manifest.schema, sourceTreeSha256: manifest.sourceTreeSha256, options,
      completed: cases.filter(value => value.status === "completed").length, failed: cases.filter(value => value.status !== "completed").length,
      candidateCompleted: cases.filter(value => value.candidateStatus === "completed").length, cases });
  }
  await writeFile(join(output, "gallery.html"), gallery(cases));
  const hashes = {};
  for (const path of await walk(output)) hashes[relative(output, path)] = sha256(await readFile(path));
  await save("artifacts.sha256.json", hashes);
  if (cases.some(item => item.status !== "completed")) process.exitCode = 1;
} catch (error) {
  log.append({ level: "error", phase: "layout", message: "AIG experiment failed",
    details: { operation: "aig-fast-layout-run", code: "AIG_FAST_EXPERIMENT_RUN_FAILED", error } });
  process.stderr.write(log.toJsonLines() + "\n");
  if (created) await writeFile(join(output, "failure.jsonl"), log.toJsonLines() + "\n").catch(() => {});
  process.exitCode = 1;
}
async function save(name, value) { await writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n"); }
async function walk(directory) {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path)); else if (entry.isFile()) files.push(path);
  }
  return files;
}
function gallery(cases) {
  return `<!doctype html><meta charset="utf-8"><title>AIG candidate / Graphviz</title><style>body{font:15px Arial;background:#eef2f6;color:#14263a;margin:24px}section{margin:24px 0}main{display:grid;grid-template-columns:1fr 1fr;gap:16px}article{background:white;padding:16px;overflow:hidden}img{width:100%;height:560px;object-fit:contain}pre{white-space:pre-wrap}</style><h1>AIG curve layout experiment</h1><p>Graphviz reference left; measured-input candidate right. Candidate timing excludes font measurement. Completed geometry is not quality acceptance. Open SVG to inspect actual size.</p>${cases.map(item => `<section><h2>${escapeHtml(item.id)} / ${item.viewStyle}</h2><main><article><h3>Graphviz dot</h3>${item.baseline?.status === "completed" ? `<a href="${item.directory}/reference.svg"><img src="${item.directory}/reference.svg"></a>` : "Frozen reference failed / timed out"}</article><article><h3>Candidate</h3>${item.status === "completed" ? `<a href="${item.directory}/scene.svg"><img src="${item.directory}/scene.svg"></a><p>${item.timingsMs.layoutWarm.median.toFixed(2)} ms measured layout</p>` : `<pre>${escapeHtml(item.error?.message || item.status)}</pre>`}<a href="${item.directory}/outcome.json">Metrics and limitations</a></article></main></section>`).join("")}`;
}
