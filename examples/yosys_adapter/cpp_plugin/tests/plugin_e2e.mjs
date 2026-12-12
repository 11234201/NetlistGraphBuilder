// Optional real-host lane; not imported by the default npm suite or runtime.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeProviderParams, normalizeProviderResponse, normalizeProviderEvent } from "../../../../src/contracts/data_provider.js";
import { PROVIDER_SNAPSHOT_EXTENSION_METHODS, normalizeSnapshotExtensionParams, normalizeSnapshotExtensionResponse } from "../../../../src/contracts/provider_snapshot_extension.js";
import { providerDesignToDocument, providerModuleGraphOverrides } from "../../../../src/domains/netlist/provider_ir_adapter.js";
import { buildModuleWorkspace } from "../../../../src/app/moduleWorkspace.js";
import { AnchorLayeredLayoutProvider } from "../../../../src/layout/anchor_layout_provider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../../../src/layout/providerDefaults.js";
import { renderSvgScene } from "../../../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../../../src/render/svgExport.js";
import { compareMappedModules } from "../../../../src/domains/netlist/mapping_compare.js";
import { buildWorkspaceGraph } from "../../../../src/domains/netlist/netlist_graph_projection.js";
import { timingOverlayToDataset } from "../../../../src/domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../../../../src/timing/timing_freshness.js";
import { verifyConcurrency } from "./concurrency_gate.mjs";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const plugin = resolve(process.env.NGB_YOSYS_PLUGIN || join(root, "dc_runs/yosys_cpp_build/ngb_provider.so"));
const secret = "cpp-test-" + randomUUID();
const coreOnly = process.env.NGB_YOSYS_CORE_ONLY === "1";
const base = join(root, "dc_runs/phase4_yosys_cpp_plugin");
await mkdir(base, { recursive: true });
const output = await mkdtemp(join(base, "run-"));
const work = join(output, "host_work"); await mkdir(work);
const child = spawn("stdbuf", ["-oL", binary, "-Q", "-T", "-m", plugin, "-c", join(root, "examples/yosys_adapter/cpp_plugin/tests/host.tcl")], {
  cwd: work, env: { ...process.env, NGB_PROVIDER_TOKEN: secret, TMPDIR: work }, stdio: ["pipe", "pipe", "pipe"]
});
let stdout = "", stderr = "", buffer = "", exited = false, credentialLeak = false, stdoutTail = "", stderrTail = "";
const rows = []; let serial = 0;
child.stdout.on("data", part => {
  const text = part.toString(); credentialLeak ||= (stdoutTail + text).includes(secret); stdoutTail = (stdoutTail + text).slice(-(secret.length - 1));
  stdout = (stdout + text).slice(-1048576); buffer += text;
  let end;
  while ((end = buffer.indexOf("\n")) !== -1) { rows.push(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
});
child.stderr.on("data", part => { const text = part.toString(); credentialLeak ||= (stderrTail + text).includes(secret); stderrTail = (stderrTail + text).slice(-(secret.length - 1)); stderr = (stderr + text).slice(-1048576); });
child.stdin.on("error", error => { stderr = (stderr + error.message).slice(-1048576); });
child.on("error", error => { stderr += error.message; });
const closed = new Promise(resolve => child.once("close", (code, signal) => { exited = true; resolve({ code, signal }); }));
async function until(read, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (eventStream?.error) throw eventStream.error; const result = await read(); if (result) return result; if (exited) throw new Error("Yosys exited: " + label); await sleep(10); }
  throw new Error("Timed out: " + label);
}
async function command(text, { failed = false, wait = true } = {}) {
  const start = rows.length; child.stdin.write(text + "\n");
  const finish = async () => {
    const row = await until(() => rows.slice(start).find(line => line.startsWith("NGB_TEST_COMMAND_DONE ")), "owner command " + text);
    assert.equal(row, "NGB_TEST_COMMAND_DONE " + (failed ? "1" : "0"), rows.slice(start).join("\n"));
    return rows.slice(start);
  };
  return wait ? finish() : { finish };
}
function quoted(value) { assert.ok(!/[\n\r\0]/.test(value)); return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"'; }
let url, eventStream, browserResult, failure;
const evidence = { environment: { binary, plugin, node: process.version }, stages: [] };
async function hostProbe(name, script) {
  const stage = { name };
  evidence.stages.push(stage);
  try {
    const { stdout } = await promisify(execFile)(process.env.NGB_PYTHON || "python3", ["-B",
      join(root, "examples/yosys_adapter/cpp_plugin/tests", script), "--yosys", binary, "--plugin", plugin],
      { cwd: work, timeout: 60000, maxBuffer: 1024 * 1024 });
    stage.measurement = JSON.parse(stdout);
    assert.equal(stage.measurement.status, "passed");
    return stage.measurement;
  } catch (error) {
    // The probe owns sanitization of its child diagnostics. Never persist raw
    // stderr or turn a nonzero process exit into a successful measurement.
    try {
      const report = JSON.parse(error.stdout);
      if (report.status === "failed") stage.measurement = report;
    } catch { /* No complete structured report. Preserve the original failure. */ }
    throw error;
  }
}
const scope = (revision, moduleName = "adapter_top") => ({ designId: "yosys-design", revision, rootModuleName: moduleName, moduleName, occurrencePath: [] });
async function ask(method, params, allowError = false) {
  const extension = PROVIDER_SNAPSHOT_EXTENSION_METHODS.includes(method);
  (extension ? normalizeSnapshotExtensionParams : normalizeProviderParams)(method, params);
  const id = ++serial;
  const response = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(30000) });
  if (response.status !== 200) {
    await response.arrayBuffer();
    const error = new Error("Provider HTTP status " + response.status); error.httpStatus = response.status; throw error;
  }
  const dto = (extension ? normalizeSnapshotExtensionResponse : normalizeProviderResponse)(method, await response.json());
  assert.equal(dto.id, id);
  if (!allowError) assert.ok(!dto.error, JSON.stringify(dto.error));
  return allowError ? dto : dto.result;
}
const graph = (revision, moduleName = "adapter_top") => ask("design.getModuleGraph", { ...scope(revision, moduleName), includeLeafCells: true });
function subscribe(last = "0") {
  const events = []; let stream, frame = "", error;
  const req = request(url + "/events", { headers: { authorization: "Bearer " + secret, "last-event-id": last } });
  const opened = new Promise((resolve, reject) => {
    req.once("error", failure => { error = failure; reject(failure); }); req.once("response", response => {
      req.setTimeout(0);
      stream = response; if (response.statusCode !== 200) { response.resume(); reject(new Error("SSE " + response.statusCode)); return; }
      response.setEncoding("utf8"); response.on("error", failure => { error = failure; });
      response.on("data", part => { frame += part; let end; while ((end = frame.indexOf("\n\n")) !== -1) {
        const row = frame.slice(0, end); frame = frame.slice(end + 2); const data = /^data: (.*)$/m.exec(row);
        if (data) { try { events.push(normalizeProviderEvent(JSON.parse(data[1]))); } catch (failure) { error = failure; req.destroy(); } }
      }}); resolve();
    }); req.end();
  });
  req.setTimeout(15000, () => req.destroy(new Error("Provider SSE opening timed out")));
  return { events, opened, get error() { return error; }, close() { stream?.destroy(); req.destroy(); } };
}

try {
  await command("read_verilog " + quoted(join(root, "examples/yosys_adapter/edge_cases.v")));
  await command("ngb_provider_start", { failed: true });
  assert.ok(stdout.includes("YOSYS_HIERARCHY_REQUIRED") || stdout.includes("YOSYS_PROCESSES_UNSUPPORTED"));
  await command("hierarchy -top adapter_top; proc");
  const readyRows = await command("ngb_provider_start -retain 32 -source-pass proc");
  const commandLine = await readFile(`/proc/${child.pid}/cmdline`);
  assert.ok(commandLine.length > 0 && !commandLine.includes(secret), "The live Yosys command line excludes the provider token");
  evidence.hostCommandLineChecked = true;
  const ready = JSON.parse(readyRows.find(row => row.startsWith("NGB_PROVIDER_READY ")).slice("NGB_PROVIDER_READY ".length));
  assert.equal(ready.host, "127.0.0.1"); url = `http://127.0.0.1:${ready.port}`;
  const caps = await ask("provider.getCapabilities", {}); assert.equal(caps.readOnly, true);
  if (!coreOnly) assert.ok(caps.capabilities.includes("revisionSnapshots") && caps.capabilities.includes("cellMapping"));
  const info = await ask("design.getInfo", {}); assert.equal(info.sourceRevision, 1);
  const top = await graph(1); assert.ok(top.cells.some(cell => cell.moduleName?.startsWith("$paramod\\")));
  assert.ok(top.cells.some(cell => cell.blackbox));
  assert.ok(top.nets.some(net => net.canonicalId === "sig[3:0]" && net.escaped && net.range === null));
  assert.ok(top.connections.some(connection => connection.signal === null));
  assert.ok(top.connections.some(connection => JSON.stringify(connection.signal).includes('"bits":"z"')));
  const hp = { designId: info.designId, revision: 1, rootModuleName: "adapter_top", parentOccurrencePath: [], depth: 1, limit: 2, cursor: null };
  const hierarchy = await ask("design.getHierarchy", hp); assert.equal(hierarchy.nodes.length, 2); assert.equal(hierarchy.truncated, true);
  const rest = await ask("design.getHierarchy", { ...hp, cursor: hierarchy.nextCursor }); assert.ok(rest.nodes.length);
  const names = [...new Set(["adapter_top", ...hierarchy.nodes.map(node => node.moduleName), ...rest.nodes.map(node => node.moduleName)])];
  const modules = await Promise.all(names.map(name => graph(1, name)));
  const baseline = await promisify(execFile)(process.env.NGB_PYTHON || "python3", ["-B", join(root, "examples/yosys_adapter/cpp_plugin/tests/dto_reference.py"), binary,
    join(root, "examples/yosys_adapter/edge_cases.v")], { cwd: work, maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
  const oracle = JSON.parse(baseline.stdout);
  for (const module of modules) {
    const expected = oracle.find(item => item.canonicalId === module.canonicalId); assert.ok(expected);
    const actual = structuredClone(module); delete actual.rootModuleName; actual.diagnostics = [];
    expected.diagnostics = [];
    assert.deepEqual(actual, expected, "Same-pass Python DTO semantics: " + module.canonicalId);
  }
  const document = providerDesignToDocument(info, modules);
  const layoutProvider = new AnchorLayeredLayoutProvider(); assert.equal(layoutProvider.id, DEFAULT_LAYOUT_PROVIDER_ID);
  const workspace = await buildModuleWorkspace({ module: document.model.modules.find(module => module.name === "adapter_top"), moduleLibrary: document.model.modules,
    graphOverrides: providerModuleGraphOverrides(top), layoutProvider, presentationPolicy: { connectionMode: "bus" }, useFanoutHubs: true });
  const svg = createStandaloneSvg(renderSvgScene(workspace.scene)); assert.ok(!svg.includes("NaN")); assert.ok(workspace.graph.nodes.length > 0);
  await writeFile(join(output, "proc.svg"), svg);
  evidence.stages.push({ name: "DTO to IR and default layout SVG", provider: layoutProvider.id, modules: modules.length, cells: top.cells.length });
  const ref = canonicalId => ({ kind: "cell", canonicalId, displayName: canonicalId, escaped: false, moduleName: "adapter_top", occurrencePath: [], signalSpan: null });
  const trace = await ask("design.traceSubgraph", { ...scope(1), queryKind: "cone", roots: [ref("u_left")], faninDepth: 1, fanoutDepth: 1,
    crossHierarchy: true, maxNodes: 100, requestId: "trace-real" });
  assert.ok(trace.module.cells.length); assert.ok(trace.boundaries.length);
  const absent = await ask("design.traceSubgraph", { ...scope(1), queryKind: "path", starts: [ref("u_left")], ends: [ref("u_repeat")],
    crossHierarchy: false, maxNodes: 100, requestId: "no-path" });
  assert.ok(top.assigns.length > 0 && !absent.truncated);
  assert.deepEqual(absent.boundaries, []);
  for (const key of ["cells", "ports", "assigns", "nets", "connections"]) assert.deepEqual(absent.module[key], []);
  const timing = await ask("timing.getOverlay", { ...scope(1), scope: "module", corner: "none", mode: "no-sta" });
  assert.deepEqual(timing.records, []); assert.match(timing.staRunId, /no-sta/);
  const procTiming = timingOverlayToDataset(timing, { current: info });
  assert.equal(procTiming.freshness.status, "fresh");
  await command("design -push");
  await command("ngb_provider_publish", { failed: true });
  assert.equal((await ask("design.getInfo", {})).sourceRevision, 1, "Failed extraction preserves the published revision and clears busy");
  assert.deepEqual(await graph(1), top);
  await command("design -pop");
  await command("ngb_provider_start", { failed: true });
  const poisonedId = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: secret, method: "design.getInfo", params: { unexpected: true } }) });
  assert.equal((await poisonedId.json()).error.code, -32602);
  assert.deepEqual(await ask("design.cancelRequest", { requestId: "already-finished" }), { cancelled: false });
  await ask("events.subscribe", { designId: info.designId, sinceRevision: 0 });
  eventStream = subscribe(); await eventStream.opened;
  const ticket = await command("ngb_provider_publish -source-pass busy-test -hold-ms 250", { wait: false });
  const busy = await until(async () => { const dto = await ask("design.getModuleGraph", { ...scope(1), includeLeafCells: true }, true); return dto.error?.data?.code === "PROVIDER_BUSY" && dto; }, "busy write window");
  assert.equal(busy.error.code, -32003); await ticket.finish();
  for (const [pass, revision] of [["opt", 3], ["techmap", 4], ["abc", 5]]) {
    await command(pass); await command("ngb_provider_publish -source-pass " + pass); assert.equal((await ask("design.getInfo", {})).sourceRevision, revision);
  }
  await until(() => eventStream.events.some(event => event.newRevision === 5), "SSE pass revisions");
  assert.deepEqual(eventStream.events.map(event => event.newRevision), [1, 2, 3, 4, 5]);
  const revisionEvent = eventStream.events.at(-1);
  const current = { designId: revisionEvent.designId, sourceRevision: revisionEvent.newRevision };
  const stale = deriveTimingDataset(procTiming, current);
  assert.equal(stale.freshness.status, "stale");
  assert.equal(stale.allowCriticalHighlight, false);
  assert.equal(stale.freshness.diagnostic.code, "timing.stale-revision");
  assert.equal(stale.freshness.diagnostic.timingRevision, 1);
  assert.equal(stale.freshness.diagnostic.documentRevision, 5);
  const abcOverlay = await ask("timing.getOverlay", { ...scope(5), scope: "module", corner: "none", mode: "no-sta" });
  assert.equal(timingOverlayToDataset(abcOverlay, { current }).freshness.status, "fresh");
  assert.equal(procTiming.freshness.status, "fresh");
  evidence.stages.push({ name: "no-STA overlay invalidation on revision event", diagnostic: stale.freshness.diagnostic,
    highlight: stale.allowCriticalHighlight, refreshedRevision: abcOverlay.sourceRevision });
  eventStream.close(); eventStream = subscribe("3"); await eventStream.opened;
  await until(() => eventStream.events.length === 2, "SSE replay"); assert.deepEqual(eventStream.events.map(event => event.newRevision), [4, 5]); eventStream.close(); eventStream = null;
  if (!coreOnly) {
  const history = await ask("design.listRevisions", { designId: info.designId, limit: 32, cursor: null });
  assert.deepEqual(history.snapshots.map(row => row.info.sourceRevision), [1, 2, 3, 4, 5]);
  assert.equal(history.snapshots[0].sourcePass, "proc"); assert.equal(history.snapshots[0].info.updatedAt, info.updatedAt);
  const snapScope = sourceRevision => ({ designId: info.designId, sourceRevision, moduleName: "adapter_top", rootModuleName: "adapter_top", occurrencePath: [] });
  const mapping = await ask("design.getRevisionMapping", { from: snapScope(1), to: snapScope(5) });
  const after = await graph(5), mapped = providerDesignToDocument(history.snapshots.at(-1).info, [after]);
  const compared = compareMappedModules({ leftModule: document.model.modules.find(module => module.name === "adapter_top"), rightModule: mapped.model.modules[0],
    leftGraph: buildWorkspaceGraph(document.model.modules.find(module => module.name === "adapter_top")), rightGraph: buildWorkspaceGraph(mapped.model.modules[0]),
    from: snapScope(1), to: snapScope(5), cellMapping: mapping.mapping });
  assert.deepEqual(compared.mapping.diagnostics, []); assert.equal(compared.mapping.source, "provider");
  assert.deepEqual(await graph(1), top, "Historical immutable graph survives optimization");
  let publishing = true;
  const pendingConcurrent = Promise.all(Array.from({ length: 50 }, async (_, worker) => {
    const summary = { requests: 0, graph: 0, trace: 0, successes: 0, graphDuringPublish: 0, traceDuringPublish: 0, busy: 0, http503: 0 };
    const deadline = Date.now() + 60000;
    while (publishing || summary.requests === 0) {
      assert.ok(Date.now() < deadline, "Concurrent query worker deadline");
      const tracing = (worker + summary.requests) % 2 === 1; ++summary.requests; ++summary[tracing ? "trace" : "graph"];
      try {
        const dto = tracing ? await ask("design.traceSubgraph", { ...scope(5), queryKind: "cone", roots: [ref("u_left")], faninDepth: 1, fanoutDepth: 1,
          crossHierarchy: true, maxNodes: 100, requestId: `stress:${worker}:${summary.requests}` }, true) :
          await ask("design.getModuleGraph", { ...scope(5), includeLeafCells: true }, true);
        assert.ok(dto.result || dto.error?.data?.code === "PROVIDER_BUSY", JSON.stringify(dto.error));
        if (dto.result) {
          const module = tracing ? dto.result.module : dto.result;
          assert.equal(module.designId, info.designId);
          assert.equal(module.sourceRevision, 5);
          assert.ok(module.cells.some(cell => cell.canonicalId === "u_left"));
          ++summary.successes;
          if (publishing) ++summary[tracing ? "traceDuringPublish" : "graphDuringPublish"];
        } else {
          assert.equal(dto.error.code, -32003);
          ++summary.busy;
        }
      } catch (error) {
        if (error.httpStatus === 503) ++summary.http503;
        else throw error;
      }
      await sleep(5);
    }
    return summary;
  }));
  void pendingConcurrent.catch(() => {}); // Failure may arrive while the owner publication is still awaited.
  try { for (let index = 0; index < 20; index++) await command("ngb_provider_publish -source-pass stress"); }
  finally { publishing = false; }
  const concurrent = await pendingConcurrent;
  evidence.stages.push({ name: "real passes, immutable snapshots, mapping, SSE and bounded concurrency", revisions: 25, workers: concurrent.length, concurrent });
  const totals = verifyConcurrency(concurrent);
  assert.equal((await ask("design.getInfo", {})).sourceRevision, 25);
  for (const headers of [{}, { authorization: "Bearer incorrect-private-token" }]) assert.equal((await fetch(url + "/rpc", { method: "POST", headers, body: "{}" })).status, 401);
  const malformed = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" }, body: "{" });
  assert.equal((await malformed.json()).error.code, -32700);
  assert.deepEqual(await readdir(work), [], "No temporary exports remain in the isolated host directory");
  Object.assign(evidence.stages.at(-1), { totals, mappingGroups: mapping.mapping.groups.length, finalHostDirectoryFiles: 0,
    zeroExportEvidence: "Main-thread extractor has no writer or Pass invocation; final directory is empty" });
  if (process.env.NGB_YOSYS_BROWSER === "1") {
    const { browserEvidence } = await import("./browser_e2e.mjs");
    browserResult = await browserEvidence({ root, output, url, secret, command, fromRevision: 1, toRevision: 5 }); evidence.browser = browserResult;
  }
  await command("ngb_provider_status"); await command("ngb_provider_stop"); await command("ngb_provider_stop");
  await command("ngb_provider_start -retain 1 -source-pass restart");
  const restart = JSON.parse(rows.filter(row => row.startsWith("NGB_PROVIDER_READY ")).at(-1).slice("NGB_PROVIDER_READY ".length)); url = `http://127.0.0.1:${restart.port}`;
  await command("ngb_provider_publish");
  assert.equal((await ask("design.getModuleGraph", { ...scope(1), includeLeafCells: true }, true)).error.data.code, "STALE_REVISION");
  await command("ngb_provider_stop");
  } else {
    await command("ngb_provider_status"); await command("ngb_provider_stop"); await command("ngb_provider_stop");
  }
  assert.ok(!credentialLeak, "Owner diagnostics redact credentials, including caller-controlled token IDs and all output chunks");
  const measurement = await hostProbe("active graph cancellation over HTTP", "cancel_smoke.py");
  assert.equal(measurement.queryResponse.code, "CANCELLED");
  assert.ok(Number.isFinite(measurement.cancelToCompleteResponseMs) && measurement.cancelToCompleteResponseMs <= 100);
  await hostProbe("full and closed diagnostic destinations", "diagnostic_pipe_smoke.py");
  await hostProbe("connection expansion under a 512 MiB address space limit", "connection_budget_smoke.py");
  assert.deepEqual(await readdir(work), [], "Host probes leave no exports");
  evidence.status = "passed";
} catch (error) {
  failure = error; evidence.status = "failed";
} finally {
  eventStream?.close();
  if (!exited && !child.stdin.destroyed) child.stdin.end("quit\n");
  let forced = false, outcome;
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 10000);
  try { outcome = await closed; } finally { clearTimeout(timer); }
  evidence.shutdown = { ...outcome, forced };
  if (forced || outcome.code !== 0 || outcome.signal !== null) {
    const cleanupError = new Error("Yosys host did not shut down cleanly");
    failure = failure ? new AggregateError([failure, cleanupError], "Yosys acceptance and cleanup failed") : cleanupError;
    evidence.status = "failed";
  }
  if (credentialLeak) {
    const leakError = new Error("Credential appeared in a host output chunk");
    failure = failure ? new AggregateError([failure, leakError], "Yosys acceptance diagnostic validation failed") : leakError;
    evidence.status = "failed";
  }
  if (failure) evidence.failure = { name: failure.name, message: String(failure.message).replaceAll(secret, "[redacted]"), stack: String(failure.stack).replaceAll(secret, "[redacted]"),
    ...(failure instanceof AggregateError && { causes: failure.errors.map(error => ({ name: error.name, message: String(error.message).replaceAll(secret, "[redacted]") })) }) };
  // Host source is public fixture, but credential leakage must still fail before persistence.
  await writeFile(join(output, "host.log"), stdout.replaceAll(secret, "[redacted]") + stderr.replaceAll(secret, "[redacted]"));
  await writeFile(join(output, "acceptance.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ event: "yosys-cpp-acceptance", status: evidence.status, output, browser: browserResult }));
}
if (failure) throw failure;
