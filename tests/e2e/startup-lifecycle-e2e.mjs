import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseTextInput } from "../../native/file_ir/parse_text.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { runBrowserTest, withBrowserTestTimeout } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const blif = await readFile(new URL("../fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
const latestNetlist = "module latest(input a,b,output y); AND2 latest_gate(.A(a),.B(b),.Y(y)); endmodule";
const startupNetlist = "module obsolete(input a,output y); INV obsolete_gate(.A(a),.Y(y)); endmodule";
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

await runBrowserTest(async ({ browser, url }) => {
  const cases = [];
  for (const domain of ["netlist", "aig"]) {
    for (const outcome of ["response", "failure"]) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      await page.addInitScript(() => {
        window.startupEventCount = 0;
        window.addEventListener("ngb-startup-ready", () => window.startupEventCount++);
      });
      const entered = deferred(), release = deferred(), finished = deferred();
      page.on("pageerror", (error) => errors.push(error.message));
      const source = {kind:"netlist",version:1, size:startupNetlist.length,
        id:"startup", compressed:false,serverRef:"opaque-startup-ref"};
      const [frame] = encodeFileIrFrames(parseTextInput("netlist",startupNetlist,"obsolete.v"),source);
      await page.route("**/__ngb/workbench", async route => {
        const {op} = route.request().postDataJSON();
        if (op === "startup-open") return route.fulfill({json:{
          version:2, inputs:{netlist:{name:"obsolete.v",source}}, target:{}, access:"read"}});
        if (op === "startup-close") return route.fulfill({json:{}});
        assert.equal(op, "startup-ir");
        entered.resolve();
        await release.promise;
        try {
          if (outcome === "failure") await route.fulfill({status:500,json:{error:{code:"FAILED",message:"obsolete startup failure"}}});
          else await route.fulfill({json:{frame}});
        } finally { finished.resolve(); }
      });
      try {
        await page.goto(`${url}?startup=1#startupIr=launch`, { timeout: 30000 });
        await withBrowserTestTimeout(() => entered.promise, 10000, "Startup manifest request");
        await page.locator("#domainToolbar").waitFor({ state: "attached" });
        const name = domain === "aig" ? "latest.blif" : "latest.v";
        await page.locator(domain === "aig" ? "#aigFileInput" : "#fileInput")
          .setInputFiles(file(name, domain === "aig" ? blif : latestNetlist));
        await page.waitForFunction((label) => document.querySelector("#statusBar").textContent.includes(`Loaded ${label}`), name,
          { timeout: 30000 });
        const readView = () => page.evaluate(() => ({
          status: document.querySelector("#statusBar").textContent,
          source: document.querySelector("#sourceBadge").textContent,
          svg: document.querySelector("#schematicMount svg").outerHTML,
          domainVisible: !document.querySelector("#domainToolbar").hidden
        }));
        // This BLIF fixture gets block labels from a separate analysis job.
        // Let it finish on the current view while the stale manifest is still held.
        if (domain === "aig") {
          await page.locator("#schematicMount svg .aig-block-label").first().waitFor({ state: "attached", timeout: 10000 });
        }
        // Settle the status-driven shell refresh before comparing the view.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const before = await readView();
        release.resolve();
        await withBrowserTestTimeout(() => finished.promise, 10000, "Obsolete manifest completion");
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await readView(), before, `${domain}: obsolete ${outcome} must preserve the current document`);
        assert.equal(await page.evaluate(() => window.startupEventCount), 0);
        assert.deepEqual(errors, []);
        assert.equal(before.domainVisible, domain === "aig");
        cases.push({ domain, obsoleteManifest: outcome, status: "passed" });
      } finally {
        release.resolve();
        await context.close();
      }
    }
  }
  console.log(JSON.stringify({ cases, passed: cases.length }, null, 2));
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_CHROMIUM_PATH });
