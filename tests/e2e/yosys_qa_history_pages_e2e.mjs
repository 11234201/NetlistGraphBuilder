import { observePage, observeBackend } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(binary, ["-V"]);
const captionOnly = process.env.NGB_QA_ONLY_CAPTION === "1";
async function until(read, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(25); }
  throw new Error("Timed out: " + label);
}
const tclString = value => `[encoding convertfrom utf-8 [binary format H* ${Buffer.from(String(value)).toString("hex")}]]`;

test(captionOnly ? "real anonymous Rectangle captions fit and SVG/Canvas preserve their selected center" :
  "original QA helpers preserve old reading, clear history, isolate pages, and fit mapped captions", {
  skip: !available || available.error || available.status !== 0 || !process.env.NGB_PLAYWRIGHT_MODULE ? "Optional Linux Yosys/Tcl/Playwright environment required" : false,
  timeout: 180000
}, async t => {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_qa_history_pages"); await mkdir(base, { recursive: true });
  const output = await mkdtemp(join(base, "run-")), secret = randomBytes(32).toString("hex");
  async function runtimeHashes() {
    const files = ["examples/yosys_adapter/yosys_provider.py", "src/domains/netlist/netlist_scene_presentation.js",
      "src/domains/netlist/netlist_presentation_policy.js", "src/app/remote_selection_events.js", "tools/serve.mjs"];
    return Object.fromEntries(await Promise.all(files.map(async file => [file, createHash("sha256").update(await readFile(join(root, file))).digest("hex")])));
  }
  const hashes = await runtimeHashes();
  const logEnv = { ...process.env, NGB_LOG_DIR: join(output, "logs") };
  const shellScript = join(output, "shell.tcl");
  await writeFile(shellScript, `fconfigure stdin -blocking 0 -buffering line -encoding utf-8
proc qa_read_test_input {} {
    if {[gets stdin line] >= 0} {
        uplevel #0 $line
    } elseif {[eof stdin]} {
        fileevent stdin readable {}
        set ::qa_test_done 1
    }
}
fileevent stdin readable qa_read_test_input
vwait ::qa_test_done
`);
  const shell = spawn(process.env.NGB_TCLSH || "tclsh", [shellScript], { cwd: root, stdio: ["pipe", "pipe", "pipe"],
    env: { ...logEnv, NGB_PROVIDER_TOKEN: secret, NGB_QA_YOSYS: binary, NGB_QA_BINARY: join(root, "ngb"),
      NGB_QA_HELPER: join(root, "examples/yosys_adapter/qa_scenario/run_qa_commands.tcl"), TMPDIR: "/tmp", SSH_CONNECTION: "qa-history-pages" } });
  const closed = new Promise(resolve => shell.once("close", resolve));
  let browser, stderr = "", serial = 0;
  const replies = new Map(), events = [], errors = [], evidence = { checks: {}, events, errors };
  observeBackend(shell, "history");
  shell.stderr.on("data", bytes => stderr = (stderr + bytes).slice(-20000));
  let buffer = "";
  shell.stdout.on("data", bytes => {
    buffer += bytes; let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      const reply = /^QA_REPLY (\d+) (\d+) (.*)$/.exec(line);
      if (reply) replies.set(Number(reply[1]), { status: Number(reply[2]), value: Buffer.from(reply[3], "hex").toString() });
      const event = /^QA_EVENT (.*)$/.exec(line);
      if (event) events.push(JSON.parse(Buffer.from(event[1], "hex").toString()));
    }
  });
  t.signal.addEventListener("abort", () => { shell.kill(); browser?.close().catch(() => {}); }, { once: true });
  async function evaluate(script) {
    const id = ++serial;
    shell.stdin.write(`set script ${tclString(script)}\n` +
      `set status [catch $script value options]; binary scan [encoding convertto utf-8 $value] H* encoded; puts "QA_REPLY ${id} $status $encoded"; flush stdout\n`);
    const reply = await until(() => replies.get(id), "Tcl receipt " + id); replies.delete(id);
    assert.equal(reply.status, 0, reply.value); return reply.value;
  }
  let stateFile;
  async function raw(...argv) {
    const child = spawn(process.execPath, [join(root, "tools/serve.mjs"), "cmd", "--state-file", stateFile, "--timeout", "15000", ...argv],
      { cwd: root, env: logEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", error = "";
    child.stdout.on("data", bytes => stdout += bytes); child.stderr.on("data", bytes => error = (error + bytes).slice(-2000));
    await new Promise(resolve => child.once("close", resolve));
    try { return JSON.parse(stdout); } catch { throw new Error("CLI response was not JSON: " + error); }
  }
  async function ok(...argv) {
    // A rendered workspace can precede its next broker poll. design info is a
    // scope-safe barrier; use it before issuing a document-bound command.
    if (argv[0] === "--page" && !(argv[2] === "design" && argv[3] === "info")) await raw("--page", argv[1], "design", "info");
    const reply = await raw(...argv);
    assert.ok(!reply.error && ["committed", "partial"].includes(reply.status), JSON.stringify({ argv, reply }));
    return reply.result;
  }
  async function snapshot(page) {
    return page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const mount = document.querySelector("#schematicMount"), host = getViewportHost(mount);
      return { module: document.querySelector("#moduleHierarchyCurrent")?.textContent.trim(),
        transform: host?.getTransform(), bounds: host?.getContentBounds(),
        nodes: [...mount.querySelectorAll("[data-node-id]")].map(node => node.dataset.nodeId).sort(),
        selected: [...mount.querySelectorAll(".is-selected[data-node-id]")].map(node => node.dataset.nodeId).sort(),
        backDisabled: document.querySelector("#moduleBackButton")?.disabled,
        forwardDisabled: document.querySelector("#moduleForwardButton")?.disabled };
    });
  }
  async function ready(page, revision) {
    await page.waitForFunction(rev => {
      const bar = document.querySelector(".live-provider-status"), mount = document.querySelector("#schematicMount");
      return bar?.getAttribute("aria-busy") === "false" && bar.textContent.includes("displayed rev " + rev) &&
        (mount?.querySelector("svg") || mount?.__ngbViewportInspect?.()?.backend === "canvas");
    }, revision);
  }
  async function refresh(page, revision) {
    await page.locator(".live-provider-status").getByRole("button", { name: "Refresh design", exact: true }).click();
    await ready(page, revision);
  }
  async function inspectReceiptId() {
    return evaluate("set receipt [::yosys_ngb::LastSelectionReceipt $::qa_state_file]\nexpr {[dict exists $receipt id] ? [dict get $receipt id] : {}}");
  }
  async function clickAndObserve(page, pageId, localId) {
    await ok("--page", pageId, "selection", "clear");
    const before = events.length, priorReceipt = await inspectReceiptId();
    await page.locator(`#schematicMount [data-node-id="cell:${localId}"] .node-shape`).first().click();
    const event = await until(() => events.slice(before).find(event => event.pageId === pageId && event.localId === localId), "actual click SSE " + pageId);
    assert.equal(event.documentRevision, 4); assert.equal(event.side, null);
    await until(async () => (await inspectReceiptId()) !== priorReceipt, "Yosys selection receipt");
    assert.equal(await evaluate("dict get [::yosys_ngb::LastSelectionReceipt $::qa_state_file] result design num_cells"), "1");
    return event;
  }
  try {
    const pairUrl = await evaluate("source $::env(NGB_QA_HELPER)\nqa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY)");
    stateFile = await evaluate("set ::qa_state_file");
    const providerUrl = await evaluate("set ::env(NGB_PROVIDER_URL)");
    await evaluate(`proc qa_record_selection {state event} {
      ::yosys_ngb::Forward $state $event
      set ref [dict get $event objectRef]
      if {$ref eq {}} {return}
      set side [dict get $event side]
      set json [format {{"pageId":%s,"documentRevision":%s,"side":%s,"localId":%s,"unitId":%s,"kind":%s}} [::yosys_ngb::JsonString [dict get $event pageId]] [dict get $event documentRevision] [expr {$side eq {} ? {null} : [::yosys_ngb::JsonString $side]}] [::yosys_ngb::JsonString [dict get $ref localId]] [::yosys_ngb::JsonString [dict get $ref unitId]] [::yosys_ngb::JsonString [dict get $ref kind]]]
      binary scan [encoding convertto utf-8 $json] H* encoded
      puts "QA_EVENT $encoded"
      flush stdout
    }
    ::ngb::OnSelection $::qa_state_file [list qa_record_selection $::qa_state_file]`);
    async function rpc(method, params) {
      const response = await fetch(providerUrl + "/rpc", { method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }) });
      const receipt = await response.json(); assert.ok(!receipt.error, JSON.stringify(receipt.error)); return receipt.result;
    }
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME, args: ["--no-sandbox"] });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage(); page.on("pageerror", error => errors.push(error.message));
    await observePage(page, "history");
    await page.goto(pairUrl); await ready(page, 1);
    assert.equal(await page.locator("#remotePageLabel").innerText(), "p1");
    if (captionOnly) {
      await evaluate("qa_stage1_hierarchy\nqa_stage2_proc\nqa_stage3_opt");
    } else {
    await evaluate("qa_stage1_hierarchy"); await refresh(page, 2);
    await evaluate("qa_open_core");
    await ok("--page", "p1", "hierarchy", "enter", "u_alu_hi");
    await page.locator("#moduleBackButton").click();
    await until(async () => (await ok("--page", "p1", "design", "info")).occurrence?.occurrencePath?.join("/") === "u_core", "history returned to core");
    const info = await ok("--page", "p1", "design", "info");
    const scope = revision => ({ designId: "yosys-reference", revision, rootModuleName: "soc_opt_demo", moduleName: info.moduleName, occurrencePath: ["u_core"], includeLeafCells: true });
    const beforeDto = await rpc("design.getModuleGraph", scope(2));
    const target = beforeDto.cells.find(cell => cell.type === "$add" && beforeDto.connections.some(connection =>
      connection.cellId === cell.canonicalId && connection.pinId === "B" && connection.signal?.kind === "constant" && /^0+$/.test(connection.signal.bits)));
    assert.ok(target, "The genuine add-zero operation must be present before opt");
    await ok("--page", "p1", "selection", "set", target.canonicalId);
    const selected = await ok("--page", "p1", "selection", "get"), before = await snapshot(page);
    assert.equal(selected.selection.sourceRevision, 2); assert.equal(selected.selection.name, target.canonicalId);
    assert.ok(!before.backDisabled || !before.forwardDisabled, "A real view history must exist before Refresh");
    for (const [command, revision] of [["qa_stage2_proc", 3], ["qa_stage3_opt", 4]]) {
      await evaluate(command);
      await page.waitForFunction(revision => document.querySelector(".live-provider-status")?.textContent.includes("revision " + revision + " available"), revision);
      assert.equal((await ok("--page", "p1", "selection", "get")).selection.name, target.canonicalId);
      assert.equal((await ok("--page", "p1", "selection", "get")).selection.sourceRevision, 2);
      assert.deepEqual(await snapshot(page), before);
    }
    await page.screenshot({ path: join(output, "old_revision_preserved.png") });
    evidence.checks.oldRevisionPreserved = { displayedRevision: 2, availableRevision: 4, localId: target.canonicalId };
    await refresh(page, 4);
    const afterDto = await rpc("design.getModuleGraph", scope(4));
    assert.ok(!afterDto.cells.some(cell => cell.canonicalId === target.canonicalId));
    const cleared = await ok("--page", "p1", "selection", "get"), after = await snapshot(page);
    assert.equal(cleared.selection, null); assert.deepEqual(after.selected, []);
    assert.ok(after.nodes.length > 0);
    assert.ok(!(await page.locator("#inspectorPanel").innerText()).includes(target.canonicalId));
    assert.equal(after.backDisabled, true); assert.equal(after.forwardDisabled, true);
    for (const key of ["Alt+ArrowLeft", "Alt+ArrowRight", "Alt+ArrowLeft", "Alt+ArrowRight"]) {
      await page.keyboard.press(key); await sleep(100);
      assert.deepEqual(await snapshot(page), after);
      assert.equal((await ok("--page", "p1", "selection", "get")).selection, null);
    }
    await page.screenshot({ path: join(output, "refresh_cleared_history.png") });
    evidence.checks.refreshClearedSelectionAndHistory = { sourceRevision: 4, removedObjectAbsent: true, selection: null, historyBackDisabled: true, historyForwardDisabled: true, altNoOp: true };

    await ok("--page", "p1", "viewport", "pan", "13", "-7");
    const stableP1 = await snapshot(page), stableSelection = await ok("--page", "p1", "selection", "get");
    const reservation = await ok("page", "new", "--name", "qa-secondary");
    const peer = await context.newPage(); peer.on("pageerror", error => errors.push(error.message));
    await observePage(peer, "peer");
    const peerUrl = new URL(reservation.href, pairUrl); peerUrl.searchParams.set("provider", "1");
    await peer.goto(peerUrl.href); await ready(peer, 4);
    assert.equal(await peer.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page), "p2");
    await ok("--page", "p2", "module", "open", "soc_opt_demo");
    await evaluate("qa_d9_push_page2 u_core");
    assert.deepEqual(await snapshot(page), stableP1);
    assert.deepEqual(await ok("--page", "p1", "selection", "get"), stableSelection);
    const p2Event = await clickAndObserve(peer, "p2", "u_core");
    assert.deepEqual(await snapshot(page), stableP1);
    assert.deepEqual(await ok("--page", "p1", "selection", "get"), stableSelection);
    const stableP2 = await snapshot(peer), selectedP2 = await ok("--page", "p2", "selection", "get");
    const p1Event = await clickAndObserve(page, "p1", "u_alu_hi");
    assert.deepEqual(await snapshot(peer), stableP2);
    assert.deepEqual(await ok("--page", "p2", "selection", "get"), selectedP2);
    evidence.checks.pageIsolation = { pages: (await ok("pages")).map(page => page.id), commandTarget: "p2", p1Unchanged: true, p2UnchangedOnP1Click: true, events: [p2Event, p1Event] };
    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(output, "p1_final.png") }); await peer.screenshot({ path: join(output, "p2_final.png") });
    }

    // Keep the real mapped gates and drop only dangling pre-ABC signal aliases.
    await evaluate("qa_stage4_techmap\nqa_stage4_abc_clean"); await refresh(page, 6);
    await ok("--page", "p1", "module", "open", "soc_opt_demo"); await ok("--page", "p1", "hierarchy", "enter", "u_core");
    const mappedInfo = await ok("--page", "p1", "design", "info");
    const mapped = await rpc("design.getModuleGraph", { designId: "yosys-reference", revision: 6, rootModuleName: "soc_opt_demo",
      moduleName: mappedInfo.moduleName, occurrencePath: ["u_core"], includeLeafCells: true });
    const anonymous = mapped.cells.filter(cell => cell.canonicalId.includes("$abc$")).sort((a, b) => b.canonicalId.length - a.canonicalId.length)[0];
    assert.ok(anonymous && anonymous.canonicalId.length > 30, "A real mapped anonymous name is required");
    await ok("--page", "p1", "display", "symbols", "rectangle"); await ok("--page", "p1", "display", "renderer", "svg");
    await ok("--page", "p1", "view", "whole"); await ok("--page", "p1", "selection", "set", anonymous.canonicalId); await ok("--page", "p1", "selection", "zoom");
    const rectangleSelection = await ok("--page", "p1", "selection", "get");
    const nodeId = rectangleSelection.selection.id;
    const geometry = await page.evaluate(async id => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const mount = document.querySelector("#schematicMount"), host = getViewportHost(mount), node = mount.querySelector(`[data-node-id="${CSS.escape(id)}"]`);
      const shape = node.querySelector(".node-shape"), body = shape.getBBox(), css = shape.getBoundingClientRect();
      const point = { x: body.x + body.width / 2, y: body.y + body.height / 2 };
      const mapped = host.sceneToScreen(point.x, point.y);
      const labels = [...node.querySelectorAll(".node-label,.gate-kind")].map(text => {
        const box = text.getBBox(); return { text: text.textContent, x: box.x, width: box.width };
      });
      return { shape: { x: body.x, width: body.width }, labels, point,
        center: { x: css.x + css.width / 2, y: css.y + css.height / 2 }, mappedCenter: { x: mapped.x, y: mapped.y } };
    }, nodeId);
    const inspection = await ok("--page", "p1", "inspect", "show", anonymous.canonicalId);
    const copied = await ok("--page", "p1", "inspect", "copy", anonymous.canonicalId);
    assert.equal(copied, anonymous.canonicalId); assert.equal(inspection.object.name, anonymous.canonicalId);
    assert.ok(geometry.labels.some(label => label.text.includes("$abc$") && label.width > 0),
      "The rectangle must display its anonymous name, not only the gate kind");
    const overflowing = geometry.labels.filter(label => label.x < geometry.shape.x - 1 ||
      label.x + label.width > geometry.shape.x + geometry.shape.width + 1);
    evidence.checks.rectangleAnonymousName = { status: overflowing.length ? "FAIL" : "PASS", sourceName: copied, ...geometry, overflowing };
    await page.screenshot({ path: join(output, "rectangle_anonymous_name.png") });
    await ok("--page", "p1", "display", "renderer", "canvas");
    await page.waitForFunction(() => document.querySelector("#schematicMount")?.__ngbViewportInspect?.()?.backend === "canvas");
    const canvasCenter = await page.evaluate(async point => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js"); return getViewportHost(document.querySelector("#schematicMount")).sceneToScreen(point.x, point.y);
    }, geometry.point);
    assert.deepEqual(await ok("--page", "p1", "selection", "get"), rectangleSelection);
    assert.ok(Math.abs(canvasCenter.x - geometry.center.x) < 1 && Math.abs(canvasCenter.y - geometry.center.y) < 1, JSON.stringify({ canvasCenter, geometry }));
    await ok("--page", "p1", "display", "renderer", "svg");
    assert.deepEqual(await ok("--page", "p1", "selection", "get"), rectangleSelection);
    const restoredCenter = await page.locator(`#schematicMount [data-node-id="${nodeId}"] .node-shape`).first().evaluate(shape => {
      const box = shape.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    assert.ok(Math.abs(restoredCenter.x - geometry.center.x) < 1 && Math.abs(restoredCenter.y - geometry.center.y) < 1);
    evidence.checks.rendererSelectionAndCenter = { selectedName: copied, sourceRevision: 6, svgCenter: geometry.center, canvasCenter, restoredCenter };
    assert.equal(overflowing.length, 0, "The rectangle caption must fit inside the real node body");
    // Let both clients leave before stopping the service they are polling.
    // The large-helper suite separately exercises shutdown with live clients.
    await context.close();
    await evaluate("qa_cleanup");
    assert.deepEqual(await runtimeHashes(), hashes, "The test must run against one frozen runtime");
    assert.deepEqual(errors, [], "Mapped captions and renderer transitions must be free of page errors");
    evidence.runtimeHashes = hashes;
    await writeFile(join(output, "acceptance.json"), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ output, checks: evidence.checks, pageErrors: errors }));
  } catch (error) {
    evidence.failure = { name: error.name, message: error.message, stack: error.stack };
    await writeFile(join(output, "acceptance.json"), JSON.stringify(evidence, null, 2));
    throw error;
  } finally {
    if (shell.exitCode === null && !shell.killed) {
      try { await evaluate("qa_cleanup"); } catch { /* Preserve the original test failure. */ }
      shell.stdin.end(); await Promise.race([closed, sleep(3000)]);
      if (shell.exitCode === null) shell.kill(); await closed;
    }
    await browser?.close();
    await writeFile(join(output, "tcl_stderr.txt"), stderr.replaceAll(secret, "[redacted]"));
    assert.ok(!stderr.includes(secret), "Diagnostics must redact Provider credentials");
  }
});
