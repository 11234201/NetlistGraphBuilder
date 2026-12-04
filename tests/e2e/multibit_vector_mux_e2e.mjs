import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const upload = (name, buffer) => page.locator("#fileInput").setInputFiles({
    name, mimeType: "text/plain", buffer: Buffer.from(buffer)
  });
  const canvas = page.locator("#schematicMount");
  await page.goto(url);
  await canvas.locator("svg").waitFor();
  await upload("01_vector_mux.v", source);
  await canvas.locator('[data-node-id="cell:u5"]').waitFor();

  for (const id of ["u3", "u5"]) {
    const mux = canvas.locator(`[data-node-id="cell:${id}"]`);
    assert.equal(await mux.getAttribute("data-operator-family"), "MUX");
    assert.equal(await mux.getAttribute("data-operator-status"), "verified");
  }
  for (const name of ["w12[1:0]", "w10[1:0]"]) assert.ok((await canvas.locator(".wire-label").allTextContents()).includes(name));
  for (const name of ["w12[0]", "w12[1]", "w10[0]", "w10[1]"]) {
    await canvas.locator(`[data-net="${name}"]`).first().waitFor({ state: "attached" });
  }
  assert.equal(await canvas.locator('[data-kind="implicit"]').count(), 0);
  await canvas.locator('[data-node-id="cell:u5"] .node-shape').first().click();
  const inspector = await page.locator("#inspectorPanel").innerText();
  assert.match(inspector, /u5/);
  assert.match(inspector, /w12\[0\]/);
  assert.match(inspector, /w12\[1\]/);

  const path = page.locator("#pathPanel");
  await page.locator("#showPathButton").click();
  await path.waitFor();
  await page.locator("#pathFind").fill("w12[1]");
  await page.locator("#pathCandidates .path-row").filter({ hasText: "w12[1]" }).first().waitFor();
  await page.locator("#showPathButton").click();

  await page.locator("#toggleProcessLogButton").click();
  await page.locator("#clearProcessLogButton").click();
  const withMissingDriver = source.replace(/^ +OP_MUX u5 .*;\r?\n/m, "");
  await upload("missing-vector-driver.v", withMissingDriver);
  const warning = page.locator("#processLogList li.level-warning").filter({ hasText: "connection warning(s)" }).last();
  await warning.locator("summary").click();
  const detail = JSON.parse(await warning.locator("details[open] pre").innerText());
  assert.equal(detail.operation, "netlist.connections.resolve");
  assert.equal(detail.code, "netlist.connections-partial");
  assert.equal(detail.moduleName, "top");
  assert.equal(detail.view, "single");
  assert.ok(detail.documentId);
  assert.ok(Number.isInteger(detail.requestId));
  const missing = detail.diagnostics.filter(({ code }) => code === "net-unresolved-driver");
  assert.deepEqual(missing.map(({ net }) => net).sort(), ["w12[0]", "w12[1]"]);
  assert.ok(missing.every(({ span }) => span?.line > 0));
  const downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const records = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(records.filter((entry) => entry.details?.code === "netlist.connections-partial").map((entry) => entry.details), [detail]);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Vector MUX canvas, Inspector, Show Path candidates, and partial-connection JSONL passed.");
