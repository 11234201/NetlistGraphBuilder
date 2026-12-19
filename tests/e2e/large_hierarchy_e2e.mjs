import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { largeManifestPath, verifyLargeCorpus } from "../../tools/large_corpus_policy.mjs";
import { checkBackgroundGestures, checkInteractionFrames, requireHierarchyLatency } from "../../tools/large_hierarchy_acceptance.mjs";
import { gestures } from "./large_shell_gestures.mjs";
import { startHierarchyIndex } from "./large_hierarchy_index.mjs";
import { createHierarchyProvider } from "./large_hierarchy_provider.mjs";
import { afterPaint, cmd, displayed, finishFrameProbe, literal, scenario, startFrameProbe, until } from "./large_shell_probe.mjs";
import { assertLazy, calls, focused, submit, verifyLog } from "./large_shell_navigation.mjs";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const nodeFor = (page, subject) => page.locator('#schematicMount [data-node-id="cell:' + subject.cell + '"]');

function measurements(report) {
  const samples = report.samples = { shellStart: [report.shellStartMs], launch: [report.launchMs] };
  return async (action, execute) => {
    report.currentStep = action;
    const start = performance.now();
    const result = await execute();
    (samples[action] ??= []).push(performance.now() - start);
    return result;
  };
}

async function openDirectory(page, measure) {
  await measure("directory", async () => {
    if (!await page.locator("#hierarchyTab").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator("#hierarchyTab").click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate(node => node.open))
      await page.locator("#moduleHierarchySummary").click();
    await page.locator(".module-hierarchy-link").first().waitFor();
    await afterPaint(page);
  });
}

async function selectTarget(context, measure, subject, { imported = false } = {}) {
  const { page, server, report } = context;
  await openDirectory(page, measure);
  const path = subject.occurrencePath;
  const link = parts => page.locator('[data-module-hierarchy-path-json=' + JSON.stringify(JSON.stringify(parts)) + ']');
  for (let depth = 0; depth < path.length; depth++) {
    const next = link(path.slice(0, depth + 1));
    if (await next.count()) continue;
    const parent = path.slice(0, depth);
    await measure("expand", async () => {
      const button = page.getByRole("button", { name: "Expand " + [report.topModule, ...parent].join(" / "), exact: true });
      await button.click();
      await next.waitFor();
      await afterPaint(page);
    });
  }
  const target = link(path);
  assert.equal(await target.getAttribute("data-module-hierarchy-name"), subject.moduleName);
  const before = calls(server, "timing.getOverlay").length;
  const node = nodeFor(page, subject);
  await measure("selectInstance", async () => {
    await target.click();
    if (!imported) await until(() => calls(server, "timing.getOverlay").slice(before).some(row =>
      row.revision === 1 && row.rootModuleName === report.topModule && row.moduleName === subject.moduleName &&
      same(row.occurrencePath, path)), "automatic occurrence timing");
    await displayed(page, 1);
    if (await page.locator("#schematicMount .search-first-empty").isVisible()) await page.locator("#wholeViewButton").click();
    await node.locator(".timing-badge").filter({ hasText: subject.slack.toFixed(3) }).first().waitFor({ state: "attached" });
    await node.waitFor();
    await afterPaint(page);
  });
  assert.equal(await node.evaluate(el => el.classList.contains("timing-critical")), subject.slack < 0);
  await measure("inspect", async () => {
    const shape = node.locator(".node-shape").first();
    await shape.click();
    if (!await node.locator(".timing-badge").first().isVisible()) await page.locator("#focusSelectedButton").click();
    await node.locator(".timing-badge").filter({ hasText: subject.slack.toFixed(3) }).first().waitFor();
    await page.locator('#selectionDetails [data-inspector-tab="timing"]').click();
    const table = page.locator("#selectionDetails .timing-table");
    await table.waitFor();
    const text = await table.innerText();
    assert.ok(text.includes(subject.pin) && text.includes(subject.slack.toFixed(3)), text);
    await afterPaint(page);
  });
  const slack = await inspectTiming(context, measure, subject, report.topModule, "inspectTcl");
  (imported ? report.importedVisits : report.visits).push({ moduleName: subject.moduleName, occurrencePath: path, cell: subject.cell, pin: subject.pin,
    slack, rebuiltReads: server.rebuiltReads() });
}

async function inspectTiming({ run }, measure, subject, root, action) {
  const result = await measure(action, () => run("set res [dict get [" + cmd + " inspect show " + literal("cell:" + subject.cell) +
    " --tab timing] result]\nset pin [dict get $res timing pins " + literal(subject.pin) + "]\n" +
    "join [list [dict get $res object rootModuleName] {*}[dict get $res object occurrencePath] " +
    "[dict get $res object moduleName] [dict get $res object sourceRevision] [dict get $pin at] [dict get $pin rt] [dict get $pin slack]] \"\\n\""));
  const fields = result.split("\n");
  assert.deepEqual(fields.slice(0, -4), [root, ...subject.occurrencePath, subject.moduleName]);
  assert.deepEqual(fields.slice(-4).map(Number), [1, 1, 1 + subject.slack, subject.slack]);
  return Number(fields.at(-1));
}

async function openDefinition(context, measure, definition, imported = false) {
  const { page, report, shell, paints } = context;
  await measure("openDefinition", async () => {
    const job = await submit(context, "gui_open_module " + literal(definition.moduleName));
    report.samples.submit.push(job.returnMs);
    await until(() => shell.controls.some(e => e.event === "job.completed" && e.requestId === job.id), "definition receipt");
    await until(() => paints.some(p => p.received > job.started && p.mode === "search-first" &&
      p.module === definition.moduleName), "definition without instance context");
    await page.locator("#wholeViewButton").click();
    const node = nodeFor(page, definition);
    await node.waitFor();
    if (imported) await node.locator(".timing-badge").filter({ hasText: definition.slack.toFixed(3) }).first().waitFor({ state: "attached" });
    else assert.equal(await node.locator(".timing-badge").count(), 0, "Previous instance timing leaked to the definition");
    await node.locator(".node-shape").first().click();
    await page.locator("#focusSelectedButton").click();
    await afterPaint(page);
  });
}

async function importReport({ page, output, run }, measure, name, owner, rows, selected) {
  const path = join(output, name + ".rpt");
  const text = ["@unit ns", "@module " + owner, "point at rt slack",
    ...rows.map(({ point, slack }) => point + " 1 " + (1 + slack) + " " + slack)].join("\n");
  await writeFile(path, text + "\n");
  await measure("reportImport", async () => {
    assert.equal(await run("dict get [gui_load_timing " + literal(path) + "] status"), "committed");
    const node = nodeFor(page, selected);
    await node.waitFor();
    if (selected.slack === null) assert.equal(await node.locator(".timing-badge").count(), 0);
    else await node.locator(".timing-badge").filter({ hasText: selected.slack.toFixed(3) }).first().waitFor();
    await afterPaint(page);
  });
}

async function verifyReports(context, measure, left, right) {
  const { report, server } = context;
  const definition = { ...left, occurrencePath: [], slack: -0.125 };
  const point = left.cell + "/" + left.pin;
  await openDefinition(context, measure, definition);
  const before = calls(server, "timing.getOverlay").length;
  await importReport(context, measure, "module", definition.moduleName, [{ point, slack: definition.slack }], definition);
  const inspectDefinition = async item => ({ ...item,
    slack: await inspectTiming(context, measure, item, item.moduleName, "inspectDefinition") });
  report.definition = await inspectDefinition(definition);

  // Import again from within an occurrence, then open the bare definition.
  // An automatic empty provider response used to erase the manual report.
  report.importedVisits = [];
  await selectTarget(context, measure, { ...left, slack: definition.slack }, { imported: true });
  const replaced = { ...left, slack: -0.625 };
  await importReport(context, measure, "from-instance", left.moduleName, [{ point, slack: replaced.slack }], replaced);
  await inspectTiming(context, measure, replaced, report.topModule, "inspectTcl");
  const reopened = { ...replaced, occurrencePath: [] };
  await openDefinition(context, measure, reopened, true);
  report.reopened = await inspectDefinition(reopened);

  // The unqualified definition has no chosen parent. Only the two exact
  // descendant paths selected in the directory may receive these values.
  const parent = server.targets.deep.parent;
  const children = [{ ...left, slack: -0.5 }, { ...right, slack: 0.75 }];
  const rows = children.map(child => ({ point: child.occurrencePath.at(-1) + "/" + point, slack: child.slack }));
  await importReport(context, measure, "parent", parent.moduleName, rows, { ...definition, slack: null });
  for (const child of children) await selectTarget(context, measure, child, { imported: true });
  assert.equal(calls(server, "timing.getOverlay").length, before, "Automatic timing superseded the imported report");
}

async function verifyRefresh(context, measure, subject) {
  const { page, server, report } = context;
  const button = page.getByRole("button", { name: "Refresh timing", exact: true });
  const refresh = async (action, expected) => measure(action, async () => {
    const count = calls(server, "timing.getOverlay").length;
    await button.click();
    await until(() => calls(server, "timing.getOverlay").length > count, "timing request");
    await displayed(page, 1);
    await nodeFor(page, subject).locator(".timing-badge").filter({ hasText: expected.toFixed(3) }).first().waitFor();
    await afterPaint(page);
    assert.equal(calls(server, "timing.getOverlay").length, count + 1);
    assert.equal(await page.locator(".live-provider-error").isVisible(), action === "timingFailure");
  });
  server.setSlack(subject, -0.75);
  await refresh("timingRefresh", -0.75);
  server.rejectNextRefresh();
  await refresh("timingFailure", -0.75);
  const { details, rows } = await verifyLog(context, "provider.busy");
  assert.equal(details.operation, "provider.request");
  assert.equal(details.providerMethod, "timing.getOverlay");
  assert.equal(details.documentRevision, 1);
  assert.ok(details.requestId && details.error?.stack && details.documentId);
  assert.deepEqual(rows.filter(row => row.details?.code === "provider.busy").map(row => row.level), ["warning"]);
  report.recovery = { operation: details.operation, requestId: details.requestId, code: details.code };
  server.setSlack(subject, 0.25);
  await refresh("timingRecovery", 0.25);
  assert.equal(await nodeFor(page, subject).evaluate(el => el.classList.contains("timing-critical")), false);
}

async function exercise(context, manifest, entry) {
  const { report, server, run, page, output, open } = context;
  page.setDefaultTimeout(7000);
  Object.assign(report, { topModule: entry.topModule, sha256: entry.sha256, targets: server.targets, visits: [],
    timingSource: "Synthetic per-occurrence pin values on verified structural index",
    measurement: "Node monotonic milliseconds. Interaction includes actionability, matching visible content and two RAFs. Background rebuild overlaps the pre-indexed session." });
  const measure = measurements(report);
  const target = server.sampleTarget(4);
  const focus = "gui_focus " + literal(JSON.stringify(target)) + " -fanin 3 -fanout 3";
  const cold = await submit(context, focus + " -deferred");
  assert.equal(server.requests().length, 0);
  const index = startHierarchyIndex({ manifest, output, report });
  const [left, right, deepLeft, deepRight] = server.subjects;
  try {
    await measure("page", open);
    const paint = await focused(context, cold, "cell:" + target.canonicalId);
    report.samples.pairToPaint = [paint.received - report.joinStarted];
    report.samples.startToPaint = [paint.received - report.shellStarted];
    assert.equal(paint.module, target.moduleName);
    assertLazy(server);
    await gestures(context, { duration: 3000, click: false, during: () =>
      measure("localClock", async () => assert.ok(Number(await run("clock milliseconds")) > 0)) });
    await startFrameProbe(page);
    const job = await submit(context, focus);
    await focused(context, job, "cell:" + target.canonicalId);
    report.samples.submit = [cold.returnMs, job.returnMs];
    report.samples.focus = [job.paintMs];
    report.overlap = { started: report.joinStarted, finished: performance.now(), path: target.occurrencePath };
    await measure("selectModule", async () => {
      const module = await submit(context, "gui_open_module " + literal(entry.topModule));
      report.samples.submit.push(module.returnMs);
      await until(() => context.paints.some(row => row.received > module.started && row.module === entry.topModule), "top module");
      await until(() => context.shell.controls.some(e => e.event === "job.completed" && e.requestId === module.id), "module receipt");
    });
    await selectTarget(context, measure, left);
    await selectTarget(context, measure, right);
    await selectTarget(context, measure, left);
    await verifyRefresh(context, measure, left);
    await finishFrameProbe(context);
    const result = await index.done;
    assert.ok(report.overlap.started >= report.backgroundIndex.started && report.overlap.finished < report.backgroundIndex.completed,
      "Navigation must finish while rebuilding from Verilog");
    report.samples.backgroundIndex = [report.backgroundIndex.elapsedMs];
    await server.useRebuiltIndex(result);
  } finally { await index.close(); }
  await startFrameProbe(page);
  for (const subject of [deepLeft, deepRight, deepLeft]) await selectTarget(context, measure, subject);
  assert.ok(server.rebuiltReads() >= 2, "Both nested instances must use the rebuilt index");
  await verifyReports(context, measure, deepLeft, deepRight);
  await finishFrameProbe(context);
  checkInteractionFrames(report.interaction);
  const reads = calls(server, "design.getModuleGraph").filter(row => row.includeLeafCells);
  // The scalar index omits top ports and assign drivers. Only accept the
  // exact per-view driver counts on the registered structural input.
  const { rows } = await verifyLog(context, "netlist.connections-partial");
  assert.ok(rows.some(({ level, details }) => level === "info" && details?.code === "timing.no-applicable-records" &&
    details.moduleName === report.definition.moduleName && details.excludedRecordCount === 2 && details.matchedRecordCount === 0),
    "Parent points need a selected occurrence");
  report.boundaries = rows.filter(row => row.details?.code === "netlist.connections-partial")
    .map(({ level, details: d }) => {
      assert.equal(level, "warning");
      assert.equal(d.operation, "netlist.connections.resolve");
      assert.equal(d.documentRevision, 1);
      assert.deepEqual([...new Set(d.diagnostics.map(item => item.code))], ["net-unresolved-driver"]);
      return [d.moduleName, d.count];
    });
  assert.deepEqual(report.boundaries, [[target.moduleName, 5], [entry.topModule, 53], [left.moduleName, 6],
    [deepLeft.moduleName, 5], [report.definition.moduleName, 7], [report.definition.moduleName, 5],
    [report.definition.moduleName, 7], [report.definition.moduleName, 5]]);
  assert.deepEqual(reads.map(row => [row.moduleName, row.occurrencePath]),
    [...server.subjects, report.definition].map(item => [item.moduleName, item.occurrencePath]),
    "Expected exactly one full read per chosen instance and standalone definition");
  assert.ok(calls(server, "design.getHierarchy").every(r => r.depth === 1));
  // The second Search-first definition only has child instances. Its leaf
  // pin becomes available when the user requests the full definition.
  const partial = rows.filter(row => row.details?.code === "timing.partial-match");
  assert.equal(partial.length, 1);
  const { level, details } = partial[0];
  assert.equal(level, "warning");
  assert.equal(details.operation, "timing.match");
  assert.equal(details.moduleName, deepLeft.moduleName);
  assert.equal(details.documentRevision, 1);
  assert.equal(details.matchedRecordCount, 0);
  assert.equal(details.unmatchedRecordCount, 1);
  assert.equal(details.unmatchedExamples[0].point, deepLeft.cell + "/" + deepLeft.pin);
  assert.equal(details.unmatchedExamples[0].scope, deepLeft.moduleName);
  assert.deepEqual(report.diagnostics.map(d => d.code), ["netlist.connections-partial", "netlist.connections-partial",
    "netlist.connections-partial", "provider.busy", "netlist.connections-partial",
    "netlist.connections-partial", "netlist.connections-partial", "timing.partial-match",
    "netlist.connections-partial", "netlist.connections-partial"]);
  assert.ok(await page.evaluate(() => window.largeProbe.peak / 2 ** 20 < 300));
  report.currentStep = "latency";
  requireHierarchyLatency(report);
  checkBackgroundGestures(report.gestures);
}

export async function runLargeHierarchy() {
  const manifest = largeManifestPath();
  const entry = (await verifyLargeCorpus(manifest)).find(row => row.name === "bp_quad");
  const indexPath = join(dirname(manifest), "bp_quad.sqlite");
  return scenario("hierarchy", entry.name, context => exercise(context, manifest, entry), {
    createProvider: ({ token }) => createHierarchyProvider({ token, entry, indexPath })
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runLargeHierarchy(); }
  catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "large-shell.hierarchy", code: error.code || "large-shell.failed", error })));
    process.exitCode = 1;
  }
}
