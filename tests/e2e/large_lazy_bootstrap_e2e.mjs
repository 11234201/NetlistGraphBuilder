import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { literal, scenario, until } from "./large_shell_probe.mjs";
import { assertLazy, calls, focused, submit, verifyLog, wait } from "./large_shell_navigation.mjs";

async function deferred(context, command) {
  const job = await submit(context, command + " -deferred");
  await sleep(2000);
  assert.equal(context.server.requests().length, 0, "Opening Tcl must not read the design");
  await context.open();
  await until(() => context.shell.controls.some(e => e.event === "page.connected"), "page.connected SSE");
  return job;
}

async function bootstrap(context) {
  const { report, server, shell, page, paints } = context;
  const job = await deferred(context, "gui_focus cell:g100 -fanin 2 -fanout 2");
  const paint = await focused(context, job, "cell:g100");
  report.joinToPaintMs = paint.received - report.joinStarted;
  report.cold = job;
  assert.ok(report.joinToPaintMs > 0);
  assert.equal(calls(server, "design.traceSubgraph").length, 1);
  assertLazy(server);
  await until(() => shell.controls.find(e => e.event === "job.completed" && e.requestId === job.id), "deferred job SSE");
  const search = page.locator("#searchInput");
  await search.fill("g110");
  const results = page.locator("#searchResults");
  await results.locator("[data-search-index]").first().waitFor({ timeout: 5000 });
  await results.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await until(() => calls(server, "design.searchObjects").some(r => r.cursor), "server-side pagination");
  const next = results.locator('[data-search-index="30"]');
  await next.waitFor({ timeout: 5000 });
  assert.equal(calls(server, "design.searchObjects").filter(r => r.cursor).length, 1);
  const label = await next.locator(".search-result-label").innerText();
  assert.match(label, /^g110/);
  await next.click({ timeout: 5000 });
  await until(() => paints.find(p => p.mode === "focused" && p.roots?.includes("cell:" + label)), "31st search hit paint");
  await search.fill("g111");
  const hit = page.locator(".search-result-main").filter({ has: page.locator(".search-result-label", { hasText: /^g111$/ }) }).first();
  await hit.click({ timeout: 5000 });
  await until(() => paints.find(p => p.mode === "focused" && p.roots?.includes("cell:g111")), "search hit paint");
  await page.locator("#overviewViewButton").click({ timeout: 5000 });
  await until(() => paints.find(p => p.mode === "hierarchy-overview"), "hierarchy-only paint");
  assert.ok(calls(server, "design.getModuleGraph").some(r => r.moduleName === "top" && r.includeLeafCells === false));
  assertLazy(server);
  assert.ok(!report.diagnostics.some(row => row.code === "provider.budget-exceeded"));
  await checkCold(report, page);
}

async function checkCold(report, page) {
  report.bootstrapPeakMiB = await page.evaluate(() => window.largeProbe.peak / 2 ** 20);
  assert.ok(report.bootstrapPeakMiB < 300, "Heap reached 300 MiB");
  assert.ok(report.joinToPaintMs < 1000, "Cold pairing to paint reached 1000 ms");
}

async function bootstrapPath(context) {
  const { report, server, page, paints } = context;
  const occurrencePath = ["u_cluster0", "u_tile0", "u_unit0"];
  const from = { kind: "port", moduleName: "top", occurrencePath: [], canonicalId: "A" };
  const to = { kind: "cell", moduleName: "unit0", occurrencePath, canonicalId: "g49" };
  const endpoint = value => "[list " + literal(JSON.stringify(value)) + "]";
  const via = endpoint({ ...to, canonicalId: "g25" });
  const job = await deferred(context, "gui_show_path -cross_hier -from " + endpoint(from) + " -through " + via + " -to " + endpoint(to));
  await wait(context, job);
  const paint = await until(() => paints.find(p => p.mode === "cross-hierarchy-path" && p.path), "deferred path paint");
  report.joinToPaintMs = paint.received - report.joinStarted;
  report.cold = job;
  assert.ok(report.joinToPaintMs > 0 && paint.nodes >= 50 && paint.nodes < 512);
  assert.equal(paint.provider, report.provider);
  assert.deepEqual(calls(server, "design.traceSubgraph").map(req => [req.queryKind, req.crossHierarchy, req.throughCount]),
    [["path", true, 1]]);
  assert.ok(await page.evaluate(to => ["g25", to.canonicalId].every(name => window.largeProbe.graph().nodes.some(node =>
    node.label === name && JSON.stringify(node.hierarchyPath) === JSON.stringify(to.occurrencePath))), to));
  await until(() => context.shell.controls.find(e => e.event === "job.completed" && e.requestId === job.id), "path SSE");
  assertLazy(server);
  assert.ok(!report.diagnostics.some(row => row.code === "provider.budget-exceeded"));
  await checkCold(report, page);
}

async function unknownIntent(context) {
  const { page, server, shell } = context;
  const job = await deferred(context, "gui_focus cell:does_not_exist -fanin 2 -fanout 2");
  await assert.rejects(wait(context, job), { code: "OBJECT_NOT_FOUND" });
  const failed = await until(() => shell.controls.find(e => e.event === "job.failed" && e.requestId === job.id), "failed job SSE");
  assert.equal(failed.code, "OBJECT_NOT_FOUND");
  assert.match(await page.locator("#workspaceMode").innerText(), /Search-first/);
  if (!await page.locator("#hierarchyTab").isVisible()) await page.locator("#toggleNavigatorButton").click();
  await page.locator("#hierarchyTab").click();
  assert.ok(await page.locator("#moduleHierarchySummary").isVisible());
  const { details, rows } = await verifyLog(context, "OBJECT_NOT_FOUND");
  assert.equal(details.operation, "workbench.intent");
  assert.equal(details.commandRequestId, job.id);
  assert.ok(details.error?.stack);
  assert.equal(rows.filter(r => r.details?.code === "OBJECT_NOT_FOUND").length, 1);
  assertLazy(server);
}

const failures = [];
for (const [name, execute, expectedFailure] of [
  ["missing-intent", unknownIntent, "OBJECT_NOT_FOUND"],
  ["bootstrap-path", bootstrapPath],
  ["bootstrap", bootstrap]
]) {
  try { await scenario(name, "mock", execute, { expectedFailure }); }
  catch (error) { failures.push(error); }
}
if (failures.length) throw new AggregateError(failures, "Cold bootstrap failed");
