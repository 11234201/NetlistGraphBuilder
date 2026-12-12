import { observePage, observeBackend } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(binary, ["-V"]);
async function until(read, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
function observe(child) {
  const records = []; let buffer = "", errors = "";
  child.stdout.on("data", bytes => {
    buffer += bytes; let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { records.push(JSON.parse(line)); } catch { records.push({ line }); }
      if (records.length > 128) records.shift();
    }
  });
  child.stderr.on("data", bytes => errors = (errors + bytes).slice(-20000));
  return { records, errors:() => errors, wait:predicate => until(() => records.find(predicate), "process record") };
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once("close", resolve)); child.kill();
  await Promise.race([closed, sleep(5000).then(() => { if (child.exitCode === null) child.kill("SIGKILL"); })]);
  await closed;
}
function subscribe(url, token) {
  const events = []; let stream, buffer = "";
  const req = request(url, { headers:{ authorization:"Bearer " + token } });
  const opened = new Promise((resolve, reject) => {
    req.once("error", reject); req.once("response", response => {
      stream = response;
      if (response.statusCode !== 200) { response.resume(); reject(new Error("SSE status " + response.statusCode)); return; }
      response.setEncoding("utf8"); response.on("error", () => {});
      response.on("data", bytes => {
        buffer += bytes; let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = /^data: (.*)$/m.exec(frame); if (data) events.push(JSON.parse(data[1]));
          if (events.length > 128) events.shift();
        }
      }); resolve();
    }); req.end();
  });
  return { events, opened, close() { stream?.destroy(); req.destroy(); } };
}

test("read revision GUI-derived cell rejects in the live owner and preserves its selection", {
  skip:!available || available.error || available.status !== 0 || !process.env.NGB_PLAYWRIGHT_MODULE ? "Optional Linux Yosys/Tcl/Playwright environment required" : false,
  timeout:90000
}, async t => {
  const base = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/yosys_qa_read_selection"); await mkdir(base, { recursive:true });
  const out = await mkdtemp(join(base, "run-")), stateDir = await mkdtemp(join(tmpdir(), "ngb-read-"));
  const token = randomBytes(32).toString("hex"), auditFile = join(out, "live_selection_audit.jsonl"), stateFile = join(stateDir, "workbench.state");
  const env = { ...process.env, NGB_PROVIDER_TOKEN:token, TMPDIR:stateDir, NGB_LOG_DIR:join(out, "logs"),
    NGB_TEST_ADAPTER_DIR:join(root, "examples/yosys_adapter"), NGB_TEST_AUDIT:auditFile };
  const evidence = { sourcePass:"read_verilog", sourceRevision:1, pageErrors:[] };
  let provider, shell, browser, stream;
  t.after(async () => {
    stream?.close(); await browser?.close();
    if (shell?.exitCode === null) {
      const closed = new Promise(resolve => shell.once("close", resolve)); shell.stdin.end("stop\n");
      await Promise.race([closed, sleep(5000)]);
    }
    await stop(shell); await stop(provider);
    const stateRemains = await readFile(stateFile).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
    evidence.cleanup = { stateRemains }; assert.equal(stateRemains, false);
    assert.equal(dirname(resolve(stateDir)), resolve(tmpdir())); assert.ok(stateDir.startsWith(join(tmpdir(), "ngb-read-")));
    await rm(stateDir, { recursive:true, force:true });
    await writeFile(join(out, "acceptance.json"), JSON.stringify(evidence, null, 2));
  });
  // The actual owner main/HTTP/selection code is unchanged. This test observer
  // only reads select -list before/after each real selection to audit rollback.
  const harness = join(out, "audited_owner.py");
  await writeFile(harness, `import json,os,sys\nfrom pathlib import Path\nsys.path.insert(0,os.environ["NGB_TEST_ADAPTER_DIR"])\nimport yosys_provider as adapter\noriginal=adapter.Provider.select\ndef selection(self):\n text=self.session.run("tee -q -o /dev/stdout select -list")\n return sorted(line.strip() for line in text.splitlines() if line.strip() and not line.startswith("yosys") and "NGB_DONE_" not in line)\ndef audited(self,module,key,provenance=None,gui=False):\n row=dict(moduleName=module,canonicalId=key,provenance=provenance,before=selection(self))\n try:\n  result=original(self,module,key,provenance,gui)\n  row["outcome"]="completed"\n  return result\n except Exception as error:\n  row["outcome"]="failed"\n  row["code"]=getattr(error,"code",type(error).__name__)\n  raise\n finally:\n  row["after"]=selection(self)\n  with open(os.environ["NGB_TEST_AUDIT"],"a",encoding="utf8") as output: output.write(json.dumps(row)+"\\n")\nadapter.Provider.select=audited\nadapter.main()\n`);
  provider = spawn(process.env.NGB_PYTHON || "python3", ["-B", harness, "--yosys", binary], { cwd:root, env, stdio:["pipe", "pipe", "pipe"] });
  observeBackend(provider, "owner");
  const owner = observe(provider), ready = await owner.wait(row => row.event === "ready");
  assert.equal(ready.sourceRevision, 1);
  const wrapper = join(out, "start_provider_gui.sh"), script = join(out, "selection_shell.tcl");
  await writeFile(wrapper, await readFile(join(root, "examples/yosys_adapter/start_provider_gui.sh"), "utf8"), { mode:0o700 });
  await writeFile(script, `source $::env(NGB_TEST_HELPER)\nsource $::env(NGB_TEST_BRIDGE)\nset url [::ngb::StartGui -binary $::env(NGB_TEST_WRAPPER) -state $::env(NGB_TEST_STATE) -headless 1]\n::yosys_ngb::Attach $::env(NGB_TEST_STATE) stdout\nputs "SHELL_READY $url"\nflush stdout\nproc finish {} {set ::done 1}\nfileevent stdin readable {if {[gets stdin line] < 0 || $line eq "stop"} {finish}}\nvwait ::done\n::yosys_ngb::Detach $::env(NGB_TEST_STATE)\n::ngb::gui_stop\n`);
  shell = spawn(process.env.NGB_TCLSH || "tclsh", [script], { cwd:root, env:{ ...env,
    NGB_PROVIDER_URL:`http://127.0.0.1:${ready.port}`, NGB_NODE_BINARY:process.execPath, NGB_SERVE_SCRIPT:join(root, "tools/serve.mjs"),
    NGB_TEST_HELPER:join(root, "tools/eda/ngb.tcl"), NGB_TEST_BRIDGE:join(root, "examples/yosys_adapter/selection_bridge.tcl"),
    NGB_TEST_WRAPPER:wrapper, NGB_TEST_STATE:stateFile }, stdio:["pipe", "pipe", "pipe"] });
  observeBackend(shell, "shell");
  const messages = observe(shell), forwarded = [];
  // This is the ordinary Tcl stdout owner relay, not a synthetic selection.
  shell.stdout.on("data", () => {
    for (const row of messages.records) if (row.op === "select" && !forwarded.includes(row)) {
      forwarded.push(row); provider.stdin.write(JSON.stringify(row) + "\n");
    }
  });
  const pairUrl = (await messages.wait(row => row.line?.startsWith("SHELL_READY "))).line.slice(12).trim();
  const managedUrl = new URL(pairUrl), pairToken = new URLSearchParams(managedUrl.hash.slice(1)).get("ngb");
  stream = subscribe(managedUrl.origin + "/api/workbench/events?topics=selection", pairToken); await stream.opened;
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE);
  browser = await chromium.launch({ executablePath:process.env.NGB_CHROME, headless:true, args:["--no-sandbox"] });
  const page = await browser.newPage({ viewport:{ width:1440, height:980 } });
  await observePage(page, "read");
  page.on("pageerror", error => evidence.pageErrors.push(error.message)); await page.goto(pairUrl);
  const initial = page.locator('#schematicMount [data-node-id="cell:u_left"] .node-shape').first();
  await initial.waitFor({ state:"visible" }); await initial.click();
  const selected = await owner.wait(row => row.event === "control.completed" && String(row.id).startsWith("shell-selection-"));
  assert.equal(selected.result.design.num_cells, 1);
  async function ok(...argv) {
    const child = spawn(process.execPath, [join(root, "tools/serve.mjs"), "cmd", "--state-file", stateFile, "--timeout", "15000", ...argv],
      { cwd:root, env, stdio:["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", bytes => stdout += bytes); child.stderr.on("data", bytes => stderr += bytes);
    await new Promise(resolve => child.once("close", resolve));
    const reply = JSON.parse(stdout || stderr); assert.equal(reply.status, "committed", JSON.stringify(reply)); return reply.result;
  }
  await ok("design", "info"); await ok("hierarchy", "enter", "u_left");
  const info = await ok("design", "info"); assert.equal(info.sourceRevision, 1); assert.deepEqual(info.occurrence.occurrencePath, ["u_left"]);
  const derived = page.locator('#schematicMount [data-node-id^="cell:"] .node-shape').first();
  await derived.waitFor({ state:"visible" });
  const node = await derived.evaluate(element => ({ nodeId:element.closest("[data-node-id]").dataset.nodeId,
    label:element.closest("[data-node-id]").dataset.label }));
  const ownerBefore = owner.records.length, forwardedBefore = forwarded.length;
  await derived.click();
  const failed = await owner.wait(row => owner.records.indexOf(row) >= ownerBefore && row.event === "control.failed");
  assert.equal(failed.code, "OBJECT_NOT_FOUND"); assert.match(failed.error.stack, /select/);
  const ticket = await until(() => forwarded.slice(forwardedBefore)[0], "actual derived-cell owner forwarding");
  const selectedEvent = await until(() => stream.events.find(row => row.objectRef?.localId === ticket.provenance.uiLocalId &&
    row.sourceScope?.moduleName === info.moduleName), "derived-cell actual SSE");
  assert.equal(selectedEvent.documentRevision, 1); assert.equal(selectedEvent.sourceScope.sourceRevision, 1);
  assert.equal(selectedEvent.side, null); assert.equal(ticket.provenance.documentRevision, 1);
  const audits = (await readFile(auditFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const audit = audits.find(row => row.canonicalId === Buffer.from(ticket.objectHex, "hex").toString() && row.outcome === "failed");
  assert.ok(audit); assert.deepEqual(audit.before, ["adapter_top/u_left"]); assert.deepEqual(audit.after, audit.before);
  assert.equal(audit.code, "OBJECT_NOT_FOUND");
  assert.equal((await ok("design", "info")).moduleName, info.moduleName);
  assert.ok(await page.locator('#schematicMount [data-node-id^="cell:"]').count());
  await page.screenshot({ path:join(out, "read_derived_selection_retained.png") });
  const diagnostics = owner.errors().split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const warnings = diagnostics.filter(row => row.details?.code === "OBJECT_NOT_FOUND");
  assert.equal(warnings.length, 1); assert.equal(warnings[0].level, "warning"); assert.equal(warnings[0].details.operation, "adapter.control");
  assert.equal(warnings[0].details.documentRevision, 1); assert.ok(warnings[0].details.error.stack);
  await ok("module", "open", "adapter_top");
  await page.locator('#schematicMount [data-node-id="cell:u_small"] .node-shape').first().click();
  const recovered = await owner.wait(row => row.event === "control.completed" && row.id !== selected.id && String(row.id).startsWith("shell-selection-"));
  assert.equal(recovered.result.design.num_cells, 1);
  assert.deepEqual(evidence.pageErrors, []); assert.ok(!owner.errors().includes(token)); assert.ok(!messages.errors().includes(token));
  Object.assign(evidence, { status:"PASS", node, moduleName:info.moduleName, occurrencePath:["u_left"],
    uiObjectRef:selectedEvent.objectRef, sourceScope:selectedEvent.sourceScope, ownerFailure:failed,
    selectionBefore:audit.before, selectionAfter:audit.after, warning:warnings[0], recoveredSelectedCells:recovered.result.design.num_cells,
    observer:"Read-only select -list snapshots around the unchanged Provider.select; real main/owner/Tcl/GUI paths", artifactDirectory:out });
  console.log(JSON.stringify(evidence));
});
