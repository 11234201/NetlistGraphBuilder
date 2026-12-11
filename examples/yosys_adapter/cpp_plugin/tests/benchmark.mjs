// Same-machine first-tier/C++ comparison. Large inputs and raw samples stay in dc_runs.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus, loadavg, release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
const root = fileURLToPath(new URL("../../../..", import.meta.url));
const base = join(root, "dc_runs/phase4_yosys_cpp_plugin"); await mkdir(base, { recursive: true });
const output = await mkdtemp(join(base, "benchmark-"));
const binary = process.env.NGB_YOSYS_BINARY || "yosys", plugin = resolve(process.env.NGB_YOSYS_PLUGIN || join(root, "dc_runs/yosys_cpp_build/ngb_provider.so"));
const token = "benchmark-" + randomUUID(), count = 1024, iterations = 20;
const rtl = join(output, "input.v");
await writeFile(rtl, `module perf_top(input [${count - 1}:0] a,b, output [${count - 1}:0] y);\n` +
  Array.from({ length: count }, (_, i) => `assign y[${i}] = a[${i}] ^ b[${i}];`).join("\n") + "\nendmodule\n");
function host(executable, args, label) {
  const child = spawn(executable, args, { cwd: output, env: { ...process.env, NGB_PROVIDER_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "", log = "", exited = false, credentialLeak = false, stdoutTail = "", stderrTail = "";
  const rows = [];
  child.stdout.on("data", part => { const text = part.toString(); credentialLeak ||= (stdoutTail + text).includes(token); stdoutTail = (stdoutTail + text).slice(-(token.length - 1)); buffer += text; let end; while ((end = buffer.indexOf("\n")) !== -1) { rows.push(buffer.slice(0, end)); buffer = buffer.slice(end + 1); } });
  child.stderr.on("data", part => { const text = part.toString(); credentialLeak ||= (stderrTail + text).includes(token); stderrTail = (stderrTail + text).slice(-(token.length - 1)); log = (log + text).slice(-4096); });
  child.stdin.on("error", error => { log = (log + error.message).slice(-4096); }); child.on("error", error => { log = (log + error.message).slice(-4096); });
  const closed = new Promise(resolve => child.once("close", (code, signal) => { exited = true; resolve({ code, signal }); }));
  async function wait(predicate, start = 0) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) { const result = rows.slice(start).find(predicate); if (result) return result; if (exited) throw new Error(label + " exited: " + log.replaceAll(token, "[redacted]")); await sleep(2); }
    throw new Error(label + " timed out");
  }
  return { child, rows, wait, async stop() {
    let forced = false;
    if (!exited) {
      if (label === "cpp") { if (!child.stdin.destroyed) child.stdin.end("quit\n"); }
      else child.kill("SIGTERM"); // EOF only ends the Python owner thread, not serve_forever.
    }
    const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 10000);
    let outcome; try { outcome = await closed; } finally { clearTimeout(timer); }
    assert.ok(!forced, label + " required forced shutdown"); assert.equal(outcome.signal, null, label + " exited via signal");
    assert.equal(outcome.code, 0, label + " exit code"); assert.ok(!credentialLeak, label + " diagnostic credential leak");
    return outcome;
  } };
}
const cpp = host("stdbuf", ["-oL", binary, "-Q", "-T", "-m", plugin, "-c", join(root, "examples/yosys_adapter/cpp_plugin/tests/host.tcl")], "cpp");
const py = host(process.env.NGB_PYTHON || "python3", ["-B", join(root, "examples/yosys_adapter/yosys_provider.py"), "--yosys", binary, "--rtl", rtl, "--top", "perf_top"], "python");
let sequence = 0;
async function owner(text) { const start = cpp.rows.length; cpp.child.stdin.write(text + "\n"); const done = await cpp.wait(row => row.startsWith("NGB_TEST_COMMAND_DONE "), start); assert.equal(done, "NGB_TEST_COMMAND_DONE 0"); }
async function pythonPublish(name = "hierarchy") {
  const id = "bench-" + ++sequence, start = py.rows.length; py.child.stdin.write(JSON.stringify({ id, op: "pass", name }) + "\n");
  await py.wait(row => { try { const result = JSON.parse(row); if (result.id === id) { assert.notEqual(result.event, "control.failed"); return result.event === "control.completed"; } } catch (error) { if (error.code === "ERR_ASSERTION") throw error; } return false; }, start);
}
const samples = { cpp: { queryMs: [], publishMs: [] }, python: { queryMs: [], publishMs: [] } };
const report = { count, iterations, node: process.version, binary, plugin, samples, loadSamples: [],
  environment: { kernel: release(), logicalCpuCount: cpus().length },
  measurement: { query: "HTTP through client JSON parse, using an already retained snapshot",
    publication: "Owner hierarchy pass plus snapshot capture/publication; includes first-tier copy/proc/stdout JSON transport, excludes HTTP graph retrieval",
    rss: "Sum of current RSS for the owned process tree, including Python's persistent Yosys child; shared pages may be counted twice, not peak RSS" } };
function recordLoad(stage) { report.loadSamples.push({ stage, utc: new Date().toISOString(), loadAverage: loadavg() }); }
async function memory() {
  const { stdout } = await promisify(execFile)("ps", ["-e", "-o", "pid=,ppid=,rss=,comm="], { maxBuffer: 8 * 1024 * 1024 });
  const processes = stdout.trim().split("\n").map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line); assert.ok(match);
    return { pid: +match[1], parentPid: +match[2], rssKiB: +match[3], command: match[4] };
  });
  return Object.fromEntries([["cpp", cpp.child.pid], ["python", py.child.pid]].map(([label, rootPid]) => {
    const owned = new Set([rootPid]); let changed = true;
    while (changed) { changed = false; for (const row of processes) if (owned.has(row.parentPid) && !owned.has(row.pid)) { owned.add(row.pid); changed = true; } }
    const tree = processes.filter(row => owned.has(row.pid)); assert.ok(tree.length, label + " process tree unavailable");
    if (label === "python") assert.ok(tree.some(row => row.parentPid === rootPid), "Python RSS must include persistent Yosys");
    return [label, { processes: tree, totalRssKiB: tree.reduce((sum, row) => sum + row.rssKiB, 0) }];
  }));
}
let failure;
try {
  recordLoad("startup");
  const quotedRtl = '"' + rtl.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  await owner("read_verilog " + quotedRtl + "; hierarchy -top perf_top; proc; ngb_provider_start -retain 16 -bytes 1073741824 -source-pass proc");
  const cppReady = JSON.parse((await cpp.wait(row => row.startsWith("NGB_PROVIDER_READY "))).slice("NGB_PROVIDER_READY ".length));
  const pyReady = JSON.parse(await py.wait(row => { try { return JSON.parse(row).event === "ready"; } catch { return false; } }));
  const urls = { cpp: `http://127.0.0.1:${cppReady.port}`, python: `http://127.0.0.1:${pyReady.port}` };
  const info = {}, graphs = {};
  async function rpc(label, method, params) {
    const id = ++sequence;
    const response = await fetch(urls[label] + "/rpc", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(60000) });
    assert.equal(response.status, 200); const dto = await response.json(); assert.equal(dto.id, id); assert.equal(dto.jsonrpc, "2.0"); assert.ok(!dto.error, JSON.stringify(dto.error)); return dto.result;
  }
  // Align the actual live pass and fully populate both 16-version directories
  // before sampling. Every timed publication then includes FIFO retirement.
  await pythonPublish("hierarchy"); await pythonPublish("proc");
  for (const label of ["cpp", "python"]) info[label] = await rpc(label, "design.getInfo", {});
  while (Math.min(info.cpp.sourceRevision, info.python.sourceRevision) < 16) {
    for (const label of ["cpp", "python"]) if (info[label].sourceRevision < 16) {
      if (label === "cpp") await owner("hierarchy -top perf_top; ngb_provider_publish -source-pass hierarchy"); else await pythonPublish();
      info[label] = await rpc(label, "design.getInfo", {});
    }
  }
  for (const label of ["cpp", "python"]) {
    const catalogue = await rpc(label, "design.listRevisions", { designId: info[label].designId, limit: 128, cursor: null });
    assert.equal(catalogue.snapshots.length, 16); assert.equal(catalogue.snapshots.at(-1).sourcePass, "hierarchy");
    const params = { designId: info[label].designId, revision: info[label].sourceRevision, moduleName: "perf_top", occurrencePath: [], includeLeafCells: true };
    for (let i = 0; i < 3; i++) graphs[label] = await rpc(label, "design.getModuleGraph", params);
    assert.equal(graphs[label].cells.length, count);
  }
  const comparable = value => { const result = structuredClone(value); delete result.designId; delete result.sourceRevision; result.diagnostics = []; return result; };
  assert.deepEqual(comparable(graphs.cpp), comparable(graphs.python), "Benchmark lanes must contain identical canonical graph semantics");
  report.canonicalPayloadBytes = Buffer.byteLength(JSON.stringify(comparable(graphs.cpp)));
  report.preparedRevision = { cpp: info.cpp.sourceRevision, python: info.python.sourceRevision };
  report.rssAfterWarmup = await memory(); recordLoad("queries-start");
  // Alternate implementations each sample so background load cannot be assigned to one lane only.
  for (let i = 0; i < iterations; i++) for (const label of i % 2 ? ["python", "cpp"] : ["cpp", "python"]) {
    recordLoad("query-round-" + i + "-" + label);
    const start = performance.now(); await rpc(label, "design.getModuleGraph", { designId: info[label].designId, revision: info[label].sourceRevision, moduleName: "perf_top", occurrencePath: [], includeLeafCells: true });
    samples[label].queryMs.push(performance.now() - start);
  }
  recordLoad("queries-end");
  for (let i = 0; i < iterations; i++) for (const label of i % 2 ? ["python", "cpp"] : ["cpp", "python"]) {
    recordLoad("publish-round-" + i + "-" + label);
    const start = performance.now();
    if (label === "cpp") await owner("hierarchy -top perf_top; ngb_provider_publish -source-pass hierarchy"); else await pythonPublish();
    samples[label].publishMs.push(performance.now() - start);
  }
  recordLoad("publication-end");
  for (const label of ["cpp", "python"]) {
    const current = await rpc(label, "design.getInfo", {}); assert.equal(current.sourceRevision, 16 + iterations);
    const catalogue = await rpc(label, "design.listRevisions", { designId: current.designId, limit: 128, cursor: null }); assert.equal(catalogue.snapshots.length, 16);
  }
  const summary = values => { assert.equal(values.length, iterations); const sorted = [...values].sort((a,b) => a-b); return { p50: sorted[Math.ceil(values.length * .5) - 1], p95: sorted[Math.ceil(values.length * .95) - 1] }; };
  report.percentileMethod = "nearest-rank";
  report.metrics = Object.fromEntries(Object.entries(samples).map(([label, sample]) => [label, { queryMs: summary(sample.queryMs), publishMs: summary(sample.publishMs), payloadBytes: Buffer.byteLength(JSON.stringify(graphs[label])) }]));
  report.queryLatencyReduction = 1 - report.metrics.cpp.queryMs.p50 / report.metrics.python.queryMs.p50;
  report.target50PercentMet = report.queryLatencyReduction >= .5;
  report.rssAfterPublication = await memory();
  report.retention = { cpp: 16, python: 16, cppByteBudget: 1073741824, note: "Both already full before sampling; Python has only a count cap, storage representations and per-snapshot bytes differ" };
  report.payloadNote = "Canonical graph semantics were compared before timing. Raw payloads retain actual design identity and derivation diagnostic overhead.";
  report.status = "measured";
} catch (error) {
  failure = error; report.status = "failed";
} finally {
  const cleanup = await Promise.allSettled([cpp.stop(), py.stop()]);
  const errors = cleanup.filter(result => result.status === "rejected").map(result => result.reason);
  if (errors.length) { failure = new AggregateError([...(failure ? [failure] : []), ...errors], "Benchmark operation or cleanup failed"); report.status = "failed"; }
  report.shutdown = cleanup.map((result, index) => ({ lane: index === 0 ? "cpp" : "python", status: result.status,
    ...(result.status === "fulfilled" ? result.value : { message: String(result.reason.message).replaceAll(token, "[redacted]") }) }));
  if (failure) report.failure = { name: failure.name, message: String(failure.message).replaceAll(token, "[redacted]"), stack: String(failure.stack).replaceAll(token, "[redacted]") };
  await writeFile(join(output, "benchmark.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ event: "yosys-cpp-benchmark", status: report.status, output, metrics: report.metrics, reduction: report.queryLatencyReduction }));
}
if (failure) throw failure;
