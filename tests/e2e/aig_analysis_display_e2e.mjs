import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = await readFile(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url), "utf8");
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const roots = Array.from({ length: 25 }, (_, i) => "x" + i);
const many = [".model shared", ".inputs a b", ".outputs " + roots.join(" "),
  ...roots.flatMap(x => [`.names a b p${x}`, "11 1", `.names a b n${x}`, "00 1", `.names p${x} n${x} ${x}`, "00 1"]), ".end"].join("\n");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 720 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const nav = page.locator("#domainNavigator"), inspector = page.locator("#domainInspector");
  const results = nav.locator("[data-aig-analysis-select]");
  const currentId = () => results.and(nav.locator('[aria-current="true"]')).getAttribute("data-aig-analysis-select");
  const inspectedId = () => inspector.locator("[data-aig-inspected-id]").getAttribute("data-aig-inspected-id");
  const clear = inspector.locator('[data-aig-analysis-action="clear"]');
  const analysisTab = nav.locator('[data-aig-nav-tab="analysis"]');
  const transform = () => page.locator("#schematicMount .schematic-content").getAttribute("transform");
  const nextFrame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const hit = locator => locator.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });
  async function load(name, text, csv = null) {
    if (csv) await page.locator("#fileInput").setInputFiles([file(name, text), file("values.csv", csv)]);
    else await page.locator("#aigFileInput").setInputFiles(file(name, text));
    await page.waitForFunction(name => document.querySelector("#statusBar").textContent.includes("Loaded " + name), name);
    if (!await analysisTab.isVisible()) await page.locator("#toggleNavigatorButton").click();
    await analysisTab.click();
    await nav.locator('[data-aig-analysis-status="complete"], [data-aig-analysis-status="unavailable"]').waitFor();
  }
  async function selectInput(label) {
    await nav.locator('[data-aig-nav-tab="objects"]').click();
    await nav.locator("[data-aig-select]").filter({ has: page.getByText(label, { exact: true }) }).click();
    await inspector.locator('[data-aig-inspector-tab="analysis"]').click();
  }
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { window.copiedField = value; } } });
    });
    await page.goto(url);
    await load("whole.blif", fixture);
    assert.equal(await results.count(), 6);
    await selectInput("c");
    const originalObject = await inspectedId();
    assert.ok(originalObject);
    await analysisTab.click();
    const categories = nav.getByRole("tablist", { name: "Structure analysis" });
    await categories.getByRole("tab").first().press("ArrowRight");
    assert.ok(await categories.getByRole("tab").last().evaluate(tab => tab === document.activeElement));
    assert.equal(await results.count(), 3);
    const canvas = await page.locator("#schematicMount svg").elementHandle();
    const sameCanvas = () => canvas.evaluate(el => el === document.querySelector("#schematicMount svg"));
    const originalTransform = await transform();
    const stopCounting = await page.evaluateHandle(() => {
      const counts = { domainNavigator: 0, domainInspector: 0 };
      const observer = new MutationObserver(records => {
        for (const { target } of records) counts[target.id]++;
      });
      for (const id of Object.keys(counts)) observer.observe(document.getElementById(id), { childList: true });
      return () => {
        observer.disconnect();
        return counts;
      };
    });
    await results.filter({ hasText: "XOR2 · x" }).click();
    await nextFrame();
    assert.match(await inspector.innerText(), /x = a ⊕ b/);
    const replacements = await stopCounting.evaluate(stop => stop());
    for (const count of Object.values(replacements)) assert.ok(count <= 1, "one block selection commits once per pane");
    const selected = await currentId();
    assert.ok(selected);
    await nav.locator('[data-aig-filter="structureType"]').selectOption("mux");
    assert.equal(await results.count(), 1);
    assert.match(await inspector.innerText(), /x = a ⊕ b/);
    assert.ok(await page.locator('[data-aig-analysis-role="block"]').count());
    await nav.getByRole("button", { name: /show current result/i }).click();
    assert.equal(await currentId(), selected);
    await nav.locator("[data-list-filter]").fill("not-a-signal");
    await nav.locator("[data-list-reveal]").click();
    assert.equal(await nav.locator("[data-list-filter]").inputValue(), "");
    assert.equal(await currentId(), selected);
    assert.ok(await sameCanvas());
    assert.equal(await transform(), originalTransform);

    const commands = await page.locator("#setFocusedRootButton, #addFocusedRootButton, #focusedViewButton, [data-path-selection]")
      .evaluateAll(buttons => buttons.filter(button => !button.disabled && button.getClientRects().length).map(button => button.textContent));
    assert.deepEqual(commands, [], "implicit actions must not operate on c behind the XOR result");
    await clear.click();
    assert.equal(await inspectedId(), originalObject);
    assert.ok(await page.locator("#setFocusedRootButton").isEnabled());
    await nav.locator('[data-aig-analysis-category="reconvergence"]').click();

    await results.filter({ hasText: "a → x" }).click();
    await page.waitForFunction(() => /edges \(complete\)/.test(document.querySelector("#domainInspector").innerText));
    const conflicts = () => page.locator("#schematicMount svg").evaluate(svg => {
      const labels = [...svg.querySelectorAll(".aig-analysis-role-label")];
      const shapes = [...svg.querySelectorAll(".aig-node-shape, .aig-block-label rect")];
      return labels.flatMap((label, index) => [...shapes, ...labels.slice(index + 1)].filter(shape => {
        const a = label.getBoundingClientRect(), b = shape.getBoundingClientRect();
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      }).map(shape => [label.textContent, shape.closest("[data-aig-node]")?.dataset.aigNode]));
    });
    for (const role of ["stem", "merge"]) assert.equal(await page.locator(`[data-aig-analysis-role="${role}"] .aig-analysis-halo`).count(), 1);
    assert.deepEqual(await conflicts(), []);
    const labels = page.locator("#schematicMount .aig-analysis-role-label");
    const contents = await labels.allTextContents();
    const canvasBox = await page.locator("#canvas").boundingBox();
    const beforeZoom = await transform();
    await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
    await page.mouse.wheel(0, 250);
    await page.waitForFunction(value => document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== value, beforeZoom);
    await nextFrame();
    assert.deepEqual(await conflicts(), []);
    assert.deepEqual(await labels.allTextContents(), contents);
    const download = page.waitForEvent("download");
    await page.locator("#exportSvgButton").evaluate(button => button.click());
    const svg = await readFile(await (await download).path(), "utf8");
    assert.match(svg, /stroke-dasharray="5 4"/);
    assert.equal((svg.match(/class="aig-analysis-role-label"/g) || []).length, contents.length);
    for (const role of ["stem", "merge"]) assert.ok(svg.includes('data-aig-analysis-role="' + role + '"'));
    assert.ok(await sameCanvas());
    await clear.click();
    assert.equal(await page.locator("[data-aig-analysis-role]").count(), 0);

    await load("shared.blif", many, 'ci,newCiLv,note\na,005," A  B "');
    const analysis = nav.locator('[data-aig-list="analysis-reconvergence"]');
    assert.equal(await analysis.locator("[data-list-index]").first().getAttribute("aria-setsize"), "50");
    const filter = analysis.locator("[data-list-filter]");
    await filter.fill("A X24");
    assert.equal(await results.count(), 1);
    assert.match(await results.innerText(), /a → x24/);
    await nav.locator('[data-aig-analysis-category="block"]').click();
    const blocks = nav.locator('[data-aig-list="analysis-block"]');
    await blocks.locator("[data-list-filter]").fill("x23");
    assert.equal(await results.count(), 1);
    assert.match(await results.innerText(), /XOR2 · x23/);
    await nav.locator('[data-aig-analysis-category="reconvergence"]').click();
    assert.equal(await filter.inputValue(), "A X24");
    await filter.press("Escape");
    await results.first().press("End");
    assert.ok(await analysis.locator('[data-list-index="49"]').evaluate(row => row.contains(document.activeElement)));
    assert.equal(await inspector.locator("[data-aig-analysis-inspected]").count(), 0);
    await nextFrame();
    assert.ok(await hit(analysisTab), "primary tabs stay reachable at the end of the list");
    assert.ok(await hit(results.last()), "last result stays above the status bar");
    await selectInput("a");
    const fields = inspector.locator("[data-aig-ci-input]");
    const note = fields.getByRole("row").filter({ hasText: "note" });
    const raw = note.locator(".aig-ci-value");
    assert.equal(await raw.textContent(), " A  B ");
    assert.match(await fields.innerText(), /005/);
    const visibleValue = await raw.innerText();
    await note.getByRole("button").click();
    const copied = await page.evaluate(() => window.copiedField);
    assert.equal(copied, " A  B ");
    assert.equal(visibleValue, copied);
    assert.match(await note.getByRole("button").getAttribute("aria-label"), /field|value/i);
    const seen = new Set();
    for (const kind of ["block", "reconvergence"]) {
      const list = inspector.locator(`[data-aig-list="object-related-${kind}"]`);
      const go = list.locator("[data-list-go]");
      await go.fill("1");
      await go.press("Enter");
      for (let i = 0; i < 25; i++) {
        const row = list.locator(`[data-list-index="${i}"]`);
        assert.ok(await row.evaluate(row => row.contains(document.activeElement)));
        seen.add(await row.locator("button").getAttribute("data-aig-analysis-select"));
        if (i < 24) await page.keyboard.press("ArrowDown");
      }
    }
    assert.equal(seen.size, 50, "all 25 blocks and 25 witness pairs for input a are accessible");
    await page.keyboard.press("Enter");
    assert.equal(await currentId(),
      await inspector.locator("[data-aig-analysis-inspected]").getAttribute("data-aig-analysis-inspected"));
    await inspector.locator(".aig-witness-list").waitFor();
    assert.deepEqual(await conflicts(), [], "dense fanout cannot place endpoint labels over another node");
    const selectedRelated = await currentId();
    await clear.click();
    await nextFrame();
    const returned = inspector.locator("[data-aig-related]:focus");
    assert.equal(await returned.getAttribute("data-aig-analysis-select"), selectedRelated);
    assert.ok(await hit(returned), "Back returns to the exact visible related record");

    await page.setViewportSize({ width: 1024, height: 768 });
    await nextFrame();
    await load("drawer.blif", fixture);
    await results.first().click();
    await nextFrame();
    assert.ok(await inspector.isVisible());
    assert.ok(await nav.isHidden());
    assert.ok(await inspector.evaluate(el => el.contains(document.activeElement)));
    await clear.click();
    await nextFrame();
    assert.ok(await nav.isVisible());
    assert.ok(await results.first().evaluate(el => el === document.activeElement));

    await page.setViewportSize({ width: 1600, height: 720 });
    await page.locator("#fileMenu > summary").click();
    await page.locator("#aigSearchFirstInput").check();
    await page.keyboard.press("Escape");
    await load("indexed.blif", fixture);
    assert.ok(await page.locator("#schematicMount .search-first-empty").isVisible());
    const indexed = await nav.innerText();
    assert.match(indexed, /Search-first/);
    assert.match(indexed, /Whole|Focused|Show Path/);
    assert.doesNotMatch(indexed, /Analysis complete|No results|Analyze again|\(0\)/);
    assert.deepEqual(errors, []);
    console.log("AIG Analysis display passed");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
