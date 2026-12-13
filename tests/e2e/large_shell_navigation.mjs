import assert from "node:assert/strict";
import { literal, until } from "./large_shell_probe.mjs";

export const calls = (server, method) => server.requests().filter(row => row.method === method);

export function assertLazy(server) {
  const hierarchy = calls(server, "design.getHierarchy");
  assert.ok(hierarchy.some(call => call.depth === 1 && !call.parentOccurrencePath?.length), "Missing root directory read");
  assert.ok(hierarchy.every(call => call.depth === 1), "Found a recursive hierarchy read");
  assert.ok(calls(server, "design.getModuleGraph").every(row => row.includeLeafCells === false),
    "Only explicitly hierarchy-only module requests are allowed");
}

export async function submit({ run }, command) {
  const started = performance.now();
  const id = await run(command);
  const returnMs = performance.now() - started;
  assert.match(id, /^[\w:.\-]{1,128}$/);
  return { id, started, returnMs };
}

export async function wait({ run }, job) {
  const committed = await run("dict get [::ngb::WaitJob " + literal(job.id) + " 60000] status");
  assert.equal(committed, "committed");
}

export async function focused(context, job, root) {
  await wait(context, job);
  const paint = await until(() => context.paints.find(p => p.received > job.started &&
    p.mode === "focused" && p.roots?.includes(root)), "focused " + root);
  assert.equal(paint.provider, context.report.provider);
  assert.ok(paint.nodes > 0 && paint.nodes < 512);
  assert.ok(await context.page.evaluate(id => window.largeProbe.graph().nodes.some(node =>
    node.id === id || "cell:" + node.ref?.instance === id), root), "Root missing from painted ROI");
  job.paintMs = paint.received - job.started;
  return paint;
}

export async function verifyLog({ page, pairToken, secret }, code) {
  const panel = page.locator("#processLogList");
  if (!await panel.isVisible()) await page.locator("#toggleProcessLogButton").click();
  const row = await until(async () => {
    const index = await panel.locator("li").evaluateAll((rows, code) => rows.findIndex(row => {
      try { return JSON.parse(row.querySelector("pre")?.textContent || "null")?.code === code; }
      catch { return false; }
    }), code);
    return index >= 0 ? panel.locator("li").nth(index) : null;
  }, "Process Log entry " + code);
  if (!await row.locator("details").evaluate(details => details.open)) await row.locator("summary").click();
  const details = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(details.code, code);
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let jsonl = "";
  for await (const chunk of await (await pending).createReadStream()) jsonl += chunk;
  assert.ok(secret && pairToken, "Credential sentinels must be available");
  assert.ok(!jsonl.includes(secret), "Provider credential present in JSONL");
  assert.ok(!jsonl.includes(pairToken), "Pairing credential present in JSONL");
  assert.ok(!jsonl.includes("NGB_PROVIDER_TOKEN"), "Provider environment variable in JSONL");
  assert.ok(!jsonl.includes("module hotspot("), "Synthetic source present in JSONL");
  // The navigation log may legitimately say "Opened module soc_opt_demo".
  // Match a declaration (including parameterized modules) or a body fragment.
  assert.ok(!jsonl.includes("input [8*LANE_COUNT-1:0] a, b") && !jsonl.includes("endmodule"),
    "Yosys source fragment present in JSONL");
  assert.ok(!/module\s+(?:soc_opt_demo|core_pipe_large|lane_control)\s*(?:#\s*)?\(/.test(jsonl),
    "Yosys source declaration present in JSONL");
  const rows = jsonl.split("\n").filter(Boolean).map(JSON.parse);
  assert.ok(rows.some(row => JSON.stringify(row.details) === JSON.stringify(details)), "Log and JSONL must match");
  await page.locator("#closeProcessLogButton").click();
  return { details, rows };
}
