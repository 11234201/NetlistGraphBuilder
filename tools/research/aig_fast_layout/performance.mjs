import { readFile, writeFile, appendFile, readdir, mkdir } from "node:fs/promises";
import { resolve, relative, join, dirname, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData, threadId } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { cpus, platform, release, loadavg, totalmem } from "node:os";
import { createProcessLog } from "../../../src/app/processLog.js";
import { serializeWorkerError, restoreWorkerError } from "../../../src/foundation/worker_error.js";
import { sha256, hashJson, sampleSummary } from "../aig_dot_baseline/validation.mjs";

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const modulePrefix = "tools/research/aig_fast_layout/";
const self = fileURLToPath(import.meta.url);
const workerKind = "aig-fast-paired-performance.v1";
const json = value => JSON.stringify(value, null, 2) + "\n";
function failure(code, message, diagnostic = {}, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }),
    { name: "AigPerformanceError", code, diagnostic });
}

// Canonical object keys, ordered arrays, finite JSON values. File whitespace
// and object insertion order cannot turn equivalent geometry into a failure.
export function deepHash(value) {
  const hash = createHash("sha256"), active = new WeakSet();
  function visit(item) {
    if (item === null || typeof item === "string" || typeof item === "boolean") { hash.update(JSON.stringify(item)); return; }
    if (typeof item === "number" && Number.isFinite(item)) { hash.update(JSON.stringify(item)); return; }
    if (!item || typeof item !== "object" || active.has(item)) throw failure("AIG_FAST_PERFORMANCE_JSON", "Expected finite, acyclic JSON data");
    active.add(item);
    const array = Array.isArray(item), keys = array ? [...item.keys()] : Object.keys(item).sort(compare);
    hash.update(array ? "[" : "{");
    for (let i = 0; i < keys.length; i++) {
      if (i) hash.update(",");
      if (!array) hash.update(JSON.stringify(keys[i]) + ":");
      visit(item[keys[i]]);
    }
    hash.update(array ? "]" : "}"); active.delete(item);
  }
  visit(value); return hash.digest("hex");
}

export function parsePerformanceArgs(args) {
  const result = { cases: [] };
  const names = { "--baseline": "baseline", "--baseline-module-dir": "baselineModuleDir",
    "--candidate-module-dir": "candidateModuleDir", "--output": "output", "--view": "view",
    "--repeats": "repeats", "--warmups": "warmups", "--timeout-ms": "timeoutMs", "--isolation": "isolation" };
  for (let i = 0; i < args.length; i++) {
    const key = args[i], value = args[++i];
    if (!value || value.startsWith("--")) throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", `Missing argument for ${key}`);
    if (key === "--case") result.cases.push(value);
    else if (names[key]) result[names[key]] = ["repeats", "warmups", "timeoutMs"].includes(names[key]) ? (/^\d+$/.test(value) ? Number(value) : NaN) : value;
    else throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", `Unknown argument: ${key}`);
  }
  return result;
}

function normalize(value) {
  const options = { repeats: 3, warmups: 1, timeoutMs: 180000, isolation: "persistent", cases: [], ...value };
  for (const key of ["baseline", "candidateModuleDir", "output"]) {
    if (typeof options[key] !== "string" || !options[key]) throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", `Required argument: ${key}`);
    options[key] = resolve(options[key]);
  }
  options.baselineModuleDir = resolve(options.baselineModuleDir || join(options.baseline, "../..", modulePrefix));
  if (!Array.isArray(options.cases) || options.cases.some(id => typeof id !== "string" || !/^[a-z0-9_-]+$/.test(id)) ||
      options.view !== undefined && !["standard", "abc"].includes(options.view)) throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", "Invalid case/view selector");
  for (const [key, min, max] of [["repeats", 1, 20], ["warmups", 1, 10], ["timeoutMs", 50, 3600000]]) {
    if (!Number.isSafeInteger(options[key]) || options[key] < min || options[key] > max) throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", `Invalid ${key}`, { min, max });
  }
  if (!["persistent", "sample"].includes(options.isolation)) throw failure("AIG_FAST_PERFORMANCE_ARGUMENT", "Unknown Worker isolation policy");
  options.cases = [...new Set(options.cases)].sort(compare);
  return options;
}

async function fingerprint(directory) {
  const files = {};
  async function walk(path) {
    for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))) {
      if ([".git", "node_modules", "dc_runs"].includes(item.name)) continue;
      const target = join(path, item.name);
      if (item.isDirectory()) await walk(target);
      else if (item.isFile()) files[relative(directory, target).replaceAll("\\", "/")] = sha256(await readFile(target));
    }
  }
  await walk(directory);
  if (!files["layout.mjs"]) throw failure("AIG_FAST_PERFORMANCE_MODULE", "Module directory has no layout.mjs", { directory });
  return { directory, files, sha256: deepHash(files) };
}

async function loadFrozen(options, context) {
  const hashBytes = await readFile(join(options.baseline, "artifacts.sha256.json")), hashes = JSON.parse(hashBytes);
  const consumed = {};
  async function read(name) {
    const path = resolve(options.baseline, name), local = relative(options.baseline, path);
    if (!local || local.startsWith("..") || isAbsolute(local)) throw failure("AIG_FAST_PERFORMANCE_ARTIFACT", "Frozen artifact escapes its experiment", { artifact: name });
    const bytes = await readFile(path), expected = hashes[name];
    if (typeof expected !== "string" || sha256(bytes) !== expected) throw failure("AIG_FAST_PERFORMANCE_ARTIFACT", "Frozen artifact SHA-256 mismatch or missing entry", { artifact: name });
    consumed[name] = expected; return JSON.parse(bytes);
  }
  const manifest = await read("manifest.json"), summary = await read("summary.json");
  const entries = summary.cases.filter(item => (!options.cases.length || options.cases.includes(item.id)) && (!options.view || item.viewStyle === options.view))
    .sort((a, b) => compare(`${a.id}--${a.viewStyle}`, `${b.id}--${b.viewStyle}`));
  if (!entries.length || options.cases.some(id => !entries.some(item => item.id === id))) throw failure("AIG_FAST_PERFORMANCE_SELECTION", "Requested cases are absent from the frozen matrix");
  const seen = new Set(), cases = [];
  for (const entry of entries) {
    Object.assign(context, { caseId: entry.id, viewStyle: entry.viewStyle });
    const key = `${entry.id}--${entry.viewStyle}`;
    if (!/^[a-z0-9_-]+$/.test(key) || seen.has(key) || entry.directory !== key || entry.status !== "completed")
      throw failure("AIG_FAST_PERFORMANCE_ACCEPTED", "Case is not a unique completed frozen result", { caseId: entry.id, viewStyle: entry.viewStyle });
    seen.add(key);
    const result = await read(`${key}/candidate_result.json`), measured = await read(`${key}/measured.json`), geometry = await read(`${key}/geometry.json`);
    if (result.id !== entry.id || result.viewStyle !== entry.viewStyle || !result.stats?.options ||
        result.geometrySha256 !== hashJson(geometry) || entry.geometrySha256 !== result.geometrySha256 ||
        result.measurementSha256 !== hashJson(measured)) throw failure("AIG_FAST_PERFORMANCE_ACCEPTED", "Frozen case identity, geometry or measurement hash disagrees", { caseId: entry.id, viewStyle: entry.viewStyle });
    if (result.quality?.incomplete !== false || ["curveNodeCollisionCount", "arrowNodeCollisionCount", "overlapAmbiguityCount", "nodeBoundingBoxOverlapCount"]
      .some(key => result.quality[key] !== 0)) throw failure("AIG_FAST_PERFORMANCE_ACCEPTED", "Frozen case lacks complete zero-hard-violation evidence", { caseId: entry.id, viewStyle: entry.viewStyle });
    if (!Number.isSafeInteger(result.stats.options.maxWork) || result.stats.options.maxWork < 1) throw failure("AIG_FAST_PERFORMANCE_ACCEPTED", "Frozen layout has no explicit work budget");
    // Candidate receives only relative measurements/topology. Geometry remains
    // in this coordinator solely to derive the accepted verification hash.
    if (measured.nodes.some(node => ["center", "x", "y"].some(key => Object.hasOwn(node, key))) ||
        measured.edges.some(edge => ["paths", "arrows", "points"].some(key => Object.hasOwn(edge, key))))
      throw failure("AIG_FAST_PERFORMANCE_INPUT", "Measured input contains absolute placement or routes", { caseId: entry.id });
    cases.push({ id: entry.id, viewStyle: entry.viewStyle, key, measured, options: result.stats.options,
      acceptedGeometryHash: deepHash(geometry), measuredHash: deepHash(measured), optionsHash: deepHash(result.stats.options) });
  }
  return { manifest, cases, provenance: { artifactManifestSha256: sha256(hashBytes), consumed } };
}

class LayoutWorker {
  constructor(moduleDir, item, timeoutMs, context) {
    this.timeoutMs = timeoutMs; this.context = context; this.sequence = 0; this.pending = null;
    this.worker = new Worker(new URL(import.meta.url), { workerData: { kind: workerKind, moduleDir,
      measured: item.measured, options: item.options, acceptedGeometryHash: item.acceptedGeometryHash,
      measuredHash: item.measuredHash, optionsHash: item.optionsHash } });
    this.worker.on("message", message => {
      if (message.type === "phase") { this.context.phase = message.phase; return; }
      if (!this.pending) return;
      if (message.type === "failure") this.settle(restoreWorkerError(message.error));
      else if (message.type === "ready" && this.pending.kind === "ready" || message.type === "sample" && this.pending.kind === "run" && message.sequence === this.pending.sequence) this.settle(null, message.sample);
      else this.settle(failure("AIG_FAST_PERFORMANCE_PROTOCOL", "Unexpected Worker response"));
    });
    this.worker.on("error", error => this.settle(error));
    this.worker.on("exit", code => { if (this.pending) this.settle(failure("AIG_FAST_PERFORMANCE_EXIT", `Worker exited before response (${code})`)); });
  }
  settle(error, result) {
    if (!this.pending) return;
    const pending = this.pending; this.pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve(result);
  }
  request(kind, warmup = false, iteration = 0) {
    return new Promise((resolve, reject) => {
      const sequence = ++this.sequence;
      this.pending = { kind, sequence, resolve, reject, timer: setTimeout(() => this.settle(failure("AIG_FAST_PERFORMANCE_TIMEOUT", `Worker ${this.context.phase} exceeded ${this.timeoutMs} ms`,
        { timeoutMs: this.timeoutMs, workerPhase: this.context.phase })), this.timeoutMs) };
      if (kind === "run") this.worker.postMessage({ type: "run", sequence, warmup, iteration });
    });
  }
  async close() { if (this.pending) this.settle(failure("AIG_FAST_PERFORMANCE_CANCELLED", "Worker closed")); await this.worker.terminate(); }
}

async function serveWorker() {
  let layout;
  const phase = value => parentPort.postMessage({ type: "phase", phase: value });
  try {
    phase("module-import");
    ({ layoutMeasuredDag: layout } = await import(pathToFileURL(join(workerData.moduleDir, "layout.mjs")).href));
    if (typeof layout !== "function") throw failure("AIG_FAST_PERFORMANCE_MODULE", "Module does not export layoutMeasuredDag");
    parentPort.postMessage({ type: "ready" });
  } catch (error) { parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) }); return; }
  parentPort.on("message", message => {
    if (message.type !== "run") return;
    try {
      const wallStart = performance.now(); phase("sample-prepare");
      const measured = structuredClone(workerData.measured), options = structuredClone(workerData.options);
      const memoryBefore = process.memoryUsage(); phase(message.warmup ? "warmup-layout" : "measured-layout");
      const start = performance.now(), result = layout(measured, options), layoutMs = performance.now() - start;
      const memoryAfterLayout = process.memoryUsage(); phase("geometry-verification");
      const actualHash = deepHash(result.geometry);
      if (actualHash !== workerData.acceptedGeometryHash) throw failure("AIG_FAST_PERFORMANCE_GEOMETRY", "Output differs from frozen accepted geometry", { expectedHash: workerData.acceptedGeometryHash, actualHash });
      if (deepHash(measured) !== workerData.measuredHash) throw failure("AIG_FAST_PERFORMANCE_MUTATION", "Layout mutated the measured input");
      if (deepHash(result.stats?.options) !== workerData.optionsHash) throw failure("AIG_FAST_PERFORMANCE_OPTIONS", "Effective layout options differ from the accepted options");
      if (!result.timingsMs || !Object.values(result.timingsMs).every(value => Number.isFinite(value) && value >= 0)) throw failure("AIG_FAST_PERFORMANCE_TIMINGS", "Layout phase timings are missing or invalid");
      parentPort.postMessage({ type: "sample", sequence: message.sequence, sample: {
        warmup: message.warmup, iteration: message.iteration, threadId, layoutMs, phasesMs: result.timingsMs,
        workerWallMs: performance.now() - wallStart, memoryBefore, memoryAfterLayout, memoryAfterVerification: process.memoryUsage(),
        processResourceUsage: process.resourceUsage(), geometryHash: actualHash, inputImmutable: true, optionsUnchanged: true, work: result.stats.work } });
    } catch (error) { parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) }); }
  });
}

export async function runPerformance(requested) {
  const started = performance.now(), log = createProcessLog({ capacity: 10 });
  const context = { phase: "arguments", caseId: null, viewStyle: null, variant: null, iteration: null, warmup: null };
  const workers = new Set(), raw = [], warmups = []; let options, created = false, manifest;
  const save = (name, value) => writeFile(join(options.output, name), json(value));
  try {
    options = normalize(requested); context.phase = "exclusive-output";
    await mkdir(dirname(options.output), { recursive: true }); await mkdir(options.output); created = true;
    manifest = { schema: workerKind, createdAt: new Date().toISOString(), options,
      harnessSha256: sha256(await readFile(self)),
      environment: { node: process.version, execArgv: process.execArgv, cpu: cpus()[0]?.model, cpuCount: cpus().length,
        platform: platform(), release: release(), totalMemoryBytes: totalmem(), loadAverage: loadavg() } };
    await save("manifest.json", manifest);
    context.phase = "frozen-input";
    const frozen = await loadFrozen(options, context);
    Object.assign(context, { phase: "module-fingerprints", caseId: null, viewStyle: null });
    const variants = { baseline: await fingerprint(options.baselineModuleDir), candidate: await fingerprint(options.candidateModuleDir) };
    const expected = Object.entries(frozen.manifest.sourceFiles || {}).filter(([key]) => key.startsWith(modulePrefix));
    if (!expected.length || expected.some(([key, digest]) => variants.baseline.files[key.slice(modulePrefix.length)] !== digest))
      throw failure("AIG_FAST_PERFORMANCE_BASELINE_CODE", "Baseline modules differ from the frozen experiment source manifest");
    manifest = { ...manifest, variants, baselineProvenance: frozen.provenance,
      policy: { pairing: "Serial AB/BA alternating pairs, baseline first on even pair indices; stable case order",
        warmup: options.isolation === "persistent" ? "Each variant Worker warmed once per case before measured pairs" : "Each sample gets a fresh Worker and its own excluded warmups",
        timing: "layoutMs includes only synchronous layoutMeasuredDag. Geometry/input/options verification, Worker startup, clone, transport, file I/O and warmups are excluded. No quality evaluator is called.",
        memory: "heapUsed/heapTotal/external/arrayBuffers are Worker-local snapshots; RSS and resourceUsage are process-wide and include idle Workers. maxRSS is process-lifetime high-water, not per-sample peak. No GC forced.",
        memoryScope: { workerHeap: "Worker-local before/after snapshots; not a measured peak",
          rss: "Whole Node process, including coordinator and idle variant Workers; cannot attribute RSS reductions to one variant",
          maxRSS: "Whole process lifetime high-water (KiB on Node resourceUsage), not per-variant or per-sample peak" },
        input: "Only frozen measured topology and relative shapes are passed to layout; accepted candidate geometry supplies a verification hash only. No Graphviz geometry is used as layout input." },
      cases: frozen.cases.map(({ measured, ...item }) => item) };
    await save("manifest.json", manifest); await writeFile(join(options.output, "samples.jsonl"), ""); await writeFile(join(options.output, "warmups.jsonl"), "");
    async function create(variant, item) {
      Object.assign(context, { variant, phase: "worker-start", iteration: null, warmup: null });
      const worker = new LayoutWorker(variants[variant].directory, item, options.timeoutMs, context); workers.add(worker);
      await worker.request("ready"); return worker;
    }
    async function close(worker) { await worker.close(); workers.delete(worker); }
    async function sample(worker, variant, item, iteration, warmup) {
      Object.assign(context, { caseId: item.id, viewStyle: item.viewStyle, variant, iteration, warmup, phase: "sample-request" });
      const requestStart = performance.now(), result = await worker.request("run", warmup, iteration);
      const record = { caseId: item.id, viewStyle: item.viewStyle, variant, iteration, warmup,
        requestWallMs: performance.now() - requestStart, ...result };
      (warmup ? warmups : raw).push(record);
      await appendFile(join(options.output, warmup ? "warmups.jsonl" : "samples.jsonl"), JSON.stringify(record) + "\n");
    }
    for (const item of frozen.cases) {
      Object.assign(context, { caseId: item.id, viewStyle: item.viewStyle });
      const persistent = {};
      if (options.isolation === "persistent") for (const variant of ["baseline", "candidate"]) {
        persistent[variant] = await create(variant, item);
        for (let i = 0; i < options.warmups; i++) await sample(persistent[variant], variant, item, i, true);
      }
      for (let pair = 0; pair < options.repeats; pair++) for (const variant of pair % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
        const worker = persistent[variant] || await create(variant, item);
        if (options.isolation === "sample") for (let i = 0; i < options.warmups; i++) await sample(worker, variant, item, i, true);
        await sample(worker, variant, item, pair, false);
        if (options.isolation === "sample") await close(worker);
      }
      for (const worker of Object.values(persistent)) await close(worker);
    }
    Object.assign(context, { phase: "module-fingerprint-recheck", caseId: null, viewStyle: null, variant: null, iteration: null, warmup: null });
    for (const variant of ["baseline", "candidate"]) if ((await fingerprint(variants[variant].directory)).sha256 !== variants[variant].sha256)
      throw failure("AIG_FAST_PERFORMANCE_CODE_CHANGED", "Module files changed during the comparison", { variant });
    const cases = frozen.cases.map(item => {
      const samples = raw.filter(row => row.caseId === item.id && row.viewStyle === item.viewStyle);
      const timings = Object.fromEntries(["baseline", "candidate"].map(variant => {
        const rows = samples.filter(row => row.variant === variant), phases = Object.keys(rows[0].phasesMs).sort(compare);
        return [variant, { layoutMs: sampleSummary(rows.map(row => row.layoutMs)), requestWallMs: sampleSummary(rows.map(row => row.requestWallMs)),
          phasesMs: Object.fromEntries(phases.map(phase => [phase, sampleSummary(rows.map(row => row.phasesMs[phase]))])) }];
      }));
      return { id: item.id, viewStyle: item.viewStyle, acceptedGeometryHash: item.acceptedGeometryHash, timings,
        pairedRatios: Array.from({ length: options.repeats }, (_, iteration) => {
          const pair = samples.filter(row => row.iteration === iteration);
          return pair.find(row => row.variant === "baseline").layoutMs / pair.find(row => row.variant === "candidate").layoutMs;
        }), geometryIdentity: true };
    });
    const summary = { schema: workerKind, status: "completed", sampleCount: raw.length, excludedWarmupCount: warmups.length,
      totalWallMs: performance.now() - started, processMemory: process.memoryUsage(), processResourceUsage: process.resourceUsage(), cases };
    await save("summary.json", summary); await writeFile(join(options.output, "failure.jsonl"), "");
    return { ...summary, output: options.output, logs: "" };
  } catch (error) {
    for (const worker of workers) { try { await worker.close(); } catch { /* Preserve owning failure. */ } }
    log.append({ level: "error", phase: "layout", message: "AIG paired performance comparison failed",
      details: { operation: "aig-fast-layout-performance", code: error.code || "AIG_FAST_PERFORMANCE_FAILED", ...context, workerPhase: context.phase, error } });
    const logs = log.toJsonLines(), summary = { schema: workerKind, status: "failed", sampleCount: raw.length,
      excludedWarmupCount: warmups.length, totalWallMs: performance.now() - started, failureContext: { ...context }, error: serializeWorkerError(error) };
    if (created) {
      try { await save("summary.json", summary); await writeFile(join(options.output, "failure.jsonl"), logs + "\n"); }
      catch { /* Filesystem failure must not mask the original exception. */ }
    }
    return { ...summary, output: options?.output, logs };
  }
}

if (!isMainThread && workerData?.kind === workerKind) await serveWorker();
else if (isMainThread && process.argv[1] && resolve(process.argv[1]) === self) {
  let result;
  try { result = await runPerformance(parsePerformanceArgs(process.argv.slice(2))); }
  catch (error) {
    const log = createProcessLog({ capacity: 1 });
    log.append({ level: "error", phase: "layout", message: "AIG performance arguments failed",
      details: { operation: "aig-fast-layout-performance", code: error.code || "AIG_FAST_PERFORMANCE_ARGUMENT", workerPhase: "arguments", error } });
    result = { status: "failed", logs: log.toJsonLines() };
  }
  if (result.logs) process.stderr.write(result.logs + "\n");
  process.stdout.write(JSON.stringify({ status: result.status, output: result.output, sampleCount: result.sampleCount, totalWallMs: result.totalWallMs }) + "\n");
  if (result.status !== "completed") process.exitCode = 1;
}
