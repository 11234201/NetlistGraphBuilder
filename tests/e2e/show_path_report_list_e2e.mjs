import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const artifactDirectory = resolve(root, "dc_runs/show_path_wide_report_2026_12");
const inputNames = Array.from({ length: 64 }, (_, index) => `input${index}`);
const wires = ["delayed31", "buffered31"], cells = [
  "BUF delay31a(.A(input31),.Y(delayed31));",
  "BUF delay31b(.A(delayed31),.Y(buffered31));",
  "BUF short63(.A(input63),.Y(w));"
];
let layer = inputNames.map((name) => name === "input31" ? "buffered31" : name), gate = 0;
while (layer.length > 1) {
  const next = [];
  for (let index = 0; index < layer.length; index += 2) {
    const output = layer.length === 2 ? "z" : `tree${gate}`;
    if (output !== "z") wires.push(output);
    cells.push(`OR2 gate${gate++}(.A(${layer[index]}),.B(${layer[index + 1]}),.Y(${output}));`);
    next.push(output);
  }
  layer = next;
}
const source = `module sorted_report(${inputNames.map((name) => `input ${name}`).join(",")},output z,output w);
wire ${wires.join(",")};
${cells.join("\n")}
endmodule`;

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const panel = page.locator("#pathPanel"), dialog = page.locator("#pathReportDialog"), report = page.locator("#pathReportBody");
  const list = report.locator(".path-report-list");
  const items = report.locator(".path-report-items");
  const filter = report.locator("input[data-path-filter]"), sort = report.locator("select[data-path-sort]");
  const action = (name) => dialog.locator(`[data-path-action="${name}"]`);
  const rows = () => report.locator(".path-report-row");
  const names = () => rows().locator(".path-object-name").allTextContents();
  const detail = () => report.locator(".path-report-detail");
  const select = (name) => rows().filter({ has: page.locator(".path-object-name", { hasText: new RegExp(`^${name}$`) }) }).click();
  async function closeReport() { if (await dialog.isVisible()) await action("close-report").click(); }
  async function openReport() {
    if (!await dialog.isVisible()) await page.locator("#showPathButton").click();
    await dialog.waitFor();
  }
  async function add(term, side) {
    if (await dialog.isVisible()) await action("edit-query").click();
    await page.locator("#pathFind").fill(term);
    await page.locator("#pathCandidates .path-row").first().locator(`[data-path-action="${side}"]`).click();
  }
  async function download(id) {
    if (!id.startsWith("#pathReport")) await closeReport();
    const waiting = page.waitForEvent("download");
    await page.locator(id).evaluate((element) => element.click());
    return readFile(await (await waiting).path(), "utf8");
  }
  async function logs() {
    const records = (await download("#exportProcessLogButton")).split(/\r?\n/).filter(Boolean).map(JSON.parse);
    await openReport();
    return records;
  }
  async function hideLog() {
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
    await openReport();
  }
  async function copiedRows() {
    await action("copy-report").click();
    return page.evaluate(() => window.copiedPathReport.split(/\r?\n/).filter((line) => line && !line.startsWith("#")).map((line) => line.split("\t")));
  }
  async function metric(name) {
    return detail().locator(".path-metrics > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${name}$`) }) }).locator("dd").innerText();
  }
  async function assertFailureDetails(entry) {
    assert.equal(entry.level, "error");
    assert.equal(entry.details.moduleName, "sorted_report");
    assert.ok(entry.details.documentId && entry.details.sessionId);
    await closeReport();
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
    const logRow = page.locator(`#processLogList li[data-log-sequence="${entry.sequence}"]`);
    await logRow.locator("summary").click();
    assert.deepEqual(JSON.parse(await logRow.locator("details[open] pre").innerText()), entry.details);
    await hideLog();
  }
  try {
    await page.goto(url);
    await page.locator("#fileInput").setInputFiles({ name: "sorted_report.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.locator('#schematicMount [data-node-id="cell:short63"]').waitFor();
    await page.locator("#showPathButton").click();
    await add("output:z", "ends"); await add("output:w", "ends");
    await page.locator("#pathFind").fill("");
    await panel.locator('[data-path-action="apply"]').click();
    await page.waitForFunction(() => document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
    await dialog.waitFor();
    assert.equal(await dialog.evaluate((element) => element.parentElement === document.body), true);
    assert.equal(await action("expand-report").count(), 0, "The full report opens directly without an Expand step");
    await page.evaluate(() => {
      window.originalPathClipboard = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async (text) => { window.copiedPathReport = text; };
    });

    assert.equal(await sort.inputValue(), "longest-desc");
    assert.deepEqual((await names()).slice(0, 4), ["input31", "input0", "input1", "input2"]);
    assert.match(await report.locator("[data-path-count]").innerText(), /64/);
    assert.equal(await action("prev").count(), 0);
    assert.equal(await action("next").count(), 0);
    assert.ok(await rows().count() < 64, "Only a bounded viewport is mounted");
    const rowHeights = await rows().evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
    assert.ok(rowHeights.every((height) => height === 36), "Virtual rows match the measured dense table height");
    await mkdir(artifactDirectory, { recursive: true });
    for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction((mode) => document.querySelector(".workspace").dataset.navigatorMode === mode,
        viewport.width >= 1600 ? "docked" : "drawer");
      await openReport();
      const bounds = await report.evaluate((element) => {
        const clipped = [];
        const unclipped = (control) => {
          const box = control.getBoundingClientRect();
          for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
            if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(ancestor).overflowY)) {
              const parentBox = ancestor.getBoundingClientRect();
              if (box.top < parentBox.top - 1 || box.bottom > parentBox.bottom + 1) {
                clipped.push({ control: control.dataset.pathAction || control.tagName, parent: ancestor.id || ancestor.className,
                  top: box.top, bottom: box.bottom, parentTop: parentBox.top, parentBottom: parentBox.bottom });
                return false;
              }
            }
          }
          return box.height > 0;
        };
        const list = element.querySelector(".path-report-list"), listBox = list.getBoundingClientRect();
        const fullyVisibleRows = [...element.querySelectorAll(".path-report-row")].filter((row) => {
          const box = row.getBoundingClientRect(); return box.top >= listBox.top - 1 && box.bottom <= listBox.bottom + 1;
        }).length;
        const dialog = document.querySelector("#pathReportDialog");
        const scrollers = [dialog, ...dialog.querySelectorAll("*")].filter((node) =>
          ["auto", "scroll"].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1)
          .map((node) => node.id || node.className);
        return { width: element.clientWidth, scroll: element.scrollWidth, documentWidth: document.documentElement.scrollWidth,
          dialogWidth: document.querySelector("#pathReportDialog").getBoundingClientRect().width,
          listHeight: list.clientHeight, fullyVisibleRows, scrollers,
          filterVisible: unclipped(element.querySelector("[data-path-filter]")), sortVisible: unclipped(element.querySelector("[data-path-sort]")),
          tabsVisible: [...element.querySelectorAll(".path-tabs button")].every(unclipped),
          footerVisible: [...element.querySelectorAll(".path-report-footer button")].every(unclipped),
          detailActionsVisible: [...element.querySelectorAll(".path-report-detail button")].every(unclipped),
          closeVisible: unclipped(document.querySelector('[data-path-action="close-report"]')), clipped };
      });
      await page.screenshot({ path: resolve(artifactDirectory, `path-report-${viewport.width}.png`) });
      assert.equal(bounds.documentWidth, viewport.width);
      assert.ok(bounds.scroll <= bounds.width + 1, JSON.stringify(bounds));
      assert.ok(bounds.dialogWidth >= 1000, `The report opens wide by default: ${JSON.stringify(bounds)}`);
      assert.ok(bounds.fullyVisibleRows >= 10, `At least ten complete rows are visible without expanding: ${JSON.stringify(bounds)}`);
      assert.deepEqual(bounds.scrollers, ["path-report-list"], "The report has exactly one vertical scrolling region");
      assert.ok(bounds.filterVisible && bounds.sortVisible, `Search and sort remain visible without scrolling a separate control area: ${JSON.stringify(bounds)}`);
      assert.ok(bounds.tabsVisible && bounds.footerVisible && bounds.detailActionsVisible && bounds.closeVisible,
        `All report sections and actions stay visible: ${JSON.stringify(bounds)}`);
    }
    const fullCopy = await copiedRows();
    assert.equal(fullCopy.length, 65, "Copy covers all reported rows, beyond the mounted window and former 20-row page");
    assert.equal(fullCopy[1][0], "input31");
    assert.equal(fullCopy[1][3], "8");
    assert.equal(fullCopy.at(-1)[0], "input63");

    const modalState = () => page.evaluate(() => ({
      open: document.querySelector("#pathReportDialog").open,
      enabled: document.querySelector("#pathPanel").hasAttribute("data-enabled"),
      query: document.querySelector(".path-query-summary").textContent,
      selection: [...document.querySelectorAll("#schematicMount .node.is-selected")].map((node) => node.dataset.nodeId),
      transform: document.querySelector("#schematicMount .schematic-content").getAttribute("transform"),
      filter: document.querySelector("[data-path-filter]").value
    }));
    await items.focus();
    const beforeModalShortcuts = await modalState();
    for (const key of ["Control+z", "Control+Shift+z", "Control+y", "Alt+ArrowLeft", "Alt+ArrowRight"]) {
      await page.keyboard.press(key);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await modalState(), beforeModalShortcuts, `${key} inside the report cannot navigate or undo the background workspace`);
    }
    for (const consumed of [false, true]) {
      await filter.evaluate((input, consumed) => {
        input.focus();
        const event = new KeyboardEvent("keydown", { key: "Escape", isComposing: !consumed, bubbles: true, cancelable: true });
        if (consumed) event.preventDefault();
        input.dispatchEvent(event);
      }, consumed);
      assert.deepEqual(await modalState(), beforeModalShortcuts,
        consumed ? "An already consumed Escape cannot close the report" : "IME composition Escape cannot close the report");
    }

    await page.evaluate(() => { window.pathScrollSvg = document.querySelector("#schematicMount svg"); });
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await page.waitForFunction(() => [...document.querySelectorAll("#pathReportBody .path-report-row")].some((row) => row.dataset.index === "63"));
    assert.equal((await names()).at(-1), "input63");
    assert.ok(await rows().count() < 64, "The end of the list keeps a bounded DOM");
    assert.ok(await page.evaluate(() => document.querySelector("#schematicMount svg") === window.pathScrollSvg), "Report scrolling does not rebuild the canvas");
    await report.locator(".path-report-explanation .path-report-help > summary").click();
    await items.focus();
    await page.keyboard.press("End");
    assert.match(await detail().innerText(), /input63/);
    assert.ok(await rows().last().evaluate((row) => {
      const box = row.getBoundingClientRect(), viewport = row.closest(".path-report-list").getBoundingClientRect();
      return box.top >= viewport.top && box.bottom <= viewport.bottom + 1;
    }), "Virtual scrolling accounts for expanded explanation content before the table");
    await report.locator(".path-report-explanation .path-report-help > summary").click();

    await filter.fill("input63");
    assert.deepEqual(await names(), ["input63"], "Search finds a row beyond the former first page");
    await select("input63");
    assert.equal(await metric("To selected ends"), "1…6 levels");
    const filteredCopy = await copiedRows();
    assert.equal(filteredCopy.length, 2);
    assert.equal(filteredCopy[1][0], "input63");
    await action("locate").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#schematicMount .node.is-selected").getAttribute("data-node-id"), "input:input63",
      "Mouse Locate closes the report and selects the requested canvas object");
    await openReport();
    assert.equal(await filter.inputValue(), "input63", "Reopening preserves the report filter");
    const errorCount = (await logs()).filter((entry) => entry.level === "error").length;
    await filter.fill("no matching object in this report");
    assert.equal(await rows().count(), 0);
    assert.match(await report.innerText(), /no (?:matching|objects match)/i);
    assert.equal((await logs()).filter((entry) => entry.level === "error").length, errorCount, "An empty filter result is not an error");

    await filter.fill("");
    await sort.selectOption("name-asc");
    assert.deepEqual((await names()).slice(0, 5), ["input0", "input1", "input2", "input3", "input4"], "Numeric name suffixes use natural order");
    await sort.selectOption("name-desc");
    assert.deepEqual((await names()).slice(0, 3), ["input63", "input62", "input61"]);
    await sort.selectOption("shortest-asc");
    assert.equal((await names())[0], "input63", "Shortest sorting uses the range minimum rather than its maximum");
    await sort.selectOption("longest-asc");
    assert.equal((await names())[0], "input0");
    assert.equal((await copiedRows()).at(-1)[0], "input31");

    await sort.selectOption("name-asc");
    await select("input1");
    const detailBeforeFailure = await detail().innerHTML();
    const activeBeforeFailure = await items.getAttribute("aria-activedescendant");
    await detail().evaluate((element) => {
      const original = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
      Object.defineProperty(element, "innerHTML", {
        configurable: true,
        get() { return original.get.call(this); },
        set() {
          delete this.innerHTML;
          throw Object.assign(new Error("injected path detail rendering", { cause: new Error("detail DOM unavailable") }), { code: "render.report-test" });
        }
      });
    });
    await items.focus();
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => document.querySelector("#pathReportMessage").textContent.includes("injected path detail rendering"));
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await detail().innerHTML(), detailBeforeFailure, "A detail rendering failure restores the original detail and action indices");
    assert.equal(await items.getAttribute("aria-activedescendant"), activeBeforeFailure);
    assert.deepEqual(await report.locator('.path-report-row[aria-selected="true"] .path-object-name').allTextContents(), ["input1"]);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#schematicMount .node.is-selected").getAttribute("data-node-id"), "input:input1",
      "Enter after a failed selection locates the restored detail's object");
    const detailFailures = (await logs()).filter((entry) => entry.details?.code === "render.report-test");
    assert.equal(detailFailures.length, 1);
    assert.equal(detailFailures[0].details.operation, "show-path.report-keyboard");
    assert.match(detailFailures[0].details.error.stack, /injected path detail rendering/);
    assert.equal(detailFailures[0].details.error.cause.message, "detail DOM unavailable");
    await assertFailureDetails(detailFailures[0]);
    await items.focus();
    await page.keyboard.press("End");
    assert.match(await detail().innerText(), /input63/);
    assert.equal((await names()).at(-1), "input63", "Keyboard selection reaches a row outside the original viewport");
    await page.keyboard.press("Home");
    assert.match(await detail().innerText(), /input0/);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#schematicMount .node.is-selected").getAttribute("data-node-id"), "input:input0",
      "Keyboard Locate closes the report and selects the requested canvas object");
    await openReport();
    assert.equal(await sort.inputValue(), "name-asc");
    await filter.fill("input0"); await select("input0"); await action("from").click();
    assert.equal(await filter.inputValue(), "", "From this start switches to an unfiltered Ends report");
    assert.equal(await sort.inputValue(), "longest-desc");
    assert.deepEqual(await names(), ["z", "w"]);
    await select("z"); assert.equal(await metric("From start"), "6 levels");
    await select("w"); assert.equal(await metric("From start"), "—");
    assert.match(await detail().innerText(), /unreachable/);
    await action("all").click(); await select("w"); assert.equal(await metric("From start"), "1 level");
    await action("tab-levels").click();
    assert.equal(await sort.inputValue(), "longest-asc");

    await action("tab-starts").click();
    await filter.fill("input63");
    const retainedFilter = await filter.inputValue();
    await closeReport();
    await openReport();
    assert.equal(await filter.inputValue(), retainedFilter, "Close and reopen preserve the filter");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await openReport();
    assert.equal(await filter.inputValue(), retainedFilter);
    await filter.fill(retainedFilter);

    await page.evaluate(() => {
      const previous = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async () => {
        navigator.clipboard.writeText = previous;
        throw Object.assign(new Error("injected full path report copy", { cause: new Error("clipboard denied") }), { code: "clipboard.report-test" });
      };
    });
    await action("copy-report").click();
    await page.waitForFunction(() => document.querySelector("#pathReportMessage").textContent.includes("injected full path report copy"));
    assert.equal(await dialog.isVisible(), true, "A copy failure retains the report dialog");
    const failures = (await logs()).filter((entry) => entry.details?.operation === "show-path.copy-report");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].details.code, "clipboard.report-test");
    assert.match(failures[0].details.error.stack, /injected full path report copy/);
    assert.equal(failures[0].details.error.cause.message, "clipboard denied");
    await assertFailureDetails(failures[0]);
    assert.deepEqual(await names(), ["input63"], "Copy failure retains the filtered report");
    await select("input63");
    await page.evaluate(() => {
      const svg = document.querySelector("#schematicMount svg");
      svg.getBoundingClientRect = function () {
        delete this.getBoundingClientRect;
        throw Object.assign(new Error("injected path Locate failure", { cause: new Error("viewport unavailable") }), { code: "locate.report-test" });
      };
    });
    await action("locate").click();
    await page.waitForFunction(() => document.querySelector("#pathReportMessage").textContent.includes("injected path Locate failure"));
    assert.equal(await dialog.isVisible(), true, "A failed Locate keeps the report open");
    const locateFailures = (await logs()).filter((entry) => entry.details?.code === "locate.report-test");
    assert.equal(locateFailures.length, 1);
    assert.equal(locateFailures[0].details.operation, "show-path.locate");
    assert.match(locateFailures[0].details.error.stack, /injected path Locate failure/);
    assert.equal(locateFailures[0].details.error.cause.message, "viewport unavailable");
    await assertFailureDetails(locateFailures[0]);
    assert.deepEqual(errors, []);
    console.log("Show Path wide report: 64 starts, ten visible dense rows, one scroll region, filtering/copy/sorting, close/reopen, mouse/keyboard Locate auto-close, failure retention and JSONL passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
