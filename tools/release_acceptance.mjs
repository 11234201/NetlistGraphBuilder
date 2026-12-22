import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";
import { browserEvidence, fileIrEvidence, partialFileIrEvidence, selectionEvidence } from "./release_evidence.mjs";
import { collectDiagnostics } from "./release_diagnostics.mjs";
import { browserSuites, demand, fileIrHosts, fileIrScenarios, pythonCounts, pythonSuites, releaseEnvironment,
  requiredChecks, requiresDiagnostics, validateCheck, verifyReceipt } from "./release_policy.mjs";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { readStageFixtureNames, resolveStageManifest, stageMatrixEvidence, validateStageManifest } from "./netlist_stage_policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const [mode, reportPath, ...extra] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(file, "utf8"));
const env = releaseEnvironment(process.env);
const probe = (cmd, ...args) => execFileSync(cmd, args, {
  cwd: root, env, timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
}).trim();
const git = (...args) => probe("git", "--no-replace-objects", ...args);
function head() {
  // An extracted tree under dist/ or dc_runs/ must never inherit its parent's HEAD.
  demand(existsSync(join(root, ".git")) &&
    relative(realpathSync(root), realpathSync(git("rev-parse", "--show-toplevel"))) === "",
    "Release verification requires the checkout root");
  return git("rev-parse", "--verify", "HEAD");
}
const version = () => read(join(root, "package.json")).version;
const log = createProcessLog();
let directory, receipt;
const activeGroups = new Set();
let cancelled;

function stopGroup(pid) {
  try { process.kill(-pid, "SIGKILL"); } catch { /* Already closed. */ }
}

function cancel(signal) {
  cancelled = signal;
  for (const pid of activeGroups) stopGroup(pid);
}

function failure(error, stage) {
  const entry = { level: "error", phase: "launcher", message: "Release acceptance failed",
    details: { operation: mode === "release" ? "release.acceptance" : "release." + mode,
      code: error.code || "release.failed", stage, commit: receipt?.commit, fileName: error.fileName, error } };
  try { log.append(entry); console.error(JSON.stringify(log.entries().at(-1))); }
  catch { console.error("Release acceptance failed at " + stage); }
}

function save() {
  const path = join(directory, "report.json");
  writeFileSync(path + ".tmp", JSON.stringify(receipt, null, 2) + "\n");
  renameSync(path + ".tmp", path);
  if (log.size) writeFileSync(join(directory, "failures.jsonl"), log.toJsonLines());
}

function checkCheckout(commit, paths = []) {
  // Skip-worktree and assume-unchanged entries can hide edits from status.
  const index = git("ls-files", "-v", "--error-unmatch", "--", ...paths);
  demand(!/^[a-zS] /m.test(index) &&
    !git("status", "--porcelain", "--untracked-files=normal", "--", ...paths) && head() === commit,
    paths.length ? "Release scripts must match HEAD" : "Run test:release in a clean checkout of one commit");
}

async function preflight() {
  demand(process.platform === "linux", "Release acceptance requires Linux");
  if (mode === "release") {
    checkCheckout(receipt.commit);
    const originalManifestPath = await resolveStageManifest({ cwd: root, env });
    let bytes;
    try {
      bytes = readFileSync(originalManifestPath);
      validateStageManifest(JSON.parse(bytes.toString("utf8")), { knownCases: await readStageFixtureNames() });
    } catch (error) { error.fileName = originalManifestPath; throw error; }
    // Pin one small manifest before parallel suites start. Large, hash-checked
    // RTL/Verilog/JSON/Liberty inputs stay in the shared fixture pool.
    const manifestPath = join(directory, "netlist-stage-manifest.json");
    writeFileSync(manifestPath, bytes, { flag: "wx" });
    receipt.inputs = { netlistStages: { originalManifestPath, manifestPath,
      sha256: createHash("sha256").update(bytes).digest("hex") } };
  }
  for (const name of ["ngb", "examples/yosys_adapter/start_provider_gui.sh"]) probe("test", "-x", name);
  const which = name => resolve(root, probe("which", "--", name));
  env.NGB_YOSYS_BINARY = which(env.NGB_YOSYS_BINARY || "yosys");
  env.NGB_TCLSH = which(env.NGB_TCLSH || "tclsh");
  env.NGB_PYTHON = which(env.NGB_PYTHON || "python3");
  env.PYTHON = env.NGB_PYTHON;
  // Several of the original Tcl/Python helpers also use PATH directly.
  for (const name of ["python3", "tclsh", "cmake", "ctest", "gzip"]) which(name);
  env.NGB_PLAYWRIGHT_MODULE ||= "playwright";
  const { chromium } = await import(env.NGB_PLAYWRIGHT_MODULE);
  env.NGB_CHROME = which(env.NGB_CHROME || chromium.executablePath());
  // Python launchers run in several parallel suites before the CMake build
  // has finished. Give this run a fresh parser from the checked-out sources.
  const runtime = join(directory, "runtime");
  await runProcess(process.execPath, ["tools/build_file_ir_runtime.mjs", runtime],
    join(directory, "parser-build.log"), {cwd:root, env});
  env.NGB_FILE_IR_RUNTIME = join(runtime, "ngb-file-ir");
  const fileIr = probe(env.NGB_FILE_IR_RUNTIME, "--version");
  demand(fileIr === "ngb-file-ir/2", "Incompatible release file IR runtime");
  receipt.tools = { fileIr, node: process.version, yosys: probe(env.NGB_YOSYS_BINARY, "-V"),
    python: probe(env.NGB_PYTHON, "--version"), chrome: probe(env.NGB_CHROME, "--version") };
}

// Each suite has a private evidence directory. Keep large logs, SVGs and
// screenshots there. Only the small report crosses to the packaging host.
function readBrowserRecords(path) {
  return readdirSync(path, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => join(path, item.name, "acceptance.json")).filter(existsSync).map(read);
}

function runProcess(cmd, args, file, options) {
  return new Promise((accept, reject) => {
    demand(!cancelled, "Release acceptance cancelled");
    const fd = openSync(file, "a");
    let child;
    try { child = spawn(cmd, args, { ...options, stdio: ["ignore", fd, fd], detached: true }); }
    finally { closeSync(fd); }
    // Include descendants in the deadline (Chrome, Tcl, provider and Yosys).
    if (child.pid) activeGroups.add(child.pid);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      stopGroup(child.pid);
    }, 30 * 60 * 1000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      activeGroups.delete(child.pid);
      if (timedOut) reject(Object.assign(new Error(`${cmd} timed out, see ${relative(root, file)}`), { code: "release.timeout" }));
      else if (code === 0) accept();
      else reject(Object.assign(new Error(`${cmd} exited with ${signal || code}, see ${relative(root, file)}`),
        { code: "release.child-failed", exitCode: code, signal }));
    });
  });
}

const build = () => join(directory, "build");
async function execute(id) {
  const file = join(directory, id + ".log"), path = join(directory, id);
  const counts = path + ".counts.json";
  const settings = { ...env, NGB_RELEASE_COUNTS: counts, NGB_RELEASE_EVIDENCE: path,
    NGB_NATIVE_BINARY: join(build(), "native/ngb") };
  if (requiresDiagnostics(id)) {
    settings.NGB_RELEASE_AUDIT = path + ".diagnostics.jsonl";
    settings.NGB_LOG_DIR = join(path, "launcher");
  }
  const run = (cmd, ...args) => runProcess(cmd, args, file, { cwd: root, env: settings });
  const node = (...args) => run(process.execPath, ...args);
  const test = async (...args) => {
    await node("--test-reporter=./tools/test-reporters/release.mjs", ...args);
    return read(counts);
  };
  const output = () => readFileSync(file, "utf8");
  if (id in pythonSuites || id === "selection_events_tcl_e2e") {
    const folder = id.endsWith("_e2e") ? "tests/e2e" : "examples/yosys_adapter";
    // Keep diagnostic stdout in order with unittest's stderr summary.
    await run(env.NGB_PYTHON, "-u", "-B", folder + "/" + id + ".py", "-v");
    return pythonCounts(output());
  }
  if (id in browserSuites) {
    if (id === "yosys_workflow_regressions") settings.NGB_YOSYS_WORKFLOW_LANE = "all";
    const result = await test("tests/e2e/" + id + "_e2e.mjs");
    return { ...result, ...browserEvidence(id, readBrowserRecords(path)) };
  }
  if (id === "live_provider") {
    await node("tests/e2e/live_provider_e2e.mjs");
    const { adapter, stages } = read(join(path, "live_provider_node.json"));
    demand(adapter === "node" && new Set(stages.map(stage => stage.name)).size === stages.length, "Incomplete live provider run");
    return { passed: stages.length, staleTiming: stages.some(stage => stage.staleMetrics === 0 &&
      stage.displayedBeforeRefresh === 1 && stage.availableRevision === 2 && stage.explicitRefresh === 2 && stage.cameraPreserved) };
  }
  if (id === "native_events") {
    await run("cmake", "-S", ".", "-B", build(), "-DCMAKE_BUILD_TYPE=Release", "-DNGB_BUILD_TESTS=ON");
    await run("cmake", "--build", build(), "-j", "2", "--target", "ngb", "ngb-workbench-events-test");
    await runProcess("ctest", ["-R", "^ngb-workbench-events$", "--output-on-failure"], file, { cwd: build(), env: settings });
    demand(/100% tests passed, 0 tests failed out of 1/.test(output()), "Missing native event test");
    return { passed: 1 };
  }
  if (id === "selection_events") return test("tests/e2e/selection_events_host_e2e.mjs");
  if (id === "selection_browser") {
    await node("tests/e2e/selection_events_e2e.mjs", settings.NGB_NATIVE_BINARY);
    return selectionEvidence(read(join(path, "selection_events_browser.json")));
  }
  if (id === "remote_protocol") return test("tests/e2e/remote_workbench_protocol.mjs", settings.NGB_NATIVE_BINARY, env.NGB_PYTHON);
  if (id === "server_file_ir") {
    const records = [];
    for (const scenario of fileIrScenarios) {
      const folder = join(path, scenario);
      Object.assign(settings, {
        NGB_ADAPTERS:fileIrHosts.join(","), NGB_RELEASE_COMMIT:receipt.commit, NGB_RELEASE_EVIDENCE:folder,
        NGB_TEST_NETLIST_IR:scenario === "netlist" ? "1" : "0",
        NGB_TEST_ATTACHMENT_IR:scenario === "attachment" ? "1" : "0",
        NGB_TEST_AIG_IR:scenario === "aig" ? "1" : "0"
      });
      await node("tests/e2e/workbench_page_isolation.mjs");
      const entries = readdirSync(folder, {withFileTypes:true});
      demand(entries.length === fileIrHosts.length && entries.every(dir => dir.isDirectory() && fileIrHosts.includes(dir.name)),
        "Missing or unexpected server file IR evidence directory");
      for (const {name} of entries) {
        let record;
        try { record = read(join(folder, name, "acceptance.json")); }
        catch { throw new Error("Missing or invalid server file IR evidence for " + name + "/" + scenario); }
        demand(record?.adapter === name && record.scenario === scenario, "Wrong server file IR evidence location");
        records.push(record);
      }
    }
    return fileIrEvidence(records, receipt.commit);
  }
  if (id === "unit") return test("tools/run-unit-tests.mjs");
  if (id === "architecture") {
    await node("tools/check_architecture.mjs");
    demand(/unresolved=0, boundaryViolations=0, cycles=0/.test(output()), "Missing architecture summary");
    return { passed: 1 };
  }
  if (id === "mapped") {
    await node("tools/test-mapped-cases.mjs", "--hard");
    const match = /mapped cases=(\d+), failed=0, violations=0\/0, .*hardInvariants=true, provider=([^,]+), noCollapse=true/.exec(output());
    demand(match, "Missing strict full-node mapped results");
    return { passed: Number(match[1]), provider: match[2], fullNode: true, hardInvariants: true };
  }
  if (id === "netlist_stages") {
    const report = join(directory, "netlist-stages.json");
    try {
      await node("tools/test_netlist_stages.mjs", "--full", `--manifest=${receipt.inputs.netlistStages.manifestPath}`,
        `--report=${report}`, `--provider=${DEFAULT_LAYOUT_PROVIDER_ID}`);
      const matrix = read(report);
      demand(matrix.manifestSha256 === receipt.inputs.netlistStages.sha256, "Stage manifest changed during release verification");
      return stageMatrixEvidence(matrix, { knownCases: await readStageFixtureNames() });
    } catch (error) { error.fileName = report; throw error; }
  }
  if (id === "benchmark") {
    await node("tools/benchmark-large.mjs");
    const metrics = JSON.parse(output().trim().split("\n").at(-1));
    demand(metrics.fullNode, "Expected a full-node benchmark");
    return { passed: metrics.phases.length, provider: metrics.providerId, fullNode: metrics.fullNode };
  }
  throw new Error("Unimplemented release check " + id);
}

async function runGroup(ids) {
  for (const id of ids) {
    if (cancelled) return;
    const started = Date.now();
    console.log("Running " + id);
    let diagnostics, attemptedAudit = false;
    try {
      const result = { status: "passed", skipped: [], ...await execute(id), durationMs: Date.now() - started };
      if (requiresDiagnostics(id)) {
        attemptedAudit = true;
        diagnostics = await collectDiagnostics(id, join(directory, id));
        result.diagnostics = diagnostics;
      }
      validateCheck(id, result, requiredChecks(mode)[id]);
      receipt.checks[id] = result;
      console.log(`PASS ${id} (${result.passed} checks, ${result.durationMs} ms)`);
    } catch (error) {
      if (cancelled) return;
      if (!attemptedAudit && requiresDiagnostics(id)) {
        // Retain partial observations without replacing the original test error.
        try { diagnostics = await collectDiagnostics(id, join(directory, id)); }
        catch (auditError) { failure(auditError, id); }
      }
      receipt.checks[id] = { status: "failed", durationMs: Date.now() - started, diagnostics };
      if (id === "server_file_ir") {
        receipt.checks[id].fileIr = partialFileIrEvidence((adapter, scenario) => {
          const file = join(directory, id, scenario, adapter, "acceptance.json");
          return existsSync(file) ? read(file) : undefined;
        }, receipt.commit);
      }
      failure(error, id);
    }
    save();
  }
}

async function main() {
  demand(!extra.length, "Unexpected release arguments");
  if (mode === "verify") {
    demand(reportPath, "Provide -AcceptanceReport or NGB_RELEASE_REPORT from test:release");
    const commit = head();
    checkCheckout(commit, ["package.json", "tools/release_acceptance.mjs", "tools/release_policy.mjs",
      "tools/release_evidence.mjs", "tools/release_diagnostics.mjs", "tools/release_diagnostic_policy.mjs",
      "tests/e2e/file_ir_acceptance.mjs", "tests/e2e/workbench_page_isolation.mjs",
      "tests/e2e/netlist_ir_pages.mjs", "tests/e2e/attachment_ir_pages.mjs", "tests/e2e/aig_ir_pages.mjs",
      "tests/e2e/acceptance_diagnostics.mjs", "tests/e2e/acceptance_diagnostics.py",
      "tools/netlist_stage_policy.mjs", "tools/test_netlist_stages.mjs", "tools/fixture_worker_output.mjs",
      "tools/build-windows-release.ps1", "tests/fixtures/mapped", "src/layout/providerDefaults.js",
      "src/app/processLog.js", "src/foundation/log_details.js"]);
    console.log(verifyReceipt(read(resolve(reportPath)), commit, version()));
    return;
  }
  demand(["yosys", "release"].includes(mode) && !reportPath, "Use yosys, release or verify <report>");
  const base = join(root, "dc_runs/release_acceptance");
  mkdirSync(base, { recursive: true });
  directory = mkdtempSync(join(base, mode + "-"));
  console.log("Acceptance report " + join(directory, "report.json"));
  receipt = { schema: 4, mode, status: "running", platform: process.platform, version: version(),
    started: new Date().toISOString(), checks: {} };
  if (mode === "release") receipt.commit = head();
  await preflight();
  save();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const groups = [
    ["yosys_workflow_regressions", ...Object.keys(pythonSuites)],
    [...Object.keys(browserSuites).filter(id => id !== "yosys_workflow_regressions"), "live_provider"],
    ["native_events", "selection_events", "selection_events_tcl_e2e", "selection_browser", "remote_protocol"]
  ];
  if (mode === "release") {
    groups[2].push("server_file_ir", "unit", "architecture");
    groups.push(["mapped", "benchmark"]);
  }
  if (os.availableParallelism?.() >= 8) await Promise.all(groups.map(runGroup));
  else for (const group of groups) await runGroup(group);
  // Keep the 45s/profile matrix separate from our own Chrome, Yosys, unit and
  // benchmark load. Its existing per-check 30-minute outer deadline still applies.
  if (mode === "release" && !cancelled) await runGroup(["netlist_stages"]);
  if (cancelled) {
    receipt.status = "cancelled";
    receipt.signal = cancelled;
    receipt.finished = new Date().toISOString();
    save();
    process.exitCode = cancelled === "SIGINT" ? 130 : 143;
    console.error("CANCELLED " + join(directory, "report.json"));
    return;
  }
  if (mode === "release") checkCheckout(receipt.commit);
  const complete = Object.keys(requiredChecks(mode)).every(id => receipt.checks[id]?.status === "passed");
  receipt.status = complete ? "passed" : "failed";
  receipt.finished = new Date().toISOString();
  if (complete && mode === "release") verifyReceipt(receipt, receipt.commit, version());
  save();
  if (!complete) process.exitCode = 1;
  console.log(receipt.status.toUpperCase() + " " + join(directory, "report.json"));
}

try { await main(); }
catch (error) {
  failure(error, mode === "verify" ? "receipt" : receipt?.tools ? "finalize" : "preflight");
  if (receipt) {
    receipt.status = "failed";
    try { save(); } catch { /* Keep the original error. */ }
  }
  process.exitCode = 1;
}
