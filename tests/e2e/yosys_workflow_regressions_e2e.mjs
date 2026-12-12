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

for (const lane of ["regressions", "timing", "analysis-compare"].filter(value => !process.env.NGB_YOSYS_WORKFLOW_LANE || process.env.NGB_YOSYS_WORKFLOW_LANE === value)) {
test("real Yosys QA workflow: " + lane, {
  skip:!available || available.error || available.status !== 0 ? "Yosys is unavailable; optional workflow lane" : false,
  timeout:150000
}, async t => {
  const base = join(root, "dc_runs/yosys_workflow_regressions"); await mkdir(base, { recursive:true });
  const out = await mkdtemp(join(base, lane + "-")), stateDir = await mkdtemp(join(tmpdir(), "ngb-qa-"));
  let stateFile;
  const token = randomBytes(32).toString("hex");
  const env = { ...process.env, NGB_PROVIDER_TOKEN:token, NGB_LOG_DIR:join(out, "logs"), TMPDIR:stateDir,
    NGB_TEST_QA:join(root, "examples/yosys_adapter/qa_scenario/run_qa_commands.tcl"), NGB_TEST_LAUNCHER:join(root, "ngb"),
    NGB_TEST_YOSYS:yosys.includes("/") ? yosys : spawnSync("which", [yosys], { encoding:"utf8" }).stdout.trim() };
  const evidence = { fixture:"soc_opt_demo.v", lane, stages:[], pageErrors:[] };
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
  async function stage(name, action) {
    const start = Date.now();
    try { const result = await action(); evidence.stages.push({ name, status:"PASS", durationMs:Date.now() - start, ...result }); }
    catch (error) {
      evidence.stages.push({ name, status:"FAIL", error:{ name:error.name, message:error.message, stack:error.stack } });
      await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
      await page?.screenshot({ path:join(out, "failure.png") }).catch(() => {}); throw error;
    }
    await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
  }
  const script = join(out, "managed_qa.tcl");
  await writeFile(script, `source $::env(NGB_TEST_QA)\nset url [qa_init $::env(NGB_TEST_YOSYS) $::env(NGB_TEST_LAUNCHER)]\n` +
    `qa_stage1_hierarchy\nqa_stage2_proc\nputs "QA_READY $url\\t$::qa_state_file"\nflush stdout\n` +
    `proc HandleInput {} {if {[gets stdin line] < 0} {set ::done 1;return}; if {$line eq "STOP"} {set ::done 1;return}; ` +
    `lassign $line id hex; set command [encoding convertfrom utf-8 [binary format H* $hex]]; ` +
    `set failed [catch {uplevel #0 $command} result];binary scan [encoding convertto utf-8 $result] H* encoded;` +
    `puts "QA_REPLY $id $failed $encoded";flush stdout}\nfileevent stdin readable HandleInput\nvwait ::done\n`);
  shell = spawn(process.env.NGB_TCLSH || "tclsh", [script], { cwd:root, env, stdio:["pipe", "pipe", "pipe"] });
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
  await until(() => pairUrl, "managed QA startup: " + shellErrors);
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath:process.env.NGB_CHROME, headless:true, args:["--no-sandbox"] });
  page = await browser.newPage({ viewport:{ width:1600, height:1000 } }); page.setDefaultTimeout(15000);
  page.on("pageerror", error => evidence.pageErrors.push(error.message)); await page.goto(pairUrl);
  async function settled() {
    await page.waitForFunction(() => { const m = document.getElementById("schematicMount"), info = m?.__ngbViewportInspect?.();
      return info && !info.painting; });
  }
  await settled();
  async function command(...argv) {
    const child = spawn(process.execPath, [join(root, "tools/serve.mjs"), "cmd", "--state-file", stateFile, "--timeout", "15000", ...argv],
      { cwd:root, env, stdio:["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
    await new Promise(resolve => child.once("close", resolve));
    try { return JSON.parse(stdout); } catch { throw new Error("Command returned no receipt: " + stderr.slice(-1000)); }
  }
  async function ok(...argv) {
    if (argv.join(" ") !== "design info") await command("design", "info");
    const reply = await command(...argv); assert.equal(reply.status, "committed", JSON.stringify({ argv, reply })); return reply.result;
  }
  async function snapshot() {
    return page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js"), mount = document.getElementById("schematicMount");
      return { module:document.getElementById("moduleHierarchyCurrent").textContent, transform:getViewportHost(mount)?.getTransform(),
        nodes:[...mount.querySelectorAll("[data-node-id]")].map(node => [node.dataset.nodeId, node.getAttribute("transform")]),
        paths:[...mount.querySelectorAll(".edge[data-net] path.wire")].map(path => [path.closest(".edge").dataset.net, path.getAttribute("d"), path.getTotalLength()]) };
    });
  }
  await ok("hierarchy", "enter", "u_core"); await settled();
  if (lane === "analysis-compare") {
    await stage("B04 real historical Compare Canvas highlights and Locate stay on side A", async () => {
      const core = (await ok("design", "info")).moduleName; await tcl("qa_stage3_opt");
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      await dialog.locator('[data-snapshot-revision="right"] option[value="4"]').waitFor({ state:"attached" });
      await dialog.locator('[data-snapshot-revision="left"]').selectOption("3"); await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-module]").fill(core); await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
      await dialog.locator("[data-snapshot-occurrence]").fill('["u_core"]'); await dialog.locator("[data-snapshot-compare]").click();
      await page.waitForFunction(() => document.querySelector("[data-snapshot-status]")?.textContent === "Snapshot pair ready");
      await ok("display", "renderer", "canvas");
      await page.waitForFunction(() => ["leftSchematicMount", "rightSchematicMount"].every(id => {
        const info = document.getElementById(id)?.__ngbViewportInspect?.(); return info?.backend === "canvas" && !info.painting;
      }));
      await ok("--side", "A", "analysis", "run"); const results = await ok("--side", "A", "analysis", "results", "reconvergence");
      assert.ok(results.entries.length > 0); await ok("--side", "A", "analysis", "select", results.entries[0].id);
      await ok("--side", "A", "analysis", "locate");
      async function overlays() { return page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return ["leftSchematicMount", "rightSchematicMount"].map(id => {
          const mount = document.getElementById(id), layer = mount.querySelector("canvas.schematic-canvas-overlay");
          const data = layer.getContext("2d").getImageData(0, 0, layer.width, layer.height).data;
          let painted = 0; const colors = { a:0, b:0, shared:0 }, palette = { "23,118,200":"a", "180,90,22":"b", "131,63,164":"shared" };
          for (let i = 0; i < data.length; i += 4) if (data[i + 3]) {
            painted++; const role = palette[`${data[i]},${data[i + 1]},${data[i + 2]}`]; if (role) colors[role]++;
          }
          return { id, painted, colors, inspect:mount.__ngbViewportInspect?.() };
        });
      }); }
      const highlighted = await overlays();
      assert.ok(highlighted[0].colors.a && highlighted[0].colors.b && highlighted[0].colors.shared);
      assert.equal(highlighted[1].painted, 0, "analysis highlights must not leak to side B");
      await page.screenshot({ path:join(out, "compare_reconvergence_canvas.png") });
      await ok("--side", "A", "selection", "set", "u_alu_lo"); const selected = await ok("--side", "A", "selection", "get");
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
    try { await stage("D5 real two-branch reconvergence highlights survive SVG and Canvas", async () => {
      await tcl("qa_open_core"); await ok("view", "whole"); await ok("analysis", "run");
      const results = await ok("analysis", "results", "reconvergence");
      const entry = page.locator("#netlistAnalysis [data-recon-result]").first(); await entry.click();
      await page.waitForFunction(() => /Connections between endpoints\s*complete/.test(document.querySelector("#netlistAnalysisDetail")?.textContent));
      assert.equal(await page.locator("#netlistAnalysisDetail [data-path-branch]").count(), 2);
      const roles = await page.locator("#schematicMount [data-recon-role]").evaluateAll(nodes => nodes.map(node => node.dataset.reconRole));
      assert.ok(roles.includes("a") && roles.includes("b")); await ok("analysis", "locate");
      await page.screenshot({ path:join(out, "reconvergence_svg.png") });
      await ok("display", "renderer", "canvas"); await settled();
      async function overlayPixels() { return page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const mount = document.getElementById("schematicMount"), layer = mount.querySelector("canvas.schematic-canvas-overlay");
        const bytes = layer.getContext("2d").getImageData(0, 0, layer.width, layer.height).data;
        const colors = { a:0, b:0, shared:0 }, palette = { "23,118,200":"a", "180,90,22":"b", "131,63,164":"shared" };
        let paintedPixels = 0; for (let i = 0; i < bytes.length; i += 4) if (bytes[i + 3]) {
          paintedPixels++; const role = palette[`${bytes[i]},${bytes[i + 1]},${bytes[i + 2]}`]; if (role) colors[role]++;
        }
        return { inspect:mount.__ngbViewportInspect?.(), paintedPixels, colors,
          selectedResult:document.querySelector('#netlistAnalysis [data-recon-result][aria-pressed="true"]')?.dataset.reconResult };
      }); }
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
    await stage("original D1-D3 helpers use canonical scope and local/cross/local endpoints", async () => {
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
      await tcl("qa_d2_show_path 0"); await closeReport();
      const local = await ok("path", "draft"); assert.ok(local.enabled && local.starts.length && local.ends.length && !local.acrossHierarchy);
      await ok("path", "find", "soc_opt_demo/a", "--cross-hierarchy");
      assert.deepEqual(await ok("path", "draft"), local, "searching another scope must not change the path draft");
      const before = await snapshot(), rejected = await command("path", "find", "a", "--local", "--cross-hierarchy");
      assert.equal(rejected.error.code, "INVALID_ARGUMENT"); assert.deepEqual(await ok("path", "draft"), local);
      assert.deepEqual((await snapshot()).nodes, before.nodes);
      await tcl("qa_d2_show_path 1"); await closeReport(); const cross = await ok("path", "draft"); assert.equal(cross.acrossHierarchy, true);
      await tcl("qa_d2_show_path 0"); await closeReport(); const restored = await ok("path", "draft");
      assert.equal(Boolean(restored.acrossHierarchy), false); assert.deepEqual(restored.starts, local.starts); assert.deepEqual(restored.ends, local.ends);
      return { info, roots, timing, occurrenceTimings, local, cross, restored, rejected:rejected.error.code };
    });
    async function standalone(file, { nodeId, pin, slack } = {}) {
      const offline = await browser.newPage({ viewport:{ width:1400, height:1000 } });
      try {
        await offline.goto(pathToFileURL(file).href);
        const result = await offline.evaluate(({ nodeId, pin }) => {
          const node = nodeId && [...document.querySelectorAll("[data-node-id]")].find(node => node.dataset.nodeId === nodeId);
          const marked = node && [...node.querySelectorAll("[data-pin-name]")].find(value => value.dataset.pinName === pin && value.classList.contains("pin-critical"));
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
    await stage("G03 a matched pin remains on the actual path and in standalone SVG", async () => {
      const info = await ok("design", "info"), draft = await ok("path", "draft");
      const target = await page.locator('#schematicMount [data-kind="cell"]').evaluateAll(nodes => {
        for (const node of nodes) {
          const pin = node.querySelector('[data-pin-direction="output"][data-pin-name]');
          if (pin) return { nodeId:node.dataset.nodeId, pin:pin.dataset.pinName };
        }
      });
      assert.ok(target, "the committed path must contain an actual cell output pin");
      target.instance = (await ok("inspect", "show", target.nodeId)).object.name;
      const report = `@module ${info.moduleName}\npoint at rt slack delay slew\n${target.instance}/${target.pin} 1.0 0.6 -0.4 0.2 0.03\n`;
      await ok("timing", "add", "--text", report, "--name", "qa_timed_path_pin.rpt");
      const matched = await ok("timing", "show", target.instance + "/" + target.pin); assert.ok(matched.some(point => point.slack === -0.4));
      const annotated = (await ok("inspect", "show", target.nodeId, "--tab", "timing")).timing;
      assert.equal(annotated?.pins?.[target.pin]?.slack, -0.4, "report must annotate the actual committed path pin");
      await ok("timing", "badge", target.nodeId, target.pin, "slack", "on");
      for (const metric of ["at", "rt", "delay", "all", "slack"]) {
        await ok("timing", "metric", metric); assert.deepEqual(await ok("path", "draft"), draft);
      }
      assert.ok(await page.locator('#schematicMount [data-node-id=' + JSON.stringify(target.nodeId) + ']').count());
      const file = join(out, "timed_path_pin.svg"); await ok("svg", "export", "--out", file);
      const exported = await standalone(file, { ...target, slack:"-0.400" });
      return { scope:info.moduleName, fixture:"additional dynamically generated pin report; not claimed as static report coverage", target, matched, exported };
    });
    await stage("D7 and G03 historical Compare has independent timing and side A path SVG", async () => {
      await tcl("qa_stage3_opt"); await ok("module", "open", "soc_opt_demo");
      await page.getByRole("button", { name:"Snapshots", exact:true }).click();
      const dialog = page.getByRole("dialog", { name:"Live Snapshot Compare" });
      await dialog.locator('[data-snapshot-revision="right"] option[value="4"]').waitFor({ state:"attached" });
      await dialog.locator('[data-snapshot-revision="left"]').selectOption("3"); await dialog.locator('[data-snapshot-revision="right"]').selectOption("4");
      await dialog.locator("[data-snapshot-module]").fill("soc_opt_demo"); await dialog.locator("[data-snapshot-root]").fill("soc_opt_demo");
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
      return { A:a, B:b, sideAEndpoints:{ start, end }, peerDraft, exported };
    });
    assert.deepEqual(evidence.pageErrors, []); evidence.artifactDirectory = out;
    console.log(JSON.stringify({ status:evidence.stages.every(row => row.status === "PASS") ? "passed" : "failed", ...evidence }));
    assert.ok(evidence.stages.every(row => row.status === "PASS"), "all recorded workflow stages must pass"); return;
  }
  await stage("B03 real busy is one recoverable warning with owner and command identities", async () => {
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
  await stage("G07 clock geometry disappears and Ctrl+Z restores it without changing connectivity", async () => {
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
  await stage("G04 Golden v5 restores module occurrence, connection mode and path, then Fits", async () => {
    await page.locator("#netlistConnectionModeSelect").selectOption("bits", { force:true });
    await tcl("qa_d2_show_path 0");
    const close = page.locator('#pathReportDialog [data-path-action="close-report"]');
    if (await close.isVisible()) await close.click();
    await page.locator('#schematicMount [data-node-id="output:pipe_q_0_"]').waitFor({ state:"attached" });
    await settled();
    const originalInfo = await ok("design", "info"), originalDraft = await ok("path", "draft");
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
    return { goldenVersion:saved.version, module:saved.moduleName, connectionMode:saved.projection.connectionMode,
      originalInfo, originalDraft, originalViewport, changedInfo, changedViewport, restoredInfo, restoredDraft, restoredViewport, explicitFit,
      viewportContract:"Golden v5 does not save camera; loading restores workspace and Fits", file };
  });
  await stage("G04 a changed source fingerprint rejects Golden and retains the current view", async () => {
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
    assert.match(rejected.error.message, /Golden belongs to another source/);
    assert.deepEqual(await snapshot(), before); assert.deepEqual(await ok("selection", "get"), selection);
    const logs = (await ok("log", "list")).filter(row => row.details?.operation === "golden load" || row.details?.command === "golden load");
    assert.equal(logs.length, 1); assert.ok(logs[0].details.error.stack);
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const row = page.locator("#processLogList li").filter({ hasText:"Golden belongs to another source" }).first();
    await row.locator("summary").click(); assert.ok(JSON.parse(await row.locator("details[open] pre").innerText()).error.stack);
    await ok("log", "export", "--out", join(out, "golden_rejection.jsonl"));
    await page.screenshot({ path:join(out, "golden_rejection.png") });
    return { fingerprint:saved.sourceIdentity.fingerprint, rejection:rejected.error, retainedView:true };
  });
  assert.deepEqual(evidence.pageErrors, []); assert.ok(!shellErrors.includes(token));
  evidence.artifactDirectory = out; console.log(JSON.stringify({ status:"passed", ...evidence }));
});
}
