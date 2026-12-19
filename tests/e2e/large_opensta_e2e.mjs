import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { largeManifestPath, verifyLargeCorpus } from "../../tools/large_corpus_policy.mjs";
import { readHierarchyTargets } from "../../tools/large_hierarchy_targets.mjs";
import { checkOpenSta, referenceHash } from "../../tools/large_opensta_acceptance.mjs";
import { gestures } from "./large_shell_gestures.mjs";
import { afterPaint, cmd, displayed, finishFrameProbe, literal, scenario, startFrameProbe, until } from "./large_shell_probe.mjs";
import { focused, submit, verifyLog } from "./large_shell_navigation.mjs";

const names = ["left", "right"];
const mount = side => side ? "#" + side + "SchematicMount" : "#schematicMount";
const node = (page, item, side) => page.locator(mount(side) + ' [data-node-id="cell:' + item.cell + '"]');
const link = (page, path) => page.locator('[data-module-hierarchy-path-json=' + JSON.stringify(JSON.stringify(path)) + ']');
const sideId = side => side === "left" ? "A" : "B";
const badge = (page, item, side) => node(page, item, side).locator(".timing-badge").first();

async function shellProgress(page, stage) {
  const indicator = page.locator("#workspaceActivities .workspace-activity-pill:visible").filter({ hasText: stage });
  await indicator.waitFor({ timeout: 1000 });
  return indicator.evaluate(row => ({
    caption: row.querySelector(".activity-caption").textContent,
    indeterminate: !row.querySelector("progress").hasAttribute("value"),
    passive: row.querySelector("button").hidden && getComputedStyle(row).pointerEvents === "none"
  }));
}

function measureSteps(report) {
  const values = report.samples = { launch: [report.launchMs], submit: [] };
  return async (action, execute) => {
    report.currentStep = action;
    const start = performance.now();
    const result = await execute();
    (values[action] ??= []).push(performance.now() - start);
    return result;
  };
}

async function directory(page, measure) {
  await measure("directory", async () => {
    if (!await page.locator("#hierarchyTab").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator("#hierarchyTab").click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate(node => node.open))
      await page.locator("#moduleHierarchySummary").click();
    await link(page, ["btc_bp"]).waitFor();
    await afterPaint(page);
  });
}

async function openModule(context, measure, item) {
  const { page } = context, name = item.module;
  await measure("openModule", async () => {
    const job = await submit(context, "gui_open_module " + literal(name));
    context.report.samples.submit.push(job.returnMs);
    await until(() => context.shell.controls.some(e => e.event === "job.completed" && e.requestId === job.id), "module commit");
    await until(() => context.paints.some(row => row.received > job.started && row.module === name &&
      row.mode === "search-first"), "named module");
    await page.locator("#wholeViewButton").click();
    await node(page, item).waitFor();
    assert.equal(await badge(page, item).count(), 0);
    await page.locator(".live-provider-timing").filter({ hasText: "Select an instance" }).waitFor();
    await afterPaint(page);
  });
}

async function inspect({ page, run, report }, measure, item, side) {
  const prefix = side ? " --side " + sideId(side) : "";
  const result = await measure("inspectTcl", () => run("set res [dict get [" + cmd + prefix +
    " inspect show " + literal("cell:" + item.cell) + " --tab timing] result]\n" +
    "set pin [dict get $res timing pins " + literal(item.pin) + "]\n" +
    "join [list [dict get $res object rootModuleName] {*}[dict get $res object occurrencePath] " +
    "[dict get $res object moduleName] [dict get $res object sourceRevision] [dict get $pin at] [dict get $pin rt] [dict get $pin slack]] \"\\n\""));
  const parts = result.split("\n");
  assert.deepEqual(parts.slice(0, -4), [report.topModule, ...item.path, item.module]);
  assert.equal(parts.at(-4), "1");
  const values = parts.slice(-3).map(Number);
  report.readings.push({ side: side ? sideId(side) : "Single", path: item.path, module: item.module,
    cell: item.cell, pin: item.pin, values });
  await measure("inspect", async () => {
    await node(page, item, side).locator(".node-shape").first().click();
    await page.locator('#selectionDetails [data-inspector-tab="timing"]').click();
    const row = page.locator("#selectionDetails .timing-table tbody tr").filter({
      has: page.locator(".timing-pin-name").filter({ hasText: new RegExp("^" + item.pin + "$") }) });
    await row.waitFor();
    const columns = await row.locator("td").allTextContents();
    assert.equal(columns[0], item.pin);
    for (const [i, value] of values.entries()) assert.ok(columns[i + 1].includes(value.toFixed(3)), columns.join(" "));
    await afterPaint(page);
  });
}

async function select(context, measure, item, timing) {
  const { page } = context;
  await directory(page, measure);
  const target = link(page, item.path);
  assert.equal(await target.getAttribute("data-module-hierarchy-name"), item.module);
  await measure("selectInstance", async () => {
    await target.click();
    // Both instances share cell IDs. An old badge can still be visible
    // until the new selection and its own occurrence have committed.
    await page.locator("#moduleHierarchyCurrent").filter({ hasText: " @ " + item.path.join(" / ") }).waitFor({ state: "attached" });
    await displayed(page, 1);
    if (await page.locator("#schematicMount .search-first-empty").isVisible()) await page.locator("#wholeViewButton").click();
    await node(page, item).waitFor();
    if (timing) await badge(page, item).waitFor({ state: "attached" });
    await afterPaint(page);
  });
}

async function compare(context, measure, pair) {
  const { page, report } = context;
  await directory(page, measure);
  const parent = pair[0].path.slice(0, -1);
  if (parent.length && !await link(page, pair[0].path).count()) await measure("expand", async () => {
    await page.getByRole("button", { name: "Expand " + [report.topModule, ...parent].join(" / "), exact: true }).click();
    await link(page, pair[0].path).waitFor();
    await afterPaint(page);
  });
  for (const [index, item] of pair.entries()) {
    await measure("choose", async () => {
      const title = "Choose " + [report.topModule, ...item.path].join(" / ") + " for " + sideId(names[index]);
      const choice = page.getByRole("button", { name: title, exact: true });
      if (await choice.getAttribute("aria-pressed") !== "true") await choice.click();
      assert.equal(await choice.getAttribute("aria-pressed"), "true");
      await afterPaint(page);
    });
  }
  await measure("enterCompare", async () => {
    await page.getByRole("button", { name: "Compare instances", exact: true }).click();
    await page.locator("#navigatorPanel").waitFor({ state: "hidden" });
    for (const [index, item] of pair.entries()) {
      const side = names[index];
      await node(page, item, side).waitFor();
      await badge(page, item, side).waitFor({ state: "attached" });
      const heading = await page.locator('[data-compare-side="' + side + '"] > header').innerText();
      assert.ok(heading.includes(item.path.join(" / ")), heading);
    }
    await afterPaint(page);
  });
  for (const [index, item] of pair.entries()) await inspect(context, measure, item, names[index]);
  await measure("exitCompare", async () => {
    await page.locator("#compareButton").click();
    await page.locator("#compareMount").waitFor({ state: "hidden" });
    await afterPaint(page);
  });
}

async function phase({ run, report }, stages) {
  const start = performance.now();
  do {
    const status = await run("set data [::ngb::HierarchyStatus]\ndict get $data phase");
    if (status === "failed") throw Object.assign(new Error("Background hierarchy operation failed"),
      { code: await run("dict get $data code") });
    if (stages.includes(status)) return status;
    await sleep(100);
  } while (performance.now() - start < 100000);
  throw new Error("Missing background phase " + stages.join("/") + " after " + report.currentStep);
}

async function exercise(context, entry) {
  const { report, page, run, open } = context;
  page.setDefaultTimeout(7500);
  report.sha256 = entry.sha256;
  report.topModule = entry.topModule;
  report.readings = [];
  report.timingSource = "OpenSTA max, original bp_quad SDC and Nangate45 libraries";
  report.measurement = "Node monotonic clock, process launch to first loaded directory. GUI actions include Playwright and double RAF.";
  const measure = measureSteps(report), samples = report.samples;
  const pair = ["btc_bp", "btc_host"].map(id =>
    ({ path: [id], module: "bsg_tag_client_width_p9_default_p0", cell: "_14_", pin: "Q" }));
  const deep = ["A_to_B", "B_to_A"].map(id =>
    ({ path: ["repeater_0__next_bypass_repeater", id], module: "bsg_two_fifo_width_p62", cell: "_18_", pin: "ZN" }));

  await open();
  await directory(page, measure);
  samples.startToDirectory = [performance.now() - report.shellStarted];
  samples.joinToDirectory = [performance.now() - report.joinStarted];
  assert.equal(await run("dict get [::ngb::HierarchyStatus] phase"), "directory");
  await measure("overview", async () => {
    await page.locator("#overviewViewButton").click();
    const view = await until(() => context.paints.find(p => p.mode === "hierarchy-overview" && p.module === entry.topModule),
      "early hierarchy overview");
    assert.ok(view.nodes > 0 && view.edges > 0);
    report.overviewNodes = view.nodes;
  });
  samples.startToOverview = [performance.now() - report.shellStarted];
  report.progress = { index: await shellProgress(page, "Indexing hierarchy") };
  await phase(context, ["indexed"]);
  const indexPath = await run("dict get $data indexPath");
  assert.match(indexPath, /[/\\]indexed\.sqlite$/);
  const audit = readHierarchyTargets(indexPath, entry);
  report.census = { standardCells: audit.standardCells, macroCells: audit.macroCells, modules: audit.moduleCount };
  samples.index = [Number(await run("dict get $data indexMs"))];
  await openModule(context, measure, pair[0]);
  await select(context, measure, pair[0], false);
  assert.equal(await badge(page, pair[0]).count(), 0, "No synthetic timing before STA finishes");
  report.progress.timing = await shellProgress(page, "Preparing timing");
  await gestures(context, { duration: 3000, click: false, during: () =>
    measure("localClock", async () => assert.ok(Number(await run("clock milliseconds")) > 0)) });
  const background = page.locator("#workspaceActivities .workspace-activity-pill.is-background:visible");
  report.progress.elapsed = await background.locator(".activity-elapsed").innerText();
  assert.equal(await background.locator("progress").isVisible(), false, "Elapsed time replaces the animated bar");
  assert.equal(await background.locator(".activity-spinner").evaluate(icon => getComputedStyle(icon).animationName), "none");
  assert.equal(await run("dict get [::ngb::HierarchyStatus] phase"), "indexed", "Expected interaction during STA");
  await phase(context, ["ready"]);
  samples.ready = [Number(await run("dict get $data readyMs"))];
  const info = await run("set t [dict get $data timing]\njoin [list [dict get $t staRunId] [dict get $t version] " +
    "[dict get $t netlistSha256] [dict get $t worstSlackNs] [dict get $t clockCount] [dict get $t libraryCount]] \"\\n\"");
  const [staRunId, version, sha256, wns, clocks, libraries] = info.split("\n");
  report.sta = { staRunId, version, sha256, wns: Number(wns), clocks: Number(clocks), libraries: Number(libraries) };
  await measure("autoTiming", async () => {
    await badge(page, pair[0]).waitFor({ state: "attached" });
    await afterPaint(page);
  });
  const activities = page.locator("#workspaceActivities");
  await activities.waitFor({ state: "hidden", timeout: 1000 });
  report.progress.finished = await activities.isHidden();
  await startFrameProbe(page);
  await inspect(context, measure, pair[0]);
  await select(context, measure, pair[1], true);
  await inspect(context, measure, pair[1]);
  const logs = join(context.output, "logs");
  const files = (await readdir(logs)).filter(name => /^hierarchy-provider-.*\.run\.jsonl$/.test(name));
  assert.equal(files.length, 1);
  const queries = async () => (await readFile(join(logs, files[0]), "utf8")).trim().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.event === "hierarchy.query").map(row => row.details);
  const refreshes = async () => (await queries()).filter(row => row.providerMethod === "timing.getOverlay" &&
    row.moduleName === pair[1].module && row.occurrencePath.join("/") === "btc_host").length;
  const before = await refreshes();
  await measure("refresh", async () => {
    await page.getByRole("button", { name: "Refresh timing", exact: true }).click();
    await until(async () => await refreshes() === before + 1, "new occurrence overlay");
    await displayed(page, 1);
    await badge(page, pair[1]).waitFor({ state: "attached" });
    await afterPaint(page);
  });
  const target = { kind: "cell", canonicalId: pair[1].cell, displayName: pair[1].cell, escaped: false,
    occurrencePath: pair[1].path, moduleName: pair[1].module, signalSpan: null };
  await measure("focus", async () => {
    const job = await submit(context, "gui_focus " + literal(JSON.stringify(target)) + " -fanin 2 -fanout 2");
    samples.submit.push(job.returnMs);
    const paint = await focused(context, job, "cell:" + pair[1].cell);
    assert.equal(paint.module, pair[1].module);
    await badge(page, pair[1]).waitFor({ state: "attached" });
  });
  await compare(context, measure, pair);
  await compare(context, measure, pair.toReversed());
  await compare(context, measure, deep);
  await finishFrameProbe(context);
  report.overlays = (await queries()).filter(row => row.providerMethod === "timing.getOverlay")
    .map(({ occurrencePath, elapsedMs }) => ({ occurrencePath, elapsedMs }));
  const { rows } = await verifyLog(context, "netlist.connections-partial");
  report.partial = rows.filter(row => row.details?.code === "timing.partial-match").map(({ level, details }) => {
    assert.equal(level, "warning");
    assert.equal(details.operation, "timing.match");
    return [details.moduleName, details.sessionId, details.scopedRecordCount,
      details.matchedRecordCount, details.unmatchedRecordCount, details.ambiguousOccurrenceCount];
  });
  report.boundaries = rows.filter(row => row.details?.code === "netlist.connections-partial").map(({ level, details }) => {
    assert.equal(level, "warning");
    assert.equal(details.operation, "netlist.connections.resolve");
    assert.deepEqual([...new Set(details.diagnostics.map(item => item.code))], ["net-unresolved-driver"]);
    return [details.moduleName, details.count];
  });
  checkOpenSta(report);
  await stat(indexPath);
}

export async function runOpenSta() {
  const entry = process.env.NGB_LARGE_NETLIST ? { path: process.env.NGB_LARGE_NETLIST, name: "bp_quad",
    topModule: "bsg_chip", sha256: referenceHash, hierarchical: true, expectedMinCells: 1_000_000 }
    : (await verifyLargeCorpus(largeManifestPath())).find(row => row.name === "bp_quad");
  const { NGB_LARGE_LIBERTY: lib, NGB_LARGE_SDC: sdc, NGB_LARGE_STA: sta } = process.env;
  assert.ok(lib && sdc && sta, "Set NGB_LARGE_LIBERTY, NGB_LARGE_SDC and NGB_LARGE_STA");
  const macros = (await readdir(dirname(lib))).filter(name => /^fakeram45_.*\.lib$/.test(name)).sort();
  const hierarchy = { netlist: entry.path, top: entry.topModule, liberty: [lib, ...macros.map(name => join(dirname(lib), name))], sdc, sta };
  return scenario("opensta", entry.name, context => exercise(context, entry), { hierarchy });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runOpenSta(); }
  catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "large-shell.opensta", code: error.code || "large-shell.failed", error })));
    process.exitCode = 1;
  }
}
