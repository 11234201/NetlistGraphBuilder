import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const pair = `module top(input s,output z);
  wire p,q; BUF b1(.A(s),.Y(p)); INV b2(.A(s),.Y(q)); NAND2 m(.A(p),.B(q),.Y(z)); endmodule
module peer(input s,output z);
  wire x,y; BUF c1(.A(y),.Y(x)); BUF c2(.A(x),.Y(y)); BUF out1(.A(s),.Y(z)); endmodule`;
const direct = `module depth(input s); wire q,y; INV inv(.A(s),.Y(q));
  NAND2 merge(.A(s),.B(q),.Y(y)); endmodule`;
const branches = Array.from({ length: 13 }, (_, i) =>
  `wire q${i}, y${i}; INV inv${i}(.A(s),.Y(q${i})); NAND2 merge${i}(.A(s),.B(q${i}),.Y(y${i}));`);
const many = "module many(input s);" + branches.join("\n") + "endmodule";

async function checkWirePixels(page, [x, y], colors) {
  // Inspect the painted line itself. A class or filter can match even when
  // the SVG renderer clips the outline on a horizontal or vertical segment.
  const png = await page.screenshot({ clip: { x: Math.floor(x) - 9, y: Math.floor(y) - 9, width: 18, height: 18 } });
  const counts = await page.evaluate(async ({ pixels, colors }) => {
    const img = new Image();
    img.src = "data:image/png;base64," + pixels;
    await img.decode();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const rgba = ctx.getImageData(0, 0, img.width, img.height).data;
    return colors.map(color => {
      const rgb = color.match(/\d+/g).slice(0, 3).map(Number);
      let count = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgb.every((v, j) => Math.abs(rgba[i + j] - v) < 24)) count++;
      }
      return count;
    });
  }, { pixels: png.toString("base64"), colors });
  assert.ok(counts.every(count => count >= 3), JSON.stringify({ colors, counts }));
}

await runBrowserTest(async ({ browser, url }) => {
  async function scenario(source, cell, width, height, run) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const q = selector => page.locator(selector);
    const nav = q("#netlistAnalysis"), inspector = q("#selectionDetails"), detail = q("#netlistAnalysisDetail");
    const results = nav.locator("[data-recon-result]");
    const action = id => q(`[data-recon-action="${id}"]:visible`).first();
    const object = (id, host = "schematicMount") => q(`#${host} [data-node-id="${id}"] .node-shape`).first().click();
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const selectedId = () => nav.locator('[aria-pressed="true"]').getAttribute("data-recon-result");
    const panelText = async () => {
      await settle();
      return (await q("#inspectorPanel").innerText()).replace(/\s+/g, " ").trim();
    };
    const summary = () => q("#selectionSummaryButton").textContent();
    const result = async row => {
      const expected = await row.getAttribute("data-recon-result");
      await row.click();
      await detail.waitFor();
      await page.waitForFunction(() => /Connections between endpoints\s*complete/i.test(
        document.querySelector("#netlistAnalysisDetail")?.textContent));
      await settle();
      if (await nav.isVisible()) assert.equal(await selectedId(), expected);
      else {
        assert.equal(await results.count(), 0, "Hidden drawers release their rows");
        assert.equal(JSON.parse(await detail.getAttribute("data-result-key"))[1], expected);
      }
      assert.equal(await detail.locator("[data-path-branch]:visible").count(), 2);
      return expected;
    };
    try {
      await page.goto(url);
      await q("#schematicMount svg").waitFor();
      await q("#fileInput").setInputFiles({ name: "test.v", mimeType: "text/plain", buffer: Buffer.from(source) });
      await q(`#schematicMount [data-node-id="cell:${cell}"]`).waitFor();
      if (!await q("#navigatorPanel").isVisible()) await q("#toggleNavigatorButton").click();
      await q('[data-nav-tab="analysis"]').click();
      await nav.locator('[data-recon-status="complete"]').waitFor();
      await run({ page, q, nav, inspector, detail, action, object, results, result, selectedId, panelText, summary, settle });
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }

  await scenario(pair, "b1", 1600, 900, async ({ q, nav, inspector, action, object, results, result, panelText, summary, settle }) => {
    await q("#compareButton").click();
    await q("#leftModuleSelect").selectOption("top");
    await q("#rightModuleSelect").selectOption("peer");
    await q("#applyCompareButton").click();
    await q("#rightSchematicMount svg").waitFor();
    await object("cell:b1", "leftSchematicMount");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    await inspector.locator("[data-recon-result]:visible").first().waitFor();
    await q("#searchInput").fill("top");
    await q(".search-result").filter({ has: q('.search-result-kind').filter({ hasText: /module$/i }) })
      .locator('[data-search-index]').first().click();
    await q("#statusBar").filter({ hasText: /Search: A · top/ }).waitFor();
    assert.doesNotMatch(await panelText(), /\bb1\b/);
    assert.equal(await summary(), "No selection");

    await object("cell:b1", "leftSchematicMount");
    await object("cell:out1", "rightSchematicMount");
    await nav.locator('[data-recon-status="partial"]').waitFor();
    await action("left").click();
    await result(results);
    const selected = await panelText();
    assert.match(selected, /s\s*→\s*m/);
    assert.ok(await q("#leftSchematicMount [data-recon-role]").count());
    assert.equal(await q("#rightSchematicMount [data-recon-role]").count(), 0);
    assert.match(await summary(), /s\s*→\s*m|reconvergence/i);
    assert.match(selected, /\bA\b.*\btop\b/);
    assert.doesNotMatch(selected, /Traversal|Related reconvergence|B · Compare · peer/);
    for (const id of ["setFocusedRootButton", "addFocusedRootButton"]) {
      assert.ok(!await q("#" + id).isVisible() || await q("#" + id).isDisabled());
    }
    await inspector.getByRole("button", { name: /back to/i }).click();
    await settle();
    assert.equal(await summary(), "out1");
  });

  await scenario(pair, "b1", 1366, 768, async ({ page, q, nav, inspector, object, results, panelText }) => {
    await page.keyboard.press("Escape");
    await object("cell:b1");
    await q("#setFocusedRootButton").click();
    await nav.filter({ hasText: /focused/i }).locator('[data-recon-status="complete"]').waitFor({ state: "attached" });
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    const focused = await panelText();
    assert.equal(await results.count(), 0);
    assert.equal(await q('#schematicMount [data-node-id="cell:b2"]').count(), 0);
    assert.match(focused, /\bb2\b/);
    assert.match(focused, /full module|whole module/i);
    assert.match(focused, /b2\s*\(?outside/i);
  });

  await scenario(direct, "inv", 1600, 800, async ({ inspector, object, results, result, panelText }) => {
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    const depth = await panelText();
    assert.match(depth, /Fanout .*2 1\b/);
    assert.match(depth, /shortest.{0,60}hop/i);
    await result(results);
    assert.match(await panelText(), /2 gates/);
  });

  await scenario(many, "inv0", 1600, 680, async ({ page, q, nav, inspector, detail, action, object, results, result, selectedId, summary, settle }) => {
    const svg = await q("#schematicMount svg").elementHandle();
    const filter = nav.locator("[data-list-filter]");
    await filter.fill("merge12");
    assert.equal(await results.count(), 1);
    await filter.press("Escape");
    await results.first().press("End");
    await settle();
    const last = nav.locator('[data-list-index="12"]');
    assert.ok(await last.evaluate(el => el === document.activeElement));
    assert.equal(await nav.locator('[data-recon-result][aria-pressed=true]').count(), 0);
    await last.press("Home");
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    const related = inspector.locator('[data-recon-list="related"]');
    await related.locator("[data-list-go]").fill("13");
    await related.locator("[data-list-go]").press("Enter");
    const id = await result(related.locator('[data-list-index="12"]'));
    await settle();
    assert.equal(await selectedId(), id);
    await filter.fill("missing");
    assert.equal(await results.count(), 0);
    await nav.getByRole("button", { name: /show current result/i }).click();
    await settle();
    assert.equal(await selectedId(), id);
    await last.press("Home");
    await result(results.first());
    await inspector.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await settle();
    await result(results.nth(1));
    const heading = await detail.locator("h3:visible").first().boundingBox();
    const bounds = await inspector.boundingBox();
    const tabBottom = await inspector.locator("[data-inspector-tabs]").evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(heading.y >= Math.max(bounds.y, tabBottom) && heading.y + heading.height <= bounds.y + bounds.height);
    assert.ok(await svg.evaluate(el => el.isConnected));
    await q("#aigFileInput").setInputFiles(fileURLToPath(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url)));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded structure_analysis.blif"));
    await q("#domainInspector").waitFor();
    await settle();
    assert.equal(await summary(), "No selection");
  });

  await scenario(many, "inv0", 1024, 600, async ({ q, page, results, result, action, settle }) => {
    await results.first().press("End");
    const row = q('#netlistAnalysis [data-list-index="12"]');
    await settle();
    const scroll = () => q("#navigatorPanel").evaluate(el => el.scrollTop);
    const original = await scroll();
    await result(row);
    assert.ok(await q("#inspectorPanel").isVisible());
    assert.ok(await q("#navigatorPanel").isHidden());
    assert.ok(original > 0);
    assert.ok(await page.evaluate(() => document.querySelector("#inspectorPanel").contains(document.activeElement)));
    await action("clear").click();
    await settle();
    assert.ok(await q("#navigatorPanel").isVisible());
    assert.ok(await row.evaluate(el => el === document.activeElement), JSON.stringify(await page.evaluate(() => ({
      focus: document.activeElement.outerHTML.slice(0,200), scroll: document.querySelector("#navigatorPanel").scrollTop,
      rows: [...document.querySelectorAll("#netlistAnalysis [data-recon-result]")].map(r => r.dataset.listIndex)
    }))));
    assert.equal(await scroll(), original);
  });

  await scenario(pair, "b1", 1600, 800, async ({ page, q, inspector, detail, object, action, results, result, panelText, settle }) => {
    await object("cell:b1");
    await result(results);
    const witnesses = await detail.locator(".recon-path .recon-wire:visible").allInnerTexts();
    assert.equal(witnesses.length, 4);
    const view = await panelText();
    assert.match(view, /4 edges.*0 additional/i);
    assert.doesNotMatch(view, /Related reconvergence|Traversal/);
    assert.equal(await detail.locator(".recon-wire:visible").count(), 4);
    await inspector.getByText(/show all connections/i).click();
    const rows = await detail.locator(".recon-wire:visible").allInnerTexts();
    assert.deepEqual(rows.slice(4), [witnesses[1], witnesses[3], witnesses[0], witnesses[2]]);
    const wire = q('#schematicMount .edge[data-net="p"] .wire').first();
    const style = () => wire.evaluate(el => {
      const edge = el.closest(".edge"), css = getComputedStyle(el);
      return { role: edge.dataset.reconRole, selected: edge.classList.contains("is-selected"), d: el.getAttribute("d"),
        stroke: css.stroke, filter: [css.filter, getComputedStyle(edge).filter],
        strokes: [...edge.querySelectorAll("path")].map(path => getComputedStyle(path).stroke) };
    });
    const before = await style();
    const viewport = () => q("#schematicMount .schematic-content").getAttribute("transform");
    const originalTransform = await viewport();
    const point = await wire.evaluate(el => {
      const p = el.getPointAtLength(el.getTotalLength() / 2).matrixTransform(el.getScreenCTM());
      return [p.x, p.y];
    });
    await page.mouse.click(...point);
    await settle();
    const selected = await style();
    assert.ok(selected.selected && before.role && before.role === selected.role);
    const selection = await wire.evaluate(el => getComputedStyle(el).getPropertyValue("--selected").trim());
    const rgb = selection.slice(1).match(/../g).map(pair => Number.parseInt(pair, 16));
    await checkWirePixels(page, point, [before.stroke, "rgb(" + rgb.join(",") + ")"]);
    const exported = page.waitForEvent("download");
    await q("#exportSvgButton").evaluate(button => button.click());
    const svg = await readFile(await (await exported).path(), "utf8");
    const hasBoth = await page.evaluate(markup => {
      const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
      return Boolean(doc.querySelector('.edge.is-selected[data-recon-role][data-net="p"] .wire'));
    }, svg);
    assert.ok(hasBoth, "export keeps selection and analysis on the same logical connection");
    assert.equal(await viewport(), originalTransform);
    await action("clear").click();
    await settle();
    const cleared = await style();
    assert.ok(cleared.selected && !cleared.role);
    assert.equal(selected.d, before.d);
    assert.equal(cleared.d, before.d);
    assert.equal(await viewport(), originalTransform);
    assert.notEqual(before.stroke, cleared.stroke);
    const paint = [...selected.filter, ...selected.strokes].join(" ");
    assert.ok(paint.includes(before.stroke) && paint.includes(cleared.stroke), paint);
    await result(results);
    await q("#rendererSelect").selectOption("canvas", { force: true });
    await page.waitForFunction(() => {
      const info = document.querySelector("#schematicMount").__ngbViewportInspect?.();
      return info?.backend === "canvas" && !info.painting;
    });
    await settle();
    const hit = () => q("#schematicMount").evaluate((mount, [x, y]) =>
      mount.__ngbViewportInspect().hitTest(x, y)?.netName, point);
    assert.equal(await hit(), "p");
    await checkWirePixels(page, point, [before.stroke, cleared.stroke]);
    await action("clear").click();
    await settle();
    assert.equal(await hit(), "p");
    await checkWirePixels(page, point, [cleared.stroke]);
  });
  console.log("Netlist Analysis display passed");
}, { root, chromium, executablePath: process.env.NGB_CHROME });
