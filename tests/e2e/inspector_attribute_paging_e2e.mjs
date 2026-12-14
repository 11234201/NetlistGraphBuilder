import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, source) => ({ name, mimeType: "text/plain", buffer: Buffer.from(source) });
const pinKey = "K".repeat(40);
const longValue = "long_<value>&".repeat(12);
const pins = Array.from({ length: 102 }, (_, i) => ".P" + i + "(a)").join(",");
const notes = Array.from({ length: 91 }, (_, i) =>
  "// instance: one, type = tag, " + (i ? "key_" + i : pinKey) + "=" + (i === 1 ? longValue : "value_" + i)).join("\n");
const macro = "module pins(input [7:0] a, output y);\n" + notes + "\nCUSTOM_MACRO one(" + pins + ",.Y(y)); endmodule";

const category = "category_".repeat(10);
const longPin = "port_".repeat(20);
const escaped = "\\path." + "segment_".repeat(11);
function annotations(kind, target, prefix) {
  return Array.from({ length: 205 }, (_, i) => {
    const group = i % 2 ? "ordinary" : category;
    return `// ${kind}: ${target}, type = ${group}, ${pinKey}${i}=${prefix}_${i}`;
  }).join("\n");
}
const hierarchy = `${annotations("module", "catalog", "catalog")}
module catalog(input [7:0] ${escaped} , output [7:0] z);
  ${annotations("instance", "branch", "object")}
  leaf branch(.${longPin}(${escaped} ),.Z(z));
endmodule
${annotations("module", "peer", "peer")}
module peer(input a,output y); BUF other(.A(a),.Y(y)); endmodule
${annotations("module", "leaf", "leaf")}
module leaf(input [7:0] ${longPin},output [7:0] Z); assign Z=${longPin}; endmodule`;

const list = (container, name) => container.locator(`[data-inspection-list="${name}"]`);
const settle = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

// Inspect the rendered text fragments too. A zero-width dd can still report
// the expected text and its parent can conceal the overflow.
async function checkText(locator, expected) {
  const result = await locator.evaluate(element => {
    const viewport = element.closest("#selectionDetails, #navigatorPanel");
    const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
    const right = left + viewport.clientWidth;
    const range = document.createRange();
    range.selectNodeContents(element);
    const fragments = [...range.getClientRects()].filter(rect => rect.width > 0);
    return {
      text: range.toString(),
      fits: fragments.length > 0 && fragments.every(rect => rect.left >= left - 1 && rect.right <= right + 1),
      width: element.getBoundingClientRect().width
    };
  });
  assert.ok(result.text.includes(expected), JSON.stringify(result));
  assert.ok(result.fits && result.width > 0, JSON.stringify(result));
}

async function checkLanding(page, first, label, checkFocus = true) {
  await settle(page);
  const bounds = await first.evaluate(row => {
    const panel = row.closest("#selectionDetails, #navigatorPanel");
    const frame = panel.getBoundingClientRect();
    const tabs = panel.querySelector("[data-inspector-tabs], .panel-tabs");
    const focus = document.activeElement;
    function box(element) {
      const { left, top, width, height, bottom } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return { top, bottom, visible: Boolean(width && height && hit && element.contains(hit)) };
    }
    return {
      top: Math.max(frame.top, tabs.getBoundingClientRect().bottom), bottom: frame.bottom,
      row: box(row), focus: box(focus), focusedInPanel: panel.contains(focus)
    };
  });
  console.log(label, JSON.stringify(bounds));
  const inside = box => box.visible && box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1;
  assert.ok(inside(bounds.row), label + " first row");
  if (checkFocus) {
    assert.ok(bounds.focusedInPanel && inside(bounds.focus), label + " lost keyboard focus");
  }
}

async function checkNotes(container, prefix, pageNumber) {
  await container.locator('[data-current-page="' + pageNumber + '"]').waitFor();
  const start = (pageNumber - 1) * 100;
  const values = Array.from({ length: Math.min(205 - start, 100) }, (_, i) => prefix + "_" + (i + start));
  assert.deepEqual((await container.locator(".attribute-list dd:visible").allInnerTexts()).sort(), values.sort());
  assert.equal(await container.locator(".attribute-list dt").count(), values.length);
  assert.deepEqual((await container.locator(".attributes-group h4").allInnerTexts()).sort(), [category, "ordinary"]);
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const inspector = page.locator("#selectionDetails");
  const attributes = inspector.locator("[data-object-attributes]");
  const connections = list(inspector.locator("[data-object-connections]"), "pin-signals");
  const tab = name => inspector.locator(`[data-inspector-tab="${name}"]`).click();
  const cell = name => page.locator(`#schematicMount [data-node-id="cell:${name}"] .node-shape`).first();
  const signals = list(attributes, "pin-signals");
  const object = list(attributes, "attributes:object");
  const child = list(attributes, "attributes:module");
  const pinToggle = attributes.locator("details[data-inspector-pin-details] > summary");
  const next = container => container.getByRole("button", { name: "Next", exact: true });
  const remotePage = (ref, number) => page.evaluate(async args => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    return createPanelCommands({ document, context: () => ({ mode: "Single" }) })({ name: "ui page", args });
  }, [ref, String(number)]);
  async function load(name, source) {
    await page.locator("#fileInput").setInputFiles(file(name + ".v", source));
    await page.locator("#workspaceTitle").filter({ hasText: name }).waitFor();
    await page.locator("#fitButton").click();
  }
  async function checkSignals(container, count) {
    await container.locator("tbody tr").first().waitFor();
    assert.equal(await container.locator("tbody tr").count(), count);
    assert.equal(await list(inspector, "pin-signals").locator("tbody tr").count(), count, "no hidden copy of the pin table");
  }
  async function measure(label, target) {
    await inspector.evaluate(panel => {
      window.inspectorSample = new Promise(resolve => {
        let start;
        window.addEventListener("pointerdown", () => { start = performance.now(); }, { once: true, capture: true });
        window.addEventListener("pointerup", () => requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve({
            frameMs: Math.round(performance.now() - start),
            pins: panel.querySelectorAll('[data-inspection-list="pin-signals"] tbody tr').length,
            attributes: panel.querySelectorAll(".attribute-list dt").length,
            inspectorNodes: panel.querySelectorAll("*").length
          });
        })), { once: true, capture: true });
      });
    });
    await target.click();
    console.log(label, JSON.stringify(await page.evaluate(() => window.inspectorSample)));
  }
  try {
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    await page.goto(entry.href);
    await load("pins", macro);
    await measure("select", cell("one"));
    await checkSignals(connections, 100);
    await measure("open", inspector.locator('[data-inspector-tab="attributes"]'));
    await checkSignals(signals, 100);
    assert.equal(await attributes.locator(".attribute-list dt").count(), 91);
    assert.equal((await page.locator("#inspectorPanel").boundingBox()).width, 320);
    await measure("next", next(signals));
    await checkLanding(page, signals.locator("tbody tr").first(), "103 pins");
    assert.deepEqual(await signals.locator("tbody th code").allInnerTexts(), ["P100", "P101", "Y"]);
    await measure("reselect", cell("one"));
    await checkSignals(signals, 3);
    await checkLanding(page, signals.locator("tbody tr").first(), "reselected pins", false);
    await tab("connections");
    await checkSignals(connections, 100);
    await tab("attributes");
    await checkSignals(signals, 3);
    await pinToggle.press("Enter");
    await signals.locator("tbody tr").first().waitFor({ state: "detached" });
    await assert.rejects(remotePage("pin-signals", 1), /unavailable/);
    await cell("one").click();
    assert.equal(await list(inspector, "pin-signals").locator("tbody tr").count(), 0);
    await pinToggle.press("Enter");
    await checkSignals(signals, 3);
    const resize = page.locator("#inspectorResizeHandle");
    for (const width of [320, 336, 560]) {
      const steps = (width - Number(await resize.getAttribute("aria-valuenow"))) / 16;
      for (let i = 0; i < steps; i++) await resize.press("ArrowLeft");
      assert.equal((await page.locator("#inspectorPanel").boundingBox()).width, width);
      await checkText(attributes.locator(".attribute-list dt").first(), pinKey);
      await checkText(attributes.locator(".attribute-list dd").first(), "value_0");
      await checkText(attributes.locator(".attribute-list dd").nth(1), longValue);
    }
    for (let i = 0; i < 15; i++) await resize.press("ArrowRight");

    await page.setViewportSize({ width: 1920, height: 1000 });
    await load("catalog", hierarchy);
    await cell("branch").click();
    await tab("attributes");
    await checkNotes(object, "object", 1);
    await checkNotes(child, "leaf", 1);
    await checkText(signals.locator("th code").first(), longPin);
    await checkText(signals.locator("td code").first(), escaped);
    await next(object).click();
    await checkLanding(page, object.locator(".attribute-list dt").first(), "object notes");
    await checkNotes(object, "object", 2);
    await checkNotes(child, "leaf", 1);
    await next(object).press("Enter");
    await checkLanding(page, object.locator(".attribute-list dt").first(), "object tail");
    await checkNotes(object, "object", 3);
    assert.deepEqual(await remotePage("attributes:module", 2), { list: "attributes:module", page: 2 });
    await checkNotes(child, "leaf", 2);
    await cell("branch").click();
    await checkNotes(object, "object", 3);
    await checkNotes(child, "leaf", 2);
    await tab("connections");
    await assert.rejects(remotePage("attributes:object", 2), /unavailable/);
    await tab("attributes");
    await checkNotes(object, "object", 3);

    const navigatorToggle = page.locator("#toggleNavigatorButton");
    if (await navigatorToggle.getAttribute("aria-expanded") !== "true") await navigatorToggle.click();
    await page.locator("#designTab").click();
    for (let i = 0; i < 2; i++) await page.locator("#navigatorResizeHandle").press("ArrowLeft");
    assert.equal((await page.locator("#navigatorPanel").boundingBox()).width, 220);
    const navigator = page.locator("#moduleAttributes");
    const single = list(navigator, "attributes:single");
    await checkNotes(single, "catalog", 1);
    await checkText(single.locator(".attributes-group h4").first(), category);
    await checkText(single.locator(".attribute-list dt").first(), pinKey);
    await checkText(single.locator(".attribute-list dd").first(), "catalog_0");
    await next(single).click();
    await checkLanding(page, single.locator(".attribute-list dt").first(), "navigator notes");
    await checkNotes(single, "catalog", 2);
    await checkNotes(object, "object", 3);
    await page.locator('#schematicMount .node[data-kind="output"] .node-shape').first().click();
    await inspector.locator("[data-selection-label]").filter({ hasText: /^z/ }).waitFor();
    await cell("branch").click();
    await checkNotes(object, "object", 1);
    await checkNotes(child, "leaf", 1);

    await page.locator("#compareButton").click();
    await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
    await page.locator("#designTab").click();
    const left = list(navigator, "attributes:left");
    const right = list(navigator, "attributes:right");
    const peer = await page.locator("#rightModuleSelect").inputValue();
    assert.ok(["peer", "leaf"].includes(peer));
    await checkNotes(left, "catalog", 1);
    await checkNotes(right, peer, 1);
    await next(right).click();
    await checkNotes(right, peer, 2);
    await checkNotes(left, "catalog", 1);

    const formula = `!(${longPin} Y)`;
    await load("wide_formula", `module wide_formula(input a,b,output z);
      ODD gate1(.${longPin}(a),.Y(b),.RESULT(z)); endmodule`);
    await page.locator("#libertyInput").setInputFiles(file("formula.lib", `library(demo){cell(ODD){
      pin(${longPin}){direction:input;} pin(Y){direction:input;}
      pin(RESULT){direction:output;function:"${formula}";}}}`));
    await page.locator("#statusBar").filter({ hasText: "Loaded Liberty formula.lib" }).waitFor();
    await cell("gate1").click();
    await tab("attributes");
    const evidence = attributes.locator("[data-inspector-inference-details]");
    await evidence.locator("summary").waitFor();
    assert.equal(await evidence.locator("dl dt").count(), 0, "collapsed inference is not mounted");
    await evidence.locator("summary").click();
    const raw = evidence.locator("dd").filter({ hasText: formula });
    await raw.waitFor();
    await checkText(raw, formula);
    await evidence.locator("summary").press("Enter");
    await raw.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Attribute paging, sticky tabs, focus, hidden rows, long text and independent module scopes passed.");
