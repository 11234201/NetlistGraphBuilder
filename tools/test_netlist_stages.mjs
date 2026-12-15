import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";
import { NETLIST_STAGES, NETLIST_STAGE_MODES, isStageWorkerSuccess, matchesStageWorkerContext, parseStageOptions, readStageFixtureNames,
  resolveStageManifest, snapshotStageManifest, stageMatrixEvidence, validateStageManifest } from "./netlist_stage_policy.mjs";
export { NETLIST_STAGES, isStageWorkerSuccess, validateStageManifest } from "./netlist_stage_policy.mjs";

const modes = NETLIST_STAGE_MODES;
const tool = fileURLToPath(import.meta.url);
const sha = data => createHash("sha256").update(data).digest("hex");

export function stageFailure(error, context = {}) {
  const log = createProcessLog();
  log.append({ level: "error", phase: "graph", message: "Netlist stage regression failed",
    details: { operation: "netlist-stages.verify", code: "netlist-stages.failed", ...context, error } });
  return log.entries()[0];
}

export function stageWorkerResult(execution, context) {
  let metrics, parseError;
  try { metrics = JSON.parse(execution.stdout); } catch (error) { parseError = error; }
  const passed = isStageWorkerSuccess(execution, metrics, context);
  const ownedFailure = matchesStageWorkerContext(metrics, context) ? metrics?.failure : undefined;
  const cause = parseError || metrics?.failure?.details?.error;
  const failure = passed ? undefined : ownedFailure || execution.failure || stageFailure(new Error(
    execution.timedOut ? "Stage worker timed out" : execution.outputLimited ? "Stage worker exceeded output limit" : "Stage worker failed or returned invalid metrics",
    cause ? { cause } : undefined
  ), { ...context, exitCode: execution.code, elapsedMs: execution.elapsedMs, stderr: execution.stderr });
  return { passed, metrics, failure };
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
    child.once("error", error => finish({ code: null, failure: stageFailure(error, {
      fileName: args[0], jobId: `${args[1]}:${args[2]}`, mode: args[2], provider: args[3]
    }) }));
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
      rawNodes: workspace.fullGraph.nodes.length, rawEdges: workspace.fullGraph.edges.length,
      nodes: graph.nodes.length, edges: graph.edges.length, violations: 0, layoutStatus: graph.layoutStatus }));
  } catch (error) {
    console.log(JSON.stringify({ passed: false, ...context, failure: stageFailure(error, context) }));
    process.exitCode = 1;
  }
}

export async function runMatrix(args, { cwd = process.cwd(), env = process.env, home } = {}) {
  const options = parseStageOptions(args, { env });
  if (options.help) {
    console.log("node tools/test_netlist_stages.mjs [--full] [--manifest=file.json] [--report=file.json] [--provider=id] [--cases=dp_001] [--timeout-ms=45000] [--expected-designs=47]");
    return;
  }
  const reportPath = resolve(cwd, options.report || "dc_runs/netlist_stages_report.json");
  const originalManifestPath = await resolveStageManifest({ manifest: options.manifest, cwd, env, home });
  try {
    const bytes = await readFile(originalManifestPath), manifest = JSON.parse(bytes.toString("utf8"));
    const { providerId, timeoutMs, expectedDesigns, selected } = options;
    const knownCases = expectedDesigns === 47 ? await readStageFixtureNames() : undefined;
    validateStageManifest(manifest, { expectedDesigns, knownCases });
    const { manifestPath, manifestSha256 } = await snapshotStageManifest(bytes, { reportPath });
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
        const execution = await runStageWorker([manifestPath, String(index), mode, providerId], { timeoutMs, cwd });
        const context = { caseName: entry.name, stage: entry.stage, mode, provider: providerId };
        const { passed, metrics, failure } = stageWorkerResult(execution, { ...context, fileName: manifestPath,
          moduleName: manifest.top, jobId: `${index}:${mode}` });
        if (failure) failures.push(failure);
        const { stdout, ...boundedExecution } = execution;
        results.push({ ...context, manifestIndex: index, passed, execution: boundedExecution, metrics, ...(failure ? { failure } : {}) });
        console.log(`${passed ? "PASS" : "FAIL"} ${entry.name}/${entry.stage} ${mode} ${execution.elapsedMs}ms`);
        if (failure) console.error(JSON.stringify(failure));
      }
    }
    const summary = { designs: selected?.length || expectedDesigns, stageInputs: results.length / 2, profiles: results.length,
      completeFixtureSet: expectedDesigns === 47 && !selected, fullGate: options.fullGate, provider: providerId,
      passed: results.filter(row => row.passed).length, failed: results.filter(row => !row.passed).length,
      byStage: Object.fromEntries(NETLIST_STAGES.map(stage => [stage, {
        profiles: results.filter(row => row.stage === stage).length,
        failed: results.filter(row => row.stage === stage && !row.passed).length
      }])),
      byMode: Object.fromEntries(modes.map(mode => [mode, { profiles: results.filter(row => row.mode === mode).length,
        failed: results.filter(row => row.mode === mode && !row.passed).length }])) };
    await mkdir(dirname(reportPath), { recursive: true });
    const environment = { node: process.version, platform: process.platform, yosys: manifest.yosys,
      yosysSha256: manifest.yosysSha256, libraries: manifest.libraries };
    const report = { summary, manifestPath, originalManifestPath, manifestSha256, timeoutMs, environment, results,
      fullGate: options.fullGate, strictRouting: true, fullNode: true, fallbackForbidden: true };
    if (options.fullGate && !summary.failed) {
      try { report.evidence = stageMatrixEvidence(report, { knownCases, providerId }); }
      catch (error) {
        report.failure = stageFailure(error, { fileName: manifestPath }); failures.push(report.failure);
        console.error(JSON.stringify(report.failure));
      }
    }
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
    await writeFile(reportPath.replace(/\.json$/, "") + ".jsonl", failures.map(row => JSON.stringify(row)).join("\n") + (failures.length ? "\n" : ""));
    console.log(JSON.stringify(summary));
    process.exitCode = summary.failed || report.failure ? 1 : 0;
  } catch (error) { if (error && typeof error === "object" && !error.fileName) error.fileName = originalManifestPath; throw error; }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv[2] === "--worker") {
      assert.equal(process.argv.length, 7, "Invalid worker arguments; --full cannot use the worker entry");
      await verifyWorker(...process.argv.slice(3));
    }
    else await runMatrix(process.argv.slice(2));
  } catch (error) {
    const explicitManifest = process.argv.find(arg => arg.startsWith("--manifest="))?.slice(11);
    const workerManifest = process.argv[2] === "--worker" && process.argv[3];
    const failure = stageFailure(error, { fileName: error.fileName || (explicitManifest && resolve(explicitManifest)) || (workerManifest && resolve(workerManifest)) });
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
