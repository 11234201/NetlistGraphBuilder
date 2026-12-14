import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { feedbackBuses } from "../helpers/feedback_buses.js";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `module feedback(input clk, input [7:0] a, output [7:0] y, output q);
  DFF r(.D(q), .CLK(clk), .Q(q));
  assign y = a;
endmodule`;

// Keep the real Worker and scene compilation. Only the browser's outbound
// structured-clone boundary fails, and only for the selected request.
function injectCloneFailure() {
  const send = self.postMessage.bind(self);
  let fault;
  self.addEventListener("message", ({ data }) => {
    if (data.request?.kind === "workspace") fault = data.testFault;
  });
  self.postMessage = function sendWorkspaceReply(data, ...args) {
    if (fault && (data.result?.graph || fault === "all" && Object.hasOwn(data, "chunk"))) {
      const error = new DOMException("Failed to execute 'postMessage' on 'DedicatedWorkerGlobalScope': " +
        "Data cannot be cloned, out of memory.", "DataCloneError");
      // Some Chromium builds omit the stack on a constructed DOMException.
      if (!error.stack) Error.captureStackTrace(error);
      throw error;
    }
    return send(data, ...args);
  };
}

async function selectMode(page, mode, fault) {
  await page.evaluate(fault => { window.transferProbe = { fault, attempts: [], chunks: 0 }; }, fault);
  const target = page.locator("#netlistConnectionModeSelect");
  for (const menu of await target.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await target.selectOption(mode);
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
}

// Optional real memory regression. The unmodified v1.10.0 Worker fails at
// postMessage on this design in Chromium. No interception or fault injection.
async function largeWhole({ browser, url }) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  const design = feedbackBuses(88, 64, "pipeline_stage_register_".repeat(12));
  await page.locator("#fileInput").setInputFiles({ name: "feedback.v", mimeType: "text/plain", buffer: Buffer.from(design) });
  await page.locator("#schematicMount .search-first-empty").waitFor({ timeout: 60000 });
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
  await page.locator("#wholeViewButton").click();
  await page.waitForFunction(() => document.querySelector("#schematicMount canvas") ||
    /failed/i.test(document.querySelector("#statusBar").textContent), null, { timeout: 120000 });
  const status = await page.locator("#statusBar").innerText();
  assert.match(status, /Ready \(AnchorLayered\)/);
  await page.locator("#wholeViewButton.is-active").waitFor();
  await page.locator("#schematicMount canvas").first().waitFor();
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Whole rendered 88 feedback buses with 5,632 registers in Chromium.");
}

// Exercise the reverse direction on a real routed graph without clone
// interception. An empty override is enough to reproduce the upload failure.
async function largeAdjustment({ browser, url }) {
  const page = await browser.newPage();
  const entry = new URL(url);
  entry.searchParams.set("debug", "1");
  await page.goto(entry.href);
  await page.locator("#schematicMount svg").waitFor();
  const result = await page.evaluate(async source => {
    const { parseVerilog } = await import("/src/parser/verilogParser.js");
    const { getLayoutProvider } = await import("/src/layout/layoutProvider.js");
    const { createWorkspaceComputeRuntime } = await import("/src/domains/netlist/workspace_compute_runtime.js");
    const compute = createWorkspaceComputeRuntime(() => new Worker("/src/app/workspace_compute_controller.js", { type: "module" }));
    const moduleLibrary = parseVerilog(source).modules;
    const presentationPolicy = { connectionMode: "bus" };
    try {
      const { autoGraph } = await compute.build({ moduleLibrary, module: moduleLibrary[0], layoutProvider: getLayoutProvider(),
        artifactIdentity: { documentId: "feedback", sourceRevision: 1, sessionId: "single" }, presentationPolicy, viewMode: "whole" });
      const { graph } = await compute.adjust({ autoGraph, nodePositions: new Map(), presentationPolicy });
      const counts = g => [g.nodes.length, g.edges.length, g.wireRoutes.length];
      return { before: counts(autoGraph), after: counts(graph), status: graph.layoutStatus };
    } finally { compute.dispose(); }
  }, feedbackBuses(88, 64, "pipeline_stage_register_".repeat(12)));
  assert.equal(result.status, "routed");
  assert.ok(result.before[0] > 5632 && result.before[2] > 0);
  assert.deepEqual(result.after, result.before);
  await page.close();
  console.log("Whole and Adjust retained all nodes, edges and routes on 5,632 registers.", result);
}

async function transferFailure({ browser, url }) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.context().route("**/src/app/workspace_compute_controller.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `(${injectCloneFailure})();\n${await response.text()}` });
  });
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(data, ...args) {
      const probe = window.transferProbe;
      if (!probe || data?.request?.kind !== "workspace") return send.call(this, data, ...args);
      // The first outbound attempt can contain a read-only Map proxy. Count
      // only requests accepted by the Worker, after the normal conversion.
      const sent = send.call(this, { ...data, testFault: probe.fault }, ...args);
      probe.attempts.push(data.request.provider);
      this.addEventListener("message", event => {
        if (event.data.id === data.id && Object.hasOwn(event.data, "chunk")) probe.chunks++;
      });
      return sent;
    };
  });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({ name: "feedback.v", mimeType: "text/plain", buffer: Buffer.from(source) });
  const bus = page.locator('#schematicMount .edge[data-bus-width="8"]');
  await bus.first().waitFor({ state: "attached" });
  await page.locator('#schematicMount [data-node-id="cell:r"]').waitFor({ state: "attached" });
  const busCount = await bus.count();
  await selectMode(page, "bits");
  await page.waitForFunction(() => document.querySelectorAll("#schematicMount .node").length >= 16);
  await page.evaluate(() => { window.previousSvg = document.querySelector("#schematicMount svg"); });

  await selectMode(page, "bus", "all");
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const row = page.locator("#processLogList li.level-error");
  await row.waitFor();
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bits");
  assert.equal(await page.evaluate(() => window.previousSvg === document.querySelector("#schematicMount svg")), true);
  assert.deepEqual(await page.evaluate(() => window.transferProbe.attempts), ["native-layered"]);
  await row.locator("summary").click();
  const details = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(details.operation, "render.mount");
  assert.equal(details.code, "render.mount-failed");
  assert.equal(details.outcome, "retained-workspace");
  assert.equal(details.provider, "native-layered");
  assert.equal(details.view, "single");
  assert.equal(details.moduleName, "feedback");
  assert.equal(details.connectionMode, "bus");
  assert.ok(details.jobId && details.sessionId && details.documentId && Number.isInteger(details.documentRevision));
  assert.equal(details.error.name, "DataCloneError");
  assert.match(details.error.message, /out of memory/i);
  assert.match(details.error.stack, /sendWorkspaceReply/);
  assert.equal(details.error.diagnostic.operation, "worker.reply");
  assert.equal(details.error.diagnostic.chunkIndex, 0);
  assert.equal(details.error.diagnostic.initialError.name, "DataCloneError");
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(log.filter(entry => entry.level === "error").map(entry => entry.details), [details]);
  assert.ok(!log.some(entry => entry.details?.code === "layout.provider-failed"));
  await page.locator("#toggleProcessLogButton").click();

  // Retry the same transition on a fresh Worker. Reject the large response
  // again but allow the individual messages to reach the real receiver.
  await selectMode(page, "bus", "result");
  await bus.first().waitFor({ state: "attached" });
  assert.equal(await bus.count(), busCount);
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
  const probe = await page.evaluate(() => window.transferProbe);
  assert.deepEqual(probe.attempts, ["native-layered"]);
  assert.ok(probe.chunks > 0);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  assert.equal(await row.count(), 1);
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Whole feedback bus, Worker reply failure, Log/JSONL, retained view and chunked retry passed.");
}

await runBrowserTest(process.argv.includes("--large-adjust") ? largeAdjustment :
  process.argv.includes("--large") ? largeWhole : transferFailure,
  { root, chromium, executablePath: process.env.NGB_CHROME });
