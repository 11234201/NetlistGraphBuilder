import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `module cell_kinds(input a,input b,input c,input d,output z,
  output ao,output oa,output fs,output fc,output hs,output hc);
  wire middle;
  PREFIX_AOI21_SUFFIX first(.A(a),.B1(b),.B2(c),.ZN(middle));
  PREFIX_OAI21_SUFFIX second(.A(middle),.B1(b),.B2(d),.ZN(z));
  PREFIX_AO21_SUFFIX positive_ao(.A1(a),.A2(b),.B(c),.Y(ao));
  PREFIX_OA21_SUFFIX positive_oa(.A1(a),.A2(b),.B(c),.Y(oa));
  FA_X128 full_adder(.A(a),.B(b),.CI(c),.S(fs),.CO(fc));
  HA_X128 half_adder(.A(a),.B(b),.S(hs),.CO(hc));
endmodule`;
const badSource = `module bad_kind(input a,input b,output z);
  PREFIX_AOI21_SUFFIX BAD(.A(a),.B1(b),.B2(),.ZN(z));
endmodule`;
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const panel = page.locator("#pathPanel");
  const dialog = page.locator("#pathReportDialog");
  const node = (id) => page.locator(`#schematicMount [data-node-id="cell:${id}"]`).first();
  const panelAction = (name) => panel.locator(`[data-path-action="${name}"]`);
  const reportAction = (name) => dialog.locator(`[data-path-action="${name}"]`);

  async function openPath() {
    if (await dialog.isVisible()) await reportAction("edit-query").click();
    if (!await panel.isVisible()) {
      await page.locator("#showPathButton").click();
      if (await dialog.isVisible()) await reportAction("edit-query").click();
    }
  }

  async function openReport() {
    if (!await dialog.isVisible()) await page.locator("#showPathButton").click();
    await dialog.waitFor();
  }

  async function applyOutputPath() {
    await openPath();
    await page.locator("#pathFind").fill("output:z");
    await page.locator("#pathCandidates .path-row").filter({ hasText: /^z · output/ }).first()
      .locator('[data-path-action="ends"]').click();
    await panelAction("apply").click();
    await page.waitForFunction(() => document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
    await dialog.waitFor();
  }

  async function assertNode(id, kind, title) {
    await node(id).waitFor();
    const classes = (await node(id).getAttribute("class")).split(/\s+/);
    assert.ok(classes.includes(kind), `${id} has its explicit ${kind} SVG class`);
    assert.equal(classes.includes("blackbox"), false, `${id} is not styled as an unknown blackbox`);
    assert.equal((await node(id).locator(".gate-kind").textContent()).trim(), title);
  }

  async function pathSnapshot() {
    await openReport();
    await reportAction("tab-starts").click();
    const startLabel = await reportAction("tab-starts").innerText();
    return {
      status: (await page.locator("#pathReportBody .path-report-summary").innerText()).trim().split(/\s/)[0].toLowerCase(),
      nodes: await page.locator("#schematicMount [data-node-id]").evaluateAll((nodes) =>
        [...new Set(nodes.map((element) => element.dataset.nodeId))].sort()),
      startCount: Number(startLabel.match(/\((\d+)\)/)?.[1])
    };
  }

  async function saveAutomatic(id, type) {
    if (await dialog.isVisible()) await reportAction("close-report").click();
    await node(id).locator(".node-shape").first().click();
    await page.locator("#editCellDefinitionButton").click();
    assert.equal(await page.locator("#cellDefinitionGateKind").inputValue(), "AUTO");
    for (const [pin, direction] of [["A", "input"], ["B1", "input"], ["B2", "input"], ["ZN", "output"]])
      assert.equal(await page.locator(`#cellDefinitionBody [data-cell-config-pin="${pin}"]`).inputValue(), direction);
    await page.locator("#cellDefinitionDisplayName").fill("Reviewed " + type);
    await page.evaluate(() => { window.cellKindsPreviousSvg = document.querySelector("#schematicMount svg"); });
    await page.locator('#cellDefinitionForm button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector("#schematicMount svg") &&
      document.querySelector("#schematicMount svg") !== window.cellKindsPreviousSvg &&
      !document.querySelector("#cellDefinitionDialog").open);
    const definition = await page.evaluate((type) =>
      JSON.parse(localStorage.getItem("netlistGraphBuilder.cellConfig.v1")).cells[type], type);
    assert.deepEqual(definition, { displayName: "Reviewed " + type, gateKind: "AUTO", pins: {} });
  }

  async function exportedLog() {
    if (await dialog.isVisible()) await reportAction("close-report").click();
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true")
      await page.locator("#toggleProcessLogButton").click();
    const waiting = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const text = await readFile(await (await waiting).path(), "utf8");
    return text.trim().split(/\r?\n/).map(JSON.parse);
  }

  async function assertVisibleLogDetails(entry) {
    // Sequence identifies the exported record without depending on message wording.
    const row = page.locator(`#processLogList li[data-log-sequence="${entry.sequence}"]`);
    if (await row.locator("details").getAttribute("open") === null) await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), entry.details);
  }

  try {
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles(file("cell_kinds.v", source));
    for (const [id, kind, title] of [["first", "aoi", "AOI21"], ["second", "oai", "OAI21"],
      ["positive_ao", "ao", "AO21"], ["positive_oa", "oa", "OA21"], ["full_adder", "fa", "FA"], ["half_adder", "ha", "HA"]])
      await assertNode(id, kind, title);

    await applyOutputPath();
    const expected = await pathSnapshot();
    assert.equal(expected.status, "complete");
    assert.deepEqual(expected.nodes, ["cell:first", "cell:second", "input:a", "input:b", "input:c", "input:d", "output:z"]);
    assert.equal(expected.startCount, 4);
    for (const [id, type] of [["first", "PREFIX_AOI21_SUFFIX"], ["second", "PREFIX_OAI21_SUFFIX"]]) {
      await saveAutomatic(id, type);
      assert.deepEqual(await pathSnapshot(), expected, "Auto save keeps complete dependencies and levels");
    }
    await assertNode("first", "aoi", "AOI21");
    await assertNode("second", "oai", "OAI21");
    await page.reload();
    await page.locator("#pathPanel[data-enabled]").waitFor({ state: "attached" });
    assert.deepEqual(await pathSnapshot(), expected, "Auto definitions and applied path survive page reload");
    await assertNode("first", "aoi", "AOI21");
    await assertNode("second", "oai", "OAI21");
    console.log("Cell kinds: six explicit SVG types, full AOI/OAI paths, Auto save and reload passed.");

    await page.locator("#fileInput").setInputFiles(file("bad_kind.v", badSource));
    await node("BAD").waitFor();
    await applyOutputPath();
    assert.equal((await pathSnapshot()).status, "partial");
    const entries = await exportedLog();
    const recognition = entries.filter((entry) => entry.details?.operation === "cell.recognize" && entry.details.moduleName === "bad_kind");
    assert.equal(recognition.length, 1);
    assert.equal(recognition[0].level, "warning");
    assert.equal(recognition[0].details.code, "cell.naming-unverified");
    assert.ok(recognition[0].details.documentId && recognition[0].details.requestId);
    const diagnostic = recognition[0].details.diagnostics[0];
    assert.equal(diagnostic.code, "naming-interface-mismatch");
    assert.equal(diagnostic.instance, "BAD");
    assert.equal(diagnostic.cellType, "PREFIX_AOI21_SUFFIX");
    assert.deepEqual(diagnostic.span, { line: 2, column: 3 });
    const partial = entries.filter((entry) => entry.details?.operation === "show-path.apply" &&
      entry.details.code === "show-path.partial" && entry.details.moduleName === "bad_kind");
    assert.equal(partial.length, 1);
    assert.equal(partial[0].level, "warning");
    assert.ok(partial[0].details.documentId && partial[0].details.sessionId);
    assert.equal(partial[0].details.boundaryDiagnosticCount, 1);
    assert.equal(partial[0].details.boundaryDiagnostics[0].code, "unverified-cell-pins");
    assert.equal(partial[0].details.boundaryDiagnostics[0].nodeId, "cell:BAD");
    assert.equal(partial[0].details.boundaryDiagnostics[0].pin, "B2");
    assert.match(partial[0].details.boundaryDiagnostics[0].reason, /unconnected/i);
    for (const entry of [recognition[0], partial[0]]) await assertVisibleLogDetails(entry);
    assert.deepEqual(entries.filter((entry) => entry.level === "error"), []);
    assert.deepEqual(errors, []);
    console.log("Cell kinds: an explicitly unconnected input stays partial; visible Log details and exported JSONL preserve operation, code, pin and source location.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
