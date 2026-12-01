import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const artifactDirectory = resolve(root, "dc_runs/show_path_sorted_report_2026_12");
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
  const panel = page.locator("#pathPanel"), report = page.locator("#pathReportBody");
  const list = report.locator(".path-report-list");
  const filter = report.locator("input[data-path-filter]"), sort = report.locator("select[data-path-sort]");
  const action = (name) => panel.locator(`[data-path-action="${name}"]`);
  const rows = () => report.locator(".path-report-row");
  const names = () => rows().locator(".path-object-name").allTextContents();
  const detail = () => report.locator(".path-report-detail");
  const select = (name) => rows().filter({ has: page.locator(".path-object-name", { hasText: new RegExp(`^${name}$`) }) }).click();
  async function add(term, side) {
    await page.locator("#pathFind").fill(term);
    await page.locator("#pathCandidates .path-row").first().locator(`[data-path-action="${side}"]`).click();
  }
  async function download(id) {
    const waiting = page.waitForEvent("download");
    await page.locator(id).evaluate((element) => element.click());
    return readFile(await (await waiting).path(), "utf8");
  }
  async function logs() {
    return (await download("#exportProcessLogButton")).split(/\r?\n/).filter(Boolean).map(JSON.parse);
  }
  async function hideLog() {
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
    if (!await panel.isVisible()) await page.locator("#showPathButton").click();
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
    await action("apply").click();
    await page.waitForFunction(() => document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
    await page.locator("#pathFind").fill("");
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
    assert.ok(rowHeights.every((height) => height === 72), "Virtual rows match the measured compact height");
    const fullCopy = await copiedRows();
    assert.equal(fullCopy.length, 65, "Copy covers all reported rows, beyond the mounted window and former 20-row page");
    assert.equal(fullCopy[1][0], "input31");
    assert.equal(fullCopy[1][3], "8");
    assert.equal(fullCopy.at(-1)[0], "input63");

    await page.evaluate(() => { window.pathScrollSvg = document.querySelector("#schematicMount svg"); });
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await page.waitForFunction(() => [...document.querySelectorAll("#pathReportBody .path-report-row")].some((row) => row.dataset.index === "63"));
    assert.equal((await names()).at(-1), "input63");
    assert.ok(await rows().count() < 64, "The end of the list keeps a bounded DOM");
    assert.ok(await page.evaluate(() => document.querySelector("#schematicMount svg") === window.pathScrollSvg), "Report scrolling does not rebuild the canvas");

    await filter.fill("input63");
    assert.deepEqual(await names(), ["input63"], "Search finds a row beyond the former first page");
    await select("input63");
    assert.equal(await metric("To selected ends"), "1…6 levels");
    const filteredCopy = await copiedRows();
    assert.equal(filteredCopy.length, 2);
    assert.equal(filteredCopy[1][0], "input63");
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
    await list.focus();
    await page.keyboard.press("End");
    assert.match(await detail().innerText(), /input63/);
    assert.equal((await names()).at(-1), "input63", "Keyboard selection reaches a row outside the original viewport");
    await page.keyboard.press("Home");
    assert.match(await detail().innerText(), /input0/);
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
    const expandedFilter = await filter.inputValue();
    await action("expand-report").click();
    assert.equal(await page.locator("#pathReport.path-report-expanded").count(), 1);
    await mkdir(artifactDirectory, { recursive: true });
    await filter.fill("");
    await page.screenshot({ path: resolve(artifactDirectory, "path-report-expanded.png") });
    await filter.fill(expandedFilter);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#pathReport.path-report-expanded").count(), 0);
    assert.equal(await filter.inputValue(), expandedFilter);
    await filter.fill("");
    for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction((mode) => document.querySelector(".workspace").dataset.navigatorMode === mode,
        viewport.width >= 1600 ? "docked" : "drawer");
      if (!await panel.isVisible()) await page.locator("#showPathButton").click();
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
        return { width: element.clientWidth, scroll: element.scrollWidth, documentWidth: document.documentElement.scrollWidth,
          listHeight: element.querySelector(".path-report-list").clientHeight,
          filterVisible: unclipped(element.querySelector("[data-path-filter]")), sortVisible: unclipped(element.querySelector("[data-path-sort]")),
          tabsVisible: [...element.querySelectorAll(".path-tabs button")].every(unclipped),
          footerVisible: [...element.querySelectorAll(".path-report-footer button")].every(unclipped), clipped };
      });
      await page.screenshot({ path: resolve(artifactDirectory, `path-report-${viewport.width}.png`) });
      assert.equal(bounds.documentWidth, viewport.width);
      assert.ok(bounds.scroll <= bounds.width + 1, JSON.stringify(bounds));
      assert.ok(bounds.listHeight >= 72, "The narrow sidebar keeps at least one full compact row visible");
      assert.ok(bounds.filterVisible && bounds.sortVisible, `Search and sort remain visible without scrolling a separate control area: ${JSON.stringify(bounds)}`);
      assert.ok(bounds.tabsVisible && bounds.footerVisible, `Report sections and footer actions stay visible: ${JSON.stringify(bounds)}`);
    }
    await filter.fill(expandedFilter);

    await page.evaluate(() => {
      const previous = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async () => {
        navigator.clipboard.writeText = previous;
        throw Object.assign(new Error("injected full path report copy", { cause: new Error("clipboard denied") }), { code: "clipboard.report-test" });
      };
    });
    await action("copy-report").click();
    await page.waitForFunction(() => document.querySelector("#pathMessage").textContent.includes("injected full path report copy"));
    const failures = (await logs()).filter((entry) => entry.details?.operation === "show-path.copy-report");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].details.code, "clipboard.report-test");
    assert.match(failures[0].details.error.stack, /injected full path report copy/);
    assert.equal(failures[0].details.error.cause.message, "clipboard denied");
    await assertFailureDetails(failures[0]);
    assert.deepEqual(await names(), ["input63"], "Copy failure retains the filtered report");
    assert.deepEqual(errors, []);
    console.log("Show Path continuous report: 64 starts, virtual scroll, full filtering/copy, numeric/natural sorting, keyboard, source distances, expansion, narrow layouts and JSONL passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
