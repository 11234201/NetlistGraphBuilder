import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { viewportMapping, expectViewportMapping } from "./viewport_mapping_helpers.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `module top(input a,input b,output z,output w);
  wire p; BUF g1(.A(a),.Y(p)); NAND2 g2(.A(p),.B(b),.Y(z)); BUF isolated(.A(b),.Y(w)); endmodule
module peer(input a,input b,output z); NOR2 g3(.A(a),.B(b),.Y(z)); endmodule`;
const structuralSource = `module structural_path(input a,input b,input c,input clk,output z);
  wire n0,n1,n2,q;
  MYSTERY raw(.A(a),.Y(n0));
  PREFIX_ND3_SUFFIX gate(.A(n0),.B(b),.C(c),.ZN(n1));
  PREFIX_INV_SUFFIX inv(.A(n1),.Y(n2));
  DFF_X1 state(.D(n2),.CK(clk),.Q(q));
  child box(.i(q),.j(b),.o(z));
endmodule
module child(input i,input j,output o);
  wire middle; BUF inside1(.A(i),.Y(middle)); AND2 inside2(.A(middle),.B(j),.Y(o));
endmodule`;
const blif = ".model top\n.inputs a b\n.outputs z w\n.names a b z\n11 1\n.names b w\n1 1\n.end";
await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => { errors.push(error.message); console.error(error); });
  const panel = page.locator("#pathPanel");
  const dialog = page.locator("#pathReportDialog");
  const pathButton = page.locator("#showPathButton");
  async function closeReport() {
    if (await dialog.isVisible()) await dialog.locator('[data-path-action="close-report"]').click();
  }
  async function openReport() {
    if (!await dialog.isVisible()) await pathButton.click();
    await dialog.waitFor();
  }
  async function open() {
    if (await dialog.isVisible()) await dialog.locator('[data-path-action="edit-query"]').click();
    if (!await panel.isVisible()) {
      await pathButton.click();
      if (await dialog.isVisible()) await dialog.locator('[data-path-action="edit-query"]').click();
    }
  }
  async function reloadPath() {
    await page.reload();
    // The saved query can be active while the navigator shows another tab.
    await page.locator("#pathPanel[data-enabled]").waitFor({ state: "attached" });
    await open();
    await page.locator("#pathPanel[data-enabled]").waitFor();
  }
  const action = (name) => {
    const reportAction = name.startsWith("tab-") || ["copy", "copy-report", "locate", "from", "all", "export"].includes(name);
    return {
      async click() {
        if (reportAction) await openReport(); else await open();
        await (reportAction ? dialog : panel).locator(`[data-path-action="${name}"]`).first().click();
      },
      first() { return this; }
    };
  };
  async function removeDraft(name) { await open(); await page.locator(`#pathDraft button[aria-label="Remove ${name}"]`).click(); }
  async function setSide(side) { await open(); await page.locator("#pathSide").selectOption(side); }
  const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  async function add(term, side, match) {
    await open(); await page.locator("#pathFind").fill(term);
    await page.locator("#pathCandidates .path-row").filter({ hasText: match }).first().locator(`[data-path-action="${side}"]`).click();
  }
  async function apply() {
    await action("apply").click();
    await page.waitForFunction(() => document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
    await dialog.waitFor();
  }
  async function download(id) {
    if (!id.startsWith("#pathReport")) await closeReport();
    else await openReport();
    const waiting = page.waitForEvent("download");
    await page.locator(id).evaluate((el) => el.click());
    return readFile(await (await waiting).path(), "utf8");
  }
  async function reportRows() {
    await openReport();
    const mounted = await page.locator("#pathReportBody .path-report-row").evaluateAll((rows) => rows.map((row) => ({
      name: row.querySelector(".path-object-name").textContent.trim(), index: row.dataset.index,
      visibility: row.querySelector(".path-visibility")?.textContent.trim().toLowerCase(),
      reachability: row.querySelector(".path-reachability")?.textContent.trim().toLowerCase()
    })));
    const result = [];
    for (const row of mounted) {
      await page.locator(`#pathReportBody [data-path-action="select-row"][data-index="${row.index}"]`).evaluate((el) => el.click());
      const detail = await page.locator("#pathReportBody .path-report-detail").evaluate((detail) => ({
        metrics: Object.fromEntries([...detail.querySelectorAll(".path-metrics > div")].map((metric) =>
          [metric.querySelector("dt").textContent.trim(), metric.querySelector("dd").textContent.trim()]))
      }));
      result.push({ name: row.name, visibility: row.visibility, reachability: row.reachability, ...detail });
    }
    return result;
  }
  async function assertLevels(name, remaining, fromStart) {
    const row = (await reportRows()).find((entry) => entry.name === name);
    assert.ok(row, `Report row ${name} is present`);
    assert.match(row.metrics["To selected end"], new RegExp(`^${remaining} levels?$`));
    assert.match(row.metrics["From start"], new RegExp(`^${fromStart} levels?$`));
  }
  async function assertUnknownConnection(name, section) {
    await action("tab-" + section).click();
    const row = (await reportRows()).find((entry) => entry.name === name);
    assert.ok(row, `Unknown endpoint ${name} is present`);
    assert.equal(row.reachability, "unknown connection");
    assert.equal(row.visibility, "not in path");
    assert.equal(row.metrics["From start"], "—");
  }
  async function assertConnectionWarning(moduleName, pinName, direction, expectedCount) {
    const records = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((entry) => entry.details?.code === "show-path.partial" && entry.details.moduleName === moduleName);
    assert.equal(records.length, expectedCount);
    const entry = records.at(-1);
    assert.equal(entry.level, "warning");
    assert.equal(entry.details.operation, "show-path.apply");
    assert.ok(entry.details.documentId && entry.details.sessionId);
    assert.equal(entry.details.nodeCount, 0, "unknown coverage must not manufacture path members");
    assert.equal(entry.details.wireCount, 0);
    assert.equal(entry.details.boundaryDiagnosticCount, 1);
    assert.equal(entry.details.boundaryDiagnostics[0].pin, pinName);
    assert.match(entry.details.boundaryDiagnostics[0].reason, new RegExp(`${direction} connection uses an unsupported expression`));
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const row = page.locator(`#processLogList li[data-log-sequence="${entry.sequence}"]`);
    await row.locator("summary").click();
    assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), entry.details);
    await page.locator("#closeProcessLogButton").click();
  }
  async function verifyReportLayout() {
    // The intentional empty-query failure above opens Log. Measure normal
    // workspace sizes after dismissing that independent bottom drawer.
    await closeReport();
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
    await open();
    await page.locator("#pathFind").fill("");
    for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction((mode) => document.querySelector(".workspace").dataset.navigatorMode === mode,
        viewport.width >= 1600 ? "docked" : "drawer");
      await openReport();
      const bounds = await page.evaluate(() => {
        const dialog = document.querySelector("#pathReportDialog"), report = document.querySelector("#pathReportBody");
        const row = report.querySelector(".path-report-row"), content = row.querySelector(".path-object-name");
        const rect = (element) => { const r = element.getBoundingClientRect(); return { width: r.width, height: r.height, bottom: r.bottom }; };
        return { dialog: rect(dialog), report: rect(report), row: rect(row), content: rect(content),
          reportScrollWidth: report.scrollWidth, reportClientWidth: report.clientWidth,
          independent: dialog.parentElement === document.body,
          documentWidth: document.documentElement.scrollWidth };
      });
      const describe = (message) => `${message}: ${JSON.stringify({ viewport, ...bounds })}`;
      assert.equal(bounds.documentWidth, viewport.width, describe("No document overflow"));
      assert.equal(bounds.independent, true, describe("Report is independent of the narrow Navigator"));
      assert.ok(bounds.dialog.width >= 1000, describe("Report opens at a useful width by default"));
      assert.ok(bounds.content.width >= 170, describe("Row text keeps its readable width"));
      assert.equal(bounds.row.height, 36, describe("Report rows use the dense fixed height"));
      assert.ok(bounds.row.bottom <= bounds.report.bottom, describe("Short reports contain the entire row"));
      assert.ok(bounds.reportScrollWidth <= bounds.reportClientWidth + 1, describe("No horizontal report overflow"));
    }
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.waitForFunction(() => document.querySelector(".workspace").dataset.navigatorMode === "drawer");
    await openReport();
  }
  try {
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles(file("path.v", source));
    await page.locator('#schematicMount [data-node-id="cell:isolated"]').waitFor();
    for (const width of [760, 900, 1366, 1920]) {
      await page.setViewportSize({ width, height: 768 });
      assert.ok((await page.locator("#workspaceTitle").boundingBox()).width > 10);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    await page.setViewportSize({ width: 1366, height: 768 });
    await open();
    await action("apply").click();
    assert.match(await page.locator("#pathMessage").textContent(), /at least one/i);
    await page.locator("#searchInput").fill("a");
    const inputRow = page.locator(".search-result").filter({ has: page.locator(".search-result-label", { hasText: /^a$/ }) })
      .filter({ hasText: "top" }).first();
    await inputRow.locator("[data-search-actions]").click();
    await inputRow.locator('[data-search-path="starts"]').click();
    await page.waitForFunction(() => document.querySelector("#pathDraft").textContent.includes("Starts (1)"));
    await add("output:z", "ends", /z · output/);
    await apply();
    assert.equal(await page.locator("#pathToolbar").isHidden(), false);
    assert.equal(await pathButton.getAttribute("data-enabled"), "");
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:isolated"]').count(), 0);
    await assertLevels("a", 2, 0);
    await verifyReportLayout();
    const beforeCopyFailure = await reportRows();
    await page.evaluate(() => {
      const original = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async function () {
        navigator.clipboard.writeText = original;
        throw Object.assign(new Error("injected path report copy", { cause: new Error("clipboard unavailable") }), { code: "clipboard.test" });
      };
    });
    await action("copy").first().click();
    await page.waitForFunction(() => document.querySelector("#pathMessage").textContent.includes("injected path report copy"));
    const copyFailures = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((entry) => entry.details?.operation === "show-path.copy");
    assert.equal(copyFailures.length, 1);
    assert.equal(copyFailures[0].details.code, "clipboard.test");
    assert.equal(copyFailures[0].details.moduleName, "top");
    assert.ok(copyFailures[0].details.documentId && copyFailures[0].details.sessionId);
    assert.match(copyFailures[0].details.error.stack, /injected path report copy/);
    assert.equal(copyFailures[0].details.error.cause.message, "clipboard unavailable");
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const copyLogRow = page.locator("#processLogList li").filter({ hasText: "injected path report copy" }).last();
    await copyLogRow.locator("summary").click();
    assert.deepEqual(JSON.parse(await copyLogRow.locator("details[open] pre").innerText()), copyFailures[0].details);
    await page.locator("#closeProcessLogButton").click();
    await open();
    assert.deepEqual(await reportRows(), beforeCopyFailure);
    await action("tab-ends").click();
    await assertLevels("z", 0, 2);
    assert.match(await download("#exportSvgButton"), /To selected end 2 · From start 0/);
    const appliedRows = await reportRows();
    await add("input:b", "starts", /b · input/);
    assert.match(await page.locator("#pathDraftStatus").innerText(), /Unapplied changes.*last applied query/s);
    assert.deepEqual(await reportRows(), appliedRows, "Editing endpoints retains the applied report");
    await removeDraft("b");
    assert.equal(await page.locator("#pathDraftStatus").isVisible(), false, "Returning to applied endpoints clears the dirty state");
    await removeDraft("z");
    assert.match(await page.locator("#pathDraftStatus").innerText(), /Unapplied changes/);
    assert.match(await page.locator("#pathDraft").innerText(), /Automatic ends/i);
    assert.deepEqual(await reportRows(), appliedRows, "Removing an endpoint does not relabel old results as current");
    await add("output:z", "ends", /z · output/);
    assert.equal(await page.locator("#pathDraftStatus").isVisible(), false);
    await add("input:b", "starts", /b · input/);
    await action("toggle").click();
    await page.locator('#schematicMount [data-node-id="cell:isolated"]').waitFor();
    assert.equal(await page.locator("#pathToolbar").isHidden(), true);
    assert.match(await page.locator("#pathDraft").textContent(), /Starts \(2\)/);
    await action("toggle").click();
    await page.waitForFunction(() => document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
    assert.match(await page.locator("#pathReportBody").textContent(), /Starts \(1\)/);
    await removeDraft("b");
    const goldenText = await download("#saveGoldenButton");
    const savedGolden = JSON.parse(goldenText);
    assert.equal(savedGolden.version, 5);
    assert.equal(savedGolden.projection.connectionMode, "bus");
    // Interrupt or fail the detached candidate after the provider has returned.
    // The same live SVG must survive both operations.
    await add("output:w", "ends", /w · output/);
    for (const mode of ["cancel", "fail", "budget"]) {
      await page.evaluate(async (mode) => {
        let budgetError;
        if (mode === "budget") {
          const { checkPathBudget } = await import("/src/analysis/path_query.js");
          try { checkPathBudget(400001); } catch (error) { budgetError = error; }
        }
        window.savedPathSvg = document.querySelector("#schematicMount svg");
        const original = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
        Object.defineProperty(Element.prototype, "innerHTML", { ...original, set(value) {
          if (!this.isConnected && typeof value === "string" && value.startsWith("<svg")) {
            Object.defineProperty(Element.prototype, "innerHTML", original);
            if (budgetError) throw budgetError;
            if (mode === "fail") throw new Error("injected detached Path render", { cause: new Error("Path render cause") });
            document.querySelector('[data-path-action="cancel"]').click();
          }
          original.set.call(this, value);
        } });
      }, mode);
      await action("apply").click();
      await page.waitForFunction(() => document.querySelector('[data-path-action="cancel"]').hidden);
      assert.ok(await page.evaluate(() => window.savedPathSvg === document.querySelector("#schematicMount svg")));
      assert.match(await page.locator("#pathMessage").textContent(), mode === "cancel" ? /Cancelled/ : mode === "budget" ? /400001/ : /injected detached/);
    }
    const logs = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
    const budget = logs.find((r) => r.details?.code === "show-path.budget");
    assert.equal(budget.level, "warning"); assert.equal(budget.details.objectLimit, 400000);
    const failed = logs.filter((r) => r.details?.error?.message === "injected detached Path render");
    assert.equal(failed.length, 1); assert.equal(failed[0].details.retainedPreviousView, true);
    assert.match(failed[0].details.error.cause.message, /Path render cause/);
    const detail = page.locator("#processLogList li").filter({ hasText: "injected detached Path render" }).last();
    await detail.locator("summary").evaluate((el) => el.click());
    assert.match(await detail.locator("pre").textContent(), /show-path.apply/);
    await reloadPath(); await action("toggle").click();
    await page.locator('#schematicMount [data-node-id="cell:isolated"]').waitFor();
    await page.locator("#moduleBackButton").evaluate((el) => el.click());
    await page.locator("#pathPanel[data-enabled]").waitFor();
    await open(); await action("clear").click();
    await page.locator('#schematicMount [data-node-id="cell:isolated"]').waitFor();
    await page.locator("#goldenInput").setInputFiles(file("path-golden.json", goldenText));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded Golden"));
    await page.locator("#pathPanel[data-enabled]").waitFor();
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:isolated"]').count(), 0);
    await page.locator("#compareButton").evaluate((el) => el.click());
    await page.locator('#rightSchematicMount [data-node-id="cell:g3"]').waitFor();
    await open(); await setSide("right");
    await add("input:b", "starts", /b · input/);
    await setSide("left");
    assert.match(await page.locator("#pathDraft").textContent(), /Starts \(0\)/);
    await setSide("right");
    assert.match(await page.locator("#pathDraft").textContent(), /Starts \(1\)b/);
    await page.evaluate(() => {
      const left = document.querySelector("#leftSchematicMount"), right = document.querySelector("#rightSchematicMount");
      window.previousCompareViews = [left.firstChild, right.firstChild];
      right.replaceChildren = function () { delete this.replaceChildren; throw new Error("injected Compare mount failure"); };
    });
    await action("apply").click();
    await page.waitForFunction(() => document.querySelector("#pathMessage").textContent.includes("injected Compare mount failure"));
    assert.ok(await page.evaluate(() => ["left", "right"].every((side, i) =>
      document.querySelector("#" + side + "SchematicMount").firstChild === window.previousCompareViews[i])));
    assert.equal(await panel.getAttribute("data-enabled"), null);
    const compareErrors = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((row) => row.details?.error?.message === "injected Compare mount failure");
    assert.equal(compareErrors.length, 1);
    assert.equal(compareErrors[0].details.side, "right");
    await apply();
    assert.equal(await page.locator('#rightSchematicMount [data-node-id="input:a"]').count(), 0);
    assert.ok(await page.locator('#leftSchematicMount [data-node-id="cell:isolated"]').count());
    await action("tab-starts").click();
    await dialog.locator(".path-report-row").filter({ has: page.locator(".path-object-name", { hasText: /^b$/ }) }).click();
    const leftSelection = await page.locator("#leftSchematicMount .node.is-selected").evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId));
    await action("locate").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator('#rightSchematicMount [data-node-id="input:b"].is-selected').count(), 1,
      "Compare Locate selects the requested object on the report's B side");
    assert.deepEqual(await page.locator("#leftSchematicMount .node.is-selected").evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId)), leftSelection,
      "Compare Locate does not change the opposite side's selection");
    assert.match(await download('#pathReportBody [data-path-action="export"]'), /peer · right/);
    await setSide("left");
    await add("input:a", "starts", /a · input/); await add("output:z", "ends", /z · output/); await apply();
    assert.equal(await page.locator('#leftSchematicMount [data-node-id="cell:isolated"]').count(), 0);
    assert.equal(await page.locator('#rightSchematicMount [data-node-id="input:a"]').count(), 0);
    await action("tab-levels").click();
    await dialog.locator(".path-report-row").filter({ has: page.locator(".path-object-name", { hasText: /^g2\.Y$/ }) }).click();
    await action("locate").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator('#leftSchematicMount [data-node-id="cell:g2"].is-selected').count(), 1);
    const panPoint = await page.evaluate(() => {
      const side = document.querySelector('#leftSchematicMount').closest('[data-compare-side]');
      const box = side.getBoundingClientRect();
      for (const x of [0.7, 0.5, 0.3]) for (const y of [0.75, 0.5, 0.3]) {
        const point = { x: box.x + box.width * x, y: box.y + box.height * y };
        const hit = document.elementFromPoint(point.x, point.y);
        if (hit?.closest('[data-compare-side]') === side && !hit.closest('[data-node-id],[data-edge-id]')) return point;
      }
      return null;
    });
    assert.ok(panPoint, "Compare A has a blank area for a real viewport gesture");
    const leftContent = page.locator("#leftSchematicMount .schematic-content");
    const beforePan = await leftContent.getAttribute("transform");
    await page.mouse.move(panPoint.x, panPoint.y); await page.mouse.down();
    await page.mouse.move(panPoint.x + 65, panPoint.y + 25); await page.mouse.up();
    await page.waitForFunction((transform) => document.querySelector("#leftSchematicMount .schematic-content").getAttribute("transform") !== transform, beforePan);
    const leftBeforeBoundaryLocate = await leftContent.getAttribute("transform");
    const rightBeforeBoundaryLocate = await viewportMapping(page.locator("#rightSchematicMount"));
    const rightSelectionBeforeBoundaryLocate = await page.locator("#rightSchematicMount .node.is-selected").evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId));
    assert.ok(await page.locator('#leftSchematicMount [data-node-id^="path-input:"]').count(), "The path contains a synthetic side-input boundary");
    await action("tab-boundaries").click();
    await dialog.locator(".path-report-row").filter({ has: page.locator(".path-object-name", { hasText: /^b$/ }) }).click();
    await action("locate").click();
    await dialog.waitFor({ state: "hidden" });
    assert.notEqual(await leftContent.getAttribute("transform"), leftBeforeBoundaryLocate,
      "Locating a synthetic Compare boundary must actually move the owning viewport");
    assert.deepEqual(await page.locator("#leftSchematicMount .node.is-selected").evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId)), ["cell:g2"],
      "A synthetic boundary must not replace the real selection with a nonexistent port");
    expectViewportMapping(await viewportMapping(page.locator("#rightSchematicMount")), rightBeforeBoundaryLocate,
      "Locating a synthetic Compare boundary preserves the peer viewport");
    assert.deepEqual(await page.locator("#rightSchematicMount .node.is-selected").evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId)), rightSelectionBeforeBoundaryLocate);
    await page.reload(); await page.locator('#rightSchematicMount [data-node-id="cell:g3"]').waitFor();
    assert.equal(await page.locator('#leftSchematicMount [data-node-id="cell:isolated"]').count(), 0);
    assert.equal(await page.locator('#rightSchematicMount [data-node-id="input:a"]').count(), 0);
    // Compare search is scoped to its applied A/B pair. Return explicitly to
    // Single before searching the third module; its interrupted mount rebuilds.
    await page.locator("#fileInput").setInputFiles(file("three.v", source +
      "\nmodule spare(input k,output o); BUF spareGate(.A(k),.Y(o)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:isolated"]').waitFor();
    await page.locator("#compareButton").evaluate((el) => el.click());
    await page.locator("#leftModuleSelect").selectOption("spare");
    await page.locator("#rightModuleSelect").selectOption("peer");
    await page.locator("#applyCompareButton").click();
    await page.locator('#leftSchematicMount [data-node-id="cell:spareGate"]').waitFor();
    await page.locator("#schematicMount svg").evaluate((svg) => svg.dataset.beforeReturn = "true");
    await page.locator("#compareButton").click();
    // The applied Compare search scope stays current until Single installs.
    await page.locator('#compareButton[aria-pressed="false"]').waitFor();
    await page.locator("#searchInput").fill("isolated");
    const singleHit = page.locator(".search-result").filter({ hasText: "isolated" }).first();
    await singleHit.locator("[data-search-actions]").click();
    await singleHit.locator('[data-search-path="ends"]').click();
    await page.waitForFunction(() => document.querySelector("#pathDraft").textContent.includes("Ends (1)isolated") &&
      !document.querySelector("#schematicMount svg[data-before-return]"));
    await page.locator("#aigFileInput").setInputFiles(file("path.blif", blif));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded path.blif"));
    await open(); await action("apply").click();
    const diagnostic = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((r) => r.details?.code === "show-path.empty-query");
    assert.equal(diagnostic.length, 1); assert.ok(diagnostic[0].details.error.stack && diagnostic[0].details.sessionId);
    await add("a", "starts", /^a · pi/); await add("z", "ends", /^z · po/); await apply();
    await assertLevels("a", 1, 0);
    const aigInput = page.locator("#schematicMount .aig-node").filter({ has: page.locator(".aig-node-label", { hasText: /^a$/ }) });
    const aigInputId = await aigInput.getAttribute("data-aig-object");
    assert.ok(aigInputId, "The AIG input has its canonical canvas object identifier");
    await dialog.locator(".path-report-row").filter({ has: page.locator(".path-object-name", { hasText: /^a$/ }) }).click();
    await action("locate").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#schematicMount .aig-node.is-selected").getAttribute("data-aig-object"), aigInputId,
      "AIG Locate closes the report and selects the requested AIG canvas object");
    assert.equal(await page.locator("#selectionSummaryButton").innerText(), "a");
    assert.match(await download("#exportSvgButton"), /To selected end 0 · From start 1/);
    await add("b", "starts", /^b · pi/); await add("w", "ends", /^w · po/); await apply();
    assert.match(await page.locator("#pathReportBody").textContent(), /Starts \(2\).*Ends \(2\)/);
    await action("tab-starts").click();
    await page.locator("#pathReportBody .path-report-row").filter({ has: page.locator(".path-object-name", { hasText: /^a$/ }) }).click();
    await action("from").click();
    const fromA = (await reportRows()).find((row) => row.name === "w");
    assert.equal(fromA.metrics["From start"], "—");
    assert.match(fromA.reachability, /unreachable/);
    assert.equal(fromA.visibility, "visible", "An endpoint can be visible but unreachable from the chosen start");
    await action("all").click();
    const fromAll = (await reportRows()).find((row) => row.name === "w");
    assert.match(fromAll.metrics["From start"], /^0 levels?$/);
    assert.match(fromAll.visibility, /visible/);
    await page.evaluate(() => {
      const original = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        HTMLAnchorElement.prototype.click = original;
        throw new Error("injected Show Path SVG download");
      };
      document.querySelector("#exportSvgButton").click();
    });
    assert.ok((await download("#exportProcessLogButton")).includes("injected Show Path SVG download"));
    await reloadPath(); await action("clear").click();
    await page.waitForFunction(() => !document.querySelector("#pathPanel").hasAttribute("data-enabled"));
    await add("a", "starts", /^a · pi/); await add("w", "ends", /^w · po/); await apply();
    assert.match(await page.locator("#pathReportBody").textContent(), /No path.*unreachable/i);
    assert.ok((await reportRows()).every((row) => row.visibility === "not in path"),
      "No-path endpoints are not mislabeled as Focused clipping");
    await page.addInitScript(() => {
      const injected = "ngb.test.obsolete-path-injected";
      if (sessionStorage.getItem(injected)) return;
      const key = "ngb.aig-collection.v1", value = JSON.parse(sessionStorage.getItem(key));
      value.records[0].view.focus.showPath.starts = ["obsolete-pi"]; sessionStorage.setItem(key, JSON.stringify(value));
      sessionStorage.setItem(injected, "true");
    });
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded path.blif"));
    await page.waitForFunction(() => !document.querySelector("#pathPanel").hasAttribute("data-enabled"));
    assert.match(await download("#exportProcessLogButton"), /show-path.restore/);
    await page.locator("#fileInput").setInputFiles(file("ambiguous.v",
      "module m(input a,input b,output z,output ok); BUF X(.A(a),.Y(z)); BUF Y(.A(b),.Y(z)); BUF V(.A(a),.Y(ok)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:X"]').waitFor();
    await add("input:a", "starts", /a · input/); await add("output:ok", "ends", /ok · output/); await apply();
    await action("tab-starts").click();
    await assertLevels("a", 1, 0);
    const uncertain = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((r) => r.details?.code === "show-path.distance-unknown");
    assert.equal(uncertain.length, 0, "the unrelated ambiguous output must not affect the selected end");
    await removeDraft("ok");
    await add("output:z", "ends", /z · output/); await apply();
    assert.match(await page.locator("#pathReportBody").textContent(), /partial.*multiple-drivers/i);
    const warnings = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((r) => r.details?.code === "show-path.partial");
    assert.equal(warnings.length, 1); assert.equal(warnings[0].level, "warning");
    await page.locator("#aigFileInput").setInputFiles(fileURLToPath(new URL("../../examples/aig_structure_demo.blif", import.meta.url)));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded aig_structure_demo.blif"));
    await add("y", "ends", /^y · po/); await apply(); await action("tab-starts").click();
    assert.match(await page.locator("#pathDraft").innerText(), /Automatic starts/i);
    assert.match(await page.locator("#pathToolbarSummary").innerText(), /auto starts/i);
    assert.doesNotMatch(await page.locator("#pathToolbarSummary").innerText(), /0 start/);
    assert.deepEqual((await reportRows()).map((row) => row.name), ["a", "b", "c", "s"]);
    for (const name of ["a", "b", "c", "s"]) await assertLevels(name, name === "s" ? 2 : 4, 0);
    // The mapped no-library regression must exercise the live product query,
    // not a hand-built graph that already labels AOI/OAI as combinational.
    await page.locator("#fileInput").setInputFiles(fileURLToPath(new URL("../fixtures/mapped/sop/sop_002_mapped.v", import.meta.url)));
    await page.locator('#schematicMount [data-node-id="cell:_203_"]').waitFor();
    async function pathSnapshot() {
      await open();
      await action("tab-starts").click();
      return {
        nodes: await page.locator('#schematicMount [data-node-id]').evaluateAll((els) => [...new Set(els.map((el) => el.dataset.nodeId))].sort()),
        wires: await page.locator('#schematicMount [data-edge-id]').evaluateAll((els) => [...new Set(els.map((el) => el.dataset.edgeId))].sort()),
        starts: await page.locator('#pathReportBody .path-report-row').allInnerTexts(),
        summary: await page.locator('#pathReportBody .path-report-summary').innerText()
      };
    }
    await add("cell:_203_", "ends", /^_203_ · /); await apply();
    const sopCell = await pathSnapshot();
    for (const id of ["cell:_200_", "cell:_201_", "cell:_202_", "cell:_162_"]) assert.ok(sopCell.nodes.includes(id), id);
    assert.match(sopCell.summary, /^complete/i);
    assert.ok(sopCell.starts.every((row) => !row.includes("blackbox")));
    for (const [term, match] of [["_203_.ZN", /^_203_\.ZN · pin/], ["fanout_comb[0]", /^fanout_comb\[0\] · net/]]) {
      await action("remove-ends").click();
      await add(term, "ends", match); await apply();
      assert.deepEqual(await pathSnapshot(), sopCell, "cell, pin and unique-driver net must select the same single-output cone");
    }
    await page.locator("#fileInput").setInputFiles(file("builtin_logic.v",
      "module builtin_logic(input a,input b,input c,output z); wire n; sg13g2_and2_1 G(.A(a),.B(b),.X(n)); AOI21_X1 C(.A(n),.B1(b),.B2(c),.ZN(z)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:C"] .node-shape').first().click();
    await page.locator('[data-inspector-tab="attributes"]').click();
    assert.match(await page.locator("#selectionDetails").innerText(), /Inference\s+builtin\b/);
    assert.match(await page.locator("#selectionDetails").innerText(), /Gate\s+aoi\b/);
    const inference = page.locator("[data-inspector-inference-details]");
    await inference.locator("summary").click();
    await inference.getByText("Inputs for ZN", { exact: true }).waitFor();
    await page.locator('#schematicMount [data-node-id="cell:G"] .node-shape').first().click();
    await page.locator("#editCellDefinitionButton").click();
    assert.equal(await page.locator("#cellDefinitionGateKind").inputValue(), "AUTO");
    assert.equal(await page.locator('#cellDefinitionBody [data-cell-config-pin="X"]').inputValue(), "output");
    await page.locator("#cancelCellDefinitionButton").click();
    await add("output:z", "ends", /^z · output/); await apply();
    const builtinPath = await pathSnapshot();
    assert.match(builtinPath.summary, /^complete/i);
    for (const id of ["cell:G", "cell:C", "input:a", "input:b", "input:c"]) assert.ok(builtinPath.nodes.includes(id), id);
    async function editComplexCell() {
      await closeReport();
      await page.locator('#schematicMount [data-node-id="cell:C"] .node-shape').first().click();
      await page.locator("#editCellDefinitionButton").click();
    }
    async function commitCellDefinition(selector = '#cellDefinitionForm button[type="submit"]') {
      await page.evaluate(() => { window.beforeCellConfigSvg = document.querySelector("#schematicMount svg"); });
      await page.locator(selector).click();
      await page.waitForFunction(() => document.querySelector("#schematicMount svg") &&
        document.querySelector("#schematicMount svg") !== window.beforeCellConfigSvg);
    }
    await editComplexCell();
    assert.equal(await page.locator("#cellDefinitionGateKind").inputValue(), "AUTO");
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "netlistGraphBuilder.cellConfig.v1") {
          Storage.prototype.setItem = original;
          throw Object.assign(new Error("injected Cell Config save failure", { cause: new Error("storage test cause") }),
            { code: "cell-config.test-storage" });
        }
        return original.call(this, key, value);
      };
    });
    await page.locator('#cellDefinitionForm button[type="submit"]').click();
    assert.equal(await page.locator("#cellDefinitionDialog").isVisible(), true);
    await page.locator("#cancelCellDefinitionButton").click();
    const configFailures = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((row) => row.details?.code === "cell-config.test-storage");
    assert.equal(configFailures.length, 1);
    assert.equal(configFailures[0].details.operation, "save-cell-config");
    assert.equal(configFailures[0].details.cellType, "AOI21_X1");
    assert.equal(configFailures[0].details.moduleName, "builtin_logic");
    assert.equal(configFailures[0].details.error.cause.message, "storage test cause");
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const configLogRow = page.locator("#processLogList li").filter({ hasText: "injected Cell Config save failure" }).last();
    await configLogRow.locator("summary").click();
    assert.deepEqual(JSON.parse(await configLogRow.locator("details[open] pre").innerText()), configFailures[0].details);
    await page.locator("#closeProcessLogButton").click();
    assert.deepEqual(await pathSnapshot(), builtinPath);
    await editComplexCell(); await commitCellDefinition();
    assert.deepEqual(await pathSnapshot(), builtinPath, "saving an inferred complex cell must preserve its full cone");
    await editComplexCell();
    await page.locator("#cellDefinitionDisplayName").fill("Renamed complex cell");
    await commitCellDefinition();
    assert.deepEqual(await pathSnapshot(), builtinPath, "display-only edits must preserve automatic dependencies");
    const savedAutomatic = await page.evaluate(() => JSON.parse(localStorage.getItem("netlistGraphBuilder.cellConfig.v1")).cells.AOI21_X1);
    assert.deepEqual(savedAutomatic, { displayName: "Renamed complex cell", gateKind: "AUTO", pins: {} });
    await reloadPath();
    assert.deepEqual(await pathSnapshot(), builtinPath, "persisted Auto survives reload");
    await editComplexCell();
    await page.locator("#cellDefinitionGateKind").selectOption("BLACKBOX");
    await commitCellDefinition();
    assert.deepEqual(await pathSnapshot(), builtinPath, "explicit blackbox display kind preserves structural input-to-output paths");
    await editComplexCell(); await commitCellDefinition("#deleteCellDefinitionButton");
    assert.deepEqual(await pathSnapshot(), builtinPath, "deleting a kind override does not change structural paths");
    await page.locator("#fileInput").setInputFiles(file("operator_input.v",
      "module operator_input(input a,input b,input c,output z); AND2_X1 OP_INPUT(.A1(a & b),.A2(c),.ZN(z)); endmodule"));
    await page.locator('#schematicMount [data-operator-family="AND"]').waitFor();
    await add("output:z", "ends", /^z · output/); await apply();
    const operatorInputPath = await pathSnapshot();
    assert.match(operatorInputPath.summary, /^complete/i);
    for (const id of ["cell:OP_INPUT", "input:a", "input:b", "input:c"]) assert.ok(operatorInputPath.nodes.includes(id), id);
    for (const [name, levels] of [["a", 2], ["b", 2], ["c", 1]]) await assertLevels(name, levels, 0);
    await page.locator("#fileInput").setInputFiles(file("unsupported_expression.v",
      "module unsupported_expression(input a,input b,input c,output z); AND2_X1 EXPR(.A1(user_func(a,b)),.A2(c),.ZN(z)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:EXPR"]').waitFor();
    await add("output:z", "ends", /^z · output/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^partial/i);
    const expressionWarnings = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((row) => row.details?.code === "show-path.partial" && row.details.moduleName === "unsupported_expression");
    assert.equal(expressionWarnings.length, 1);
    assert.equal(expressionWarnings[0].details.operation, "show-path.apply");
    assert.ok(expressionWarnings[0].details.documentId);
    assert.equal(expressionWarnings[0].details.boundaryDiagnostics[0].code, "unverified-cell-pins");
    assert.equal(expressionWarnings[0].details.boundaryDiagnostics[0].pin, "A1");
    assert.match(expressionWarnings[0].details.boundaryDiagnostics[0].reason, /unsupported expression/);
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const expressionLogRow = page.locator("#processLogList li").filter({ hasText: "Show Path returned partial results" }).last();
    await expressionLogRow.locator("summary").click();
    assert.deepEqual(JSON.parse(await expressionLogRow.locator("details[open] pre").innerText()), expressionWarnings[0].details);
    await page.locator("#closeProcessLogButton").click();
    await add("input:a", "starts", /^a · input/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^partial/i);
    await assertUnknownConnection("a", "starts");
    assert.equal((await reportRows())[0].metrics["To selected end"], "unknown");
    await assertUnknownConnection("z", "ends");
    await assertConnectionWarning("unsupported_expression", "A1", "input", 2);
    const unknownInputSvg = await download("#exportSvgButton");
    assert.match(unknownInputSvg, /connection unknown/);
    assert.doesNotMatch(unknownInputSvg, / · unreachable/);
    await page.locator("#fileInput").setInputFiles(file("unsupported_output.v",
      "module unsupported_output(input a,input b,output z); BUF OUT(.A(a),.Y(z & b)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:OUT"]').waitFor();
    await add("input:a", "starts", /^a · input/); await add("output:z", "ends", /^z · output/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^partial/i);
    await assertUnknownConnection("a", "starts");
    await assertUnknownConnection("z", "ends");
    await assertConnectionWarning("unsupported_output", "Y", "output", 1);
    const unknownOutputSvg = await download("#exportSvgButton");
    assert.match(unknownOutputSvg, /connection unknown/);
    assert.doesNotMatch(unknownOutputSvg, / · unreachable/);
    await open(); await action("remove-ends").click();
    await add("OUT.Y", "ends", /^OUT\.Y · pin/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^complete/i);
    await action("tab-ends").click(); await assertLevels("OUT.Y", 0, 1);
    assert.equal(await page.locator("#pathReportBody .path-logic-boundaries").count(), 0);
    const outputWarnings = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((entry) => entry.details?.code === "show-path.partial" && entry.details.moduleName === "unsupported_output");
    assert.equal(outputWarnings.length, 1, "stopping at a real output pin does not report its outgoing expression");
    await page.locator("#fileInput").setInputFiles(file("mismatched_builtin.v",
      "module mismatched_builtin(input a,input b,output z); AND2_X1 BAD(.A1(a),.OTHER(b),.ZN(z)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:BAD"]').waitFor();
    const cellWarnings = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((row) => row.details?.code === "cell.interface-mismatch" && row.details.moduleName === "mismatched_builtin");
    assert.equal(cellWarnings.length, 1);
    assert.equal(cellWarnings[0].details.operation, "cell.recognize");
    assert.equal(cellWarnings[0].details.diagnostics[0].instance, "BAD");
    assert.ok(cellWarnings[0].details.documentId && cellWarnings[0].details.requestId);
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const cellLogRow = page.locator("#processLogList li").filter({ hasText: cellWarnings[0].message }).last();
    await cellLogRow.locator("summary").click();
    assert.deepEqual(JSON.parse(await cellLogRow.locator("details[open] pre").innerText()), cellWarnings[0].details);
    await page.locator("#closeProcessLogButton").click();
    await add("output:z", "ends", /^z · output/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^complete/i);
    assert.deepEqual((await pathSnapshot()).nodes, ["cell:BAD", "input:a", "input:b", "output:z"]);
    assert.equal(await page.locator("#pathReportBody .path-logic-boundaries").count(), 0);
    assert.doesNotMatch(await download("#exportSvgButton"), /unverified-cell-pins/);
    await page.locator("#fileInput").setInputFiles(file("unknown_logic.v",
      "module unknown_logic(input a,output z); MYSTERY U(.A(a),.Y(z)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:U"]').waitFor();
    await add("output:z", "ends", /^z · output/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^complete/i);
    assert.deepEqual((await pathSnapshot()).nodes, ["cell:U", "input:a", "output:z"]);
    await assertLevels("a", 1, 0);
    const logicDetails = page.locator("#pathReportBody .path-logic-boundaries");
    assert.equal(await logicDetails.count(), 0);
    const unknownSvg = await download("#exportSvgButton");
    assert.doesNotMatch(unknownSvg, /unknown-cell-function|Unresolved (?:logic|connection) boundaries/);
    const boundaryWarnings = () => download("#exportProcessLogButton").then((text) => text.trim().split(/\r?\n/).map(JSON.parse)
      .filter((row) => row.details?.code === "show-path.partial" && row.details.moduleName === "unknown_logic"));
    const boundaryLogs = await boundaryWarnings();
    assert.equal(boundaryLogs.length, 0, "an unknown Boolean function does not make structural connectivity partial");
    // An explicitly selected blackbox output is a valid query source.
    await add("U.Y", "starts", /^U\.Y · pin/); await apply();
    assert.match(await page.locator('#pathReportBody .path-report-summary').innerText(), /^complete/i);
    assert.equal(await logicDetails.count(), 0);
    assert.equal((await boundaryWarnings()).length, 0);
    await page.locator("#fileInput").setInputFiles(file("structural_path.v", structuralSource));
    await page.locator('#schematicMount [data-node-id="cell:box"]').waitFor();
    await add("output:z", "ends", /^z · output/); await apply();
    const structural = await pathSnapshot();
    assert.match(structural.summary, /^complete/i);
    assert.deepEqual(structural.nodes, ["cell:box", "cell:gate", "cell:inv", "cell:raw", "cell:state",
      "input:a", "input:b", "input:c", "input:clk", "output:z"]);
    for (const [name, levels] of [["a", 5], ["b", "1…4"], ["c", 4], ["clk", 2]]) await assertLevels(name, levels, 0);
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:raw"].blackbox').count(), 1);
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:gate"].nand').count(), 1);
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:inv"].inv').count(), 1);
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:state"].dff').count(), 1);
    assert.equal(await page.locator('#schematicMount [data-node-id="cell:box"].module').count(), 1);
    await add("input:a", "starts", /^a · input/); await apply();
    await action("tab-ends").click(); await assertLevels("z", 0, 5);
    const structuralLogs = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((entry) => entry.details?.operation === "show-path.apply" && entry.details.moduleName === "structural_path");
    assert.deepEqual(structuralLogs.filter((entry) => ["warning", "error"].includes(entry.level)), []);
    assert.doesNotMatch(await download("#exportSvgButton"), /unknown-cell-function|unverified-cell-pins|unsupported-library-cell/);
    await page.locator("#fileInput").setInputFiles(file("structural_cycle.v",
      "module structural_cycle(input a,output z); wire n,q; DFF_X1 state(.D(n),.CK(a),.Q(q)); INV feedback(.A(q),.Y(n)); BUF out(.A(q),.Y(z)); endmodule"));
    await page.locator('#schematicMount [data-node-id="cell:feedback"]').waitFor();
    await add("input:a", "starts", /^a · input/); await add("output:z", "ends", /^z · output/); await apply();
    await page.locator("#pathReportBody .path-report-explanation .path-report-help > summary").click();
    assert.match(await page.locator("#pathReportBody").innerText(), /partial.*structural-cycle/is);
    assert.doesNotMatch(await page.locator("#pathReportBody").innerText(), /combinational-cycle/);
    const cycleLogs = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter((entry) => entry.details?.code === "show-path.partial" && entry.details.moduleName === "structural_cycle");
    assert.equal(cycleLogs.length, 1);
    assert.equal(cycleLogs[0].details.operation, "show-path.apply");
    assert.ok(cycleLogs[0].details.documentId && cycleLogs[0].details.sessionId);
    assert.ok(cycleLogs[0].details.reasons.includes("structural-cycle"));
    assert.deepEqual(errors, []);
    console.log("Show Path Netlist/AIG/Compare, mapped SOP endpoints, structural blackbox/register/module traversal, connection diagnostics, levels, refresh, undo, clear, JSONL and SVG passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
