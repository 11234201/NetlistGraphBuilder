import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { checkCompareLatency, checkInteractionFrames } from "../../tools/large_hierarchy_acceptance.mjs";
import { afterPaint, cmd, finishFrameProbe, literal, scenario, startFrameProbe } from "./large_shell_probe.mjs";
import { verifyLog } from "./large_shell_navigation.mjs";

const top = "soc_opt_demo", leaf = "lane", gate = "NAND2_X1";
const parents = ["bank_east", "bank_west"];
const mounts = ["#leftSchematicMount", "#rightSchematicMount"];
const revision = 6;

// Use a library interface so the final Yosys snapshot retains every mapped gate
// and its formal directions. No million-element Verilog file or flattened IR.
function chain(name, type, count) {
  const nand = type === gate;
  const cells = Array.from({ length: count }, (_, i) => {
    const input = i ? "n" + i : "a";
    const output = i + 1 === count ? "y" : "n" + (i + 1);
    const pins = nand ? `.A1(${input}),.A2(b),.ZN(${output})` : `.a(${input}),.b(b),.y(${output})`;
    return (i ? `wire ${input}; ` : "") + `${type} u${i}(${pins});`;
  });
  return `module ${name}(input a,b,output y);\n${cells.join("\n")}\nendmodule`;
}

function design() {
  return [
    "(* blackbox *) module NAND2_X1(input A1,A2,output ZN); endmodule",
    chain("row64", gate, 64), chain("block2k", "row64", 32),
    chain("tile64k", "block2k", 32), chain("fabric", "tile64k", 8),
    `module lane(input a,b,output y);
      wire data;
      fabric u_fabric(.a(a),.b(b),.y(data));
      NAND2_X1 u_logic(.A1(data),.A2(b),.ZN(y));
    endmodule`,
    ...parents.map(name => `module ${name}(input a,b,output y);
      wire n;
      NAND2_X1 guard_${name}(.A1(a),.A2(b),.ZN(n));
      lane u_lane(.a(n),.b(b),.y(y));
    endmodule`),
    `module soc_opt_demo(input a,b,output east,west);
      bank_east u_east(.a(a),.b(b),.y(east));
      bank_west u_west(.a(b),.b(a),.y(west));
    endmodule`
  ].join("\n");
}

// Count the actual post-ABC library cells behind each instance, reading each
// definition once from the same resident Yosys process as the browser.
async function census({ run, secret }, designId) {
  const url = await run("set ::env(NGB_PROVIDER_URL)");
  const counts = new Map(), pending = new Set();
  async function count(moduleName) {
    if (counts.has(moduleName)) return counts.get(moduleName);
    assert.ok(!pending.has(moduleName) && counts.size + pending.size < 64, "Unexpected recursive or oversized hierarchy");
    pending.add(moduleName);
    const response = await fetch(url + "/rpc", {
      method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: moduleName, method: "design.getModuleGraph", params: {
        designId, revision, moduleName, occurrencePath: [], includeLeafCells: true
      } }), signal: AbortSignal.timeout(10000)
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result?.designId, designId);
    assert.equal(result?.sourceRevision, revision);
    assert.equal(result?.canonicalId, moduleName);
    if (parents.includes(moduleName))
      assert.equal(result.cells.find(cell => cell.canonicalId === "u_lane")?.moduleName, leaf);
    if (moduleName === leaf) {
      assert.equal(result.cells.find(cell => cell.canonicalId === "u_fabric")?.moduleName, "fabric");
      const signal = (id, pin) => result.connections.find(item => item.cellId === id && item.pinId === pin)?.signal?.canonicalId;
      assert.equal(signal("u_fabric", "y"), "data");
      assert.equal(signal("u_logic", "A1"), "data");
      assert.equal(signal("u_logic", "ZN"), "y");
    }
    let total = 0;
    for (const cell of result.cells) {
      if (cell.type === gate) {
        assert.equal(cell.blackbox, true);
        total++;
      } else {
        assert.ok(cell.isHinst && !cell.blackbox, "Unexpected unmapped cell in " + moduleName);
        total += await count(cell.moduleName);
      }
    }
    counts.set(moduleName, total);
    pending.delete(moduleName);
    return total;
  }
  const expandedCells = await count(top);
  assert.equal(expandedCells, 1_048_580);
  assert.deepEqual(parents.map(parent => counts.get(parent)), [524_290, 524_290]);
  assert.equal(counts.get(leaf), 524_289);
  assert.equal(counts.get("fabric"), 524_288);
  return { designId, revision, expandedCells, gate, cellsByDefinition: Object.fromEntries(counts) };
}

const slack = { bank_east: -0.375, bank_west: 0.125 };
async function writeReport(output) {
  const text = parents.map(name => `@module ${name}
@unit ns
point at rt slack
u_lane/u_logic/ZN 1 ${1 + slack[name]} ${slack[name]}
u_lane/y 1 ${1 + slack[name]} ${slack[name]}`).join("\n");
  const file = join(output, "external.rpt");
  await writeFile(file, text + "\n");
  return file;
}

async function verifySide({ run, page }, index, parent, step) {
  const side = index ? "B" : "A";
  const data = await step("inspect-pin-" + side, () => run(`set res [dict get [${cmd} --side ${side} inspect show cell:u_logic --tab timing] result]
    set obj [dict get $res object]
    set pin [dict get $res timing pins ZN]
    set identity [list [dict get $obj side] [dict get $obj sourceRevision] [dict get $obj moduleName]]
    lappend identity [dict get $obj rootModuleName] [dict get $obj occurrencePath]
    lappend identity [dict get $pin at] [dict get $pin rt] [dict get $pin slack]`));
  const fields = data.split(" ");
  assert.deepEqual(fields.slice(0, 5), [side, String(revision), leaf, parent, "u_lane"]);
  const expected = slack[parent];
  assert.deepEqual(fields.slice(5).map(Number), [1, 1 + expected, expected]);
  const port = await step("inspect-port-" + side, () => run(`set out [dict get [${cmd} --side ${side} inspect show output:y --tab timing] result]
    list [dict get $out object rootModuleName] [dict get $out object occurrencePath] [dict get $out timing slack]`));
  assert.deepEqual(port.split(" "), [parent, "u_lane", String(expected)]);
  const node = page.locator(mounts[index] + ' [data-node-id="cell:u_logic"]');
  await page.locator(mounts[index] + ' [data-node-id="cell:u_fabric"]').waitFor();
  const label = await node.locator(".timing-badge").allTextContents();
  assert.ok(label.some(text => text.includes(expected.toFixed(3))), JSON.stringify({ side, parent, label }));
  assert.equal(await node.evaluate(el => el.classList.contains("timing-critical")), expected < 0);
  await step("select-cell-" + side, async () => {
    await node.locator(".node-shape").first().click();
    await page.locator('#selectionDetails [data-inspector-tab="timing"]').waitFor();
    await afterPaint(page);
  });
  await step("timing-tab-" + side, async () => {
    await page.locator('#selectionDetails [data-inspector-tab="timing"]').click();
    const table = page.locator("#selectionDetails .timing-table");
    await table.waitFor();
    const text = await table.innerText();
    assert.ok(text.includes("ZN") && text.includes(expected.toFixed(3)), text);
    await afterPaint(page);
  });
  return { side, rootModuleName: parent, occurrencePath: ["u_lane"], moduleName: leaf, pin: "u_logic/ZN",
    slackNs: Number(fields[7]), outputSlackNs: Number(port.split(" ")[2]), label };
}

async function verifyScopeDiagnostics(context) {
  // When stepping back to the two parents, only u_lane/y is a local pin.
  // The deep pin must match again after entering the respective child.
  const { rows } = await verifyLog(context, "timing.partial-match");
  const warnings = rows.filter(row => row.details?.code === "timing.partial-match");
  assert.equal(warnings.length, 2);
  const partial = [];
  for (const [index, side] of ["left", "right"].entries()) {
    const { level, details } = warnings.find(row => row.details.side === side);
    const moduleName = parents[1 - index];
    assert.equal(level, "warning");
    assert.equal(details.operation, "timing.match");
    assert.equal(details.moduleName, moduleName);
    assert.equal(details.sessionId, "compare:" + side);
    assert.equal(details.occurrencePath, null);
    assert.equal(details.documentRevision, revision);
    assert.equal(details.scopedRecordCount, 2);
    assert.equal(details.excludedReasons["other-named-scope"], 2);
    assert.equal(details.matchedRecordCount, 1);
    assert.equal(details.unmatchedRecordCount, 1);
    assert.equal(details.unmatchedExamples[0].point, "u_lane/u_logic/ZN");
    assert.equal(details.unmatchedExamples[0].scope, moduleName);
    partial.push({ side, moduleName, requestId: details.requestId, unmatchedPoint: details.unmatchedExamples[0].point });
  }
  assert.deepEqual(context.report.diagnostics.map(item => item.code), ["timing.partial-match", "timing.partial-match"]);
  return partial;
}

async function exercise(context) {
  const { open, page, run, report } = context;
  page.setDefaultTimeout(10000);
  report.measurement = "Milliseconds on the Node monotonic clock, including browser actionability or Tcl command receipt. Circuit count uses the live post-ABC definitions.";
  const steps = report.steps = [];
  function record(action, ms) { steps.push({ action, ms, completed: true }); }
  record("start-tcl", report.shellStartMs);
  record("launch-yosys-and-ngb", report.launchMs);
  for (const [stage, ms] of Object.entries(report.passMs)) record(stage, ms);
  async function step(action, execute) {
    const row = { action };
    steps.push(row);
    const start = performance.now();
    try {
      const result = await execute();
      row.completed = true;
      return result;
    } finally { row.ms = performance.now() - start; }
  }
  await step("pair-and-open", async () => {
    await open();
    await page.locator('#schematicMount [data-node-id="cell:u_east"]').waitFor();
    await afterPaint(page);
  });
  report.pairToReadyMs = steps.at(-1).ms;
  record("start-to-ready", performance.now() - report.shellStarted);
  report.joinToReadyMs = performance.now() - report.joinStarted;
  assert.ok(report.joinToReadyMs > 0 && report.joinToReadyMs <= report.pairToReadyMs);
  record("join-to-ready", report.joinToReadyMs);
  const designId = await step("read-paired-module", async () => {
    const result = await run(`set scope [dict get [${cmd} design info] result providerScope]
      list [dict get $scope moduleName] [dict get $scope sourceRevision] [dict get $scope designId]`);
    const [module, rev, id] = result.split(" ");
    assert.equal(module, top);
    assert.equal(Number(rev), revision);
    assert.ok(id);
    return id;
  });
  report.census = await step("verify-live-hierarchy", () => census(context, designId));
  report.timingSource = "Synthetic external report loaded through gui_load_timing";
  const file = await writeReport(context.output);
  await startFrameProbe(page);
  await step("enter-compare", async () => {
    await page.locator("#compareButton").click();
    await page.locator("#applyCompareButton").waitFor();
    await afterPaint(page);
  });
  report.rounds = [];
  for (const order of [parents, parents.toReversed()]) {
    const pair = { parents: order, sides: [] };
    report.rounds.push(pair);
    await step("choose-A", () => page.locator("#leftModuleSelect").selectOption(order[0]));
    await step("choose-B", () => page.locator("#rightModuleSelect").selectOption(order[1]));
    await step("apply-parents", async () => {
      await page.locator("#applyCompareButton").click();
      for (const [i, parent] of order.entries())
        await page.locator(mounts[i] + ' [data-node-id="cell:guard_' + parent + '"]').waitFor();
      await afterPaint(page);
    });
    for (const [index, mount] of mounts.entries()) {
      await step("enter-" + order[index], async () => {
        await page.locator(mount + ' [data-node-id="cell:u_lane"] circle[data-pin-name="a"]').first().dblclick();
        await page.locator(mount + ' [data-port-name="a"].is-selected').waitFor();
        await page.locator(mount + ' [data-node-id="cell:u_fabric"]').waitFor();
        await page.locator(mount + ' [data-node-id="cell:u_logic"]').waitFor();
        await afterPaint(page);
      });
    }
    // The browser commits before its debounced page.context reaches Tcl.
    // Query the live context on both sides before issuing a scoped write.
    for (const [index, side] of ["A", "B"].entries()) {
      const current = await step("check-scope-" + side, () => run(`set scope [dict get [${cmd} --side ${side} design info] result providerScope]
        list [dict get $scope designId] [dict get $scope sourceRevision] [dict get $scope rootModuleName] [dict get $scope occurrencePath] [dict get $scope moduleName]`));
      assert.deepEqual(current.split(" "), [designId, String(revision), order[index], "u_lane", leaf]);
    }
    if (report.rounds.length === 1) await step("import-external-report", async () => {
      assert.equal(await run("dict get [gui_load_timing " + literal(file) + "] status"), "committed");
      for (const mount of mounts) await page.locator(mount + ' [data-node-id="cell:u_logic"] .timing-badge').first().waitFor();
      await afterPaint(page);
    });
    await step("fit-both", async () => {
      await page.locator("#fitButton").click();
      await afterPaint(page);
    });
    for (const [index, parent] of order.entries())
      pair.sides.push(await verifySide(context, index, parent, step));
  }
  await finishFrameProbe(context);
  checkInteractionFrames(report.interaction);
  report.parentWarnings = await verifyScopeDiagnostics(context);
  // Two assignments include separate actions for each side, with a single
  // shared report imported after the first pair commits and reused on swap.
  report.latency = checkCompareLatency(steps);
}

export async function runYosysCompare() {
  return scenario("instance-timing-compare", "yosys", exercise, { yosysSource: design() });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runYosysCompare(); }
  catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "large-shell.instance-timing-compare",
      code: error.code || "large-shell.failed", error })));
    process.exitCode = 1;
  }
}
