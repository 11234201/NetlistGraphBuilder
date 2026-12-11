// Optional real-host alias regression. No shared converter, benchmark or default
// npm/CTest input is modified. Each comparison starts two fresh Yosys processes:
// the host's automatic-ID counter survives design -reset inside one process.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeProviderParams, normalizeProviderResponse } from "../../../../src/contracts/data_provider.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const plugin = resolve(process.env.NGB_YOSYS_PLUGIN || join(root, "dc_runs/yosys_cpp_build/ngb_provider.so"));
const python = process.env.NGB_PYTHON || "python3";
const converter = resolve(process.env.NGB_YOSYS_DTO_MODULE || join(root, "examples/yosys_adapter/yosys_dto.py"));
const cases = ["minimal_mixed", "two_runs", "ascending_nonzero", "constant_runs", "all_identity", "all_alias", "escaped_scalar"];
const base = join(root, "dc_runs/phase4_yosys_cpp_plugin"); await mkdir(base, { recursive: true });
const output = await mkdtemp(join(base, "alias-runs-"));
const report = { status: "running", cases: [], converterSha256: createHash("sha256").update(await readFile(converter)).digest("hex") };
const credentials = [];
const redact = value => credentials.reduce((text, credential) => text.replaceAll(credential, "[redacted]"), String(value));
const quote = value => '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
const comparable = graph => { const result = structuredClone(graph); result.diagnostics = []; return result; };
const aliases = graph => graph.assigns.filter(item => item.lhs.kind === "reference" && item.lhs.canonicalId === "w");

async function verifyCase(name) {
  const token = "alias-test-" + randomUUID(); credentials.push(token);
  const child = spawn("stdbuf", ["-oL", binary, "-Q", "-T", "-m", plugin, "-c", join(root, "examples/yosys_adapter/cpp_plugin/tests/host.tcl")], {
    cwd: output, env: { ...process.env, NGB_PROVIDER_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"]
  });
  const evidence = { name, equal: false }; report.cases.push(evidence);
  let lines = [], buffered = "", stdout = "", stderr = "", exited = false;
  let credentialLeak = false, stdoutTail = "", stderrTail = "", childError, failure, url, serial = 0;
  const closed = new Promise(resolve => child.once("close", (code, signal) => { exited = true; resolve({ code, signal }); }));
  child.once("error", error => { childError = error; }); child.stdin.on("error", error => { childError ||= error; });
  child.stdout.on("data", part => {
    const text = part.toString(); credentialLeak ||= (stdoutTail + text).includes(token); stdoutTail = (stdoutTail + text).slice(-(token.length - 1));
    stdout = (stdout + text).slice(-1048576); buffered += text;
    let end; while ((end = buffered.indexOf("\n")) !== -1) { lines.push(buffered.slice(0, end)); buffered = buffered.slice(end + 1); }
  });
  child.stderr.on("data", part => {
    const text = part.toString(); credentialLeak ||= (stderrTail + text).includes(token); stderrTail = (stderrTail + text).slice(-(token.length - 1));
    stderr = (stderr + text).slice(-1048576);
  });
  async function until(read, label) {
    const end = Date.now() + 30000;
    while (Date.now() < end) { const result = read(); if (result) return result; if (exited || childError) throw childError || new Error(label + ": host exited"); await sleep(5); }
    throw new Error(label + ": timed out");
  }
  async function command(text) {
    const start = lines.length; child.stdin.write(text + "\n");
    const done = await until(() => lines.slice(start).find(line => line.startsWith("NGB_TEST_COMMAND_DONE ")), "Owner command");
    assert.equal(done, "NGB_TEST_COMMAND_DONE 0"); return lines.slice(start);
  }
  async function rpc(method, params) {
    normalizeProviderParams(method, params); const id = ++serial;
    const response = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200); const dto = normalizeProviderResponse(method, await response.json()); assert.equal(dto.id, id); assert.ok(!dto.error); return dto.result;
  }
  try {
    const rtl = join(root, "examples/yosys_adapter/cpp_plugin/tests/fixtures/alias_runs", name + ".v");
    const records = await command("read_verilog " + quote(rtl) + "; hierarchy -top adapter_top; proc; ngb_provider_start");
    const ready = JSON.parse(records.find(line => line.startsWith("NGB_PROVIDER_READY ")).slice("NGB_PROVIDER_READY ".length));
    url = `http://127.0.0.1:${ready.port}`;
    const info = await rpc("design.getInfo", {});
    const graph = await rpc("design.getModuleGraph", { designId: info.designId, revision: 1, moduleName: "adapter_top", occurrencePath: [], includeLeafCells: true });
    const baseline = await promisify(execFile)(python, ["-B", join(root, "examples/yosys_adapter/cpp_plugin/tests/alias_runs_oracle.py"),
      "--yosys", binary, "--rtl", rtl, "--dto-module", converter], { cwd: output, maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
    const oracle = JSON.parse(baseline.stdout); assert.equal(oracle.converterSha256, report.converterSha256);
    const expected = oracle.modules.find(module => module.canonicalId === "adapter_top");
    assert.deepEqual(comparable(graph), comparable(expected), "Complete same-pass DTO equality: " + name);
    const runs = aliases(graph);
    if (name === "minimal_mixed") assert.deepEqual(runs.map(item => item.lhs.signalSpan), [{ signalId: "w", left: 0, right: 0 }]);
    if (name === "two_runs") assert.deepEqual(runs.map(item => item.lhs.signalSpan.left), [0, 2]);
    if (name === "ascending_nonzero") assert.deepEqual(runs.map(item => [item.lhs.signalSpan.left, item.lhs.signalSpan.right]), [[6, 6], [4, 4]]);
    if (name === "constant_runs") assert.deepEqual(runs.map(item => item.rhs), [{ kind: "constant", bits: "0" }, { kind: "constant", bits: "z" }]);
    if (name === "all_identity") assert.equal(runs.length, 0);
    if (name === "all_alias") assert.deepEqual(runs.map(item => item.lhs.signalSpan), [{ signalId: "w", left: 1, right: 0 }]);
    if (name === "escaped_scalar") {
      const scalar = graph.nets.find(net => net.canonicalId === "sig[3:0]"); assert.equal(scalar.range, null); assert.equal(scalar.signalSpan, null); assert.equal(scalar.escaped, true);
    }
    Object.assign(evidence, { assigns: graph.assigns.length, wireRuns: runs.length, equal: true });
    await command("ngb_provider_stop");
  } catch (error) { failure = error; }
  finally {
    if (!exited && !child.stdin.destroyed) child.stdin.end("quit\n");
    let forced = false; const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 10000);
    const outcome = await closed; clearTimeout(timer); evidence.shutdown = { ...outcome, forced };
    if (outcome.code !== 0 || outcome.signal || forced || credentialLeak) failure ||= new Error("Alias host exit/credential verification failed");
    if (failure) evidence.hostTail = { stdout: redact(stdout).slice(-4096), stderr: redact(stderr).slice(-4096) };
  }
  if (failure) throw failure;
}

let failure;
try { for (const name of cases) await verifyCase(name); report.status = "passed"; }
catch (error) { failure = error; report.status = "failed"; }
finally {
  if (failure) report.diagnostic = { operation: "yosys.alias-runs", code: "yosys.alias-regression-failed", error: {
    name: failure.name, message: redact(failure.message), stack: redact(failure.stack) } };
  await writeFile(join(output, "acceptance.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ event: "yosys-alias-runs", status: report.status, output, cases: report.cases.length, converterSha256: report.converterSha256 }));
}
if (failure) process.exitCode = 1; // The redacted original diagnostic is already in acceptance.json.
