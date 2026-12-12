import { observePage, observeBackend } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { readLauncherState } from "../../tools/launcher-state.mjs";
import { workbenchCall } from "../../tools/workbench_ipc.mjs";
import { executeWorkbenchCommand } from "../../tools/workbench_terminal.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(binary, ["-V"], { encoding: "utf8" });
const skip = !available || available.error || available.status !== 0 ? "Optional Linux Yosys environment unavailable" : false;
async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
function watch(child) {
  const records = []; let buffer = "", stderr = "";
  child.stdout.on("data", bytes => {
    buffer += bytes; let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { records.push(JSON.parse(line)); } catch { /* Human startup messages. */ }
    }
  });
  child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-16000); });
  return { records, stderr: () => stderr, wait: predicate => until(() => records.find(predicate), "process record") };
}
async function fixture(t, name, scope = "provider") {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_qa_scenario"); await mkdir(base, { recursive: true });
  const output = await mkdtemp(join(base, name + "-")), token = randomBytes(32).toString("hex");
  const env = { ...process.env, NGB_PROVIDER_TOKEN: token, NGB_LOG_DIR: join(output, "logs"), TMPDIR: output };
  const child = spawn(process.env.NGB_PYTHON || "python3", ["-B", join(root, "examples/yosys_adapter/yosys_provider.py"),
    "--yosys", binary, "--rtl", join(root, "examples/yosys_adapter/qa_scenario", name + ".v"), "--top", "soc_opt_demo"],
  { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise(resolve => child.once("close", resolve)), host = watch(child);
  observeBackend(child, scope);
  t.after(async () => {
    child.stdin.end(); await Promise.race([closed, sleep(5000)]);
    if (child.exitCode === null) child.kill(); await closed;
    assert.ok(!host.stderr().includes(token), "Diagnostics redact credentials");
  });
  const ready = await host.wait(record => record.event === "ready"), url = "http://127.0.0.1:" + ready.port;
  let serial = 0;
  async function ask(method, params = {}) {
    const response = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }) });
    const receipt = await response.json(); assert.equal(response.status, 200); assert.ok(!receipt.error, JSON.stringify(receipt.error)); return receipt.result;
  }
  async function pass(name) {
    const id = "scenario-" + (++serial); child.stdin.write(JSON.stringify({ id, op: "pass", name }) + "\n");
    const result = await host.wait(record => record.id === id && ["control.completed", "control.failed"].includes(record.event));
    assert.equal(result.event, "control.completed", result.code); return result.result;
  }
  async function core() {
    const info = await ask("design.getInfo"), scope = { designId: info.designId, revision: info.sourceRevision, rootModuleName: "soc_opt_demo" };
    const top = await ask("design.getModuleGraph", { ...scope, moduleName: "soc_opt_demo", occurrencePath: [], includeLeafCells: true });
    const name = top.cells.find(cell => cell.canonicalId === "u_core").moduleName;
    return ask("design.getModuleGraph", { ...scope, moduleName: name, occurrencePath: ["u_core"], includeLeafCells: true });
  }
  return { ask, pass, core, output, env, url };
}

async function checkOptToAbcMapping(f, opt, abc, rightModule, rightGraph) {
  const scope = dto => ({ designId: dto.designId, sourceRevision: dto.sourceRevision, moduleName: dto.canonicalId,
    rootModuleName: dto.rootModuleName, occurrencePath: dto.occurrencePath });
  const from = scope(opt), to = scope(abc);
  const { mapping } = await f.ask("design.getRevisionMapping", { from, to });
  const leftModule = providerModuleToIr(opt);
  const compared = compareMappedModules({ from, to, cellMapping: mapping, leftModule, rightModule, rightGraph,
    leftGraph: buildWorkspaceGraph(leftModule, { moduleLibrary: [leftModule] }) });
  assert.equal(compared.mapping.source, "provider");
  assert.deepEqual(compared.mapping.diagnostics, []);
  const operators = new Map(opt.cells.map(cell => [cell.canonicalId, cell.type]));
  const gates = new Map(abc.cells.map(cell => [cell.canonicalId, cell.type]));
  const oneToMany = [];
  for (const group of compared.mapping.changes.restructured) {
    if (group.from.length !== 1 || group.to.length < 2) continue;
    assert.equal(group.source, "provider");
    assert.equal(group.leftNodeIds.length, 1);
    assert.equal(group.rightNodeIds.length, group.to.length);
    assert.ok(group.to.every(ref => gates.get(ref.canonicalId)?.startsWith("$_")), "Expected mapped gate primitives");
    oneToMany.push({ inputType: operators.get(group.from[0].canonicalId), outputs: group.to.length });
  }
  // The actual vector XOR in u_core must expand. A register split alone
  // would miss a regression in the combinational mapping.
  assert.ok(oneToMany.some(group => group.inputType === "$xor"), JSON.stringify(oneToMany));
  return { fromRevision: from.sourceRevision, toRevision: to.sourceRevision, groups: mapping.groups.length, oneToMany };
}

test("real QA revisions retain valid aliases, vector reconvergence and opt-to-abc mapping", { skip, timeout: 120000 }, async t => {
  const f = await fixture(t, "soc_opt_demo"); await f.pass("hierarchy"); await f.pass("proc");
  const before = await f.core(), module = providerModuleToIr(before), graph = buildWorkspaceGraph(module, { moduleLibrary: [module] });
  const scope = createNetlistReconvergenceScope(graph, graph);
  const result = analyzeNetlistReconvergence(createNetlistStructureIndex(scope.model)).reconvergence;
  assert.ok(!scope.model.reasons.includes("multiple-drivers"), "RTLIL alias identity lanes must not invent drivers");
  assert.ok(result.results.length > 0, "The actual core must expose two supported vector branches");
  assert.ok(graph.nodes.some(node => node.operatorInfo?.originalType === "$add" && node.operatorInfo.interfaceStatus === "verified"));
  assert.ok(graph.nodes.filter(node => node.operatorInfo?.family === "DFF").every(node => node.operatorInfo.analysisSemantics !== "combinational"));
  await f.pass("opt");
  const opt = await f.core();
  await f.pass("techmap"); await f.pass("abc");
  const after = await f.core(), mapped = providerModuleToIr(after), mappedGraph = buildWorkspaceGraph(mapped, { moduleLibrary: [mapped] });
  const mappedScope = createNetlistReconvergenceScope(mappedGraph, mappedGraph);
  assert.ok(!mappedScope.model.reasons.includes("multiple-drivers"));
  assert.deepEqual([before.sourceRevision, opt.sourceRevision, after.sourceRevision], [3, 4, 6]);
  const optToAbc = await checkOptToAbcMapping(f, opt, after, mapped, mappedGraph);
  await writeFile(join(f.output, "acceptance.json"), JSON.stringify({ revision: before.sourceRevision, reconvergence: result.results.length,
    reasons: result.reasons, mappedRevision: after.sourceRevision, mappedReasons: mappedScope.model.reasons, optToAbc,
    provider: DEFAULT_LAYOUT_PROVIDER_ID }, null, 2));
});

async function checkRawAbc(t, mapped) {
  // Keep the original over-budget case and compare independent owner sessions.
  // Re-running abc on an already mapped design would change the cell identities.
  const original = await fixture(t, "soc_opt_demo_large", "raw-abc");
  for (const name of ["hierarchy", "proc", "opt", "techmap", "abc"]) await original.pass(name);
  const raw = await original.core(), module = providerModuleToIr(raw);
  const graph = buildWorkspaceGraph(module, { moduleLibrary: [module] });
  const budget = graph.diagnostics.filter(item => item.reason === "bit-detail-budget");
  assert.ok(budget.length && graph.diagnostics.some(item => item.code === "compact-display-source-partial"),
    "Uncleaned intermediate wires must exercise partial bit expansion");
  for (const field of ["ports", "cells", "connections"]) {
    assert.equal(mapped[field].length, raw[field].length, field);
    assert.ok(raw[field].every((item, index) => JSON.stringify(item) === JSON.stringify(mapped[field][index])),
      "Cleaning changed " + field);
  }
  const publicAliases = dto => dto.assigns.filter(item => !item.lhs.canonicalId.startsWith("$"))
    .map(({ lhs, rhs }) => [lhs, rhs]);
  assert.deepEqual(publicAliases(mapped), publicAliases(raw));
  assert.ok(mapped.assigns.length < raw.assigns.length);
  return { cells: raw.cells.length, connections: raw.connections.length, ports: raw.ports.length,
    aliases: raw.assigns.length, mappedAliases: mapped.assigns.length, budgetDiagnostics: budget.length };
}

test("real abc large fixture exceeds the single Whole graph threshold before Canvas acceptance", { skip, timeout: 300000 }, async t => {
  const f = await fixture(t, "soc_opt_demo_large");
  for (const name of ["hierarchy", "proc", "opt", "techmap", "abc_clean"]) await f.pass(name);
  const dto = await f.core(), module = providerModuleToIr(dto), full = buildWorkspaceGraph(module, { moduleLibrary: [module] });
  const { visibleGraph } = queryNetlistView(full, { mode: "whole" });
  const evidence = { revision: dto.sourceRevision, moduleName: dto.canonicalId, occurrencePath: dto.occurrencePath,
    laneCount: 8, rawCells: dto.cells.length, wholeNodes: visibleGraph.nodes.length, wholeSegments: visibleGraph.edges.length,
    layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID, fullNode: true, browser: "not requested" };
  assert.ok(evidence.rawCells > 2000, JSON.stringify(evidence)); assert.ok(evidence.wholeNodes > 2000, JSON.stringify(evidence));
  assert.ok(!full.diagnostics.some(item => item.severity !== "info"), "Cleaned ABC must retain full connectivity");
  evidence.rawAbc = await checkRawAbc(t, dto);
  if (process.env.NGB_YOSYS_BROWSER === "1") evidence.browser = await largeBrowser(f, dto.cells[0].canonicalId,
    { nets: dto.nets.length, assigns: dto.assigns.length, revision: dto.sourceRevision });
  await writeFile(join(f.output, "acceptance.json"), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence));
});

async function largeBrowser(f, focusedCell, fullCounts) {
  const stateFile = join(f.output, "large.state");
  // Unix socket paths have a kernel length limit; large artifact paths are
  // deliberately separate from the launcher's small, owned IPC directory.
  const env = { ...f.env, TMPDIR: "/tmp" };
  const server = spawn(process.execPath, [join(root, "tools/serve.mjs"), "start", "--no-open", "--no-interactive", "--state-file", stateFile,
    "--port", "0", "--provider", f.url], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise(resolve => server.once("close", resolve)), host = watch(server); let browser;
  try {
    const ready = await until(() => {
      const record = host.records.find(record => record.event === "ready");
      if (!record && server.exitCode !== null) throw new Error("Browser launcher failed: " + host.stderr());
      return record;
    }, "browser launcher");
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME, args: ["--no-sandbox"] });
    return await exerciseLargeBrowser(browser, ready, stateFile, f.output, focusedCell, fullCounts);
  } finally {
    // The browser owns a live SSE subscription. Close it before either
    // provider's test teardown can terminate the stream.
    try { await browser?.close(); }
    finally { server.kill(); await closed; }
  }
}

async function exerciseLargeBrowser(browser, ready, stateFile, output, focusedCell, fullCounts) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } }), errors = [], traces = [];
  await observePage(page, "scenario");
  page.on("pageerror", error => errors.push(error.message)); await page.goto(ready.pairUrl || ready.url);
  const state = await readLauncherState(stateFile);
  async function command(...args) {
    const receipt = await executeWorkbenchCommand(body => workbenchCall(state, body), ["--timeout", "90000", ...args], { cwd: root });
    assert.ok(!receipt.error && ["committed", "partial"].includes(receipt.status), JSON.stringify(receipt)); return receipt.result;
  }
  await page.waitForFunction(() => document.querySelector(".live-provider-status")?.getAttribute("aria-busy") === "false");
  // The provider can finish while the broker still has a pre-import long
  // poll. Synchronize its target with a read before issuing a mutating job.
  const active = await command("design", "info");
  assert.equal(active.providerScope?.sourceRevision, fullCounts.revision);
  await command("module", "open", "soc_opt_demo"); await command("hierarchy", "enter", "u_core");
  const searchFirst = await page.locator("#schematicMount .search-first-empty").count();
  assert.equal(searchFirst, 1, "A real large module starts indexed, before explicit Whole layout");
  await command("display", "renderer", "auto"); await command("view", "whole");
  await page.waitForFunction(() => {
    const state = document.querySelector("#schematicMount")?.__ngbViewportInspect?.();
    return state?.backend === "canvas" && !state.painting && state.visibleNodeCount > 2000;
  }, null, { timeout: 90000 });
  const whole = await page.evaluate(() => {
    const mount = document.querySelector("#schematicMount"); return { ...mount.__ngbViewportInspect(), children: mount.childElementCount };
  });
  assert.ok(whole.children <= 8); await page.screenshot({ path: join(output, "large_canvas.png") });
  await command("selection", "set", focusedCell); await command("selection", "zoom");
  const selection = await command("selection", "get"), lod = [];
  for (const [scale, detail] of [[0.15, "overview"], [0.4, "middle"], [1, "full"]]) {
    const currentScale = await page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const host = getViewportHost(document.querySelector("#schematicMount"));
      const a = host.sceneToScreen(0, 0), b = host.sceneToScreen(1, 0); return Math.abs(b.x - a.x);
    });
    await command("viewport", "zoom", String(scale / currentScale));
    await page.waitForFunction(expected => {
      const state = document.querySelector("#schematicMount")?.__ngbViewportInspect?.();
      return state?.detail === expected && !state.painting;
    }, detail);
    const state = await page.locator("#schematicMount").evaluate(mount => ({ ...mount.__ngbViewportInspect(), children: mount.childElementCount }));
    assert.ok(state.children <= 8); assert.deepEqual(await command("selection", "get"), selection); lod.push(state);
    await page.screenshot({ path: join(output, "large_" + detail + ".png") });
  }
  const exportedFile = join(output, "large.svg"); await command("svg", "export", "--out", exportedFile);
  const svg = await readFile(exportedFile, "utf8"), standalone = await browser.newPage();
  await observePage(standalone, "scenario-svg", { standalone:true });
  await standalone.setContent(svg);
  const exported = await standalone.evaluate(() => {
    const node = document.querySelector(".node.is-selected");
    if (!node) throw new Error("The independent SVG did not retain the selected cell");
    const shape = node.querySelector(".node-shape").getBBox();
    return { nodes: document.querySelectorAll(".node").length,
      sourceLabel: node.dataset.label,
      center: { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 },
      labels: [...node.querySelectorAll(".gate-kind,.node-label")].map(label => ({ text: label.textContent,
        width: label.getBBox().width, available: shape.width })) };
  });
  assert.ok(exported.nodes > 2000);
  assert.ok(exported.sourceLabel.includes(focusedCell), "The long anonymous canonical name survives export");
  assert.ok(exported.labels.length > 0 && exported.labels.every(label => label.width <= label.available + 2), JSON.stringify(exported.labels));
  await standalone.close();
  await command("selection", "zoom");
  const point = await page.evaluate(async ({ x, y }) => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    return getViewportHost(document.querySelector("#schematicMount")).sceneToScreen(x, y);
  }, exported.center);
  await command("selection", "clear"); await page.mouse.click(point.x, point.y);
  await until(async () => JSON.stringify(await command("selection", "get")) === JSON.stringify(selection), "actual large Canvas hit");
  await command("search", "find", "$abc");
  // Large exports can evict Chromium's cached response bodies before a
  // response listener reads them. Record the actual forwarded reply first.
  await page.route("**/api/provider/rpc", async route => {
    const request = route.request().postDataJSON();
    if (request?.method !== "design.traceSubgraph") return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    try {
      const { result } = await response.json();
      assert.ok(response.ok() && result?.module, "Missing Provider Focused module");
      const { cells, ports, nets, assigns } = result.module;
      traces.push({ maxNodes: request.params.maxNodes, cells: cells.length, ports: ports.length,
        nets: nets.length, assigns: assigns.length, truncated: result.truncated });
      await route.fulfill({ response });
    } finally { await response.dispose(); }
  });
  await command("focus", "replace", focusedCell);
  await command("view", "focused");
  await until(() => traces.length > 0, "bounded Provider Focused response");
  function checkTraceBudget() {
    for (const trace of traces) {
      assert.ok(trace.maxNodes <= 512 && trace.cells > 0 && trace.cells + trace.ports <= trace.maxNodes,
        "Expected a nonempty Focused response within the source budget: " + JSON.stringify(trace));
      assert.ok(trace.nets < fullCounts.nets && trace.assigns < fullCounts.assigns,
        "A small ROI must not carry the full module's unrelated signal aliases");
    }
  }
  checkTraceBudget();
  const focused = [];
  for (const mode of ["bits", "bus"]) {
    const previousRoot = await page.locator("#schematicMount > :first-child").elementHandle();
    await page.locator("#netlistConnectionModeSelect").selectOption(mode, { force: true });
    // A renderer that was already idle is not evidence that the newly requested
    // workspace committed. Candidate mounting replaces its previous root.
    await page.waitForFunction(previous => !previous.isConnected, previousRoot, { timeout: 90000 });
    await previousRoot.dispose();
    await page.waitForFunction(() => {
      const mount = document.querySelector("#schematicMount"), state = mount?.__ngbViewportInspect?.();
      return mount && (state ? !state.painting : Boolean(mount.querySelector("svg")));
    });
    const focus = await command("focus", "list");
    assert.equal(focus.mode, "focused");
    assert.deepEqual(focus.roots, [selection.selection.id]);
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), mode);
    const state = await page.locator("#schematicMount").evaluate(mount => {
      const { backend, visibleNodeCount } = mount.__ngbViewportInspect();
      const nodes = backend === "canvas" ? visibleNodeCount : mount.querySelectorAll(".node").length;
      return { backend, nodes, children: mount.childElementCount };
    });
    // The source budget excludes derived port lanes, aliases and adapters.
    // Assert it on the actual Provider response, and keep display counts
    // separately so a source-node limit is not confused with SVG element count.
    focused.push({ mode, ...state });
    await writeFile(join(output, "focused_observation.json"), JSON.stringify({ focused, traces }, null, 2));
    assert.ok(state.nodes > 0 && state.nodes < whole.visibleNodeCount, JSON.stringify({ focused, traces }));
    checkTraceBudget();
  }
  assert.ok(focused[0].nodes > focused[1].nodes, "Bits must expose more lanes than Buses for the large vector fixture");
  await command("display", "symbols", "rectangle"); await command("display", "renderer", "svg");
  await command("selection", "set", focusedCell); await command("selection", "zoom");
  const anonymousCaption = await page.locator("#schematicMount .node.is-selected").evaluate(node => {
    const shape = node.querySelector(".node-shape").getBBox();
    return { sourceLabel: node.dataset.label, center: { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 },
      labels: [...node.querySelectorAll(".gate-kind,.node-label")].map(label => ({ text: label.textContent,
        width: label.getBBox().width, available: shape.width })) };
  });
  assert.ok(anonymousCaption.sourceLabel.includes(focusedCell));
  assert.ok(anonymousCaption.labels.some(label => label.text.length > 10));
  assert.ok(anonymousCaption.labels.every(label => label.width <= label.available + 2), JSON.stringify(anonymousCaption));
  const beforeSwitch = await command("selection", "get");
  await command("display", "renderer", "canvas"); assert.deepEqual(await command("selection", "get"), beforeSwitch);
  await page.screenshot({ path: join(output, "anonymous_rectangle_canvas.png") });
  assert.deepEqual(errors, []); return { searchFirst: Boolean(searchFirst), whole, lod, exported, focused, traces, anonymousCaption, pageErrors: errors };
}
