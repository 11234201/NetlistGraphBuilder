import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";
import { browserSuites, demand, pythonCounts, pythonSuites, releaseEnvironment,
  requiredChecks, validateCheck, verifyReceipt } from "./release_policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const [mode, reportPath, ...extra] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(file, "utf8"));
const env = releaseEnvironment(process.env);
const probe = (cmd, ...args) => execFileSync(cmd, args, {
  cwd: root, env, timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
}).trim();
const head = () => probe("git", "rev-parse", "--verify", "HEAD");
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
      code: error.code || "release.failed", stage, commit: receipt?.commit, error } };
  try { log.append(entry); console.error(JSON.stringify(log.entries().at(-1))); }
  catch { console.error("Release acceptance failed at " + stage); }
}

function save() {
  const path = join(directory, "report.json");
  writeFileSync(path + ".tmp", JSON.stringify(receipt, null, 2) + "\n");
  renameSync(path + ".tmp", path);
  if (log.size) writeFileSync(join(directory, "failures.jsonl"), log.toJsonLines());
}

function checkCheckout() {
  demand(head() === receipt.commit && !probe("git", "status", "--porcelain", "--untracked-files=normal"),
    "Run test:release in a clean checkout of one commit");
}

async function preflight() {
  demand(process.platform === "linux", "Release acceptance requires Linux");
  if (mode === "release") checkCheckout();
  for (const name of ["ngb", "examples/yosys_adapter/start_provider_gui.sh"]) probe("test", "-x", name);
  const which = name => resolve(root, probe("which", "--", name));
  env.NGB_YOSYS_BINARY = which(env.NGB_YOSYS_BINARY || "yosys");
  env.NGB_TCLSH = which(env.NGB_TCLSH || "tclsh");
  env.NGB_PYTHON = which(env.NGB_PYTHON || "python3");
  // Several of the original Tcl/Python helpers also use PATH directly.
  for (const name of ["python3", "tclsh", "cmake", "ctest", "gzip"]) which(name);
  env.NGB_PLAYWRIGHT_MODULE ||= "playwright";
  const { chromium } = await import(env.NGB_PLAYWRIGHT_MODULE);
  env.NGB_CHROME = which(env.NGB_CHROME || chromium.executablePath());
  receipt.tools = { node: process.version, yosys: probe(env.NGB_YOSYS_BINARY, "-V"),
    python: probe(env.NGB_PYTHON, "--version"), chrome: probe(env.NGB_CHROME, "--version") };
}

// Each suite has a private evidence directory. Keep large logs, SVGs and
// screenshots there. Only the small report crosses to the packaging host.
function browserEvidence(id, path) {
  const records = readdirSync(path, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => join(path, item.name, "acceptance.json")).filter(existsSync).map(read);
  demand(records.length >= browserSuites[id], "Missing browser acceptance records for " + id);
  if (id === "yosys_adapter") return { gui: records.some(row => row.browser?.tclSelection && row.browser.liveProviderGui) };
  if (id === "yosys_qa_scenario") {
    const large = records.find(row => row.browser?.whole?.backend === "canvas");
    return { canvasNodes: large?.wholeNodes, lod: large?.browser.lod.length, exportedNodes: large?.browser.exported.nodes };
  }
  if (id === "yosys_workflow_regressions") {
    const lanes = {};
    for (const row of records) {
      demand(row.stages.every(stage => stage.status === "PASS") && !row.pageErrors.length, "Failed workflow " + row.lane);
      lanes[row.lane] = row.stages.length;
    }
    return { lanes };
  }
  if (id === "yosys_qa_history_pages") return { pages: records.some(row =>
    row.checks?.refreshClearedSelectionAndHistory && row.checks?.pageIsolation?.p2UnchangedOnP1Click === true) };
  return {};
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
    const timeout = setTimeout(() => stopGroup(child.pid), 30 * 60 * 1000);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      activeGroups.delete(child.pid);
      if (code === 0) accept();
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
  const run = (cmd, ...args) => runProcess(cmd, args, file, { cwd: root, env: settings });
  const node = (...args) => run(process.execPath, ...args);
  const test = async (...args) => {
    await node("--test-reporter=./tools/test-reporters/release.mjs", ...args);
    return read(counts);
  };
  const output = () => readFileSync(file, "utf8");
  if (id in pythonSuites) {
    const folder = id === "yosys_qa_helpers_e2e" ? "tests/e2e" : "examples/yosys_adapter";
    // Keep diagnostic stdout in order with unittest's stderr summary.
    await run(env.NGB_PYTHON, "-u", "-B", folder + "/" + id + ".py", "-v");
    return pythonCounts(output());
  }
  if (id in browserSuites) {
    const result = await test("tests/e2e/" + id + "_e2e.mjs");
    return { ...result, ...browserEvidence(id, path) };
  }
  if (id === "live_provider") {
    await node("tests/e2e/live_provider_e2e.mjs");
    const { stages } = read(join(path, "live_provider_node.json"));
    return { passed: stages.length, staleTiming: stages.some(stage => stage.staleMetrics === 0 && stage.explicitRefresh === 2) };
  }
  if (id === "native_events") {
    await run("cmake", "-S", ".", "-B", build(), "-DCMAKE_BUILD_TYPE=Release", "-DNGB_BUILD_TESTS=ON");
    await run("cmake", "--build", build(), "-j", "2", "--target", "ngb", "ngb-workbench-events-test");
    await runProcess("ctest", ["-R", "^ngb-workbench-events$", "--output-on-failure"], file, { cwd: build(), env: settings });
    demand(/100% tests passed, 0 tests failed out of 1/.test(output()), "Missing native event test");
    return { passed: 1 };
  }
  if (id === "selection_events") return test("tests/e2e/selection_events_host_e2e.mjs");
  if (id === "remote_protocol") return test("tests/e2e/remote_workbench_protocol.mjs", settings.NGB_NATIVE_BINARY);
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
    try {
      const result = { status: "passed", skipped: [], ...await execute(id), durationMs: Date.now() - started };
      validateCheck(id, result, requiredChecks(mode)[id]);
      receipt.checks[id] = result;
      console.log(`PASS ${id} (${result.passed} checks, ${result.durationMs} ms)`);
    } catch (error) {
      if (cancelled) return;
      receipt.checks[id] = { status: "failed", durationMs: Date.now() - started };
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
    demand(!probe("git", "status", "--porcelain", "--", "package.json", "tools/release_acceptance.mjs",
      "tools/release_policy.mjs", "tools/build-windows-release.ps1"), "Release scripts must match HEAD");
    console.log(verifyReceipt(read(resolve(reportPath)), commit, version()));
    return;
  }
  demand(["yosys", "release"].includes(mode) && !reportPath, "Use yosys, release or verify <report>");
  const base = join(root, "dc_runs/release_acceptance");
  mkdirSync(base, { recursive: true });
  directory = mkdtempSync(join(base, mode + "-"));
  console.log("Acceptance report " + join(directory, "report.json"));
  receipt = { schema: 1, mode, status: "running", platform: process.platform, version: version(),
    started: new Date().toISOString(), checks: {} };
  if (mode === "release") receipt.commit = head();
  await preflight();
  save();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const groups = [
    ["yosys_workflow_regressions", ...Object.keys(pythonSuites)],
    [...Object.keys(browserSuites).filter(id => id !== "yosys_workflow_regressions"), "live_provider"],
    ["native_events", "selection_events", "remote_protocol"]
  ];
  if (mode === "release") {
    groups[2].push("unit", "architecture");
    groups.push(["mapped", "benchmark"]);
  }
  if (availableParallelism() >= 8) await Promise.all(groups.map(runGroup));
  else for (const group of groups) await runGroup(group);
  if (cancelled) {
    receipt.status = "cancelled";
    receipt.signal = cancelled;
    receipt.finished = new Date().toISOString();
    save();
    process.exitCode = cancelled === "SIGINT" ? 130 : 143;
    console.error("CANCELLED " + join(directory, "report.json"));
    return;
  }
  if (mode === "release") checkCheckout();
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
