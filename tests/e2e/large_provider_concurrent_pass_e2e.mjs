import assert from "node:assert/strict";
import { cmd, displayed, scenario, until, whole } from "./large_shell_probe.mjs";
import { assertLazy, calls, focused, submit, verifyLog } from "./large_shell_navigation.mjs";
import { gestures } from "./large_shell_gestures.mjs";

const yosys = process.argv.includes("--yosys");
const holdMs = 2000;
const revision = yosys ? 6 : 1;

await scenario("concurrent-pass", yosys ? "yosys" : "mock", async context => {
  const { open, run, page, server, report, paints } = context;
  await open();
  const live = page.locator(".live-provider-status");
  const refresh = live.getByRole("button", { name: "Refresh design", exact: true });
  const root = "cell:g60";
  if (yosys) {
    // The v1.0 Yosys adapter has no lazy reads, STA or provider.state events.
    await whole(context, 2001);
  } else {
    const job = await submit(context, "gui_focus " + root + " -fanin 60 -fanout 60");
    const paint = await focused(context, job, root);
    assert.ok(paint.nodes >= 121);
    const reads = calls(server, "timing.getOverlay").length;
    await live.getByRole("button", { name: "Refresh timing", exact: true }).click({ timeout: 5000 });
    await until(() => calls(server, "timing.getOverlay").length > reads, "initial timing");
    await displayed(page, revision);
    report.slackBeforePass = Number(await run("dict get [lindex [dict get [" + cmd + " timing show g0/Y] result] 0] slack"));
    assert.equal(report.slackBeforePass, -0.12);
  }
  const old = await page.locator("#schematicMount > *").first().elementHandle();
  const current = await page.evaluateHandle(() => window.largeProbe.graph());
  const started = performance.now();
  report.holdMs = holdMs;
  let pass;
  if (yosys) {
    assert.equal(await run("set ::busy [qa_pass opt " + holdMs + " 1]\ndict get [qa_wait_owner $::busy started] event"), "control.started");
  } else {
    pass = server.runPass("opt").then(rev => ({ rev }), error => ({ error }));
    await until(async () => (await live.innerText()).includes("EDA busy (opt)"), "busy notification", holdMs);
  }
  await gestures(context, { duration: holdMs * 0.8, click: false, during: async () => {
    await refresh.click();
    await until(() => report.diagnostics.some(row => row.code === "provider.busy"), "busy warning", holdMs);
    report.busyResponseMs = performance.now() - started;
    await displayed(page, revision);
    assert.ok(await old.evaluate(el => el.isConnected), "Busy read removed the drawing");
    assert.ok(await current.evaluate(graph => graph === window.largeProbe.graph()), "Busy read changed the graph");
  } });
  const result = yosys ? { rev: Number(await run("dict get [qa_wait_owner $::busy] result sourceRevision")) } : await pass;
  if (result.error) throw result.error;
  assert.equal(result.rev, revision + 1);
  report.available = result.rev;
  await until(async () => (await live.innerText()).includes("revision " + result.rev + " available"), "revision notice");
  await displayed(page, revision);
  if (!yosys) {
    await until(async () => (await live.innerText()).includes("Stale timing"), "stale timing notice");
    assert.equal(await run("llength [dict get [" + cmd + " timing show g0/Y] result]"), "0", "Stale STA must not be effective");
    assert.ok(!calls(server, "design.traceSubgraph").some(req => req.revision === result.rev));
  }
  const { details, rows } = await verifyLog(context, "provider.busy");
  assert.equal(details.operation, "provider.request");
  assert.equal(details.providerMethod, "design.getInfo");
  assert.ok(details.requestId && details.documentId && details.error?.stack);
  assert.equal(details.documentRevision, revision);
  assert.equal(details.error.cause?.data?.code, "PROVIDER_BUSY");
  assert.deepEqual(rows.filter(r => r.details?.code === "provider.busy").map(r => r.level), ["warning"]);
  const before = paints.at(-1).sequence;
  await refresh.click();
  await displayed(page, result.rev);
  report.refreshed = result.rev;
  if (!yosys) {
    const refreshed = await until(() => paints.find(p => p.sequence > before && p.mode === "focused" &&
      p.revision === result.rev && p.roots?.includes(root)), "current ROI refresh");
    assert.ok(refreshed.nodes >= 121 && refreshed.nodes < 512);
    assert.equal(refreshed.provider, report.provider);
    assert.equal(calls(server, "design.traceSubgraph").filter(req => req.revision === result.rev).length, 1);
    assertLazy(server);
  }
  assert.ok(report.gestures.frameP95Ms < 20, "Frame interval reached 20 ms while busy");
}, { mock: { passHoldMs: holdMs } });
