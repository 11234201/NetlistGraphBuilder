import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const args = process.argv.slice(2);
assert.ok(!args.length || args.length === 1 && /^--stage=[0-4]$/.test(args[0]), "Expected --stage=0..4");
// The default follows the delivered stage. Earlier stages record the same
// observations, with assertions only for already delivered behavior.
const stage = args.length ? Number(args[0].split("=")[1]) : 4;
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
  const current = results.and(nav.locator('[aria-current="true"]'));
  const clear = inspector.locator('[data-aig-analysis-action="clear"]');
  const analysisTab = nav.locator('[data-aig-nav-tab="analysis"]');
  const nextFrame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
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
  async function record(id, observations) {
    const snapshot = await page.evaluate(() => ({
      summary: document.querySelector("#selectionSummaryButton").textContent,
      inspector: document.querySelector("#domainInspector").innerText.slice(0, 360),
      current: document.querySelector('#domainNavigator [aria-current="true"]')?.innerText,
      focus: document.activeElement?.outerHTML.split(">")[0].slice(0, 180)
    }));
    console.log(JSON.stringify({ stage, id, ...snapshot, ...observations }));
  }
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { window.copiedField = value; } } });
    });
    await page.goto(url);
    await load("whole.blif", fixture);
    assert.equal(await results.count(), 6);
    await selectInput("c");
    const originalObject = await inspector.locator("[data-aig-inspected-id]").getAttribute("data-aig-inspected-id");
    assert.ok(originalObject);
    await analysisTab.click();
    await nav.locator('[data-aig-analysis-category="block"]').click();
    assert.equal(await results.count(), 3);
    await page.evaluate(() => {
      window.originalCanvas = document.querySelector("#schematicMount svg");
      window.originalTransform = window.originalCanvas.querySelector(".schematic-content").getAttribute("transform");
      window.replacements = {};
      for (const id of ["domainNavigator", "domainInspector"]) {
        window.replacements[id] = 0;
        new MutationObserver(records => { window.replacements[id] += records.length; })
          .observe(document.getElementById(id), { childList: true });
      }
    });
    await results.filter({ hasText: "XOR2 · x" }).click();
    await nextFrame();
    assert.match(await inspector.innerText(), /x = a ⊕ b/);
    const replacements = await page.evaluate(() => window.replacements);
    await record("B3", { replacements });
    if (stage >= 3) for (const count of Object.values(replacements)) assert.ok(count <= 1, "one block selection commits once per pane");
    const selected = await current.getAttribute("data-aig-analysis-select");
    assert.ok(selected);
    const filter = nav.locator('[data-aig-filter="structureType"]');
    await filter.selectOption("mux");
    assert.equal(await results.count(), 1);
    assert.match(await inspector.innerText(), /x = a ⊕ b/);
    assert.ok(await page.locator('[data-aig-analysis-role="block"]').count());
    await record("B2", { list: await nav.innerText() });
    if (stage >= 2) {
      await nav.getByRole("button", { name: /show current result/i }).click();
      assert.equal(await current.getAttribute("data-aig-analysis-select"), selected);
    } else await filter.selectOption("all");
    assert.ok(await page.evaluate(() => window.originalCanvas === document.querySelector("#schematicMount svg") &&
      window.originalTransform === window.originalCanvas.querySelector(".schematic-content").getAttribute("transform")));

    const replace = page.locator("#setFocusedRootButton");
    const commands = await page.locator("#setFocusedRootButton, #addFocusedRootButton, #focusedViewButton, [data-path-selection]")
      .evaluateAll(buttons => buttons.filter(button => !button.disabled && button.getClientRects().length).map(button => button.textContent));
    await record("A3", { commands });
    if (stage >= 1) assert.deepEqual(commands, [], "implicit actions must not operate on c behind the XOR result");
    if (await replace.isVisible() && await replace.isEnabled()) {
      await replace.click();
      await page.locator("[data-focused-root-activate]").first().waitFor({ state: "attached" });
      await record("A3 action", { roots: await page.locator("[data-focused-root-activate]").allTextContents() });
      await load("restored.blif", fixture);
    } else {
      await clear.click();
      assert.equal(await inspector.locator("[data-aig-inspected-id]").getAttribute("data-aig-inspected-id"), originalObject);
      assert.equal(await replace.isEnabled(), true);
      await nav.locator('[data-aig-analysis-category="reconvergence"]').click();
    }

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
    const obstacles = await conflicts();
    await record("B7", { obstacles });
    for (const role of ["stem", "merge"]) assert.equal(await page.locator(`[data-aig-analysis-role="${role}"] .aig-analysis-halo`).count(), 1);
    if (stage >= 4) {
      assert.deepEqual(obstacles, []);
      const labels = page.locator("#schematicMount .aig-analysis-role-label");
      const contents = await labels.allTextContents();
      const stageBox = await page.locator("#canvas").boundingBox();
      const transform = () => page.locator("#schematicMount .schematic-content").getAttribute("transform");
      const before = await transform();
      await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
      await page.mouse.wheel(0, 250);
      await page.waitForFunction(value => document.querySelector("#schematicMount .schematic-content").getAttribute("transform") !== value, before);
      await nextFrame();
      assert.deepEqual(await conflicts(), []);
      assert.deepEqual(await labels.allTextContents(), contents);
      const download = page.waitForEvent("download");
      await page.locator("#exportSvgButton").evaluate(button => button.click());
      const svg = await readFile(await (await download).path(), "utf8");
      assert.match(svg, /stroke-dasharray="5 4"/);
      assert.equal((svg.match(/class="aig-analysis-role-label"/g) || []).length, contents.length);
      for (const role of ["stem", "merge"]) assert.ok(svg.includes('data-aig-analysis-role="' + role + '"'));
      assert.ok(await page.evaluate(() => window.originalCanvas === document.querySelector("#schematicMount svg")));
    }
    await clear.click();
    assert.equal(await page.locator("[data-aig-analysis-role]").count(), 0);

    await load("shared.blif", many, 'ci,newCiLv,note\na,005," A  B "');
    assert.equal(await results.count(), 50);
    await results.last().evaluate(button => button.scrollIntoView({ block: "center" }));
    const tabsVisible = await analysisTab.evaluate(tab => {
      const bounds = tab.getBoundingClientRect();
      return tab.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    });
    await record("B5 scroll", { tabsVisible });
    if (stage >= 3) assert.ok(tabsVisible, "primary tabs stay reachable at the end of the list");
    await selectInput("a");
    const fields = inspector.locator("[data-aig-ci-input]");
    const note = fields.getByRole("row").filter({ hasText: "note" });
    const raw = note.locator(".aig-ci-value");
    assert.equal(await raw.textContent(), " A  B ");
    assert.match(await fields.innerText(), /005/);
    const visibleValue = await raw.innerText();
    await note.getByRole("button").click();
    const copied = await page.evaluate(() => window.copiedField);
    await record("B6", { visibleValue, copied });
    assert.equal(copied, " A  B ");
    if (stage >= 2) {
      assert.equal(visibleValue, copied);
      assert.match(await note.getByRole("button").getAttribute("aria-label"), /field|value/i);
    }
    const related = inspector.locator("[data-aig-analysis-select]");
    const ids = () => related.evaluateAll(rows => rows.map(row => row.dataset.aigAnalysisSelect));
    const seen = new Set(await ids());
    await record("B4", { firstPageResults: seen.size });
    assert.equal(seen.size, 40);
    if (stage >= 2) {
      for (const kind of ["blocks", "reconvergence"]) {
        const pager = inspector.getByRole("navigation", { name: new RegExp("related " + kind, "i") });
        await pager.getByRole("button", { name: "Next" }).press("Enter");
        for (const id of await ids()) seen.add(id);
        if (stage >= 3) assert.equal(await pager.evaluate(el => el.contains(document.activeElement)), true);
      }
      assert.equal(seen.size, 50, "all 25 blocks and 25 witness pairs for input a are accessible");
      await related.last().click();
      assert.equal(await current.getAttribute("data-aig-analysis-select"),
        await inspector.locator("[data-aig-analysis-inspected]").getAttribute("data-aig-analysis-inspected"));
      if (stage >= 4) {
        await inspector.locator(".aig-witness-list").waitFor();
        assert.deepEqual(await conflicts(), [], "dense fanout cannot place endpoint labels over another node");
      }
    }
    await page.setViewportSize({ width: 1024, height: 768 });
    await nextFrame();
    await load("drawer.blif", fixture);
    await results.first().click();
    await nextFrame();
    const drawer = { inspectorOpen: await inspector.isVisible(), navigatorOpen: await nav.isVisible() };
    await record("B5 drawer", drawer);
    if (stage >= 3) {
      assert.deepEqual(drawer, { inspectorOpen: true, navigatorOpen: false });
      assert.ok(await inspector.evaluate(el => el.contains(document.activeElement)));
      await inspector.locator('[data-aig-analysis-action="clear"]').click();
      await nextFrame();
      assert.ok(await nav.isVisible());
      assert.ok(await results.first().evaluate(el => el === document.activeElement));
    }

    await page.setViewportSize({ width: 1600, height: 720 });
    await page.locator("#fileMenu > summary").click();
    await page.locator("#aigSearchFirstInput").check();
    await page.keyboard.press("Escape");
    await load("indexed.blif", fixture);
    assert.ok(await page.locator("#schematicMount .search-first-empty").isVisible());
    const indexed = await nav.innerText();
    await record("A4", { indexed });
    if (stage >= 1) {
      assert.match(indexed, /Search-first/);
      assert.match(indexed, /Whole|Focused|Show Path/);
      assert.doesNotMatch(indexed, /Analysis complete|No results|Analyze again|\(0\)/);
    }
    assert.deepEqual(errors, []);
    console.log(`AIG Analysis display through stage ${stage} passed`);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
