import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest, createOfflineReleaseTestServer } from "./browser_test_session.mjs";
import { debugEditingUrl } from "./debug_editing_helpers.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = "module top(input a,output y); BUF u(.A(a),.Y(y)); endmodule\n" +
  "module peer(input a,output y); BUF v(.A(a),.Y(y)); endmodule";
const file = (name, value) => ({ name, mimeType: "text/plain", buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [], queue = [], pending = new Map();
  let sequence = 0;
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/app/state_commands_controller.js", async route => {
    const response = await route.fetch();
    const script = await response.text();
    const marker = "function updateSingleOverrides(update) {";
    assert.ok(script.includes(marker));
    await route.fulfill({ response, body: script.replace(marker, `${marker}
      if (globalThis.failNextSizeEdit) {
        globalThis.failNextSizeEdit = false;
        throw new Error("Injected size override failure", { cause: new Error("original override failure") });
      }`) });
  });
  // Exercise the real page command boundary and its logger with a deterministic host queue.
  await page.route("**/__ngb/workbench", async route => {
    const body = route.request().postDataJSON();
    let response = {};
    if (body.op === "join") response = { page: "p1", resume: "debug-test", connection: "c1" };
    else if (body.op === "poll") response = { job: queue.shift() };
    else if (body.op === "grant") response = { granted: true };
    else if (body.op === "ack") {
      pending.get(body.id)?.(body);
      pending.delete(body.id);
    }
    await route.fulfill({ json: response });
  });
  async function command(name, args = [], opts = {}) {
    const id = `debug:${++sequence}`;
    let timer;
    try {
      return await Promise.race([
        new Promise(resolve => { pending.set(id, resolve); queue.push({ id, name, args, opts }); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Command timed out: ${name}`)), 15000); })
      ]);
    } finally { clearTimeout(timer); }
  }
  async function click(selector) {
    const control = page.locator(selector);
    for (const menu of await control.locator("xpath=ancestor::details").all())
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    await control.click();
  }
  async function downloadedText(selector) {
    const pendingDownload = page.waitForEvent("download");
    await click(selector);
    let text = "";
    for await (const chunk of await (await pendingDownload).createReadStream()) text += chunk.toString("utf8");
    return text;
  }
  const save = async () => JSON.parse(await downloadedText("#saveGoldenButton"));
  const ordinary = new URL(url);
  ordinary.hash = "ngb=debug-tests";
  await page.goto(ordinary.href);
  await page.locator("#remotePageLabel").filter({ hasText: "p1" }).waitFor();
  await page.locator("#fileInput").setInputFiles(file("debug.v", source));
  const cell = page.locator('#schematicMount [data-node-id="cell:u"]');
  await cell.waitFor();
  assert.equal(await page.locator("[data-debug-editing]").isVisible(), false);
  assert.equal(await page.locator("#adjustLayoutButton").isDisabled(), true);
  assert.equal(await page.locator("#saveGoldenDiagnosticsButton").isVisible(), false);
  await page.waitForFunction(() => !document.querySelector("#saveGoldenButton").disabled);
  const ordinaryGolden = await save();
  for (const key of ["edges", "quality", "diff", "svgSnapshot"]) assert.equal(Object.hasOwn(ordinaryGolden, key), false);
  assert.ok((await command("golden save")).result.text);
  const goldenRejected = await command("golden save", [], { diagnostics: true });
  assert.equal(goldenRejected.error.code, "DEBUG_REQUIRED");
  assert.equal(await page.locator('[id^="wireSpacing"]').count(), 0);
  await cell.click();
  assert.equal(await page.locator('[data-inspector-tab="adjust"]').count(), 0);
  for (const [name, args] of [["adjust mode", ["on"]], ["adjust size", ["cell:u", "125", "65"]]])
    assert.equal((await command(name, args)).error.code, "DEBUG_REQUIRED");
  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: /Compare ready/ }).waitFor();
  assert.equal((await command("adjust move", ["cell:u", "100", "100"], { side: "A" })).error.code, "DEBUG_REQUIRED");
  const rejected = await command("adjust size", ["cell:v", "125", "65"], { side: "B" });
  assert.equal(rejected.error.code, "DEBUG_REQUIRED");
  const before = await page.locator("#compareMount").innerHTML();
  await command("adjust mode", ["on"]);
  assert.equal(await page.locator("#compareMount").innerHTML(), before);

  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await click("#toggleProcessLogButton");
  const entry = page.locator("#processLogList li").filter({ hasText: rejected.id }).last();
  await entry.locator("summary").click();
  const details = JSON.parse(await entry.locator("details[open] pre").innerText());
  assert.equal(details.code, "DEBUG_REQUIRED");
  assert.equal(details.operation, "adjust size");
  assert.equal(details.side, "B");
  assert.ok(details.documentId);
  assert.match(details.error.stack, /requireEnabled/);
  const rows = (await downloadedText("#exportProcessLogButton")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.filter(row => row.details?.requestId === rejected.id).map(row => row.details), [details]);
  const goldenEntry = page.locator("#processLogList li").filter({ hasText: goldenRejected.id }).last();
  await goldenEntry.locator("summary").click();
  const goldenDetails = JSON.parse(await goldenEntry.locator("details[open] pre").innerText());
  assert.equal(goldenDetails.operation, "golden save");
  assert.equal(goldenDetails.code, "DEBUG_REQUIRED");
  assert.ok(goldenDetails.documentId);
  assert.match(goldenDetails.error.stack, /requireEnabled/);
  assert.deepEqual(rows.filter(row => row.details?.requestId === goldenRejected.id).map(row => row.details), [goldenDetails]);
  await click("#closeProcessLogButton");
  await click("#exitCompareButton");
  await cell.waitFor();

  await page.goto(debugEditingUrl(url));
  await cell.waitFor();
  assert.equal(await page.locator("[data-debug-editing]").isVisible(), true);
  assert.equal(await page.locator("#adjustLayoutButton").isEnabled(), true);
  assert.equal(await page.locator("#saveGoldenDiagnosticsButton").getAttribute("hidden"), null);
  const remoteDiagnostics = await command("golden save", [], { diagnostics: true });
  assert.equal(remoteDiagnostics.error, undefined);
  const debugGolden = JSON.parse(remoteDiagnostics.result.text);
  assert.ok(debugGolden.edges.length);
  assert.ok(debugGolden.diff.quality.candidate);
  assert.equal(Object.hasOwn(debugGolden.diff, "sameLevelOrderChanges"), false);
  assert.equal(Object.hasOwn(debugGolden, "quality"), false);
  assert.match(debugGolden.svgSnapshot, /<svg/);
  await page.evaluate(() => {
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (!this.download.endsWith("-diagnostics.json")) return original.call(this);
      HTMLAnchorElement.prototype.click = original;
      throw new Error("Injected Golden diagnostics download failure", { cause: new Error("original download cause") });
    };
    document.querySelector("#saveGoldenDiagnosticsButton").click();
  });
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await click("#toggleProcessLogButton");
  const diagnosticFailure = page.locator("#processLogList li").filter({ hasText: "Injected Golden diagnostics download failure" }).last();
  await diagnosticFailure.locator("summary").click();
  const diagnosticDetails = JSON.parse(await diagnosticFailure.locator("details[open] pre").innerText());
  assert.equal(diagnosticDetails.operation, "export-golden");
  assert.equal(diagnosticDetails.code, "golden.export-failed");
  assert.equal(diagnosticDetails.diagnostics, true);
  assert.ok(diagnosticDetails.documentId);
  assert.match(diagnosticDetails.error.stack, /Injected Golden/);
  assert.equal(diagnosticDetails.error.cause.message, "original download cause");
  const diagnosticRows = (await downloadedText("#exportProcessLogButton")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(diagnosticRows.filter(row => row.details?.operation === "export-golden" && row.details?.diagnostics).map(row => row.details), [diagnosticDetails]);
  await click("#closeProcessLogButton");
  assert.equal((await command("adjust size", ["cell:u", "125", "65"])).error.code, "ADJUST_DISABLED");
  await page.locator("#adjustLayoutButton").click();
  const beforeDrag = await save();
  await click("#fileMenu > summary");
  const dragBox = await cell.boundingBox();
  await page.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dragBox.x + dragBox.width / 2 + 64, dragBox.y + dragBox.height / 2 + 32, { steps: 3 });
  assert.equal(await page.locator("#canvas").evaluate(element => element.classList.contains("is-node-dragging")), true);
  assert.equal((await command("adjust mode", ["off"])).error, undefined);
  assert.equal(await page.locator("#canvas").evaluate(element => element.classList.contains("is-node-dragging")), false);
  await page.mouse.up();
  assert.equal((await command("adjust mode", ["on"])).error, undefined);
  assert.deepEqual((await save()).nodes, beforeDrag.nodes);
  await click("#fileMenu > summary");
  // Hold just this pointer-up calculation. Escape must physically stop the
  // Worker, clear the preview and retain the original presentation and data.
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    globalThis.adjustProbe = { original: document.querySelector("#schematicMount").firstElementChild };
    Worker.prototype.postMessage = function(payload, ...rest) {
      if (payload?.requestChunk?.index !== 0) return send.call(this, payload, ...rest);
      Worker.prototype.postMessage = send;
      const terminate = this.terminate.bind(this);
      globalThis.adjustProbe.sent = true;
      this.terminate = () => { globalThis.adjustProbe.terminated = true; terminate(); };
    };
  });
  const releaseBox = await cell.boundingBox();
  await page.mouse.move(releaseBox.x + releaseBox.width / 2, releaseBox.y + releaseBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(releaseBox.x + releaseBox.width / 2 + 40, releaseBox.y + releaseBox.height / 2 + 30, { steps: 3 });
  await page.mouse.up();
  await page.waitForFunction(() => globalThis.adjustProbe.sent);
  const adjustActivity = page.locator("#workspaceActivities .workspace-activity-pill:visible")
    .filter({ hasText: /Rerouting adjusted node/ });
  await adjustActivity.waitFor();
  // The rejected adjust command above can leave the log drawer on top.
  const logToggle = page.locator("#toggleProcessLogButton");
  if (await logToggle.getAttribute("aria-expanded") === "true") {
    await page.keyboard.press("Escape");
    assert.equal(await logToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => Boolean(globalThis.adjustProbe.terminated)), false);
  }
  await page.keyboard.press("Escape");
  await adjustActivity.waitFor({ state: "hidden" });
  assert.ok(await page.evaluate(() => globalThis.adjustProbe.terminated &&
    document.querySelector("#schematicMount").firstElementChild === globalThis.adjustProbe.original));
  assert.deepEqual((await save()).nodes, beforeDrag.nodes);
  await click("#fileMenu > summary");
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function failAdjustment(data, ...rest) {
      if (!data.requestChunk) return send.call(this, data, ...rest);
      Worker.prototype.postMessage = send;
      throw new DOMException("Injected adjustment clone failure", "DataCloneError");
    };
  });
  const failedMove = await command("adjust move", ["cell:u", "100", "100"]);
  assert.ok(failedMove.error);
  assert.ok(await page.evaluate(() => document.querySelector("#schematicMount").firstElementChild === globalThis.adjustProbe.original));
  if (await logToggle.getAttribute("aria-expanded") !== "true") await click("#toggleProcessLogButton");
  const failedEntry = page.locator("#processLogList li").filter({ hasText: failedMove.id }).last();
  await failedEntry.locator("summary").click();
  const moveDetails = JSON.parse(await failedEntry.locator("details[open] pre").innerText());
  assert.equal(moveDetails.operation, "adjust move");
  assert.equal(moveDetails.error.name, "DataCloneError");
  assert.equal(moveDetails.error.diagnostic.operation, "worker.request");
  assert.equal(moveDetails.error.diagnostic.chunkIndex, 0);
  const moveRows = (await downloadedText("#exportProcessLogButton")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(moveRows.filter(row => row.details?.requestId === failedMove.id).map(row => row.details), [moveDetails]);
  await click("#closeProcessLogButton");
  await cell.click();
  await page.locator('[data-inspector-tab="adjust"]').click();
  const shape = cell.locator(".node-shape");
  const initialWidth = await shape.evaluate(element => element.getBBox().width);
  const widthInput = page.locator("#nodeWidthInput");
  await widthInput.selectText();
  await widthInput.pressSequentially("125");
  assert.equal(await widthInput.inputValue(), "125", "typing a dimension must keep the original input focused");
  assert.equal(await shape.evaluate(element => element.getBBox().width), initialWidth,
    "editing the draft must leave the routed graph untouched");
  await page.locator("#nodeHeightInput").fill("65");
  await widthInput.press("Enter");
  await page.waitForFunction(before => document.querySelector("#nodeWidthInput")?.value === "125" &&
    document.querySelector("#nodeHeightInput")?.value === "65" &&
    document.querySelector('#schematicMount [data-node-id="cell:u"] .node-shape')?.getBBox().width !== before, initialWidth);
  assert.equal(await shape.evaluate(element => element.getBBox().width), 125);
  const applySize = page.getByRole("button", { name: "Apply size", exact: true });
  await widthInput.clear();
  await applySize.click();
  assert.equal(await widthInput.evaluate(input => input.validity.valueMissing), true);
  assert.equal(await cell.locator(".node-shape").evaluate(element => element.getBBox().width), 125);
  await widthInput.fill("129");
  await page.evaluate(() => { globalThis.failNextSizeEdit = true; });
  await applySize.click();
  assert.equal(await cell.locator(".node-shape").evaluate(element => element.getBBox().width), 125);
  const caption = await command("adjust property", ["cell:u", "label", "saved debug label"]);
  assert.equal(caption.error, undefined);
  await page.evaluate(async () => {
    const { registerCanvasGesture } = await import("/src/ui/canvas_gesture_lifecycle.js");
    registerCanvasGesture(document.querySelector("#canvas"), () => {
      throw new Error("Injected Adjust cancellation failure", { cause: new Error("original gesture failure") });
    });
  });
  assert.equal((await command("adjust mode", ["off"])).error.code, "COMMAND_FAILED");
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await click("#toggleProcessLogButton");
  const sizeFailure = page.locator("#processLogList li").filter({ hasText: "adjust.size-failed" });
  assert.equal(await sizeFailure.count(), 1);
  await sizeFailure.locator("summary").click();
  const sizeDetails = JSON.parse(await sizeFailure.locator("details[open] pre").innerText());
  assert.equal(sizeDetails.operation, "adjust.size");
  assert.equal(sizeDetails.view, "single");
  assert.equal(sizeDetails.nodeId, "cell:u");
  assert.equal(sizeDetails.moduleName, "top");
  assert.ok(sizeDetails.sessionId && sizeDetails.documentId);
  assert.match(sizeDetails.error.stack, /Injected size override failure/);
  assert.equal(sizeDetails.error.cause.message, "original override failure");
  const cancellation = page.locator("#processLogList li").filter({ hasText: "adjust.gesture-cancel-failed" });
  assert.equal(await cancellation.count(), 1);
  await cancellation.locator("summary").click();
  const cancellationDetails = JSON.parse(await cancellation.locator("details[open] pre").innerText());
  assert.equal(cancellationDetails.operation, "adjust.mode");
  assert.equal(cancellationDetails.view, "single");
  assert.ok(cancellationDetails.documentId);
  assert.match(cancellationDetails.error.errors[0].stack, /Injected Adjust cancellation failure/);
  assert.equal(cancellationDetails.error.errors[0].cause.message, "original gesture failure");
  const cancellationRows = (await downloadedText("#exportProcessLogButton")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(cancellationRows.filter(row => row.details?.code === "adjust.size-failed").map(row => row.details), [sizeDetails]);
  assert.equal(cancellationRows.filter(row => row.details?.error?.message === "Injected size override failure").length, 1);
  assert.deepEqual(cancellationRows.filter(row => row.details?.code === "adjust.gesture-cancel-failed").map(row => row.details), [cancellationDetails]);
  await click("#closeProcessLogButton");
  assert.equal((await command("adjust mode", ["on"])).error, undefined);

  await page.locator("#compareButton").click();
  await page.locator("#statusBar").filter({ hasText: /Compare ready/ }).waitFor();
  assert.equal((await command("adjust mode", ["off"])).error, undefined);
  assert.equal(await page.locator("#selectionDetails [data-inspector-summary]").count(), 0,
    "Adjust must leave an empty Compare Inspector empty even if Single retains a selection");
  assert.equal((await command("adjust mode", ["on"])).error, undefined);
  assert.equal(await page.locator("#nodeSizeForm").count(), 0);

  const leftShape = page.locator('#leftSchematicMount [data-node-id="cell:u"] .node-shape');
  const rightShape = page.locator('#rightSchematicMount [data-node-id="cell:v"] .node-shape');
  const leftWidth = await leftShape.evaluate(element => element.getBBox().width);
  await rightShape.click();
  await page.locator('[data-inspector-tab="adjust"]').click();
  const rightWidth = await widthInput.inputValue();
  await widthInput.fill("130");
  assert.equal((await command("adjust mode", ["off"])).error, undefined);
  assert.equal(await page.locator("#nodeSizeForm").count(), 0);
  assert.equal((await command("adjust mode", ["on"])).error, undefined);
  assert.equal(await widthInput.inputValue(), rightWidth);
  await widthInput.fill("135");
  await page.locator("#nodeHeightInput").fill("75");
  await applySize.click();
  await page.waitForFunction(() =>
    document.querySelector('#rightSchematicMount [data-node-id="cell:v"] .node-shape')?.getBBox().width === 135);
  assert.equal(await leftShape.evaluate(element => element.getBBox().width), leftWidth);
  await click("#exitCompareButton");
  await page.waitForFunction(() => !document.querySelector("#saveGoldenButton").disabled);
  const compactGolden = await save();
  const golden = JSON.parse(await downloadedText("#saveGoldenDiagnosticsButton"));
  assert.deepEqual(compactGolden.nodes, golden.nodes);
  for (const key of ["edges", "quality", "diff", "svgSnapshot"]) assert.equal(Object.hasOwn(compactGolden, key), false);
  golden.quality = golden.diff.quality.candidate; // Legacy complete-file evidence remains loadable.
  golden.diff.sameLevelOrderChanges = [{ level: 0, before: ["cell:u"], after: ["cell:u"] }];
  assert.equal(golden.nodes.find(node => node.id === "cell:u").width, 125);
  assert.equal(golden.nodes.find(node => node.id === "cell:u").height, 65);
  golden.layoutOptions.layoutPolicy.spacing.wireLanePitch = 44;

  await page.goto(url);
  await cell.waitFor();
  assert.equal(await page.locator("[data-debug-editing]").isVisible(), false);
  await page.locator("#goldenInput").setInputFiles(file("old-debug.json", golden));
  await page.locator("#statusBar").filter({ hasText: /Loaded Golden old-debug.json/ }).waitFor();
  assert.equal(await page.locator('[data-inspector-tab="adjust"]').count(), 0);
  assert.equal((await command("adjust mode", ["on"])).error.code, "DEBUG_REQUIRED");
  const restored = await save();
  assert.deepEqual(restored.nodes, golden.nodes);
  assert.equal(restored.layoutOptions.graphOverrides.nodeProperties["cell:u"].label, "saved debug label");
  assert.equal(Object.hasOwn(restored.layoutOptions.layoutPolicy.spacing, "wireLanePitch"), false);
  await click("#resetLayoutButton");
  await page.waitForFunction(width => Math.abs((document.querySelector('#schematicMount [data-node-id="cell:u"] .node-shape')?.getBBox().width ?? Infinity) - width) < 0.01,
    initialWidth);
  const reset = await save();
  assert.deepEqual(reset.layoutOptions.graphOverrides.nodeProperties, {});
  assert.notEqual(reset.nodes.find(node => node.id === "cell:u").width, 125);
  assert.deepEqual(errors, ["Injected size override failure"]);
  return { defaultEditing: "blocked", debugEditing: "passed", sizeDraftAndSubmit: "passed", cancelledDrag: "passed", compareIsolation: "passed", logDetailsAndJsonl: "passed", oldGolden: "passed", compactGolden: "passed", debugGolden: "passed", goldenRemoteGateAndFailureLog: "passed" };
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
console.log(JSON.stringify(report));
