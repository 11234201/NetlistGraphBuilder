import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { observeBackend, observePage } from "./acceptance_diagnostics.mjs";
import { drive } from "./yosys_online_driver.mjs";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createMeasurements, interact, ready } from "./yosys_online_measure.mjs";
import { verifyShellPath } from "./yosys_online_path.mjs";
import { finishScenario } from "./yosys_online_switch.mjs";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const yosys = process.env.NGB_YOSYS_BINARY || "yosys";
const version = spawnSync(yosys, ["-V"], { encoding: "utf8" });
const now = () => performance.now();
async function until(read, description) {
  const end = now() + 10000;
  while (now() < end) { const result = read(); if (result) return result; await sleep(5); }
  throw new Error("Missing " + description);
}

async function clickGates({ page, evaluate, events, owners, secret, moduleName }) {
  // A broad $abc search may return only nets. Resolve exact gate names from
  // this occurrence and then search for each through the workbench.
  const designId = await evaluate("checkCore 6");
  const response = await fetch(await evaluate("set ::env(NGB_PROVIDER_URL)") + "/rpc", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "gates", method: "design.getModuleGraph", params: {
      designId, revision: 6, moduleName, rootModuleName: "soc_opt_demo", occurrencePath: ["u_core"], includeLeafCells: true } })
  });
  assert.equal(response.status, 200);
  const gates = (await response.json()).result.cells.map(cell => cell.canonicalId).filter(id => id.startsWith("$abc")).slice(0, 3);
  assert.equal(new Set(gates).size, 3);
  const clicks = [];
  for (const gate of gates) {
    await evaluate("set gate [encoding convertfrom utf-8 [binary format H* " + Buffer.from(gate).toString("hex") + "]]");
    assert.equal(await evaluate("set found 0; foreach hit [result search find $gate] {" +
      "if {[dict get $hit moduleName] eq $core && [dict get $hit sourceRevision] eq 6 && [dict get $hit target name] eq $gate} {set found 1}}; set found", "search"), "1");
    const nodeId = await evaluate("result selection set $gate; dict get [result selection zoom] selection id", "locate");
    const point = await page.evaluate(async () => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const host = getViewportHost(document.querySelector("#schematicMount"));
      const r = host.getViewportRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { x, y, id: host.hitTest(x, y)?.nodeId };
    });
    assert.equal(point.id, nodeId);
    const previous = events.length;
    await evaluate("result selection clear", "clear");
    await until(() => events.length > previous && events.at(-1).cleared, "clear SSE");
    const index = events.length;
    await page.mouse.move(point.x, point.y);
    await sleep(250);
    assert.equal(events.length, index, "Hover sent a selection");
    const start = now();
    await page.mouse.click(point.x, point.y);
    const event = await until(() => events[index], "click SSE");
    const { requestId, pageId, revision, side } = event;
    assert.deepEqual([pageId, revision, side, event.root, event.path, event.moduleName, event.kind, event.gate, event.localId],
      ["p1", 6, "single", "soc_opt_demo", "u_core", moduleName, "cell", gate, gate]);
    const receipt = await until(() => owners.get(requestId), "correlated Yosys stat");
    assert.equal(receipt.cells, 1);
    assert.equal(receipt.selected, moduleName + "/" + gate, "Wrong cell in live Yosys select -list");
    const selected = await evaluate("dict get [result selection get] selection name");
    assert.equal(selected, gate);
    assert.ok(await page.locator("#schematicMount").evaluate((m, id) => m.__ngbViewportInspect().selection.nodeIds.includes(id), point.id));
    assert.equal(events.length, index + 1);
    clicks.push({ gate, selected, ownerSelected: receipt.selected, requestId, receiptId: receipt.receiptId, pageId, revision, side, cells: receipt.cells,
      tclMs: event.at - start, ownerMs: receipt.at - start, hoverQuiet: true });
  }
  return clicks;
}

test("online Yosys large Canvas remains interactive across Shell, views and snapshots", {
  skip: process.platform !== "linux" || version.status !== 0 || !process.env.NGB_PLAYWRIGHT_MODULE ? "Linux Yosys and Playwright required" : false,
  timeout: 720000
}, async t => {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_qa_online_large");
  await mkdir(base, { recursive: true });
  const output = await mkdtemp(join(base, "run-")), secret = randomBytes(32).toString("hex");
  const qa = join(root, "examples/yosys_adapter/qa_scenario");
  const adapter = join(root, "examples/yosys_adapter"), audited = join(output, "examples/yosys_adapter");
  await mkdir(audited, { recursive: true });
  await symlink(join(root, "tests/e2e/yosys_online_owner.py"), join(audited, "yosys_provider.py"));
  await symlink(join(adapter, "start_provider_gui.sh"), join(audited, "start_provider_gui.sh"));
  const shell = spawn(process.env.NGB_TCLSH || "tclsh", ["tests/e2e/yosys_online_shell.tcl"], { cwd: root,
    env: { ...process.env, NGB_PROVIDER_TOKEN: secret, NGB_QA_HELPER: join(qa, "run_qa_commands.tcl"),
      NGB_TEST_ROOT: output, NGB_TEST_ADAPTER_DIR: adapter,
      NGB_QA_YOSYS: yosys.includes("/") ? yosys : spawnSync("which", [yosys], { encoding: "utf8" }).stdout.trim(),
      NGB_QA_BINARY: join(root, "ngb"), NGB_QA_RTL: join(qa, "soc_opt_demo_large.v"), TMPDIR: "/tmp",
      NGB_LOG_DIR: join(output, "logs"), SSH_CONNECTION: "online-qa" } });
  observeBackend(shell, "online");
  let stderr = "", browser, page;
  shell.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-20000); });
  const closed = new Promise(resolve => shell.once("close", resolve));
  async function stopShell() {
    if (!shell.stdin.writableEnded) shell.stdin.end();
    if (await Promise.race([closed, sleep(5000, undefined, { ref: false })]) === undefined) shell.kill("SIGKILL");
    await closed;
  }
  const abort = () => { void stopShell(); browser?.close().catch(() => {}); };
  t.signal.addEventListener("abort", abort, { once: true });
  const evidence = { pageErrors: [] }, samples = { shell: [], views: [], load: loadavg(), yosys: version.stdout.trim(),
    node: process.version, commit: spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim() };
  const driver = drive(shell, samples.shell, t.signal), { evaluate } = driver;
  try {
    const url = await evaluate("qa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY) $::env(NGB_QA_RTL)", "init");
    await evaluate("::ngb::OnSelection $::qa_state_file [list RecordEvent $::qa_state_file]\n" +
      "trace add variable ::yosys_ngb::receipts write RecordReceipt");
    const stateFile = await evaluate("set ::qa_state_file");
    const provider = Number(await evaluate("pid $::qa_provider_chan"));
    const children = async () => (await readFile("/proc/" + provider + "/task/" + provider + "/children", "utf8")).trim();
    const child = await children();
    assert.match(child, /^\d+$/);
    const pids = [provider, Number(child), JSON.parse(await readFile(stateFile, "utf8")).pid];
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME, args: ["--no-sandbox"] });
    samples.chrome = browser.version();
    page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    page.setDefaultTimeout(90000);
    await observePage(page, "online");
    page.on("pageerror", error => evidence.pageErrors.push(error.message));
    const measure = await createMeasurements(page, samples);
    const displayed = rev => page.waitForFunction(rev => {
      const bar = document.querySelector(".live-provider-status");
      return bar?.getAttribute("aria-busy") === "false" &&
        bar.querySelector(".live-provider-revision")?.textContent.match(/displayed rev (\d+)\b/)?.[1] === String(rev);
    }, rev);
    const available = rev => page.waitForFunction(rev => document.querySelector(".live-provider-status")?.textContent.includes("revision " + rev + " available"), rev);
    const refresh = async () => {
      await page.locator(".live-provider-status").getByRole("button", { name: "Refresh design", exact: true }).click();
      await page.locator('.live-provider-status[aria-busy="true"]').waitFor({ state: "attached", timeout: 5000 });
    };
    await page.goto(url);
    await page.locator("#remotePageLabel").filter({ hasText: /^p1$/ }).waitFor({ state: "attached" });
    await displayed(1);
    assert.equal(await evaluate("dict get [result design info] sourceRevision"), "1");
    samples.layout = await page.locator("#layoutProviderSelect").inputValue();
    assert.equal(samples.layout, DEFAULT_LAYOUT_PROVIDER_ID);
    evidence.start = { connected: true, displayed: 1 };

    const revisions = [], passes = [];
    for (const command of ["qa_stage1_hierarchy", "qa_stage2_proc", "qa_stage3_opt", "qa_stage4_techmap", "qa_stage4_abc_clean"]) {
      const [design, revision, pass] = (await evaluate("set summary [dict get [" + command + "] result]; " +
        "list [dict get $summary designId] [dict get $summary sourceRevision] [dict get $summary sourcePass]", command)).split(" ");
      assert.equal(design, "yosys-reference");
      assert.equal(pass, command.replace(/^qa_stage\d_/, ""));
      passes.push(pass);
      const rev = Number(revision);
      assert.equal(rev, revisions.length + 2);
      await available(rev);
      revisions.push(rev);
    }
    await measure("refresh-6", async () => { await refresh(); await displayed(6); });
    const moduleName = await evaluate("set core [dict get [qa_open_core] moduleName]", "open-core");
    assert.match(moduleName, /core_pipe_large/);
    await page.locator("#schematicMount .search-first-empty").waitFor();
    const wholeNodes = await measure("whole-0", async () => {
      await evaluate("result view whole", "whole");
      return ready(page, true);
    });
    const rawCells = Number(await evaluate("dict get [qa_large_preflight " + wholeNodes + "] cellCount"));
    assert.ok(rawCells > 2000 && wholeNodes > 2000);
    evidence.synthesis = { revisions, passes, moduleName, available: 6, displayed: 6, rawCells, wholeNodes, searchFirst: true, backend: "canvas" };
    const gestures = await measure("canvas", () => interact(page, () => sleep(1500)));
    assert.ok(gestures.panMs && gestures.zoomMs, "The initial Whole must support pan and zoom");
    evidence.clicks = await clickGates({ ...driver, page, secret, moduleName });
    console.log("click to owner (ms)", evidence.clicks.map(c => Math.round(c.ownerMs)));
    const gate = evidence.clicks[0].gate;
    evidence.path = await verifyShellPath({ page, evaluate, measure, gate });
    await finishScenario({ page, evaluate, measure, gate, evidence, refresh, displayed, available, shell,
      events: driver.events, owners: driver.owners, until, stderr: () => stderr });
    assert.equal(await children(), child);
    await page.close();
    await evaluate("trace remove variable ::yosys_ngb::receipts write RecordReceipt");
    await evaluate("qa_cleanup", "cleanup");
    shell.stdin.end();
    assert.equal(await Promise.race([closed, sleep(5000, undefined, { ref: false })]), 0, "Tcl did not exit cleanly");
    driver.assertHealthy();
    await assert.rejects(readFile(stateFile), { code: "ENOENT" });
    for (const pid of pids) await assert.rejects(readFile("/proc/" + pid + "/stat"), { code: "ENOENT" });
    evidence.refresh.cleaned = true;
    assert.deepEqual(evidence.pageErrors, []);
    const shellMax = label => Math.max(...samples.shell.filter(s => label ? s.label === label : s.label !== "wait").map(s => s.ms));
    const transitions = samples.views.filter(v => !["canvas", "path-find", "opt-7"].includes(v.label));
    evidence.metrics = { shellMs: shellMax(), wholeTicketMs: shellMax("whole-ticket"), passTicketMs: shellMax("pass-ticket"),
      localClockMs: shellMax("local-clock"), selectionMs: Math.max(...evidence.clicks.map(c => c.ownerMs)),
      viewMs: Math.max(...transitions.map(v => v.ms)),
      frameGapMs: Math.max(...samples.views.map(v => v.frameGapMs)) };
    await writeFile(join(output, "acceptance.json"), JSON.stringify(evidence, null, 2));
    console.log({ output, metrics: evidence.metrics });
  } catch (error) {
    samples.failure = sanitizeLogDetails({ operation: error.operation || "yosys.online", code: error.code || "qa.online-failed", error });
    console.log("Failed", output, await page?.locator(".live-provider-status").textContent({timeout: 1000}).catch(() => ""));
    throw error;
  } finally {
    t.signal.removeEventListener("abort", abort);
    const cleanup = await Promise.allSettled([stopShell(), browser?.close()]);
    const failed = cleanup.find(result => result.status === "rejected");
    if (failed) samples.cleanup = sanitizeLogDetails({ operation: "yosys.online.cleanup", code: "qa.cleanup-failed", error: failed.reason });
    try {
      await writeFile(join(output, "samples.json"), JSON.stringify(samples, null, 2).replaceAll(secret, "[redacted]"));
      await writeFile(join(output, "tcl_stderr.txt"), stderr.replaceAll(secret, "[redacted]"));
      assert.ok(!stderr.includes(secret), "Shell credential leak");
    } catch (error) {
      if (!samples.failure && !failed) throw error;
    }
    if (!samples.failure && failed) throw failed.reason;
  }
});
