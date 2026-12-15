import assert from "node:assert/strict";
import { changeSetting, importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

// Two compact ports and one alias fit exactly. Another output overflows
// collection. Repetition uses six bit ports and one wiring record, then
// needs an eighth record (the derived load) when indexing the query.
const exact = "(input [1:0] a, output [1:0] y); assign y=a; endmodule";
const fanout = "(input [1:0] a, output [1:0] y,z); assign y=a; assign z=a; endmodule";
const repeat = "(input [1:0] a, output [3:0] y); assign y={2{a}}; endmodule";

async function smallBudget(page, maximumRecords) {
  // Change only the policy in this browser context, including its Workers.
  await page.context().route("**/src/netlist/signal_interval_index.js", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const field = /maximumRecords:\s*\d+/g;
    assert.equal(source.match(field)?.length, 1);
    await route.fulfill({ response, body: source.replace(field, "maximumRecords: " + maximumRecords) });
  });
}

async function inspectWire(page, mount, scope, stage) {
  const paths = mount.locator('.edge[data-net]:not([data-net^="bus-"]) .wire-hit-area');
  await paths.first().waitFor({ state: "attached" });
  const point = await paths.evaluateAll(items => {
    for (const path of items) {
      for (const fraction of [0.5, 0.25, 0.75]) {
        const { x, y } = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(path.getScreenCTM());
        if (document.elementFromPoint(x, y)?.closest(".edge") === path.closest(".edge")) {
          return { x, y, net: path.closest(".edge").dataset.net };
        }
      }
    }
  });
  assert.ok(point, "Expected a visible wire in " + scope);
  await page.mouse.click(point.x, point.y);
  const summary = page.locator("#selectionDetails [data-inspector-summary]");
  await summary.locator(".inspector-object-scope").filter({ hasText: scope }).waitFor();
  const stats = await summary.locator("dt").evaluateAll(rows =>
    Object.fromEntries(rows.map(row => [row.innerText, row.nextElementSibling.innerText])));
  assert.equal(stats.Coverage, stage ? "partial" : "complete", JSON.stringify({ scope, point, stats }));
  assert.equal(stats["Interval records"], stage === "collection" ? "Collection limit reached"
    : stage === "query" ? "Query limit reached" : undefined);
  return point.net;
}

async function load(page, source) {
  // Drop the startup example, which is also subject to this test's small limit.
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  await page.locator("#clearProcessLogButton").click();
  await page.locator("#closeProcessLogButton").click();
  await importDesign(page, "connections.v", source);
  await page.locator("#statusBar").filter({ hasText: "Loaded connections.v:" }).waitFor();
  await page.locator("#fitButton").click();
}

async function verify({ page, mount }, stage, maximumRecords) {
  const collection = stage === "collection";
  await load(page, "module alpha" + (collection ? fanout : exact) + "\nmodule beta" + (collection ? exact : repeat));
  await inspectWire(page, mount, "Single · alpha", collection && stage);
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();

  const left = () => inspectWire(page, page.locator("#leftSchematicMount"), "A · Compare · alpha", collection && stage);
  const right = () => inspectWire(page, page.locator("#rightSchematicMount"), "B · Compare · beta", !collection && stage);
  await left();
  const net = await right();
  await left();
  assert.equal(await right(), net);
  await verifyLog(page, stage, maximumRecords, collection ? [null, "left"] : ["right"], net);
}

async function directBit({ page, mount }, stage, maximumRecords) {
  // A directly indexed bit can already have an edge even if derived wiring
  // evidence is incomplete. Exercise that path separately from a merged bus.
  await load(page, "module beta" + repeat);
  const mode = page.locator("#netlistConnectionModeSelect");
  await changeSetting(mode, async () => {
    await mode.selectOption("bits");
    await mount.locator('[data-kind="input"][data-label="a[1]"]').waitFor();
  });
  await page.locator("#fitButton").click();
  const net = await inspectWire(page, mount, "Single · beta", stage);
  assert.match(net, /^[ay]\[\d+\]$/);
  await verifyLog(page, stage, maximumRecords, [null], net);
}

async function verifyLog(page, stage, maximumRecords, sides, net) {
  const collection = stage === "collection";
  const { visible, entries } = await readFailureLog(page, "warning", "Interval record limit reached", sides.length);
  const exported = entries.filter(entry => entry.details?.recordBudget);
  assert.deepEqual(exported.map(entry => entry.details), visible);
  assert.deepEqual(visible.map(item => item.side), sides);
  for (const { phase, level, details } of exported) {
    assert.equal(level, "warning");
    assert.equal(phase, collection ? "graph" : "navigation");
    assert.equal(details.moduleName, collection ? "alpha" : "beta");
    assert.equal(details.view, details.side ? "compare" : "single");
    assert.ok(details.documentId && details.documentRevision != null && details.outcome);
    assert.equal(details.operation, collection ? "netlist.connections.resolve" : "netlist.signal-query");
    assert.equal(details.code, collection ? "netlist.connections-partial" : "interval.record-limit");
    assert.deepEqual(details.recordBudget, { stage, maximumRecords, acceptedRecords: maximumRecords, demandAtLeast: maximumRecords + 1 });
    if (collection) {
      assert.ok(details.diagnostics.some(item => item.code === "interval.record-limit"));
    } else {
      assert.equal(details.sessionId, details.side ? "compare:right" : "single:primary");
      assert.equal(details.partial, true);
      assert.equal(details.netName, net);
    }
  }
}

function scenario(stage, maximumRecords, check = verify) {
  return { setup: page => smallBudget(page, maximumRecords), run: context => check(context, stage, maximumRecords) };
}

await runInspectorCases(scenario("collection", 3), scenario("query", 7), scenario("query", 7, directBit));
console.log("Connection record limits passed in Single, Compare, Inspector, Log details and JSONL.");
