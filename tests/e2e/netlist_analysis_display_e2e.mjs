import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

// The default follows the delivered stage. Earlier stages exercise the same fixtures and
// report observations without making a known presentation defect the oracle.
const args = process.argv.slice(2);
assert.ok(!args.length || args.length === 1 && /^--stage=[0-4]$/.test(args[0]), "Expected --stage=0..4");
const stage = args.length ? Number(args[0].at(-1)) : 4;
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
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const result = async row => {
      const expected = await row.getAttribute("data-recon-result");
      await row.click();
      await detail.waitFor();
      await page.waitForFunction(() => /Connections between endpoints\s*complete/i.test(
        document.querySelector("#netlistAnalysisDetail")?.textContent));
      await settle();
      if (stage >= 2) assert.equal(await nav.locator('[aria-pressed="true"]').getAttribute("data-recon-result"), expected);
      assert.equal(await detail.locator("[data-path-branch]:visible").count(), 2);
    };
    const snapshot = async (label, extra = {}) => {
      await settle();
      const observed = await page.evaluate(() => {
        const get = selector => document.querySelector(selector);
        return {
          summary: get("#selectionSummaryButton").textContent,
          inspector: get("#inspectorPanel").innerText.replace(/\s+/g, " ").trim().slice(0, 1700),
          page: get('[data-recon-page="list"]')?.dataset.currentPage,
          selected: get('#netlistAnalysis [aria-pressed="true"]')?.dataset.reconResult,
          focus: document.activeElement.dataset.reconAction || document.activeElement.tagName,
          roots: get("#focusedRootPreview")?.textContent
        };
      });
      if (stage < 4) console.log(label, JSON.stringify({ ...observed, ...extra }));
      return observed;
    };
    try {
      await page.goto(url);
      await q("#schematicMount svg").waitFor();
      await q("#fileInput").setInputFiles({ name: "test.v", mimeType: "text/plain", buffer: Buffer.from(source) });
      await q(`#schematicMount [data-node-id="cell:${cell}"]`).waitFor();
      if (!await q("#navigatorPanel").isVisible()) await q("#toggleNavigatorButton").click();
      await q('[data-nav-tab="analysis"]').click();
      await nav.locator('[data-recon-status="complete"]').waitFor();
      await run({ page, q, nav, inspector, detail, action, object, results, result, snapshot, settle });
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }

  await scenario(pair, "b1", 1600, 900, async ({ q, nav, inspector, action, object, results, result, snapshot }) => {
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
    const cleared = await snapshot("A2 clear A");
    assert.equal(cleared.summary, "No selection");
    if (stage >= 1) assert.doesNotMatch(cleared.inspector, /\bb1\b/);

    await object("cell:b1", "leftSchematicMount");
    await object("cell:out1", "rightSchematicMount");
    await nav.locator('[data-recon-status="partial"]').waitFor();
    await action("left").click();
    await result(results);
    const selected = await snapshot("A1 result A after object B");
    assert.match(selected.inspector, /s\s*→\s*m/);
    assert.ok(await q("#leftSchematicMount [data-recon-role]").count());
    assert.equal(await q("#rightSchematicMount [data-recon-role]").count(), 0);
    if (stage >= 1) {
      assert.match(selected.summary, /s\s*→\s*m|reconvergence/i);
      assert.match(selected.inspector, /\bA\b.*\btop\b/);
      assert.doesNotMatch(selected.inspector, /Traversal|Related reconvergence|B · Compare · peer/);
      for (const id of ["setFocusedRootButton", "addFocusedRootButton"]) {
        assert.ok(!await q("#" + id).isVisible() || await q("#" + id).isDisabled());
      }
      await inspector.getByRole("button", { name: /back to/i }).click();
      assert.equal((await snapshot("A1 return B")).summary, "out1");
    }
  });

  await scenario(pair, "b1", 1366, 768, async ({ page, q, nav, inspector, object, results, snapshot }) => {
    await page.keyboard.press("Escape");
    await object("cell:b1");
    await q("#setFocusedRootButton").click();
    await nav.filter({ hasText: /focused/i }).locator('[data-recon-status="complete"]').waitFor({ state: "attached" });
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    const focused = await snapshot("A5 focused", { scope: await nav.textContent() });
    assert.equal(await results.count(), 0);
    assert.equal(await q('#schematicMount [data-node-id="cell:b2"]').count(), 0);
    assert.match(focused.inspector, /\bb2\b/);
    if (stage >= 1) {
      assert.match(focused.inspector, /full module|whole module/i);
      assert.match(focused.inspector, /b2\s*\(?outside/i);
    }
  });

  await scenario(direct, "inv", 1600, 800, async ({ inspector, object, results, result, snapshot }) => {
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    const depth = await snapshot("A5 shortest paths");
    assert.match(depth.inspector, /Fanout .*2 1\b/);
    if (stage >= 1) assert.match(depth.inspector, /shortest.{0,60}hop/i);
    await result(results);
    assert.match((await snapshot("A5 witness")).inspector, /2 gates/);
  });

  await scenario(many, "inv0", 1600, 680, async ({ page, q, nav, inspector, detail, action, object, results, result, snapshot, settle }) => {
    const svg = await q("#schematicMount svg").elementHandle();
    assert.equal(await results.count(), 12);
    await action("list+").press("Enter");
    const next = await snapshot("B3 keyboard");
    assert.equal(next.page, "2");
    if (stage >= 3) assert.equal(next.focus, "list-");
    await action("list-").click();
    await object("input:s");
    await inspector.locator('[data-inspector-tab="analysis"]').click();
    await action("related+").click();
    const last = inspector.locator("[data-recon-result]:visible");
    const id = await last.getAttribute("data-recon-result");
    await result(last);
    const jump = await snapshot("B2 related 13");
    if (stage >= 2) {
      assert.equal(jump.page, "2");
      assert.equal(jump.selected, id);
    }
    if (jump.page === "2") await action("list-").click();
    if (stage >= 2) {
      await nav.getByRole("button", { name: /show current result/i }).click();
      assert.equal((await snapshot("B2 reveal")).selected, id);
      await action("list-").click();
    }
    await result(results.first());
    await inspector.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await settle();
    const before = await inspector.evaluate(el => el.scrollTop);
    await result(results.nth(1));
    const heading = await detail.locator("h3:visible").first().boundingBox();
    const bounds = await inspector.boundingBox();
    await snapshot("B3 new result", { before, heading, bounds });
    if (stage >= 3) {
      const tabBottom = await inspector.locator("[data-inspector-tabs]").evaluate(el => el.getBoundingClientRect().bottom);
      assert.ok(heading.y >= Math.max(bounds.y, tabBottom) && heading.y + heading.height <= bounds.y + bounds.height);
    }
    assert.ok(await svg.evaluate(el => el.isConnected));
    await q("#aigFileInput").setInputFiles(fileURLToPath(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url)));
    await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded structure_analysis.blif"));
    await q("#domainInspector").waitFor();
    const domain = await snapshot("A2 switch to AIG");
    if (stage >= 1) assert.equal(domain.summary, "No selection");
  });

  await scenario(many, "inv0", 1024, 600, async ({ q, page, results, result, snapshot, action, settle }) => {
    const row = results.last();
    await row.scrollIntoViewIfNeeded();
    const scroll = () => q("#navigatorPanel").evaluate(el => el.scrollTop);
    const original = await scroll();
    await result(row);
    await snapshot("B5 drawer");
    assert.ok(await q("#inspectorPanel").isVisible());
    assert.ok(await q("#navigatorPanel").isHidden());
    if (stage >= 3) {
      assert.ok(original > 0);
      assert.ok(await page.evaluate(() => document.querySelector("#inspectorPanel").contains(document.activeElement)));
      await action("clear").click();
      await settle();
      assert.ok(await q("#navigatorPanel").isVisible());
      assert.ok(await row.evaluate(el => el === document.activeElement));
      assert.equal(await scroll(), original);
    }
  });

  await scenario(pair, "b1", 1600, 800, async ({ page, q, inspector, detail, object, action, results, result, snapshot, settle }) => {
    await object("cell:b1");
    await result(results);
    const witnesses = await detail.locator(".recon-path .recon-wire:visible").allInnerTexts();
    assert.equal(witnesses.length, 4);
    const view = await snapshot("B1 witnesses");
    if (stage >= 2) {
      assert.match(view.inspector, /4 edges.*0 additional/i);
      assert.doesNotMatch(view.inspector, /Related reconvergence|Traversal/);
      assert.equal(await detail.locator(".recon-wire:visible").count(), 4);
      await inspector.getByText(/show all connections/i).click();
      const rows = await detail.locator(".recon-wire:visible").allInnerTexts();
      assert.deepEqual(rows.slice(4), [witnesses[1], witnesses[3], witnesses[0], witnesses[2]]);
    }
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
    if (stage >= 4) {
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
    }
    await action("clear").click();
    await settle();
    const cleared = await style();
    await snapshot("B7 selected wire", { before, selected, cleared });
    assert.ok(cleared.selected && !cleared.role);
    assert.equal(selected.d, before.d);
    assert.equal(cleared.d, before.d);
    assert.equal(await viewport(), originalTransform);
    if (stage >= 4) {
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
    }
  });
  console.log(`Netlist Analysis display stage ${stage} passed`);
}, { root, chromium, executablePath: process.env.NGB_CHROME });
