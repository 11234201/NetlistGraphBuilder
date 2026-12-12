import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";
import { debugEditingUrl } from "./debug_editing_helpers.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [], downloads = [];
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("download", download => downloads.push(download.suggestedFilename()));
  await page.addInitScript(() => {
    const state = window.exportTest = {};
    window.Worker = new Proxy(window.Worker, { construct(target, args) {
      const worker = Reflect.construct(target, args);
      if (!String(args[0]).includes("golden_export_worker.js")) return worker;
      const send = worker.postMessage.bind(worker);
      const stop = worker.terminate.bind(worker);
      worker.postMessage = data => {
        if (!state.fail) return send(data);
        const request = { ...data.request, graph: { ...data.request.graph, nodes: null } };
        send({ ...data, request });
      };
      // Exercise the real Worker all the way through quality and encoding,
      // holding only its last reply so even a fast machine sees Cancel.
      worker.addEventListener("message", event => {
        if (state.holdWorker && event.data.result) {
          state.waiting = true;
          event.stopImmediatePropagation();
        }
      });
      worker.terminate = () => { state.waiting = false; stop(); };
      return worker;
    } });
  });
  await page.route("**/application/export_tasks.js", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = "await runCooperativeTask(batches(),";
    assert.ok(source.includes(marker));
    const body = source.replace(marker, `
      if (phase === "nodes" && window.exportTest.holdSvg)
        await new Promise(resolve => { window.exportTest.resume = resolve; });
      ` + marker);
    await route.fulfill({ response, body });
  });
  const control = selector => page.locator(selector).evaluate(button => button.click());
  const pill = page.locator("#workspaceActivities .workspace-activity-pill:visible");
  async function download(selector) {
    const next = page.waitForEvent("download");
    await control(selector);
    return readFile(await (await next).path(), "utf8");
  }
  async function cancelSvg(pan) {
    const count = downloads.length;
    await page.evaluate(() => {
      window.exportTest.old = document.querySelector("#schematicMount svg");
      window.exportTest.holdSvg = true;
    });
    await control("#exportSvgButton");
    await pill.filter({ hasText: "Serializing nodes" }).waitFor();
    assert.ok(await pill.locator("progress").evaluate(progress => progress.max > 0));
    if (pan) {
      const box = await page.locator("#schematicMount").boundingBox();
      const before = await page.locator("#schematicMount .schematic-content").getAttribute("transform");
      await page.mouse.move(box.x + 30, box.y + 120);
      await page.mouse.wheel(0, -180);
      await page.waitForFunction(value =>
        document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== value, before);
    }
    await pill.locator("button").click();
    await pill.waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => {
      window.exportTest.holdSvg = false;
      window.exportTest.resume();
      return window.exportTest.old === document.querySelector("#schematicMount svg");
    }));
    const svg = await download("#exportSvgButton");
    assert.match(svg, /<svg [^>]+xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.equal(downloads.length, count + 1, "only the retry may download");
    return svg;
  }
  try {
    await page.goto(debugEditingUrl(url));
    await page.locator("#schematicMount svg").waitFor();
    const inputs = Array.from({ length: 64 }, (_, i) => i);
    const source = "module top(" + inputs.map(i => "input a" + i + ", output y" + i).join(",") + ");\n" +
      inputs.map(i => `BUF gate${i}(.A(a${i}), .Y(y${i}));`).join("\n") + "\nendmodule";
    await page.locator("#fileInput").setInputFiles({ name: "export.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount [data-node-id="cell:gate0"]').waitFor({ state: "attached" });
    assert.match(await cancelSvg(true), /data-node-id="cell:gate63"/);
    await page.evaluate(() => { window.exportTest.holdWorker = true; });
    await control("#saveGoldenDiagnosticsButton");
    await page.waitForFunction(() => window.exportTest.waiting);
    await pill.filter({ hasText: "Serializing Golden" }).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !window.exportTest.waiting);
    await pill.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.exportTest.holdWorker = false; });
    const diagnostics = JSON.parse(await download("#saveGoldenDiagnosticsButton"));
    assert.match(diagnostics.svgSnapshot, /data-node-id="cell:gate63"/);
    assert.ok(diagnostics.diff.quality.base && diagnostics.diff.quality.candidate);
    assert.equal(downloads.length, 2);
    await page.evaluate(() => { window.exportTest.fail = true; });
    await control("#saveGoldenDiagnosticsButton");
    const failure = page.locator("#processLogList li.level-error").filter({ hasText: "Layout Golden export failed" });
    await failure.locator("summary").click();
    const details = JSON.parse(await failure.locator("details[open] pre").textContent());
    assert.equal(details.phase, "quality");
    assert.equal(details.code, "golden.export-failed");
    assert.ok(details.activityId && details.documentId && details.documentRevision);
    assert.match(details.error.stack, /createLayoutGolden/);
    const entries = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(entries.filter(entry => entry.level === "error").map(entry => entry.details), [details]);
    for (const op of ["export.svg", "export.golden"]) {
      assert.ok(entries.some(entry => entry.level === "debug" && entry.details?.code === op + ".cancelled" &&
        entry.details.activityId && entry.details.documentId && !entry.details.error));
    }
    await control("#closeProcessLogButton");
    await page.locator("#aigFileInput").setInputFiles(fileURLToPath(new URL("../fixtures/aig/shared_cone.blif", import.meta.url)));
    await page.locator("#schematicMount [data-aig-node]").first().waitFor();
    assert.match(await cancelSvg(false), /data-aig-node=/);
    assert.equal(downloads.length, 4);
    assert.deepEqual(errors, []);
    console.log("SVG and diagnostics cancellation, retry, Worker failure and JSONL passed");
  } catch (error) {
    console.error({ errors, downloads, status: await page.locator("#statusBar").textContent() });
    throw error;
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
