import assert from "node:assert/strict";
import { MULTI_DRIVER_LIMIT_CODE, MAX_MULTI_DRIVER_EDGES } from "../../src/netlist/multi_driver_budget.js";
import { multiDriverSource } from "../helpers/multi_driver_fixture.js";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function run({ page, mount }) {
  await importDesign(page, "kept.v", "module kept(input a,output z); BUF original(.A(a),.Y(z)); endmodule");
  const cell = mount.locator('[data-node-id="cell:original"]');
  await cell.waitFor();
  const before = await mount.locator("svg").elementHandle();
  await importDesign(page, "large.v", multiDriverSource(513));
  await page.locator("#statusBar").filter({ hasText: "Multi-driver nets need 262656 edges" }).waitFor();
  assert.match(await page.locator("#statusBar").textContent(), /Check pin directions on bus/);
  assert.ok(await before.evaluate(svg => svg.isConnected));
  assert.ok(await cell.isVisible());
  const { visible, entries } = await readFailureLog(page, "error", "Multi-driver nets need", 1);
  const [details] = visible;
  assert.deepEqual(entries.filter(entry => entry.level === "error").map(entry => entry.details), visible);
  assert.equal(entries.some(entry => entry.details?.code === "layout.provider-failed"), false);
  assert.equal(details.code, MULTI_DRIVER_LIMIT_CODE);
  assert.equal(details.operation, "netlist.build-graph");
  assert.equal(details.workerPhase, "query");
  assert.equal(details.view, "single");
  assert.equal(details.recovery, "retained-previous-view");
  assert.ok(details.documentId && details.requestId && details.jobId);
  assert.match(details.error.stack, /planMultiDriverEdges/);
  assert.deepEqual(details.error.diagnostic, { moduleName: "top", maximumEdges: MAX_MULTI_DRIVER_EDGES,
    requestedEdges: 513 * 512, netCount: 1, net: "bus", driverCount: 513, loadCount: 513, edgeCount: 513 * 512 });

  // Abort at the Worker query boundary and retry on that same runtime.
  const metrics = await page.evaluate(async source => {
    const { parseVerilog } = await import("/src/parser/verilogParser.js");
    const { getLayoutProvider } = await import("/src/layout/layoutProvider.js");
    const { createWorkspaceComputeRuntime } = await import("/src/domains/netlist/workspace_compute_runtime.js");
    const moduleLibrary = parseVerilog(source).modules;
    const compute = createWorkspaceComputeRuntime(() => new Worker("/src/app/workspace_compute_controller.js", { type: "module" }));
    const base = { moduleLibrary, module: moduleLibrary[0], layoutProvider: getLayoutProvider(),
      artifactIdentity: { documentId: "test", sourceRevision: 1, sessionId: "single" }, viewMode: "search-first" };
    const cancellationMs = [];
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const controller = new AbortController();
        let requested;
        try {
          await compute.build({ ...base, signal: controller.signal, onProgress({ phase }) {
            if (phase === "query") {
              requested = performance.now();
              controller.abort();
            }
          } });
          throw new Error("Unexpected completed workspace after abort");
        } catch (error) {
          if (requested === undefined || error.name !== "AbortError") throw error;
          cancellationMs.push(performance.now() - requested);
        }
      }
      const start = performance.now();
      const result = await compute.build(base);
      return { cancellationMs, retryMs: performance.now() - start, edges: result.fullGraph.edges.length,
        visibleNodes: result.graph.nodes.length, provider: base.layoutProvider.id };
    } finally { compute.dispose(); }
  }, multiDriverSource(256));
  assert.equal(metrics.edges, 256 * 255);
  assert.equal(metrics.visibleNodes, 0);
  assert.equal(metrics.cancellationMs.length, 3);
  console.log("Worker Search-first", JSON.stringify(metrics));
  await importDesign(page, "smaller.v", multiDriverSource(4));
  await mount.locator('[data-node-id="cell:d0"]').waitFor();
  assert.equal(await cell.count(), 0);
}

await runInspectorCases({ run, timeout: 45000 });
console.log("Multi-driver rejection preserved the active canvas, original Worker error and retry path");
