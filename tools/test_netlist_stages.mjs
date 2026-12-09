import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";

export const NETLIST_STAGES = Object.freeze(["proc", "coarse", "mapped"]);
const modes = ["bus", "bits"];
const tool = fileURLToPath(import.meta.url);
const sha = data => createHash("sha256").update(data).digest("hex");

// Validate the entire matrix before selecting a focused subset. An omitted or
// repeated stage must never be hidden by a successful worker or --cases filter.
export function validateStageManifest(manifest, { expectedDesigns = 47, knownCases } = {}) {
  assert.equal(manifest.version, 1, "Unsupported synthesis manifest");
  assert.equal(manifest.top, "tc", "Synthesis top module differs");
  assert.equal(manifest.complete, true, "Synthesis manifest is incomplete");
  assert.deepEqual(manifest.stages, NETLIST_STAGES, "Synthesis stages differ");
  assert.equal(manifest.expectedDesigns, expectedDesigns, "Design count differs");
  assert.equal(manifest.expectedCases, expectedDesigns * 3, "Stage count differs");
  assert.equal(manifest.cases.length, expectedDesigns * 3, "Missing stage entries");
  assert.ok(Array.isArray(manifest.libraries) && manifest.libraries.length === 1, "Expected exactly one mapped library");
  const library = manifest.libraries[0];
  assert.ok(typeof library.path === "string" && library.path.length, "Missing mapped library path");
  assert.match(library.sha256, /^[a-f0-9]{64}$/, "Missing mapped library identity");
  assert.ok(typeof manifest.yosysPath === "string" && manifest.yosysPath.length, "Missing Yosys executable path");
  assert.match(manifest.yosysSha256, /^[a-f0-9]{64}$/, "Missing Yosys executable identity");
  const identities = new Set(), designs = new Map(), outputs = new Set();
  for (const entry of manifest.cases) {
    assert.ok(NETLIST_STAGES.includes(entry.stage), `Unknown stage ${entry.stage}`);
    assert.match(entry.name, /^[a-zA-Z0-9_]+$/, "Invalid case identity");
    const key = `${entry.name}/${entry.stage}`;
    assert.ok(!identities.has(key), `Duplicate stage ${key}`);
    identities.add(key);
    assert.equal(entry.status, "passed", `Synthesis failed: ${key}`);
    assert.equal(entry.exitCode, 0, `Synthesis exit: ${key}`);
    assert.ok(typeof entry.source === "string" && entry.source.length, `Missing RTL path: ${key}`);
    assert.match(entry.sourceSha256, /^[a-f0-9]{64}$/, `Missing RTL identity: ${key}`);
    const identity = JSON.stringify([entry.source, entry.sourceSha256, entry.category]);
    assert.ok(!designs.has(entry.name) || designs.get(entry.name) === identity, `RTL differs between stages: ${key}`);
    designs.set(entry.name, identity);
    for (const field of ["netlist", "design"]) {
      assert.ok(typeof entry[field] === "string" && entry[field].length, `Missing ${field}: ${key}`);
      assert.match(entry[field + "Sha256"], /^[a-f0-9]{64}$/, `Missing ${field} identity: ${key}`);
      const outputPath = resolve(entry[field]);
      assert.ok(!outputs.has(outputPath), `Reused stage output: ${key}`);
      outputs.add(outputPath);
    }
  }
  assert.equal(designs.size, expectedDesigns, "Unique design count differs");
  if (knownCases) assert.deepEqual([...designs.keys()].sort(), [...knownCases].sort(), "Case IDs differ from mapped fixtures");
  return manifest.cases;
}

// Worker exit alone cannot accept stale scope, partial geometry or malformed
// counters. The worker owns correctness assertions; this boundary owns whether
// those results belong to the requested matrix profile and are complete.
export function isStageWorkerSuccess(execution, metrics, expectedContext) {
  if (execution?.code !== 0 || execution.timedOut || execution.outputLimited ||
      metrics?.passed !== true || metrics.failure || metrics.layoutStatus !== "routed" || metrics.violations !== 0) return false;
  const fields = ["caseName", "stage", "mode", "provider", "fileName", "moduleName", "jobId"];
  if (!fields.every(field => typeof expectedContext?.[field] === "string" && expectedContext[field].length &&
      metrics[field] === expectedContext[field])) return false;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!count(metrics.nodes) || !count(metrics.edges)) return false;
  return ["ports", "portBits", "cells", "pins", "pinBits", "assignBits", "parameters", "physicalTerminals", "operators"]
    .every(field => count(metrics.semantics?.[field]));
}

export function stageFailure(error, context = {}) {
  const log = createProcessLog();
  log.append({ level: "error", phase: "graph", message: "Netlist stage regression failed",
    details: { operation: "netlist-stages.verify", code: "netlist-stages.failed", ...context, error } });
  return log.entries()[0];
}

export async function runStageWorker(args, { timeoutMs, cwd = process.cwd() }) {
  return new Promise(done => {
    const started = Date.now();
    const child = spawn(process.execPath, [tool, "--worker", ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false, outputLimited = false, settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ...result, stdout, stderr, timedOut, outputLimited, elapsedMs: Date.now() - started });
    };
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > 2 * 1024 * 1024) { outputLimited = true; child.kill("SIGKILL"); }
      else stdout += chunk;
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.once("error", error => finish({ code: null, failure: stageFailure(error, { jobId: args.join(":") }) }));
    child.once("close", (code, signal) => finish({ code, signal }));
  });
}

async function checkedFile(path, expected, label) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), expected, `${label} hash changed: ${path}`);
  return bytes.toString("utf8");
}

async function checkBinaryIdentity(path, expected) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  assert.equal(digest.digest("hex"), expected, `Yosys executable hash changed: ${path}`);
}

async function verifyWorker(manifestPath, indexText, mode, providerId) {
  const context = { fileName: manifestPath, mode, provider: providerId, jobId: `${indexText}:${mode}` };
  try {
    assert.ok(modes.includes(mode), "Unsupported connection mode");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const entry = manifest.cases[Number(indexText)];
    assert.ok(entry, "Worker stage is missing");
    Object.assign(context, { caseName: entry.name, stage: entry.stage, moduleName: manifest.top });
    const [source, json] = await Promise.all([
      checkedFile(entry.netlist, entry.netlistSha256, "Verilog"), checkedFile(entry.design, entry.designSha256, "Yosys JSON")
    ]);
    const [{ verifyNetlistStageSemantics, verifyStageWorkspaceSemantics, createYosysStageCellConfig }, { buildModuleWorkspace },
      { getProductLayoutProvider }, { validateLayoutGraph }, { renderSvgScene }] = await Promise.all([
      import("./netlist_stage_semantics.mjs"), import("../src/app/moduleWorkspace.js"), import("./layout_product_graph.mjs"),
      import("../src/layout/layoutValidator.js"), import("../src/render/svg_scene_renderer.js")
    ]);
    let cellLibrary, cellConfig;
    if (entry.stage === "mapped") {
      const [{ parseLiberty }, { buildLibertyModel }] = await Promise.all([
        import("../src/parser/liberty_parser.js"), import("../src/infer/liberty_model.js")
      ]);
      const library = manifest.libraries[0];
      cellLibrary = buildLibertyModel(parseLiberty(await checkedFile(library.path, library.sha256, "Liberty")));
    } else cellConfig = createYosysStageCellConfig();
    const oracle = JSON.parse(json).modules[manifest.top];
    assert.ok(oracle, "Oracle top is missing");
    const checked = verifyNetlistStageSemantics(source, oracle, { top: manifest.top, cellLibrary, cellConfig });
    const immutableDesign = structuredClone(checked.design);
    const provider = await getProductLayoutProvider(providerId);
    assert.equal(provider.id, providerId, "Requested provider unavailable");
    const strictProvider = { id: provider.id, label: provider.label, measurementContract: provider.measurementContract,
      layoutMeasured: (graph, options) => provider.layoutMeasured(graph, { ...options, strictRouting: true }) };
    const workspace = await buildModuleWorkspace({ module: checked.module, moduleLibrary: checked.design.modules,
      cellLibrary, cellConfig, layoutProvider: strictProvider, viewMode: "whole", useFanoutHubs: false,
      presentationPolicy: { connectionMode: mode, gateSymbolMode: "conventional" } });
    const graph = workspace.graph;
    verifyStageWorkspaceSemantics(workspace, checked.module, oracle, { cellLibrary, cellConfig });
    assert.equal(graph.layoutProvider, providerId, "Provider fallback is forbidden in this gate");
    assert.equal(graph.layoutStatus, "routed", "Incomplete provider routing");
    assert.ok(graph.edges.every(edge => edge.points?.length >= 2), "Incomplete edge geometry");
    const violations = validateLayoutGraph(graph, { checkObstacles: true, checkOverlaps: true, checkBounds: true, maxViolations: 256 });
    assert.deepEqual(violations, [], "Strict layout violations");
    assert.ok(renderSvgScene(workspace.scene).endsWith("</svg>"), "Incomplete SVG Scene");
    assert.deepEqual(checked.design, immutableDesign, "Workspace/render mutated source IR");
    console.log(JSON.stringify({ passed: true, ...context, semantics: checked.metrics,
      nodes: graph.nodes.length, edges: graph.edges.length, violations: 0, layoutStatus: graph.layoutStatus }));
  } catch (error) {
    console.log(JSON.stringify({ passed: false, ...context, failure: stageFailure(error, context) }));
    process.exitCode = 1;
  }
}

async function runMatrix(args) {
  if (args.includes("--help")) {
    console.log("node tools/test_netlist_stages.mjs --manifest=file.json [--report=file.json] [--provider=id] [--cases=dp_001] [--timeout-ms=45000] [--expected-designs=47]");
    return;
  }
  assert.ok(args.every(arg => /^--(?:manifest|report|provider|cases|timeout-ms|expected-designs)=.+$/.test(arg)), "Unknown or empty argument");
  const optionNames = args.map(arg => arg.slice(2, arg.indexOf("=")));
  assert.equal(new Set(optionNames).size, optionNames.length, "Duplicate CLI option");
  const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  assert.ok(option("manifest"), "--manifest is required; generate all three stages first");
  const manifestPath = resolve(option("manifest")), reportPath = resolve(option("report") || "dc_runs/netlist_stages_report.json");
  const providerId = option("provider") || process.env.NETLIST_STAGE_PROVIDER || process.env.MAPPED_CASE_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID;
  const timeoutMs = Number(option("timeout-ms") || 45_000), expectedDesigns = Number(option("expected-designs") || 47);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1, "Invalid timeout");
  assert.ok(Number.isSafeInteger(expectedDesigns) && expectedDesigns > 0, "Invalid expected design count");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  let knownCases;
  if (expectedDesigns === 47) {
    const root = new URL("../tests/fixtures/mapped/", import.meta.url);
    knownCases = [];
    for (const category of ["datapath", "equal", "sop"]) for (const name of await readdir(new URL(category + "/", root))) {
      if (name.endsWith("_mapped.v")) knownCases.push(name.slice(0, -9));
    }
  }
  validateStageManifest(manifest, { expectedDesigns, knownCases });
  const selected = option("cases")?.split(",");
  if (selected) assert.ok(selected.length && new Set(selected).size === selected.length &&
    selected.every(name => manifest.cases.some(entry => entry.name === name)), "Unknown or duplicate selected design");
  for (const entry of manifest.cases.filter(entry => entry.stage === "proc")) await checkedFile(entry.source, entry.sourceSha256, "RTL");
  await checkedFile(manifest.libraries[0].path, manifest.libraries[0].sha256, "Liberty");
  await checkBinaryIdentity(manifest.yosysPath, manifest.yosysSha256);
  const results = [], failures = [];
  console.log(`netlist stages: designs=${expectedDesigns}, provider=${providerId}, modes=${modes}, timeoutMs=${timeoutMs}, strict=true, noCollapse=true`);
  for (const [index, entry] of manifest.cases.entries()) {
    if (selected && !selected.includes(entry.name)) continue;
    for (const mode of modes) {
      const execution = await runStageWorker([manifestPath, String(index), mode, providerId], { timeoutMs });
      let metrics;
      try { metrics = JSON.parse(execution.stdout); } catch { /* Invalid output is a failed operation. */ }
      const context = { caseName: entry.name, stage: entry.stage, mode, provider: providerId };
      const passed = isStageWorkerSuccess(execution, metrics, { ...context, fileName: manifestPath,
        moduleName: manifest.top, jobId: `${index}:${mode}` });
      const failure = passed ? undefined : metrics?.failure || execution.failure || stageFailure(new Error(
        execution.timedOut ? "Stage worker timed out" : execution.outputLimited ? "Stage worker exceeded output limit" : "Stage worker failed or returned invalid metrics"
      ), { ...context, exitCode: execution.code, elapsedMs: execution.elapsedMs, stderr: execution.stderr });
      if (failure) failures.push(failure);
      const { stdout, ...boundedExecution } = execution;
      results.push({ ...context, passed, execution: boundedExecution, metrics, ...(failure ? { failure } : {}) });
      console.log(`${passed ? "PASS" : "FAIL"} ${entry.name}/${entry.stage} ${mode} ${execution.elapsedMs}ms`);
      if (failure) console.error(JSON.stringify(failure));
    }
  }
  const summary = { designs: selected?.length || expectedDesigns, stageInputs: results.length / 2, profiles: results.length,
    completeFixtureSet: expectedDesigns === 47 && !selected, provider: providerId,
    passed: results.filter(row => row.passed).length, failed: results.filter(row => !row.passed).length,
    byStage: Object.fromEntries(NETLIST_STAGES.map(stage => [stage, {
      profiles: results.filter(row => row.stage === stage).length,
      failed: results.filter(row => row.stage === stage && !row.passed).length
    }])) };
  await mkdir(dirname(reportPath), { recursive: true });
  const environment = { node: process.version, platform: process.platform, yosys: manifest.yosys,
    yosysSha256: manifest.yosysSha256, libraries: manifest.libraries };
  await writeFile(reportPath, JSON.stringify({ summary, manifestPath, timeoutMs, environment, results }, null, 2) + "\n");
  await writeFile(reportPath.replace(/\.json$/, "") + ".jsonl", failures.map(row => JSON.stringify(row)).join("\n") + (failures.length ? "\n" : ""));
  console.log(JSON.stringify(summary));
  process.exitCode = summary.failed ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === "--worker") await verifyWorker(...process.argv.slice(3));
    else await runMatrix(process.argv.slice(2));
  } catch (error) {
    const failure = stageFailure(error, { fileName: process.argv.find(arg => arg.startsWith("--manifest="))?.slice(11) });
    console.error(JSON.stringify(failure));
    const reportOption = process.argv.find(arg => arg.startsWith("--report="))?.slice(9);
    if (reportOption) {
      try {
        const report = resolve(reportOption);
        await mkdir(dirname(report), { recursive: true });
        await writeFile(report, JSON.stringify({ summary: { completeFixtureSet: false, failed: 1, profiles: 0 }, failure }, null, 2) + "\n");
        await writeFile(report.replace(/\.json$/, "") + ".jsonl", JSON.stringify(failure) + "\n");
      } catch { /* A report sink failure must not replace the original exception. */ }
    }
    process.exitCode = 1;
  }
}
