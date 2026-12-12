import { observePage, observeBackend } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Agent, get } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(binary, ["-V"]);
test("original Tcl QA helpers advance the real large fixture and reject incomplete Canvas evidence", {
  skip: !available || available.error || available.status !== 0 || !process.env.NGB_PLAYWRIGHT_MODULE ? "Optional Linux Yosys/Tcl/Playwright environment required" : false,
  timeout: 90000
}, async t => {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_qa_helpers_large"); await mkdir(base, { recursive: true });
  const output = await mkdtemp(join(base, "run-")), secret = randomBytes(32).toString("hex");
  const shell = spawn(process.env.NGB_TCLSH || "tclsh", [], { cwd: root, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NGB_PROVIDER_TOKEN: secret, NGB_QA_YOSYS: binary, NGB_QA_BINARY: join(root, "ngb"),
      NGB_QA_HELPER: join(root, "examples/yosys_adapter/qa_scenario/run_qa_commands.tcl"),
      NGB_QA_RTL: join(root, "examples/yosys_adapter/qa_scenario/soc_opt_demo_large.v"),
      NGB_LOG_DIR: join(output, "logs"), TMPDIR: "/tmp", SSH_CONNECTION: "qa-helper-test" } });
  observeBackend(shell, "large");
  const closed = new Promise(resolve => shell.once("close", resolve));
  let stderr = ""; shell.stderr.on("data", bytes => stderr = (stderr + bytes).slice(-20000));
  t.signal.addEventListener("abort", () => { shell.kill(); browser?.close().catch(() => {}); }, { once: true });
  const lines = createInterface({ input: shell.stdout })[Symbol.asyncIterator]();
  async function evaluate(script) {
    const hex = Buffer.from(script).toString("hex");
    shell.stdin.write(`set script [encoding convertfrom utf-8 [binary format H* ${hex}]]\n` +
      'set status [catch $script value options]; if {$status && [dict exists $options -ngbdetails]} {append value "\\n" [dict get $options -ngbdetails]}; binary scan [encoding convertto utf-8 $value] H* encoded; puts "QA_REPLY $status $encoded"; flush stdout\n');
    for (let line = await lines.next(); !line.done; line = await lines.next()) {
      const match = /^QA_REPLY (\d+) (.*)$/.exec(line.value);
      if (!match) continue;
      const value = Buffer.from(match[2], "hex").toString();
      assert.equal(match[1], "0", value); return value;
    }
    throw new Error("QA Tcl exited before receipt");
  }
  let browser;
  try {
    const url = await evaluate("source $::env(NGB_QA_HELPER)\nqa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY) $::env(NGB_QA_RTL)");
    // Finish the owner writes before the browser opens its live subscription.
    // Intermediate revisions would otherwise race the next pass with a read.
    const revisions = [];
    for (const command of ["qa_stage1_hierarchy", "qa_stage2_proc", "qa_stage3_opt", "qa_stage4_techmap", "qa_stage4_abc_clean"]) {
      revisions.push(Number(await evaluate(`dict get [${command}] result sourceRevision`)));
    }
    assert.deepEqual(revisions, [2, 3, 4, 5, 6]);
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    await observePage(page, "large");
    const pageErrors = []; page.on("pageerror", error => pageErrors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => {
      const bar = document.querySelector(".live-provider-status");
      return bar?.getAttribute("aria-busy") === "false" && bar.textContent.includes("displayed rev 6");
    });
    assert.match(await evaluate("dict get [qa_open_core] moduleName"), /core_pipe_large/);
    const rawCells = Number(await evaluate("set stats [qa_large_preflight]; dict get $stats cellCount"));
    assert.ok(rawCells > 2000);
    assert.equal(await evaluate("dict get $stats uiVerified"), "0");
    assert.equal(await evaluate("catch {qa_large_preflight 2000} message options\ndict get $options -errorcode"), "NGB QA_GRAPH_TOO_SMALL");
    await evaluate("::ngb::Cmd $::qa_state_file view whole");
    await page.waitForFunction(() => {
      const state = document.querySelector("#schematicMount")?.__ngbViewportInspect?.();
      return state?.backend === "canvas" && !state.painting && state.visibleNodeCount > 2000;
    });
    const wholeNodes = await page.evaluate(() => document.querySelector("#schematicMount").__ngbViewportInspect().visibleNodeCount);
    assert.ok(Number.isSafeInteger(wholeNodes) && wholeNodes > 2000);
    const uiVerified = await evaluate(`dict get [qa_large_preflight ${wholeNodes}] uiVerified`) === "1";
    assert.ok(uiVerified);
    const processIds = (await evaluate("pid $::qa_provider_chan")).split(/\s+/).map(Number);
    const stateFile = await evaluate("set ::qa_state_file");
    const ngbPid = JSON.parse(await readFile(stateFile, "utf8")).pid;
    const yosysPids = (await readFile(`/proc/${processIds[0]}/task/${processIds[0]}/children`, "utf8")).trim().split(/\s+/).filter(Boolean).map(Number);
    // Keep the live page's SSE and workbench polls open during shutdown.
    // Provider config needs the page credential and always sends Connection:
    // close. Hold an actual keepalive socket on the static server as well.
    assert.ok(await page.evaluate(async () => {
      const reply = await fetch("/api/provider/config", {
        headers: { authorization: "Bearer " + sessionStorage.getItem("ngb.remote.token") }, keepalive: true
      });
      return reply.ok && (await reply.json()).enabled;
    }));
    const idle = new Agent({ keepAlive: true });
    t.after(() => idle.destroy());
    const socket = await new Promise((resolve, reject) => {
      get(new URL("/", url), { agent: idle, method: "HEAD" }, response => {
        const client = response.socket;
        response.on("end", () => resolve(client)); response.resume();
      }).on("error", reject);
    });
    assert.ok(!socket.destroyed);
    const evidence = { revisions, rawCells, wholeNodes, uiVerified, lowWholeCountRejected: true,
      fixture: "soc_opt_demo_large.v", entrypoint: "source run_qa_commands.tcl", pageErrors };
    assert.deepEqual(pageErrors, []);
    const cleanupStarted = Date.now();
    await evaluate("qa_cleanup");
    evidence.cleanupMs = Date.now() - cleanupStarted;
    assert.ok(evidence.cleanupMs < 3000, JSON.stringify(evidence));
    assert.ok(socket.destroyed, "Shutdown must close the keepalive socket");
    assert.match(await page.locator("#remotePageLabel").textContent(), /disconnected/);
    assert.equal(await evaluate(`file exists {${stateFile}}`), "0");
    assert.equal(await evaluate("llength $::qa_provider_chan"), "0");
    evidence.ownedProcessPids = [...processIds, ngbPid, ...yosysPids];
    for (const pid of evidence.ownedProcessPids) {
      await assert.rejects(readFile(`/proc/${pid}/stat`), { code: "ENOENT" }, "Cleanup must reap its owned process");
    }
    assert.ok(!stderr.includes('"event":"provider.request_failed"'), "Normal shutdown must not report a provider outage");
    await writeFile(join(output, "acceptance.json"), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ output, ...evidence }));
  } finally {
    await writeFile(join(output, "tcl_stderr.txt"), stderr.replaceAll(secret, "[redacted]"));
    if (shell.exitCode === null && !shell.killed) {
      try { await evaluate("qa_cleanup"); } catch { /* Preserve the original test failure. */ }
      shell.stdin.end(); await Promise.race([closed, sleep(3000)]);
      if (shell.exitCode === null) shell.kill(); await closed;
    }
    await browser?.close();
    assert.ok(!stderr.includes(secret), "QA diagnostics must redact provider credentials");
  }
});
