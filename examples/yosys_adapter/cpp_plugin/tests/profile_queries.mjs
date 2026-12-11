// Optional instruction profile, not a latency acceptance benchmark. It uses an
// existing original 1024-cell benchmark input and leaves that input unchanged.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const plugin = await realpath(process.env.NGB_YOSYS_PLUGIN);
const input = await realpath(process.argv[2]);
const binary = process.env.NGB_YOSYS_BINARY || "yosys", token = "profile-" + randomUUID();
const base = join(root, "dc_runs/profile"); await mkdir(base, { recursive: true });
const output = await mkdtemp(join(base, "queries-")), vgdb = join(output, "vgdb");
const env = { ...process.env, NGB_PROVIDER_TOKEN: token, TMPDIR: output };
const child = spawn("stdbuf", ["-oL", "valgrind", "--tool=callgrind", "--instr-atstart=no", "--separate-threads=no",
  "--vgdb-prefix=" + vgdb, "--callgrind-out-file=" + join(output, "callgrind.out.%p"), "--log-file=" + join(output, "valgrind.log"),
  binary, "-Q", "-T", "-m", plugin, "-c", join(root, "examples/yosys_adapter/cpp_plugin/tests/host.tcl")], {
  cwd: output, env, stdio: ["pipe", "pipe", "pipe"] });
let buffer = "", stdout = "", stderr = "", exited = false, sequence = 0, failure;
const rows = [], controls = [];
child.stdout.on("data", part => {
  const text = part.toString(); stdout = (stdout + text).slice(-4 * 1024 * 1024); buffer += text;
  let end; while ((end = buffer.indexOf("\n")) !== -1) { rows.push(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
});
child.stderr.on("data", part => { stderr = (stderr + part).slice(-65536); });
child.stdin.on("error", error => { stderr += error.message; }); child.on("error", error => { stderr += error.message; });
const closed = new Promise(resolve => child.once("close", (code, signal) => { exited = true; resolve({ code, signal }); }));
async function until(read, label, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await read(); if (result) return result; if (exited) throw new Error("Profile host exited: " + label); await sleep(20); }
  throw new Error("Profile timed out: " + label);
}
async function owner(command) {
  const start = rows.length; child.stdin.write(command + "\n");
  assert.equal(await until(() => rows.slice(start).find(row => row.startsWith("NGB_TEST_COMMAND_DONE ")), command), "NGB_TEST_COMMAND_DONE 0");
}
async function control(...args) {
  const result = await promisify(execFile)("callgrind_control", ["--vgdb-prefix=" + vgdb, ...args, String(child.pid)], { env, timeout: 30000, maxBuffer: 1024 * 1024 });
  controls.push({ args, stdout: result.stdout, stderr: result.stderr });
}
async function hash(path) { const value = createHash("sha256"); for await (const chunk of createReadStream(path)) value.update(chunk); return value.digest("hex"); }
const report = { status: "running", purpose: "Callgrind instruction attribution only; these elapsed times are not performance acceptance evidence",
  input, plugin, binary, retainedSnapshots: 16, queries: 3, stages: [] };
try {
  report.pluginSha256 = await hash(plugin); report.inputSha256 = await hash(input);
  assert.ok(!/[\n\r\0]/.test(input));
  const quoted = '"' + input.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  await owner("read_verilog " + quoted + "; hierarchy -top perf_top; proc; ngb_provider_start -retain 16 -bytes 1073741824 -source-pass proc");
  const ready = JSON.parse(rows.find(row => row.startsWith("NGB_PROVIDER_READY ")).slice("NGB_PROVIDER_READY ".length));
  const url = `http://127.0.0.1:${ready.port}`;
  for (let index = 0; index < 15; ++index) await owner("hierarchy -top perf_top; ngb_provider_publish -source-pass hierarchy");
  const idleTasks = (await readdir(`/proc/${child.pid}/task`)).length;
  report.idleTaskCount = idleTasks;
  async function rpc(method, params) {
    const id = ++sequence;
    const response = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(300000) });
    assert.equal(response.status, 200); const dto = await response.json(); assert.equal(dto.id, id); assert.ok(!dto.error); return dto.result;
  }
  const params = { designId: "yosys-design", revision: 16, moduleName: "perf_top", occurrencePath: [], includeLeafCells: true };
  const catalogue = await rpc("design.listRevisions", { designId: params.designId, limit: 128, cursor: null });
  assert.equal(catalogue.snapshots.length, 16);
  for (let index = 0; index < 3; ++index) assert.equal((await rpc("design.getModuleGraph", params)).cells.length, 1024);
  // Wait for completed worker destruction before enabling instrumentation, so
  // startup, capture and warmup do not contaminate the query profile.
  await until(async () => (await readdir(`/proc/${child.pid}/task`)).length <= idleTasks, "warmup worker quiescence", 10000);
  await control("--instr=on"); await control("--zero");
  report.stages.push({ name: "Instrumentation enabled after 16 snapshots and 3 warmups", utc: new Date().toISOString() });
  for (let index = 0; index < 3; ++index) {
    const start = performance.now(), result = await rpc("design.getModuleGraph", params);
    assert.equal(result.cells.length, 1024);
    report.stages.push({ name: "profile query", index, instrumentedMs: performance.now() - start, cells: result.cells.length });
  }
  await until(async () => (await readdir(`/proc/${child.pid}/task`)).length <= idleTasks, "profile worker quiescence", 10000);
  await control("--dump=cached-getModuleGraph-three-queries"); await control("--instr=off");
  assert.equal(await hash(plugin), report.pluginSha256, "The profiled plugin must remain unchanged");
  assert.equal(await hash(input), report.inputSha256, "The original benchmark input must remain unchanged");
  report.status = "profiled";
} catch (error) { failure = error; report.status = "failed"; }
finally {
  if (!exited && !child.stdin.destroyed) child.stdin.end("quit\n");
  let forced = false; const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 10000);
  const outcome = await closed; clearTimeout(timer); report.shutdown = { ...outcome, forced };
  if (outcome.code !== 0 || outcome.signal || forced) { failure ||= new Error("Profile host did not shut down cleanly"); report.status = "failed"; }
  if (failure) report.diagnostic = { operation: "benchmark.profile", code: "benchmark.profile-failed", outcome: "profile-incomplete",
    error: { name: failure.name, message: failure.message, stack: failure.stack } };
  const safe = value => String(value).replaceAll(token, "[redacted]");
  await writeFile(join(output, "host.log"), safe(stdout + stderr));
  await writeFile(join(output, "control.json"), safe(JSON.stringify(controls, null, 2)));
  await writeFile(join(output, "profile.json"), safe(JSON.stringify(report, null, 2)));
  console.log(JSON.stringify({ event: "yosys-query-profile", status: report.status, output }));
}
if (failure) throw failure;
