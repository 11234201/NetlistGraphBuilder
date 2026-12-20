import { observePage, observeBackend, diagnosticStep } from "./acceptance_diagnostics.mjs";
// Optional real-Yosys workflow checks. Provider writes stay on its owner pipe;
// browser evaluation reads committed DOM, geometry and exported data, except
// one explicit failing-host injection used to verify the presentation reporter.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { readLauncherState } from "../../tools/launcher-state.mjs";
import { workbenchCall } from "../../tools/workbench_ipc.mjs";
import { executeWorkbenchCommand } from "../../tools/workbench_terminal.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const yosys = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(yosys, ["-V"], { encoding:"utf8" });
async function until(read, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once("close", resolve)); child.kill();
  await Promise.race([closed, sleep(5000).then(() => { if (child.exitCode === null) child.kill("SIGKILL"); })]);
  await closed;
}

// Preserve the original interactive run. The two release entries explicitly
// opt into the additional navigation, eviction and large search scenarios.
const interactive = ["regressions", "timing", "analysis-compare"];
const all = [...interactive, "navigation", "search"];
const requested = process.env.NGB_YOSYS_WORKFLOW_LANE;
if (requested && requested !== "all") assert.ok(all.includes(requested), "Unknown Yosys workflow lane");
for (const lane of requested === "all" ? all : requested ? [requested] : interactive) {
test("real Yosys QA workflow: " + lane, {
  skip:!available || available.error || available.status !== 0 ? "Yosys is unavailable; optional workflow lane" : false,
  timeout:150000
}, async t => {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_workflow_regressions");
  await mkdir(base, { recursive:true });
  const out = await mkdtemp(join(base, lane + "-")), stateDir = await mkdtemp(join(tmpdir(), "ngb-qa-"));
  let stateFile;
  const token = randomBytes(32).toString("hex");
  const env = { ...process.env, NGB_PROVIDER_TOKEN:token, NGB_LOG_DIR:join(out, "logs"), TMPDIR:stateDir,
    NGB_TEST_QA:join(root, "examples/yosys_adapter/qa_scenario/run_qa_commands.tcl"), NGB_TEST_LAUNCHER:join(root, "ngb"),
    NGB_TEST_YOSYS:yosys.includes("/") ? yosys : spawnSync("which", [yosys], { encoding:"utf8" }).stdout.trim() };
  const fixture = lane === "search" ? "soc_opt_demo_large.v" : "soc_opt_demo.v";
  env.NGB_TEST_RTL = join(root, "examples/yosys_adapter/qa_scenario", fixture);
  const evidence = { fixture, lane, stages:[], pageErrors:[] };
  let shell, browser, page, serial = 0, pairUrl, shellErrors = "", shellBuffer = "";
  const replies = new Map();
  async function tcl(command) {
    const id = String(++serial); shell.stdin.write(id + " " + Buffer.from(command).toString("hex") + "\n");
    const reply = await until(() => replies.get(id), "Tcl command " + id);
    if (reply.failed) throw new Error(reply.value); return reply.value;
  }
  t.after(async () => {
    try { await browser?.close(); if (shell?.exitCode === null) { await tcl("qa_cleanup"); shell.stdin.end("STOP\n"); } }
    finally {
      await stop(shell); await rm(stateDir, { recursive:true, force:true });
      evidence.tclDiagnostics = shellErrors.replaceAll(token, "[redacted]");
      await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
    }
  });
  async function stage(stepId, name, action) {
    diagnosticStep(page, stepId);
    const start = Date.now();
    try { const result = await action(); evidence.stages.push({ ...result, stepId, name, status:"PASS", durationMs:Date.now() - start }); }
    catch (error) {
      evidence.stages.push({ stepId, name, status:"FAIL", error:{ name:error.name, message:error.message, stack:error.stack } });
      await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
      await page?.screenshot({ path:join(out, "failure.png") }).catch(() => {}); throw error;
    }
    await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
  }
  const script = join(out, "managed_qa.tcl");
  const passes = ["qa_stage1_hierarchy", "qa_stage2_proc", "qa_stage3_opt", "qa_stage4_techmap", "qa_stage4_abc_clean"];
  const startup = passes.slice(0, lane === "navigation" ? 1 : lane === "search" ? 5 : 2);
  await writeFile(script, `source $::env(NGB_TEST_QA)\nset url [qa_init $::env(NGB_TEST_YOSYS) $::env(NGB_TEST_LAUNCHER) $::env(NGB_TEST_RTL)]\n` +
    startup.join("\n") + `\nputs "QA_READY $url\\t$::qa_state_file"\nflush stdout\n` +
    `proc HandleInput {} {if {[gets stdin line] < 0} {set ::done 1;return}; if {$line eq "STOP"} {set ::done 1;return}; ` +
    `lassign $line id hex; set command [encoding convertfrom utf-8 [binary format H* $hex]]; ` +
    `set failed [catch {uplevel #0 $command} result];binary scan [encoding convertto utf-8 $result] H* encoded;` +
    `puts "QA_REPLY $id $failed $encoded";flush stdout}\nfileevent stdin readable HandleInput\nvwait ::done\n`);
  shell = spawn(process.env.NGB_TCLSH || "tclsh", [script], { cwd:root, env, stdio:["pipe", "pipe", "pipe"] });
  observeBackend(shell, lane);
  shell.stderr.on("data", chunk => { shellErrors = (shellErrors + chunk).slice(-10000); });
  shell.stdout.on("data", chunk => {
    shellBuffer += chunk; let end;
    while ((end = shellBuffer.indexOf("\n")) >= 0) {
      const line = shellBuffer.slice(0, end); shellBuffer = shellBuffer.slice(end + 1);
      if (line.startsWith("QA_READY ")) [pairUrl, stateFile] = line.slice(9).split("\t");
      const match = /^QA_REPLY (\d+) ([01])(?: (.*))?$/.exec(line);
      if (match) replies.set(match[1], { failed:match[2] === "1", value:Buffer.from(match[3] || "", "hex").toString("utf8") });
    }
  });
  await until(() => pairUrl, "managed QA startup: " + shellErrors, lane === "search" ? 40000 : 15000);
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath:process.env.NGB_CHROME, headless:true, args:["--no-sandbox"] });
  page = await browser.newPage({ viewport:{ width:1600, height:1000 } }); page.setDefaultTimeout(15000);
  await observePage(page, lane);
  page.on("pageerror", error => evidence.pageErrors.push(error.message)); await page.goto(pairUrl);
  async function settled() {
    await page.waitForFunction(() => { const m = document.getElementById("schematicMount"), info = m?.__ngbViewportInspect?.();
      return info && !info.painting; });
  }
  async function ready(revision) {
    await page.waitForFunction(expected => {
      const bar = document.querySelector(".live-provider-status");
      return bar?.getAttribute("aria-busy") === "false" && bar.textContent.includes("displayed rev " + expected);
    }, revision);
    await settled();
  }
  await ready(startup.length + 1);
  // Keep the real launcher, control socket, argument parser and receipt polling.
  // Avoid starting a fresh Node process for every observation of the same session.
  const state = await readLauncherState(stateFile);
  async function command(...argv) {
    return executeWorkbenchCommand(body => workbenchCall(state, body), ["--timeout", "15000", ...argv], { cwd:root });
  }
  async function ok(...argv) {
    if (argv.join(" ") !== "design info") await command("design", "info");
    const reply = await command(...argv); assert.equal(reply.status, "committed", JSON.stringify({ argv, reply })); return reply.result;
  }
  async function compareSelection(side, moduleName, select) {
    // Both sides remain selectable in the GUI. Only the live side may mutate
    // Yosys selection. Match its asynchronous receipt to this exact operation.
    const receipt = async () => (await tcl(`
      set r [::yosys_ngb::LastSelectionReceipt $::qa_state_file]
      if {$r ne {}} {
        list [dict get $r id] [dict get $r event] [expr {[dict exists $r code] ? [dict get $r code] : [dict get $r result design num_cells]}]
      }`)).split(" ");
    const [before] = await receipt();
    if (side === "A") diagnosticStep(shell, "history-rejected");
    try {
      await select();
      const [id, event, result] = await until(async () => {
        const next = await receipt();
        return next[0] && next[0] !== before && next;
      }, "Yosys Compare " + side + " selection receipt");
      assert.match(id, /^shell-selection-\d+-\d+$/);
      if (side === "B") {
        assert.deepEqual([event, result], ["control.completed", "1"]);
        return;
      }
      assert.deepEqual([event, result], ["control.failed", "STALE_REVISION"]);
      const warning = await until(() => shellErrors.split("\n").slice(0, -1)
        .filter(line => line.startsWith("{") && line.includes(id)).map(JSON.parse)
        .find(row => row.runtime === "yosys-adapter" && row.details?.requestId === id), "historical selection diagnostic");
      const d = warning.details;
      assert.deepEqual([warning.level, d.operation, d.code, d.side, d.documentRevision, d.liveRevision],
        ["warning", "adapter.control", "STALE_REVISION", "A", 3, 4]);
      assert.deepEqual([d.rootModuleName, d.occurrencePath, d.moduleName], ["soc_opt_demo", ["u_core"], moduleName]);
      assert.equal(d.error.name, "ProviderError"); assert.ok(d.error.stack);
    } finally { diagnosticStep(shell, ""); }
  }
  async function verifyPathDiagnostics(coreModule, includeCross) {
    // At proc, the enabled register holds its old value through a Q -> mux -> D
    // loop. A level count through that feedback would be misleading.
    const records = (await ok("log", "list")).filter(row => row.details?.code?.startsWith("show-path.") &&
      ["warning", "error"].includes(row.level));
    const feedback = ["warning", "show-path.apply", "show-path.partial", coreModule, ["structural-cycle"]];
    const boundary = ["warning", "show-path.cross-hierarchy", "show-path.partial", "soc_opt_demo", ["unsupported"]];
    assert.deepEqual(records.map(({level, details}) =>
      [level, details.operation, details.code, details.moduleName, details.reasons]),
      includeCross ? [feedback, boundary, feedback] : [feedback]);
    for (const {details} of records) {
      assert.equal(details.documentRevision, 3);
      if (details.operation === "show-path.apply") {
        assert.deepEqual(details.occurrencePath, ["u_core"]);
        assert.equal(details.startCount, 8); assert.equal(details.endCount, 8);
        assert.ok(details.unknownDistanceCount > 0);
        assert.equal(details.boundaryDiagnosticCount, 0);
      } else {
        // The Python reference adapter reports the child instance as an
        // unsupported boundary. The flattened live fixture tests full traversal.
        assert.equal(details.startCount, 1); assert.equal(details.endCount, 1);
        assert.equal(details.boundaryDiagnosticCount, 1);
        assert.equal(details.boundaryDiagnostics[0].code, "provider.trace-unsupported");
      }
    }
    return records.map(row => row.details.reasons);
  }
  async function snapshot() {
    return page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js"), mount = document.getElementById("schematicMount");
      return { module:document.getElementById("moduleHierarchyCurrent").textContent, transform:getViewportHost(mount)?.getTransform(),
        nodes:[...mount.querySelectorAll("[data-node-id]")].map(node => [node.dataset.nodeId, node.getAttribute("transform")]),
        paths:[...mount.querySelectorAll(".edge[data-net] path.wire")].map(path => [path.closest(".edge").dataset.net, path.getAttribute("d"), path.getTotalLength()]) };
    });
  }
  if (lane === "navigation") {
    let coreName, aluName;
    const mount = page.locator("#schematicMount");
    const moduleLabel = page.locator("#moduleHierarchyCurrent");
    const occurrence = async path => {
      await until(async () => (await moduleLabel.innerText()).endsWith(path), "selected occurrence " + path);
      await settled();
      return ok("design", "info");
    };
    await stage("pin", "Stage 1 parameterized pin descent and ascent preserve the physical occurrence", async () => {
      await ok("module", "open", "soc_opt_demo"); await ok("view", "whole");
      await mount.locator('[data-node-id="cell:u_core"] circle[data-pin-name="a"]').first().dblclick();
      const core = await occurrence("u_core");
      assert.deepEqual(core.occurrence.occurrencePath, ["u_core"]);
      await mount.locator('[data-node-id="cell:u_alu_hi"] circle[data-pin-name="a"]').first().dblclick();
      const alu = await occurrence("u_alu_hi");
      assert.deepEqual(alu.occurrence.occurrencePath, ["u_core", "u_alu_hi"]);
      assert.match(alu.moduleName, /alu_slice.*00000100$/);
      assert.match((await ok("selection", "get")).selection.name, /^a(?:\[\d+\])?$/);
      await mount.locator('[data-port-name="a"] .node-shape').first().dblclick();
      const parent = await occurrence("u_core");
      assert.equal(parent.moduleName, core.moduleName);
      assert.equal((await ok("selection", "get")).selection.name, "u_alu_hi");
      coreName = core.moduleName; aluName = alu.moduleName;
      return { core:coreName, alu:aluName, occurrence:alu.occurrence };
    });
    await stage("blackbox", "B06 blackbox body and pin keep the prior workspace", async () => {
      await ok("module", "open", "soc_opt_demo"); await settled();
      const before = await snapshot(), sram = mount.locator('[data-node-id="cell:u_sram"]');
      await sram.locator(".node-shape").first().dblclick();
      assert.equal((await ok("design", "info")).moduleName, "soc_opt_demo");
      await sram.locator('circle[data-pin-name="addr"]').first().dblclick();
      const warnings = (await ok("log", "list")).filter(row => row.details?.code === "hierarchy.pin-unresolved" &&
        row.details.reason === "blackbox");
      assert.equal(warnings.length, 1); assert.equal(warnings[0].level, "warning");
      assert.equal(warnings[0].details.outcome, "previous-workspace-retained");
      assert.equal(warnings[0].details.documentRevision, 2);
      assert.deepEqual(await snapshot(), before);
      return { warnings };
    });
    await tcl("qa_stage2_proc");
    await page.waitForFunction(() => document.querySelector(".live-provider-status")?.textContent.includes("revision 3 available"));
    await page.locator(".live-provider-status").getByRole("button", { name:"Refresh design", exact:true }).click();
    await ready(3);
    await stage("parent", "Stage 2 parent chooser distinguishes identical specialized ALU instances", async () => {
      await ok("module", "open", aluName);
      assert.deepEqual((await ok("design", "info")).occurrence?.occurrencePath || [], []);
      await mount.locator('[data-port-name="a"] .node-shape').first().dblclick();
      const dialog = page.getByRole("dialog", { name:"Choose a parent occurrence" });
      await dialog.waitFor();
      const choices = dialog.locator('[data-occurrence-root="soc_opt_demo"][data-occurrence-path]');
      const paths = await choices.evaluateAll(rows => rows.map(row => JSON.parse(row.dataset.occurrencePath).join("/")));
      assert.ok(paths.includes("u_core/u_alu_hi") && paths.includes("u_core/u_alu_dup"));
      await page.screenshot({path:join(out, "occurrence_chooser.png")});
      await choices.filter({ hasText:"soc_opt_demo / u_core / u_alu_dup" }).click();
      const parent = await occurrence("u_core");
      assert.deepEqual(parent.occurrence.occurrencePath, ["u_core"]);
      assert.equal((await ok("selection", "get")).selection.name, "u_alu_dup");
      return { paths, parent:parent.moduleName };
    });
    await stage("cancel", "Stage 5 changing modules cancels the in-flight provider trace and keeps the new graph", async () => {
      await ok("view", "whole"); await page.locator("#hierarchyTab").click();
      if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
      const top = page.locator('[data-module-hierarchy-name="soc_opt_demo"]').first();
      await top.waitFor();
      const errors = async () => (await ok("log", "list")).filter(row => row.level === "error").map(row => row.sequence);
      const before = await errors();
      const requests = [];
      const capture = request => {
        if (!request.url().endsWith("/api/provider/rpc")) return;
        const { method, params } = request.postDataJSON();
        if (method === "design.traceSubgraph" || method === "design.cancelRequest")
          requests.push({ method, requestId:params.requestId });
      };
      page.on("request", capture);
      try {
        await tcl("qa_stage5_trace_delay 2500");
        const job = await command("--async", "focus", "replace", "u_alu_dup");
        assert.ok(!job.error && job.requestId);
        const trace = await until(() => requests.find(row => row.method === "design.traceSubgraph"), "delayed trace");
        assert.ok(trace.requestId); await top.click({ force:true });
        await until(() => requests.find(row => row.method === "design.cancelRequest" && row.requestId === trace.requestId), "matching cancellation");
        await occurrence("soc_opt_demo");
        const topView = await snapshot();
        await sleep(2600); // Keep observing across the configured late-response window.
        assert.deepEqual(await snapshot(), topView); assert.deepEqual(await errors(), before);
        return { requests, module:topView.module };
      } finally { page.off("request", capture); await tcl("qa_stage5_trace_delay 0"); }
    });
    await stage("compare-sync", "Stage 3 snapshot mapping focuses both sides and synchronizes cameras", async () => {
      await tcl("qa_stage3_opt");
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      await dialog.locator('[data-snapshot-revision="right"] option[value="4"]').waitFor({ state:"attached" });
      await dialog.locator('[data-snapshot-revision="left"]').selectOption("3");
      await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-module]").fill(coreName);
      await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
      await dialog.locator("[data-snapshot-advanced] summary").click();
      await dialog.locator("[data-snapshot-occurrence]").fill('["u_core"]');
      await dialog.locator("[data-snapshot-compare]").click();
      await page.waitForFunction(() => document.querySelector("[data-snapshot-status]")?.textContent === "Snapshot pair ready");
      await page.locator("#toggleMappingButton").click();
      const source = await page.locator("[data-mapping-source]").innerText();
      assert.match(source, /Provider Mapping/); assert.match(source, /非形式化等价证明/);
      const group = page.locator('[data-mapping-group]:not([data-mapping-from-count="0"]):not([data-mapping-to-count="0"])').first();
      const id = await group.getAttribute("data-mapping-group");
      await group.click();
      await until(async () => !await group.isDisabled(), "paired mapping focus");
      await page.locator("#closeMappingButton").click();
      await page.waitForFunction(() => ["left", "right"].every(side => {
        const info = document.getElementById(side + "SchematicMount")?.__ngbViewportInspect?.();
        return info && !info.painting;
      }));
      const roots = [];
      for (const side of ["A","B"]) {
        const focus = await ok("--side", side, "focus", "list");
        assert.ok(focus.roots.some(root => root.startsWith("cell:")));
        roots.push(focus.roots);
      }
      const cameras = () => page.evaluate(async () => {
        const { getViewportHost } = await import("/src/ui/viewport_host.js");
        return ["leftSchematicMount", "rightSchematicMount"].map(id => {
          const mount = document.getElementById(id);
          const anchor = mount.querySelector("[data-node-id]").getBoundingClientRect();
          return { x:anchor.x, y:anchor.y, transform:getViewportHost(mount).getTransform() };
        });
      });
      await ok("compare","sync-viewport","on"); await ok("compare","sync-selection","on");
      const before = await cameras();
      const point = await page.evaluate(async () => {
        const { getViewportHost } = await import("/src/ui/viewport_host.js");
        const host = getViewportHost(document.getElementById("leftSchematicMount")), rect = host.getViewportRect();
        for (let iy = 1; iy < 9; iy++) for (let ix = 1; ix < 9; ix++) {
          const x = rect.x + rect.width * ix / 10, y = rect.y + rect.height * iy / 10, hit = document.elementFromPoint(x,y);
          if (hit?.closest("[data-compare-side]")?.dataset.compareSide === "left" && !host.hitTest(x, y, hit)) return { x, y };
        }
        throw new Error("Missing blank pan point on side A");
      });
      await page.mouse.move(point.x,point.y); await page.mouse.down();
      await page.mouse.move(point.x + 37, point.y + 23, { steps:5 }); await page.mouse.up();
      const panned = await until(async () => {
        const current = await cameras();
        return current.every((view, i) => Math.abs(view.x - before[i].x - 37) < 2 && Math.abs(view.y - before[i].y - 23) < 2) && current;
      }, "both cameras pan by the requested screen delta");
      await page.mouse.wheel(0,-120);
      const zoom = await until(async () => {
        const factors = (await cameras()).map((view, i) => view.transform.scale / panned[i].transform.scale);
        return factors.every(factor => factor > 1) && Math.abs(factors[0] - factors[1]) < 1e-6 && factors;
      }, "matching synchronized zoom");
      await ok("compare","sync-viewport","off"); await ok("--side","B","viewport","pan","180","110");
      const displaced = (await cameras())[1].transform;
      const common = await page.evaluate(() => {
        const ids = side => [...document.querySelectorAll("#" + side + "SchematicMount [data-node-id]")].map(node => node.dataset.nodeId);
        const right = new Set(ids("right")); return ids("left").find(id => id.startsWith("cell:") && right.has(id));
      });
      assert.ok(common);
      await compareSelection("A", coreName, () =>
        page.locator("#leftSchematicMount [data-node-id=" + JSON.stringify(common) + "] .node-shape").first().click());
      assert.equal((await ok("--side","A","selection","get")).selection.sourceRevision, 3);
      assert.notDeepEqual((await cameras())[1].transform, displaced);
      await compareSelection("B", coreName, () =>
        page.locator('#rightSchematicMount [data-kind="cell"] .node-shape').first().click());
      assert.equal((await ok("--side","B","selection","get")).selection.sourceRevision, 4);
      assert.equal((await ok("--side","A","selection","get")).selection.sourceRevision, 3);
      const recognition = (await ok("log", "list")).filter(row => row.details?.operation === "cell.recognize");
      assert.deepEqual(recognition.filter(row => row.level !== "info").map(row => row.details), []);
      await page.screenshot({path:join(out, "compare_synced.png")});
      return { id, roots, zoom, common };
    });
    await stage("eviction", "Stage 5 evicted revision 1 warns and preserves the previous drawing", async () => {
      await ok("compare", "exit"); await settled();
      const before = await snapshot();
      assert.equal(before.module, "soc_opt_demo"); assert.ok(before.nodes.length && before.paths.length);
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      const status = dialog.locator("[data-snapshot-status]");
      await status.filter({ hasText:"4 retained revisions" }).waitFor();
      // Leave this catalogue open while genuine owner passes evict revision 1.
      for (let revision = 5; revision <= 17; revision++) await tcl("qa_stage3_opt");
      const left = dialog.locator('[data-snapshot-revision="left"]');
      await left.selectOption("1");
      await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-compare]").click();
      await status.filter({ hasText:"Snapshot comparison failed. Previous view retained" }).waitFor();
      assert.match(await status.innerText(), /A rev 1 unavailable/);
      assert.equal(await left.inputValue(), "");
      assert.equal(await dialog.locator('[data-snapshot-revision="right"]').inputValue(), "4");
      assert.equal(await dialog.locator("[data-snapshot-compare]").isDisabled(), true);
      const stale = (await ok("log", "list")).filter(row => row.details?.code === "provider.stale-revision");
      assert.equal(stale.length, 1);
      const { level, details } = stale[0];
      assert.equal(level, "warning"); assert.equal(details.operation, "provider.request");
      assert.equal(details.providerMethod, "design.getModuleGraph");
      assert.equal(details.documentRevision, 1); assert.equal(details.side, "left");
      assert.ok(details.requestId && details.error.stack);
      assert.equal(details.error.cause.data.code, "STALE_REVISION");
      await page.screenshot({path:join(out, "evicted_snapshot.png")});
      await dialog.locator("[data-snapshot-reload]").click();
      await status.filter({ hasText:"16 retained revisions" }).waitFor();
      assert.match(await status.innerText(), /A rev 1 unavailable/);
      assert.equal(await left.inputValue(), "");
      const retained = await left.locator('option:not([value=""])').evaluateAll(rows => rows.map(row => Number(row.value)).sort((a,b) => a-b));
      assert.deepEqual(retained, Array.from({ length:16 }, (_, i) => i + 2));
      await dialog.getByRole("button", { name:"Close snapshots" }).click();
      await settled(); assert.deepEqual(await snapshot(), before);
      return { details, retained, retainedDrawing:true };
    });
    assert.deepEqual(evidence.pageErrors, []); evidence.artifactDirectory = out;
    console.log(JSON.stringify({ status:"passed", ...evidence })); return;
  }
  if (lane === "search") {
    await stage("three-roots", "D6 Search-first adds three gates with global search and isolates other modules", async () => {
      await ok("module", "open", "soc_opt_demo");
      await ok("hierarchy", "enter", "u_core");
      await page.locator("#schematicMount .search-first-empty").waitFor();
      const current = await ok("design", "info");
      assert.equal(current.sourceRevision, 6);
      const count = Number(await tcl("dict get [qa_large_preflight] cellCount"));
      assert.ok(count > 2000);
      // Net names can occupy all of the first page of a broad "$abc" search.
      // Resolve three exact instance names from this actual mapped revision.
      const provider = await tcl("set ::env(NGB_PROVIDER_URL)");
      const response = await fetch(provider + "/rpc", { method:"POST",
        headers:{ authorization:"Bearer " + token, "content-type":"application/json" },
        body:JSON.stringify({ jsonrpc:"2.0", id:"search-cells", method:"design.getModuleGraph", params:{
          designId:current.providerScope.designId, revision:current.sourceRevision, moduleName:current.moduleName,
          ...current.occurrence, includeLeafCells:true } }) });
      assert.equal(response.status, 200);
      const { result, error } = await response.json(); assert.ok(!error, error?.code);
      const gates = result.cells.filter(cell => cell.canonicalId.startsWith("$abc")).slice(0, 3);
      assert.equal(gates.length, 3);
      const search = page.locator("#searchInput");
      async function findInstances(query) {
        await page.keyboard.press("/");
        await page.waitForFunction(() => document.activeElement?.id === "searchInput");
        await search.fill(query);
        const rows = page.locator("#searchResults .search-result").filter({
          has:page.locator(".search-result-kind", { hasText:"instance" }) });
        await rows.first().waitFor();
        return rows;
      }
      const roots = [], labels = [];
      for (let i = 0; i < 3; i++) {
        const rows = (await findInstances(gates[i].canonicalId)).filter({
          has:page.locator(".search-result-context", { hasText:current.moduleName }) });
        const row = rows.first();
        labels.push(await row.locator(".search-result-label").innerText());
        assert.ok(labels[i].includes(gates[i].canonicalId));
        await row.locator("[data-search-actions]").click();
        await row.locator("[data-search-add-index]").click();
        // Add closes the menu itself. Escape after dismissal cancels the
        // foreground Focused request before its first root can be committed.
        await page.locator("#searchResults").waitFor({ state: "hidden" });
        const state = await until(async () => {
          const value = await ok("focus", "list");
          return value.roots.length === i + 1 && value;
        }, "focused root " + (i + 1));
        assert.equal(state.mode, "focused");
        assert.ok(roots.every(id => state.roots.includes(id)));
        assert.ok(state.roots.includes(state.active) && !roots.includes(state.active));
        roots.push(state.active);
        await settled();
      }
      assert.equal(new Set(labels).size, 3);
      const selected = await ok("selection", "set", gates[0].canonicalId);
      assert.equal(selected.selection.id, roots[0]);
      await ok("viewport", "pan", "180", "110");
      const displaced = (await snapshot()).transform;
      await page.keyboard.press("f");
      await settled();
      const focused = (await snapshot()).transform;
      assert.notDeepEqual(focused, displaced);
      const deeper = await ok("focus", "depth", "--fanin", "4", "--fanout", "4");
      assert.equal(deeper.fanin, 4); assert.equal(deeper.fanout, 4);
      assert.deepEqual(new Set(deeper.roots), new Set(roots));
      await page.screenshot({path:join(out, "search_three_roots.png")});
      const top = await findInstances("u_ctl");
      await top.locator(".search-result-main").first().click();
      await until(async () => (await snapshot()).module === "soc_opt_demo", "search moved to top");
      await settled();
      const selection = await ok("selection", "get"), next = await ok("focus", "list");
      assert.equal(selection.selection.name, "u_ctl");
      assert.ok(next.roots.every(id => !roots.includes(id)));
      return { count, labels, roots, displaced, focused, deeper, selection, next };
    });
    assert.deepEqual(evidence.pageErrors, []); evidence.artifactDirectory = out;
    console.log(JSON.stringify({ status:"passed", ...evidence })); return;
  }
  await ok("hierarchy", "enter", "u_core"); await settled();
  async function readOverlays(...ids) {
    return page.evaluate(async ids => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // Copy at native resolution. Repeated pixel sampling belongs to the test,
      // not the renderer's accelerated drawing context.
      const sample = document.createElement("canvas");
      const context = sample.getContext("2d", { willReadFrequently:true });
      return ids.map(id => {
        const mount = document.getElementById(id), layer = mount.querySelector("canvas.schematic-canvas-overlay");
        sample.width = layer.width; sample.height = layer.height;
        context.drawImage(layer, 0, 0);
        const data = context.getImageData(0, 0, layer.width, layer.height).data;
        let painted = 0; const colors = { a:0, b:0, shared:0 }, palette = { "23,118,200":"a", "180,90,22":"b", "131,63,164":"shared" };
        for (let i = 0; i < data.length; i += 4) if (data[i + 3]) {
          painted++; const role = palette[`${data[i]},${data[i + 1]},${data[i + 2]}`]; if (role) colors[role]++;
        }
        return { id, painted, colors, inspect:mount.__ngbViewportInspect?.(),
          selectedResult:document.querySelector('#netlistAnalysis [data-recon-result][aria-pressed="true"]')?.dataset.reconResult };
      });
    }, ids);
  }
  if (lane === "analysis-compare") {
    await stage("compare-highlight", "B04 real historical Compare Canvas highlights and Locate stay on side A", async () => {
      const core = (await ok("design", "info")).moduleName; await tcl("qa_stage3_opt");
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      await dialog.locator('[data-snapshot-revision="right"] option[value="4"]').waitFor({ state:"attached" });
      await dialog.locator('[data-snapshot-revision="left"]').selectOption("3"); await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-module]").fill(core); await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
      await dialog.locator("[data-snapshot-advanced] summary").click();
      await dialog.locator("[data-snapshot-occurrence]").fill('["u_core"]'); await dialog.locator("[data-snapshot-compare]").click();
      await page.waitForFunction(() => document.querySelector("[data-snapshot-status]")?.textContent === "Snapshot pair ready");
      await ok("display", "renderer", "canvas");
      await page.waitForFunction(() => ["leftSchematicMount", "rightSchematicMount"].every(id => {
        const info = document.getElementById(id)?.__ngbViewportInspect?.(); return info?.backend === "canvas" && !info.painting;
      }));
      await ok("--side", "A", "analysis", "run"); const results = await ok("--side", "A", "analysis", "results", "reconvergence");
      assert.ok(results.entries.length > 0); await ok("--side", "A", "analysis", "select", results.entries[0].id);
      await ok("--side", "A", "analysis", "locate");
      const overlays = () => readOverlays("leftSchematicMount", "rightSchematicMount");
      const highlighted = await overlays();
      assert.ok(highlighted[0].colors.a && highlighted[0].colors.b && highlighted[0].colors.shared);
      assert.equal(highlighted[1].painted, 0, "analysis highlights must not leak to side B");
      await page.screenshot({ path:join(out, "compare_reconvergence_canvas.png") });
      await compareSelection("A", core, () => ok("--side", "A", "selection", "set", "u_alu_lo"));
      const selected = await ok("--side", "A", "selection", "get");
      assert.equal(selected.selection.sourceRevision, 3);
      await ok("--side", "A", "analysis", "clear");
      assert.deepEqual(await ok("--side", "A", "selection", "get"), selected);
      const cleared = await overlays(); assert.ok(cleared[0].painted > 0);
      assert.deepEqual(cleared.map(item => item.colors), [{ a:0, b:0, shared:0 }, { a:0, b:0, shared:0 }]);
      await ok("--side", "A", "selection", "clear"); const empty = await overlays(); assert.ok(empty.every(item => item.painted === 0));
      return { core, results, highlighted, cleared, empty };
    });
    assert.deepEqual(evidence.pageErrors, []); evidence.artifactDirectory = out;
    console.log(JSON.stringify({ status:"passed", ...evidence })); return;
  }
  if (lane === "timing") {
    async function closeReport() {
      const close = page.locator('#pathReportDialog [data-path-action="close-report"]');
      if (await close.isVisible()) await close.click();
    }
    try { await stage("reconvergence", "D5 real two-branch reconvergence highlights survive SVG and Canvas", async () => {
      await tcl("qa_open_core"); await ok("view", "whole"); await ok("analysis", "run");
      const results = await ok("analysis", "results", "reconvergence");
      const entry = page.locator("#netlistAnalysis [data-recon-result]").first(); await entry.click();
      await page.waitForFunction(() => /Connections between endpoints\s*complete/.test(document.querySelector("#netlistAnalysisDetail")?.textContent));
      assert.equal(await page.locator("#netlistAnalysisDetail [data-path-branch]").count(), 2);
      const roles = await page.locator("#schematicMount [data-recon-role]").evaluateAll(nodes => nodes.map(node => node.dataset.reconRole));
      assert.ok(roles.includes("a") && roles.includes("b")); await ok("analysis", "locate");
      await page.screenshot({ path:join(out, "reconvergence_svg.png") });
      await ok("display", "renderer", "canvas"); await settled();
      async function overlayPixels() {
        const [{ inspect, painted, colors, selectedResult }] = await readOverlays("schematicMount");
        return { inspect, paintedPixels:painted, colors, selectedResult };
      }
      const canvas = await overlayPixels();
      const observation = { results, svgRoles:roles, witnessPaths:2, canvas };
      await writeFile(join(out, "reconvergence_canvas_observation.json"), JSON.stringify(observation, null, 2));
      await page.screenshot({ path:join(out, "reconvergence_canvas.png") });
      assert.ok(canvas.selectedResult && canvas.paintedPixels > 0, "selected reconvergence has no Canvas analysis overlay pixels");
      assert.ok(canvas.colors.a > 0 && canvas.colors.b > 0 && canvas.colors.shared > 0, "both branches and their shared endpoints must use the SVG theme colors");
      await ok("selection", "set", "u_alu_lo"); const selected = await ok("selection", "get");
      await ok("analysis", "clear"); const cleared = await overlayPixels();
      assert.deepEqual(await ok("selection", "get"), selected); assert.ok(cleared.paintedPixels > 0);
      assert.deepEqual(cleared.colors, { a:0, b:0, shared:0 });
      await ok("selection", "clear"); assert.equal((await overlayPixels()).paintedPixels, 0);

      // The failing host is an explicit test seam; restore the real committed
      // host before continuing any independent workflow.
      await page.evaluate(async () => {
        const { getViewportHost, registerViewportHost } = await import("/src/ui/viewport_host.js");
        const mount = document.getElementById("schematicMount"), host = getViewportHost(mount);
        const cause = new Error("test highlight theme cause"), error = new Error("Injected reconvergence host failure", { cause });
        window.qaRestoreHighlightHost = () => registerViewportHost(mount, host);
        registerViewportHost(mount, { ...host, setHighlights() { throw error; } });
      });
      try { await ok("analysis", "select", canvas.selectedResult); }
      finally { await page.evaluate(() => { window.qaRestoreHighlightHost(); delete window.qaRestoreHighlightHost; }); }
      const failure = page.locator("#processLogList .level-error").filter({ hasText:"Could not highlight reconvergence paths" });
      assert.equal(await failure.count(), 1); await failure.locator("summary").click();
      const diagnostic = JSON.parse(await failure.locator("pre").innerText());
      assert.equal(diagnostic.operation, "reconvergence.present"); assert.equal(diagnostic.side, "single");
      assert.ok(diagnostic.documentId && diagnostic.viewScopeId && diagnostic.resultId && diagnostic.error.stack);
      assert.equal(diagnostic.error.cause.message, "test highlight theme cause");
      await page.screenshot({ path:join(out, "reconvergence_failure_details.png") });
      const download = page.waitForEvent("download"); await page.locator("#exportProcessLogButton").click();
      const jsonl = await readFile(await (await download).path(), "utf8"); await writeFile(join(out, "reconvergence_failure.jsonl"), jsonl);
      const exported = jsonl.trim().split("\n").map(JSON.parse).filter(row => row.details?.operation === "reconvergence.present");
      assert.equal(exported.length, 1); assert.deepEqual(exported[0].details, diagnostic);
      await ok("analysis", "clear"); assert.equal((await overlayPixels()).paintedPixels, 0);
      Object.assign(observation, { cleared, diagnostic });
      return observation;
    }); } catch { /* Continue independent timing checks; the failed stage remains part of the final result. */ }
    await ok("display", "renderer", "svg"); await ok("analysis", "clear");
    await stage("timing-path-wns", "original D1-D3 helpers use canonical scope and local/cross/local endpoints", async () => {
      await tcl("qa_d3_wns_focus");
      const info = await ok("design", "info"), roots = await ok("focus", "list");
      assert.deepEqual(info.occurrence.occurrencePath, ["u_core"]);
      assert.equal((await ok("selection", "get")).selection.name, "u_alu_lo");
      await tcl("qa_d1_load_timing before");
      assert.equal((await ok("design", "info")).moduleName, info.moduleName);
      assert.deepEqual(await ok("focus", "list"), roots);
      const timing = await ok("timing", "show", "u_alu_lo/y"); assert.ok(timing.some(point => point.slack === -0.38));
      const occurrenceTimings = [];
      for (const [instance, expected] of [["u_alu_hi", -0.28], ["u_alu_dup", -0.07]]) {
        await ok("hierarchy", "enter", instance);
        const current = await ok("design", "info");
        assert.deepEqual(current.occurrence, { rootModuleName:"soc_opt_demo", occurrencePath:["u_core", instance] });
        const ports = await ok("path", "find", "y output", "--local");
        const candidates = ports.entries.filter(entry => entry.kind === "output" && entry.label === "y[0]");
        assert.equal(candidates.length, 1, JSON.stringify(ports));
        const annotated = await ok("inspect", "show", candidates[0].key, "--tab", "timing");
        assert.deepEqual(annotated.object.occurrencePath, ["u_core", instance]);
        assert.equal(annotated.timing?.slack ?? annotated.timing?.worstSlack, expected,
          "same-definition ALU instances must retain independent actual port annotations");
        occurrenceTimings.push({ instance, module:current.moduleName, occurrence:current.occurrence, annotated });
        await ok("hierarchy", "open", JSON.stringify(["soc_opt_demo", "u_core"]));
      }
      assert.equal(occurrenceTimings[0].module, occurrenceTimings[1].module, "hi and dup exercise the same parameterized definition");
      const endpoints = {};
      for (const term of ["a input", "pipe_q output"]) endpoints[term] = await ok("path", "find", term, "--local");
      await writeFile(join(out, "local_endpoint_candidates.json"), JSON.stringify(endpoints, null, 2));
      diagnosticStep(page, "local-feedback");
      await tcl("qa_d2_show_path 0"); await closeReport();
      diagnosticStep(page, "timing-path-wns");
      const local = await ok("path", "draft"); assert.ok(local.enabled && local.starts.length && local.ends.length && !local.acrossHierarchy);
      await ok("path", "find", "soc_opt_demo/a", "--cross-hierarchy");
      assert.deepEqual(await ok("path", "draft"), local, "searching another scope must not change the path draft");
      const before = await snapshot();
      diagnosticStep(page, "conflicting-scopes");
      const rejected = await command("path", "find", "a", "--local", "--cross-hierarchy");
      assert.equal(rejected.error.code, "INVALID_ARGUMENT"); assert.deepEqual(await ok("path", "draft"), local);
      assert.deepEqual((await snapshot()).nodes, before.nodes);
      diagnosticStep(page, "unsupported-boundary");
      await tcl("qa_d2_show_path 1"); await closeReport(); const cross = await ok("path", "draft"); assert.equal(cross.acrossHierarchy, true);
      diagnosticStep(page, "restored-feedback");
      await tcl("qa_d2_show_path 0"); await closeReport(); const restored = await ok("path", "draft");
      diagnosticStep(page, "timing-path-wns");
      assert.equal(Boolean(restored.acrossHierarchy), false); assert.deepEqual(restored.starts, local.starts); assert.deepEqual(restored.ends, local.ends);
      const pathDiagnostics = await verifyPathDiagnostics(info.moduleName, true);
      return { info, roots, timing, occurrenceTimings, local, cross, restored, rejected:rejected.error.code, pathDiagnostics };
    });
    async function standalone(file, { nodeId, pin, slack } = {}) {
      const offline = await browser.newPage({ viewport:{ width:1400, height:1000 } });
      await observePage(offline, "timing-svg", { standalone:true });
      try {
        await offline.goto(pathToFileURL(file).href);
        const result = await offline.evaluate(({ nodeId, pin }) => {
          const node = nodeId && [...document.querySelectorAll("[data-node-id]")].find(node => node.dataset.nodeId === nodeId);
          const marked = node && [...node.querySelectorAll("circle.pin-critical[data-pin-terminal]")].find(value => value.dataset.pinTerminal === pin);
          const styles = marked && getComputedStyle(marked);
          return { badges:[...document.querySelectorAll(".timing-badge")].map(value => value.textContent),
            badgeStyles:[...document.querySelectorAll(".timing-badge")].map(value => { const style = getComputedStyle(value);
              return { fill:style.fill, stroke:style.stroke, strokeWidth:style.strokeWidth, fontSize:style.fontSize }; }),
            markedPin:Boolean(marked), pinStroke:styles?.stroke, pinStrokeWidth:styles?.strokeWidth,
            xmlValid:!document.querySelector("parsererror") };
        }, { nodeId, pin });
        assert.ok(result.xmlValid && result.badges.length > 0);
        assert.ok(result.badgeStyles.every(style => style.fill !== "none" && style.stroke !== "none" &&
          parseFloat(style.strokeWidth) === 3 && parseFloat(style.fontSize) > 0));
        if (pin) assert.ok(result.markedPin && result.pinStroke !== "none" && parseFloat(result.pinStrokeWidth) > 0, JSON.stringify(result));
        if (slack) assert.ok(result.badges.some(value => value.includes(slack)), JSON.stringify(result.badges));
        await offline.screenshot({ path:file.replace(/\.svg$/, ".png") }); return result;
      } finally { await offline.close(); }
    }
    await stage("path-svg", "G03 a matched pin remains on the actual path and in standalone SVG", async () => {
      const info = await ok("design", "info"), draft = await ok("path", "draft");
      // Only hierarchy and blackbox pins advertise a direction in SVG. Match a
      // rendered terminal to the actual output connection, including bus pins.
      const cells = await page.locator('#schematicMount [data-kind="cell"]').evaluateAll(nodes => nodes.map(node => ({
        nodeId:node.dataset.nodeId,
        terminals:[...node.querySelectorAll("circle[data-pin-terminal]")].map(marker => marker.dataset.pinTerminal)
      })));
      let target;
      for (const { nodeId, terminals } of cells) {
        const { object, connections } = await ok("inspect", "show", nodeId);
        const output = connections.find(row => row.direction === "output" && terminals.includes(row.rawPin || row.pin));
        if (output) {
          target = { nodeId, instance:object.name, pin:output.rawPin || output.pin };
          break;
        }
      }
      assert.ok(target, "the committed path must contain an actual cell output pin");
      const report = `@module ${info.moduleName}\npoint at rt slack delay slew\n${target.instance}/${target.pin} 1.0 0.6 -0.4 0.2 0.03\n`;
      await ok("timing", "add", "--text", report, "--name", "qa_timed_path_pin.rpt");
      const matched = await ok("timing", "show", target.instance + "/" + target.pin); assert.ok(matched.some(point => point.slack === -0.4));
      const annotated = (await ok("inspect", "show", target.nodeId, "--tab", "timing")).timing;
      assert.equal(annotated?.pins?.[target.pin]?.slack, -0.4, "report must annotate the actual committed path pin");
      await ok("timing", "badge", target.nodeId, target.pin, "slack", "on");
      for (const metric of ["at", "rt", "delay", "all", "slack"]) {
        await ok("timing", "metric", metric); assert.deepEqual(await ok("path", "draft"), draft);
      }
      const liveNode = page.locator('#schematicMount [data-node-id=' + JSON.stringify(target.nodeId) + ']');
      assert.ok(await liveNode.locator('circle.pin-critical[data-pin-terminal=' + JSON.stringify(target.pin) + ']').count(),
        "the committed SVG must mark the same output pin as critical");
      const file = join(out, "timed_path_pin.svg"); await ok("svg", "export", "--out", file);
      const exported = await standalone(file, { ...target, slack:"-0.400" });
      return { scope:info.moduleName, fixture:"additional dynamically generated pin report; not claimed as static report coverage", target, matched, exported };
    });
    await stage("compare-timing", "D7 and G03 historical Compare has independent timing and side A path SVG", async () => {
      await tcl("qa_stage3_opt"); await ok("module", "open", "soc_opt_demo");
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      await dialog.locator('[data-snapshot-revision="right"] option[value="4"]').waitFor({ state:"attached" });
      await dialog.locator('[data-snapshot-revision="left"]').selectOption("3"); await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-module]").fill("soc_opt_demo"); await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
      await dialog.locator("[data-snapshot-advanced] summary").click();
      await dialog.locator("[data-snapshot-occurrence]").fill("[]"); await dialog.locator("[data-snapshot-compare]").click();
      await page.waitForFunction(() => document.querySelector("[data-snapshot-status]")?.textContent === "Snapshot pair ready");
      await ok("--side", "A", "timing", "add", join(root, "examples/yosys_adapter/qa_scenario/soc_opt_demo_core_local.rpt"));
      await ok("--side", "B", "timing", "add", join(root, "examples/yosys_adapter/qa_scenario/soc_opt_demo_opt_after.rpt"));
      const a = await ok("--side", "A", "timing", "show", "y"), b = await ok("--side", "B", "timing", "show", "y");
      assert.ok(a.some(point => point.slack === -0.42)); assert.ok(b.some(point => point.slack === 0.08));
      const peerDraft = await ok("--side", "B", "path", "draft"); await ok("--side", "A", "path", "clear");
      const find = async (term, kind) => {
        const result = await ok("--side", "A", "path", "find", term + " " + kind, "--local");
        const candidates = result.entries.filter(entry => entry.kind === kind && (entry.label === term || entry.label.startsWith(term + "[")));
        assert.equal(result.more, false); assert.equal(candidates.length, 8, JSON.stringify(candidates));
        assert.deepEqual(new Set(candidates.map(entry => entry.label)), new Set(Array.from({ length:8 }, (_, bit) => `${term}[${bit}]`)));
        return candidates.map(entry => entry.key);
      };
      const start = await find("a", "input"), end = await find("y", "output");
      await ok("--side", "A", "path", "add", "start", ...start); await ok("--side", "A", "path", "add", "end", ...end);
      await ok("--side", "A", "path", "apply", "--local"); await closeReport(); await ok("timing", "metric", "slack");
      assert.deepEqual(await ok("--side", "B", "path", "draft"), peerDraft);
      const file = join(out, "compare_A_path.svg"); await ok("--side", "A", "svg", "export", "--out", file);
      const exported = await standalone(file, { slack:"-0.420" });
      assert.ok(!exported.badges.some(value => value.includes("+0.080")), "side B timing must not leak into side A SVG");
      assert.deepEqual(await ok("--side", "B", "timing", "show", "y"), b);
      diagnosticStep(page, "timing-mismatch");
      const missing = "u_intentional_missing_cell/Z";
      const report = `@module soc_opt_demo\npoint at rt slack delay slew\n${missing} 0.99 0.50 -0.49 0.10 0.04\n`;
      await ok("--side", "A", "timing", "add", "--text", report, "--name", "qa_mismatch.rpt");
      const warnings = page.locator("#processLogList li.level-warning").filter({ hasText:"timing.partial-match" });
      assert.equal(await warnings.count(), 1);
      if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
      await warnings.locator("summary").click();
      const mismatch = JSON.parse(await warnings.locator("details[open] pre").innerText());
      assert.equal(mismatch.operation, "timing.match"); assert.equal(mismatch.side, "left");
      assert.equal(mismatch.unmatchedRecordCount, 1); assert.equal(mismatch.ambiguousGroupCount, 0);
      assert.deepEqual(mismatch.unmatchedExamples.map(row => row.point), [missing]);
      const log = join(out, "timing_mismatch.jsonl"); await ok("log", "export", "--out", log);
      const rows = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
      assert.deepEqual(rows.filter(row => row.details?.code === "timing.partial-match").map(row => row.details), [mismatch]);
      assert.deepEqual(await ok("--side", "B", "timing", "show", "y"), b);
      return { A:a, B:b, sideAEndpoints:{ start, end }, peerDraft, exported, mismatch };
    });
    assert.deepEqual(evidence.pageErrors, []); evidence.artifactDirectory = out;
    console.log(JSON.stringify({ status:evidence.stages.every(row => row.status === "PASS") ? "passed" : "failed", ...evidence }));
    assert.ok(evidence.stages.every(row => row.status === "PASS"), "all recorded workflow stages must pass"); return;
  }
  await stage("busy", "B03 real busy is one recoverable warning with owner and command identities", async () => {
    const before = await snapshot(); await tcl("set ::busy [qa_stage5_busy_test]; qa_wait_owner $::busy started");
    const failed = await command("focus", "replace", "u_alu_lo"); assert.equal(failed.status, "failed"); assert.equal(failed.error.code, "provider.busy");
    await tcl("qa_wait_owner $::busy");
    assert.deepEqual(await snapshot(), before, "failed Focus must retain the drawing and camera");
    const busy = (await ok("log", "list")).filter(row => row.details?.code === "provider.busy");
    assert.equal(busy.length, 1); assert.equal(busy[0].level, "warning");
    const details = busy[0].details; assert.equal(details.operation, "provider.request"); assert.equal(details.command, "focus replace");
    assert.ok(details.requestId && details.commandRequestId && details.requestId !== details.commandRequestId);
    assert.ok(details.error.stack && details.error.cause);
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const row = page.locator("#processLogList li").filter({ hasText:"provider.busy" }).first(); await row.locator("summary").click();
    assert.equal(JSON.parse(await row.locator("details[open] pre").innerText()).commandRequestId, details.commandRequestId);
    await page.screenshot({ path:join(out, "busy_details.png") });
    const logFile = join(out, "busy.jsonl"); await ok("log", "export", "--out", logFile);
    const text = await readFile(logFile, "utf8"), rows = text.trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows.filter(row => row.details?.code === "provider.busy"), busy); assert.ok(!text.includes(token));
    await page.locator("#closeProcessLogButton").click();
    await ok("focus", "replace", "u_alu_lo"); await ok("view", "whole"); await settled();
    return { details, retainedDrawing:true, retrySucceeded:true };
  });
  await stage("clock", "G07 clock geometry disappears and Ctrl+Z restores it without changing connectivity", async () => {
    const before = await snapshot(), clock = before.paths.filter(([net]) => net === "clk");
    assert.ok(clock.length > 0 && clock.every(([, , length]) => length > 0));
    const inspection = await ok("inspect", "show", "net:clk"); await ok("net", "route", "clk", "off"); await settled();
    const hidden = await snapshot(); assert.equal(hidden.paths.filter(([net]) => net === "clk").length, 0);
    assert.ok(hidden.paths.length > 0 && hidden.nodes.length > 0);
    assert.deepEqual((await ok("inspect", "show", "net:clk")).connections, inspection.connections);
    await page.locator("#schematicMount").press("Control+z");
    await page.locator('#schematicMount .edge[data-net="clk"] path.wire').first().waitFor({ state:"attached" }); await settled();
    const restored = await snapshot(); assert.deepEqual(restored.paths.filter(([net]) => net === "clk"), clock);
    await page.screenshot({ path:join(out, "clock_restored.png") });
    return { beforeClockPaths:clock.length, hiddenClockPaths:0, restoredClockPaths:clock.length, connectivityUnchanged:true };
  });
  await stage("golden", "G04 Golden v5 restores module occurrence, connection mode and path, then Fits", async () => {
    await page.locator("#netlistConnectionModeSelect").selectOption("bits", { force:true });
    diagnosticStep(page, "golden-feedback");
    await tcl("qa_d2_show_path 0");
    diagnosticStep(page, "golden");
    const close = page.locator('#pathReportDialog [data-path-action="close-report"]');
    if (await close.isVisible()) await close.click();
    await page.locator('#schematicMount [data-node-id="output:pipe_q_0_"]').waitFor({ state:"attached" });
    await settled();
    const originalInfo = await ok("design", "info"), originalDraft = await ok("path", "draft");
    const pathDiagnostics = await verifyPathDiagnostics(originalInfo.moduleName, false);
    assert.ok(originalDraft.enabled && originalDraft.starts.length && originalDraft.ends.length);
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bits");
    await ok("viewport", "pan", "37", "-23"); await ok("viewport", "zoom", "1.2");
    const originalViewport = await ok("viewport", "get");
    const file = join(out, "soc_path_v5.golden.json"); await ok("golden", "save", file);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.version, 5); assert.equal(saved.moduleName, originalInfo.moduleName);
    assert.equal(saved.projection.connectionMode, "bits");
    assert.deepEqual(saved.layoutOptions.display.occurrenceContext, originalInfo.occurrence);
    assert.equal(saved.layoutOptions.display.showPath.enabled, true);
    for (const value of [saved, saved.layoutOptions, saved.layoutOptions.display]) {
      for (const key of ["camera", "viewport", "transform"]) assert.ok(!Object.hasOwn(value, key), "Golden does not persist camera by contract");
    }
    await page.screenshot({ path:join(out, "golden_v5_saved_path.png") });

    await ok("path", "clear"); await page.locator("#netlistConnectionModeSelect").selectOption("bus", { force:true });
    await ok("module", "open", "soc_opt_demo"); await ok("view", "whole"); await settled();
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
    assert.equal((await ok("path", "draft")).enabled, false);
    await ok("viewport", "pan", "-85", "49"); await ok("viewport", "zoom", "0.8");
    const changedInfo = await ok("design", "info"), changedViewport = await ok("viewport", "get");
    assert.notEqual(changedInfo.moduleName, originalInfo.moduleName);

    await ok("golden", "load", file); await settled();
    const restoredInfo = await ok("design", "info"), restoredDraft = await ok("path", "draft");
    assert.equal(restoredInfo.moduleName, originalInfo.moduleName); assert.deepEqual(restoredInfo.occurrence, originalInfo.occurrence);
    assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bits");
    assert.deepEqual(restoredDraft, originalDraft);
    await page.locator('#schematicMount [data-node-id="output:pipe_q_0_"]').waitFor({ state:"attached" });
    const restoredViewport = await ok("viewport", "get");
    const camera = value => ({ x:value.x, y:value.y, scale:value.scale });
    assert.notDeepEqual(camera(restoredViewport), camera(originalViewport), "Golden load must Fit rather than restore the saved pan/zoom");
    await ok("viewport", "fit"); const explicitFit = await ok("viewport", "get");
    assert.deepEqual(camera(restoredViewport), camera(explicitFit), "Golden load uses the same camera as explicit Fit");
    assert.equal((await ok("selection", "get")).selection, null);
    await page.screenshot({ path:join(out, "golden_v5_restored_path_fit.png") });
    return { goldenVersion:saved.version, module:saved.moduleName, connectionMode:saved.projection.connectionMode, pathDiagnostics,
      originalInfo, originalDraft, originalViewport, changedInfo, changedViewport, restoredInfo, restoredDraft, restoredViewport, explicitFit,
      viewportContract:"Golden v5 does not save camera; loading restores workspace and Fits", file };
  });
  await stage("golden-rejected", "G04 a changed source fingerprint rejects Golden and retains the current view", async () => {
    // The following documents are local. End the managed owner's subscription
    // before replacing its design with one that has no Provider provenance.
    await tcl("::yosys_ngb::Detach $::qa_state_file");
    const first = "module fingerprint(input a,output y); BUF u(.A(a),.Y(y)); endmodule";
    const second = first.replace("BUF", "INV");
    await ok("design", "open", "--text", first, "--name", "fingerprint.v"); await settled();
    const goldenFile = join(out, "source.golden.json"); await ok("golden", "save", goldenFile);
    const saved = JSON.parse(await readFile(goldenFile, "utf8")); assert.ok(saved.sourceIdentity.fingerprint);
    await ok("design", "open", "--text", second, "--name", "fingerprint.v"); await settled();
    await ok("selection", "set", "u");
    // Keep the diagnostic panel open before capturing the camera: opening it
    // after rejection legitimately reframes the resized canvas viewport.
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const before = await snapshot(), selection = await ok("selection", "get");
    const rejected = await command("golden", "load", goldenFile); assert.equal(rejected.status, "failed");
    assert.equal(rejected.error.code, "GOLDEN_SOURCE_MISMATCH");
    assert.match(rejected.error.message, /Golden belongs to another source/);
    assert.deepEqual(await snapshot(), before); assert.deepEqual(await ok("selection", "get"), selection);
    const logs = (await ok("log", "list")).filter(row => row.details?.operation === "golden load" || row.details?.command === "golden load");
    assert.equal(logs.length, 1); assert.ok(logs[0].details.error.stack);
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const row = page.locator("#processLogList li").filter({ hasText:"Golden belongs to another source" }).first();
    await row.locator("summary").click(); assert.ok(JSON.parse(await row.locator("details[open] pre").innerText()).error.stack);
    const exported = join(out, "golden_rejection.jsonl");
    await ok("log", "export", "--out", exported);
    const errors = (await readFile(exported, "utf8")).trim().split("\n").map(JSON.parse)
      .filter(entry => entry.details?.command === "golden load" && entry.level === "error");
    assert.equal(errors.length, 1);
    const { details } = errors[0];
    assert.equal(details.operation, "import.golden");
    assert.equal(details.code, rejected.error.code);
    assert.equal(details.error.code, rejected.error.code);
    assert.equal(details.recovery, "retained-previous-view");
    assert.ok(details.error.stack);
    await page.screenshot({ path:join(out, "golden_rejection.png") });
    return { fingerprint:saved.sourceIdentity.fingerprint, rejection:rejected.error, retainedView:true };
  });
  assert.deepEqual(evidence.pageErrors, []); assert.ok(!shellErrors.includes(token));
  evidence.artifactDirectory = out; console.log(JSON.stringify({ status:"passed", ...evidence }));
});
}
