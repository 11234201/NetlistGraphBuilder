import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolve(process.argv[2] || join(root, "build/native/ngb"));
const runs = join(root, "dc_runs", "phase1_shell_and_pin_jump");
await mkdir(runs, { recursive: true });
const dir = await mkdtemp(join(runs, "shell-browser-"));
const netlist = join(dir, "design with spaces.v");
const timing = join(dir, "timing with spaces.rpt");
const criticalPaths = join(dir, "critical paths.json");
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const fixture = String.raw`module top(input a, b, output z, other_y);
  BUF \u_sub#0  (.A(a), .Z(z));
  BUF other_branch (.A(b), .Z(other_y));
endmodule
module other(input b, output c);
  BUF peer_gate(.A(b), .Z(c));
endmodule`;
await writeFile(netlist, fixture);
await writeFile(timing, "@module top\npoint at rt slack\na 2 1 -1\n");
await writeFile(criticalPaths, JSON.stringify({
  module: "top",
  paths: [
    { id: "original", label: "Original STA path", starts: ["top/a"], through: ["top/u_sub#0/Z"], ends: ["top/z"] },
    { id: "alternate", label: "Alternate STA root", rootModuleName: "other",
      starts: ["other/b"], through: ["other/peer_gate/Z"], ends: ["other/c"] }
  ]
}));
const tcl = spawn(process.env.NGB_TCLSH || "tclsh", [], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env, NGB_SHELL_WAIT: "1", NGB_LOG_DIR: join(dir, "logs"), NGB_TEST_BINARY: binary,
    NGB_TEST_HELPER: join(root, "tools/eda/ngb.tcl"), NGB_TEST_NETLIST: netlist,
    NGB_TEST_TIMING: timing, NGB_TEST_STA: criticalPaths, SSH_CONNECTION: "paired client", TMPDIR: dir
  }
});
const exited = once(tcl, "exit");
let errors = "";
tcl.stderr.on("data", chunk => { errors = (errors + chunk.toString()).slice(-4000); });
const output = createInterface({ input: tcl.stdout })[Symbol.asyncIterator]();
async function evaluate(script) {
  const command = Buffer.from(script).toString("hex");
  tcl.stdin.write(
    'set script [encoding convertfrom utf-8 [binary format H* ' + command + ']]\n' +
    'set status [catch $script value]; binary scan [encoding convertto utf-8 $value] H* encoded; ' +
    'puts "NGB_TEST $status $encoded"; flush stdout\n'
  );
  return withBrowserTestTimeout(async () => {
    for (let item = await output.next(); !item.done; item = await output.next()) {
      const match = /^NGB_TEST (\d) (.*)$/.exec(item.value);
      if (!match) continue;
      const value = Buffer.from(match[2], "hex").toString();
      assert.equal(match[1], "0", value);
      return value;
    }
    throw new Error("Tcl interpreter exited: " + errors);
  }, 45000, "Tcl browser command");
}

let browser;
try {
  const url = await evaluate(`source $::env(NGB_TEST_HELPER)
::ngb::ExportShellCommands
gui_start -binary $::env(NGB_TEST_BINARY) -netlist $::env(NGB_TEST_NETLIST) -module top`);
  browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME || process.env.NGB_CHROME_BINARY });
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(20000);
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(url);
  await page.locator("#remotePageLabel").waitFor();
  await evaluate("gui_open_module other");
  await page.locator('#schematicMount [data-node-id="input:b"]').waitFor();
  await evaluate("gui_open_module top");

  const cellShape = page.locator('#schematicMount [data-node-id="cell:u_sub_0"] .node-shape').first();
  await cellShape.click();
  assert.equal(await evaluate("lindex [gui_get_selection -type instance] 0"), "u_sub#0");
  assert.equal(await evaluate("dict get [gui_get_selection -raw] result selection id"), "cell:u_sub_0");
  assert.equal(await evaluate("gui_get_selection -type port"), "");
  const portShape = page.locator('#schematicMount [data-node-id="input:a"] .node-shape').first();
  await portShape.click();
  assert.equal(await evaluate("lindex [gui_get_selection -type port] 0"), "a");
  await evaluate("::ngb::Cmd $::ngb::defaultState selection set net:a");
  assert.equal(await evaluate("lindex [gui_get_selection -type net] 0"), "a");
  await evaluate("::ngb::Cmd $::ngb::defaultState selection clear");
  assert.equal(await evaluate("gui_get_selection"), "");

  assert.equal(await evaluate("dict get [gui_focus {u_sub#0} -fanin 1 -fanout 2] result fanout"), "2");
  assert.equal(await evaluate("dict get [::ngb::Cmd $::ngb::defaultState focus list] result active"), "cell:u_sub_0");
  await evaluate("gui_open_module top");
  assert.equal(await evaluate("dict get [gui_load_timing $::env(NGB_TEST_TIMING)] status"), "committed");
  assert.equal(await evaluate("dict get [gui_show_path -from {input:a} -to {output:z}] status"), "committed");
  const draft = await evaluate("dict get [::ngb::Cmd $::ngb::defaultState path draft] result");
  await page.evaluate(() => { window.shellOriginalSvg = document.querySelector("#schematicMount svg"); });
  assert.equal(await evaluate(`catch {gui_show_path -from {input:a} -to {missing-port}} msg opts
dict get $opts -errorcode`), "NGB ENDPOINT_NOT_FOUND");
  assert.equal(await evaluate("dict get [::ngb::Cmd $::ngb::defaultState path draft] result"), draft);
  assert.ok(await page.evaluate(() => window.shellOriginalSvg === document.querySelector("#schematicMount svg")));
  assert.equal(await evaluate("dict get [gui_show_path -from {top/a} -to {top/z} -cross_hier] result status"), "complete");
  const crossDraft = await evaluate("dict get [::ngb::Cmd $::ngb::defaultState path draft] result");
  await page.evaluate(() => {
    window.shellCrossSvg = document.querySelector("#schematicMount svg");
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", {
      ...descriptor,
      set(value) {
        if (!this.isConnected && String(value).trimStart().startsWith("<svg")) {
          Object.defineProperty(Element.prototype, "innerHTML", descriptor);
          throw Object.assign(new Error("Injected local Show Path mount failure"), { code: "TEST_LOCAL_PATH_MOUNT" });
        }
        descriptor.set.call(this, value);
      }
    });
  });
  assert.equal(await evaluate(`catch {gui_show_path -from {input:a} -to {output:z}} msg opts
dict get $opts -errorcode`), "NGB TEST_LOCAL_PATH_MOUNT");
  assert.equal(await evaluate("dict get [::ngb::Cmd $::ngb::defaultState path draft] result"), crossDraft);
  assert.ok(await page.evaluate(() => window.shellCrossSvg === document.querySelector("#schematicMount svg")));
  assert.equal(await evaluate("dict get [gui_show_path -from {input:a} -to {output:z}] result status"), "complete");
  assert.equal(await evaluate("dict exists [::ngb::Cmd $::ngb::defaultState path draft] result acrossHierarchy"), "0");
  await page.locator('#schematicMount [data-node-id="cell:u_sub_0"]').waitFor();

  const report = page.locator("#pathReportDialog");
  async function closeReport() {
    if (await report.isVisible()) await report.locator('[data-path-action="close-report"]').click();
  }
  async function openTimingPath(label) {
    await closeReport();
    if (!await page.locator("#pathPanel").isVisible()) {
      await page.locator("#showPathButton").click();
      if (await report.isVisible()) await report.locator('[data-path-action="edit-query"]').click();
    }
    const list = page.locator("#pathTimingPaths");
    const menu = list.locator("details");
    if (await menu.getAttribute("open") === null) await menu.locator("summary").click();
    await list.locator(".path-row").filter({ hasText: label }).locator('[data-path-action="timing-path"]').click();
    await report.waitFor();
    await page.locator("#pathDraft h4").filter({ hasText: "Through (1)" }).waitFor();
  }
  await closeReport();
  assert.equal(await evaluate("dict get [gui_load_timing $::env(NGB_TEST_STA)] status"), "committed");
  await openTimingPath("Original STA path");
  assert.equal(await evaluate(`::ngb::Cmd $::ngb::defaultState path remove end top/z
::ngb::Cmd $::ngb::defaultState path add end top/other_y
dict get [::ngb::Cmd $::ngb::defaultState path apply] result status`), "no-path");
  assert.equal(await evaluate("dict get [gui_show_path -from {top/b} -to {top/other_y} -cross_hier] result status"), "complete");
  assert.equal(await page.locator("#pathDraft h4").filter({ hasText: "Through (1)" }).count(), 0);

  await openTimingPath("Alternate STA root");
  const alternate = await evaluate(`set report [::ngb::Cmd $::ngb::defaultState path apply]
set endReport [::ngb::Cmd $::ngb::defaultState path report ends]
list [dict get $report result status] [dict get [lindex [dict get $endReport result entries] 0] label]`);
  assert.equal(alternate, "complete other/c");
  assert.equal(await page.locator("#pathDraft h4").filter({ hasText: "Through (1)" }).count(), 1);
  assert.equal(await evaluate("dict get [gui_show_path -from {top/b} -to {top/other_y} -cross_hier] result status"), "complete");
  assert.equal(await page.locator("#pathDraft h4").filter({ hasText: "Through (1)" }).count(), 0);
  await closeReport();
  const log = page.locator("#processLogList li").filter({ hasText: "Unknown path endpoint" });
  const toggle = page.locator("#toggleProcessLogButton");
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await log.locator("summary").click();
  const details = JSON.parse(await log.locator("details[open] pre").innerText());
  assert.equal(details.code, "ENDPOINT_NOT_FOUND");
  assert.equal(details.operation, "path apply");
  assert.ok(details.requestId && details.page && details.error.stack);
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let exported = "";
  for await (const chunk of await (await download).createReadStream()) exported += chunk.toString("utf8");
  assert.ok(!exported.includes(fixture) && !exported.includes(new URL(url).hash.slice(5)));
  const failures = exported.trim().split("\n").map(JSON.parse)
    .filter(entry => entry.details?.requestId === details.requestId);
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0].details, details);
  assert.deepEqual(pageErrors, []);
  await evaluate("gui_stop");
  console.log("Tcl shell browser shortcuts, canonical selections, draft recovery and Process Log passed");
} finally {
  tcl.stdin.end();
  try {
    await withBrowserTestTimeout(() => exited, 3000, "Tcl test shell exit");
  } catch (error) {
    tcl.kill("SIGKILL");
    await exited;
    throw error;
  } finally {
    await browser?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
