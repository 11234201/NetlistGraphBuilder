import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { aigPanelCommand } from "./aig_panel_commands.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const shared = await readFile(new URL("../fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
const outputs = Array.from({ length: 210 }, (_, index) => `out_${String(index).padStart(3, "0")}`);
const paged = `.model panels\n.inputs 雪\n.outputs ${outputs.join(" ")}\n${outputs.map((name) => `.names 雪 ${name}\n1 1`).join("\n")}\n.end`;
const cases = [];

async function load(page, name, text) {
  await page.locator("#aigFileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.waitForFunction((name) => document.querySelector("#statusBar").textContent.includes(`Loaded ${name}`), name);
}

async function panel(page, name, open) {
  const toggle = page.locator(`#toggle${name}Button`);
  if (await toggle.getAttribute("aria-expanded") !== String(open)) await toggle.click();
}

async function activeData(page, field) {
  return page.evaluate((field) => document.activeElement?.dataset[field] ?? null, field);
}

async function checkObjectLists(page) {
  const mappings = Array.from({ length: 205 }, (_, i) => "# b top/path" + String(i).padStart(3, "0"));
  const source = ["# a top/signal", ...mappings, "# n777 unused/name", ".model lists", ".inputs a b",
    ".outputs both b_out " + outputs.join(" "), ".names a a both", "10 1", ".names b b_out", "0 1",
    ...outputs.flatMap(name => [".names a " + name, "1 1"]), ".end"].join("\n");
  await page.setViewportSize({ width: 1920, height: 900 });
  await load(page, "lists.blif", source);
  await panel(page, "Navigator", true);
  await panel(page, "Inspector", true);
  const sourceTab = page.locator('[data-aig-inspector-tab="source"]');
  const names = page.locator('[data-aig-list="names"]');
  const filter = page.locator('[data-aig-filter="nameQuery"]');
  await page.locator('[data-aig-nav-tab="names"]').click();
  await filter.fill("UNUSED");
  assert.match(await names.innerText(), /No corresponding node[\s\S]*Undeclared/);
  assert.equal(await names.locator("[data-aig-select]").count(), 0);
  await filter.fill("b PATH204");
  assert.match(await names.innerText(), /conflicting names/);
  const mapping = names.locator("[data-aig-select]");
  assert.equal(await mapping.getAttribute("data-aig-mapping-index"), "205");
  const nodeId = await mapping.getAttribute("data-aig-select");
  await mapping.click();
  await filter.fill("top/signal");
  await page.locator("[data-aig-show-mapping]").click();
  assert.equal(await filter.inputValue(), "");
  assert.equal(await activeData(page, "aigMappingIndex"), "205");
  assert.equal(await activeData(page, "aigSelect"), nodeId);
  await sourceTab.click();
  const jump = number => aigPanelCommand(page, "ui page", "inspector", String(number));
  const refs = page.locator('[data-aig-list="source-refs"]');
  const mapped = page.locator('[data-aig-list="source-mappings"]');
  const openGroup = group => page.locator(`[data-aig-source-section="source-${group}"]`).click();
  assert.deepEqual(await jump(3), { list: "inspector", page: 3 });
  assert.ok(await mapped.locator('[data-list-index="200"]').evaluate(el => el.contains(document.activeElement)));
  assert.ok(await refs.locator("li").count(), "short group survives navigation into long mappings");
  await openGroup("refs");
  assert.ok(await refs.evaluate(el => el.contains(document.activeElement)));
  await openGroup("mappings");
  assert.ok(await mapped.evaluate(el => el.contains(document.activeElement)));
  await mapped.locator("[data-list-filter]").fill("PATH204");
  assert.equal(await mapped.locator("[data-aig-copy]").getAttribute("data-aig-copy"), "top/path204");
  assert.deepEqual(await jump(1), { code: "UNAVAILABLE" });
  await filter.fill("top/signal");
  await names.locator("[data-aig-select]").click();
  assert.deepEqual(await jump(3), { list: "inspector", page: 3 });
  assert.ok(await refs.locator('[data-list-index="200"]').evaluate(el => el.contains(document.activeElement)));
  assert.equal(await mapped.locator("[data-list-filter]").inputValue(), "");
  assert.equal(await mapped.locator("[data-aig-copy]").getAttribute("data-aig-copy"), "top/signal");
  cases.push("Names preserves mapping occurrences and Source routes the legacy page to either long group");

  await page.locator('[data-aig-inspector-tab="connections"]').click();
  const direction = value => page.locator(`[data-aig-connection-direction="${value}"]`).click();
  await direction("fanin");
  assert.match(await page.locator("#domainInspector").innerText(), /No connections/);
  await direction("fanout");
  const outgoing = page.locator('[data-aig-list="connections-fanout"]');
  assert.deepEqual(await jump(3), { list: "inspector", page: 3 });
  assert.ok(await outgoing.locator('[data-list-index="200"] [data-list-primary]').evaluate(el => el === document.activeElement));
  await page.locator('[data-aig-nav-tab="objects"]').click();
  const jumpObjects = page.locator('[data-aig-list="objects"] [data-list-go]');
  await jumpObjects.fill("101");
  await jumpObjects.press("Enter");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const reveal = page.locator('[data-aig-list="objects"] [data-list-reveal]');
  assert.ok(await reveal.isVisible());
  const start = page.locator('[data-aig-list="objects"] [data-list-index="100"]');
  assert.ok((await start.boundingBox()).y >= await reveal.evaluate(el => el.parentElement.getBoundingClientRect().bottom),
    "Show selection leaves the first visible row unobstructed");
  await page.locator("#navigatorPanel").screenshot({ path: "dc_runs/continuous_lists/aig_objects.png" });
  await page.locator("#inspectorPanel").screenshot({ path: "dc_runs/continuous_lists/aig_connections.png" });
  await page.screenshot({ path: "dc_runs/continuous_lists/aig_workspace.png" });
  await outgoing.locator("[data-list-filter]").fill("both");
  const rows = outgoing.locator("tbody tr");
  assert.equal(await rows.count(), 2);
  assert.match(await outgoing.innerText(), /Positive/);
  assert.match(await outgoing.innerText(), /Inverted/);
  const slots = rows.locator(".aig-connection-meta [data-aig-select]");
  const edges = await slots.evaluateAll(nodes => nodes.map(node => node.dataset.aigSelect));
  assert.equal(new Set(edges).size, 2);
  const target = rows.first().locator("td").last().locator(":scope > [data-aig-select]").last();
  const gate = await target.getAttribute("data-aig-select");
  await target.click();
  const current = page.locator("[data-aig-inspected-id]");
  assert.equal(await current.getAttribute("data-aig-inspected-id"), gate);
  await direction("fanin");
  const incoming = page.locator('[data-aig-list="connections-fanin"]');
  for (const id of edges) {
    await incoming.locator(`[data-aig-select="${id}"]`).click();
    assert.equal(await current.getAttribute("data-aig-inspected-id"), id);
    await page.locator(`#domainInspector [data-aig-select="${gate}"]`).click();
    await direction("fanin");
  }
  cases.push("Connections filters the entire fanout and opens both slots with opposite polarity independently");
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1200 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  await load(page, "panels.blif", paged);
  await panel(page, "Navigator", true);
  await page.locator('[data-aig-nav-tab="objects"]').focus();
  await page.keyboard.press("Enter");
  assert.equal(await activeData(page, "aigNavTab"), "objects");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await activeData(page, "aigNavTab"), "design");
  await page.keyboard.press("ArrowRight");
  assert.equal(await activeData(page, "aigNavTab"), "objects");
  await page.locator('[data-aig-nav-tab="objects"]').press("Space");
  assert.equal(await activeData(page, "aigNavTab"), "objects");

  const nav = page.locator('#domainNavigator [data-aig-list="objects"]');
  const objects = nav.locator("[data-aig-select]");
  assert.equal(await page.locator("#domainNavigator [data-aig-page]").count(), 0);
  assert.ok(await objects.count() < 100);
  const jump = nav.getByRole("textbox", { name: "Go to Objects row" });
  await jump.fill("100");
  await jump.press("Enter");
  const focusedTitle = () => page.evaluate(() => document.activeElement?.title);
  assert.equal(await focusedTitle(), "099");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focusedTitle(), "100");
  for (const title of ["099", "100"]) {
    const row = nav.locator(`[title="${title}"]`);
    assert.ok(await row.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), `${title} is accessible across the old page boundary`);
  }
  await page.keyboard.press("End");
  assert.equal(await focusedTitle(), "雪");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focusedTitle(), "209");
  assert.equal(await page.locator("[data-aig-inspected-id]").count(), 0, "browsing does not open a node");
  const selected = nav.locator('[title="209"]');
  const selectedId = await selected.getAttribute("data-aig-select");
  await selected.focus();
  await page.keyboard.press("Enter");
  assert.equal(await activeData(page, "aigSelect"), selectedId);
  assert.equal(await page.locator("[data-aig-inspected-id]").getAttribute("data-aig-inspected-id"), selectedId);
  await page.locator('[data-aig-inspector-tab="source"]').focus();
  await page.keyboard.press("Enter");
  assert.equal(await activeData(page, "aigInspectorTab"), "source");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await activeData(page, "aigInspectorTab"), "analysis");
  cases.push("panel tabs, adjacent rows across old page boundaries, jump, End and selection retain keyboard focus");

  // Use Chrome's actual IME composition path; replacing the input mid-composition
  // would detach this reference and cancel the browser's composing session.
  const query = page.locator('[data-aig-filter="query"]');
  await query.focus();
  await page.waitForTimeout(200);
  await query.evaluate((input) => {
    window.__aigComposingInput = input;
    window.__aigFilterRenders = 0;
    window.__aigFilterObserver = new MutationObserver((records) => { window.__aigFilterRenders += records.length; });
    window.__aigFilterObserver.observe(document.querySelector("#domainNavigator"), { childList: true });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "雪", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await page.evaluate(() => window.__aigComposingInput.isConnected), true);
  assert.equal(await page.evaluate(() => window.__aigFilterRenders), 0);
  await cdp.send("Input.insertText", { text: "雪" });
  assert.equal(await query.inputValue(), "雪");
  assert.equal(await page.evaluate(() => window.__aigFilterRenders), 1, "the committed text filters once");
  assert.match(await page.locator("#domainNavigator").innerText(), /1 objects/);
  await page.evaluate(() => window.__aigFilterObserver.disconnect());
  await cdp.detach();
  cases.push("IME keeps the original input until its final text is committed once");

  await load(page, "gestures.blif", shared);
  assert.equal(await page.locator('[data-aig-nav-tab="design"]').getAttribute("aria-selected"), "true");
  assert.equal(await page.locator("[data-aig-inspected-id]").count(), 0);
  await panel(page, "Navigator", false);
  await panel(page, "Inspector", true);
  await page.locator("#fitButton").click();
  await page.waitForTimeout(200);
  const zoomResize = await page.evaluate(async () => {
    const content = document.querySelector(".schematic-content"), canvas = document.querySelector("#canvas");
    const box = canvas.getBoundingClientRect();
    const anchor = new DOMPoint(box.x + box.width / 4, box.y + box.height / 3);
    const anchorBefore = anchor.matrixTransform(content.getScreenCTM().inverse());
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: anchor.x,
      clientY: anchor.y, bubbles: true, cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const anchorAfter = anchor.matrixTransform(content.getScreenCTM().inverse());
    const before = content.getScreenCTM().a;
    document.querySelector("#toggleInspectorButton").click();
    const immediate = content.getScreenCTM().a;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { before, immediate, after: content.getScreenCTM().a,
      anchorBefore: { x: anchorBefore.x, y: anchorBefore.y }, anchorAfter: { x: anchorAfter.x, y: anchorAfter.y } };
  });
  assert.ok(Math.abs(zoomResize.anchorBefore.x - zoomResize.anchorAfter.x) < 0.1, JSON.stringify(zoomResize));
  assert.ok(Math.abs(zoomResize.anchorBefore.y - zoomResize.anchorAfter.y) < 0.1, JSON.stringify(zoomResize));
  assert.ok(Math.abs(zoomResize.immediate - zoomResize.before) < 0.002, JSON.stringify(zoomResize));
  assert.ok(Math.abs(zoomResize.after - zoomResize.before) < 0.002, JSON.stringify(zoomResize));
  cases.push("closing a docked panel preserves a pending wheel zoom");

  await panel(page, "Inspector", true);
  await page.locator("#fitButton").click();
  await page.waitForTimeout(200);
  const panResize = await page.evaluate(async () => {
    const content = document.querySelector(".schematic-content"), svg = content.ownerSVGElement;
    const read = () => {
      const rect = svg.getBoundingClientRect();
      const point = new DOMPoint(rect.x + rect.width / 2, rect.y + rect.height / 2).matrixTransform(content.getScreenCTM().inverse());
      const origin = new DOMPoint(0, 0).matrixTransform(content.getScreenCTM());
      return { x: point.x, y: point.y, scale: content.getScreenCTM().a, screenX: origin.x, screenY: origin.y };
    };
    window.__aigPanRead = read;
    return read();
  });
  const canvasBox = await page.locator("#canvas").boundingBox();
  await page.mouse.move(canvasBox.x + 8, canvasBox.y + 8);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 68, canvasBox.y + 38);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const panBeforeResize = await page.evaluate(() => window.__aigPanRead());
  assert.ok(Math.abs(panBeforeResize.x - panResize.x) > 1, "the pointer drag has painted a pan preview");
  assert.ok(Math.abs(panBeforeResize.screenX - panResize.screenX - 60) < 0.1, JSON.stringify({ panResize, panBeforeResize }));
  assert.ok(Math.abs(panBeforeResize.screenY - panResize.screenY - 30) < 0.1, JSON.stringify({ panResize, panBeforeResize }));
  await page.locator("#toggleInspectorButton").evaluate((button) => button.click());
  await page.mouse.up();
  const panAfterResize = await page.evaluate(() => window.__aigPanRead());
  // SVG transforms intentionally serialize to three decimal places. The toolbar
  // changes the fit ratio; measure the centre error in screen pixels rather than
  // imposing a fixed model-unit epsilon on every magnification.
  const centreErrorPixels = Math.hypot(panAfterResize.x - panBeforeResize.x,
    panAfterResize.y - panBeforeResize.y) * panBeforeResize.scale;
  assert.ok(centreErrorPixels < 0.5, JSON.stringify({ panBeforeResize, panAfterResize, centreErrorPixels }));
  assert.ok(Math.abs(panAfterResize.scale - panBeforeResize.scale) < 0.002);
  cases.push("closing a docked panel preserves an active pan and ignores its late release");

  await panel(page, "Inspector", true);
  await page.locator("#fitButton").click();
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1600, height: 1200 });
  const resizeZoom = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const content = document.querySelector(".schematic-content"), rect = content.ownerSVGElement.getBoundingClientRect();
    const before = content.getScreenCTM().a;
    const pending = JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1")).records[0].view.viewport.scale !== content.transform.baseVal.getItem(0).matrix.a;
    document.querySelector("#canvas").dispatchEvent(new WheelEvent("wheel", { deltaY: -100,
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, bubbles: true, cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const immediate = content.getScreenCTM().a;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { before, immediate, after: content.getScreenCTM().a, pending };
  });
  assert.equal(resizeZoom.pending, true, "the window resize is still a transient preview before the wheel event");
  assert.ok(Math.abs(resizeZoom.immediate / resizeZoom.before - 1.12) < 0.002, JSON.stringify(resizeZoom));
  assert.ok(Math.abs(resizeZoom.after - resizeZoom.immediate) < 0.002, JSON.stringify(resizeZoom));
  cases.push("wheel takes over a pending window resize without a magnification jump");

  await page.setViewportSize({ width: 1400, height: 1200 });
  await panel(page, "Navigator", false);
  await page.locator("#fitButton").click();
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1600, height: 1200 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const resizePanStart = await page.evaluate(() => window.__aigPanRead());
  const resizedCanvas = await page.locator("#canvas").boundingBox();
  await page.mouse.move(resizedCanvas.x + 8, resizedCanvas.y + 8);
  await page.mouse.down();
  await page.mouse.move(resizedCanvas.x + 68, resizedCanvas.y + 38);
  await page.mouse.up();
  const resizePanEnd = await page.evaluate(() => window.__aigPanRead());
  assert.ok(Math.abs(resizePanStart.scale - resizePanEnd.scale) < 0.002, JSON.stringify({ resizePanStart, resizePanEnd }));
  assert.ok(Math.abs(resizePanEnd.screenX - resizePanStart.screenX - 60) < 0.1, JSON.stringify({ resizePanStart, resizePanEnd }));
  assert.ok(Math.abs(resizePanEnd.screenY - resizePanStart.screenY - 30) < 0.1, JSON.stringify({ resizePanStart, resizePanEnd }));
  cases.push("pan takes over a pending window resize with exact pointer displacement");
  await checkObjectLists(page);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cases, errors, zoomResize, panBeforeResize, panAfterResize, resizeZoom, resizePanStart, resizePanEnd }));
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_CHROMIUM_PATH });
