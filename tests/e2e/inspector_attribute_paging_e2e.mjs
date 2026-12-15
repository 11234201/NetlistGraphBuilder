import assert from "node:assert/strict";
import { runAttributeTest, textFile } from "./inspector_attribute_helpers.mjs";

const pinKey = "K".repeat(40);
const longValue = "long_<value>&".repeat(12);
const pins = Array.from({ length: 102 }, (_, i) => ".P" + i + "(a)").join(",");
const notes = Array.from({ length: 91 }, (_, i) =>
  "// instance: one, type = tag, " + (i ? "key_" + i : pinKey) + "=" + (i === 1 ? longValue : "value_" + i)).join("\n");
const macro = "module pins(input [7:0] a, output y);\n" + notes + "\nCUSTOM_MACRO one(" + pins + ",.Y(y)); endmodule";

const category = "category_".repeat(10);
const longPin = "port_".repeat(20);
const escaped = "\\path." + "segment_".repeat(11);
const annotationCount = 205;

function annotations(kind, target, prefix) {
  return Array.from({ length: annotationCount }, (_, i) => {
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
  // Allow the resize observer and any deferred scroll restoration to run.
  await page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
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
  const context = label + " " + JSON.stringify(bounds);
  const inside = box => box.visible && box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1;
  assert.ok(inside(bounds.row), "First row not visible for " + context);
  if (checkFocus) {
    assert.ok(bounds.focusedInPanel && inside(bounds.focus), "Keyboard focus not visible for " + context);
  }
}

async function jump(container, index) {
  const go = container.locator("[data-list-go]");
  await go.fill(String(index + 1));
  await go.press("Enter");
  await container.locator('[data-list-index="' + index + '"]').waitFor();
}

async function checkNotes(container, prefix) {
  // Adjacent windows overlap. Compare by original ordinal and preserve the
  // old primary/category order within each compatibility interval.
  const indexes = Array.from({ length: annotationCount }, (_, i) => i);
  const position = i => Math.floor(i / 100) * 100 + (i % 2) * 50 + Math.floor(i % 100 / 2);
  indexes.sort((a, b) => position(a) - position(b));
  const result = await container.evaluate(async host => {
    const { continuousListAt } = await import("/src/ui/continuous_list.js");
    const control = continuousListAt(host), rows = new Map();
    const seen = new Set();
    for (let i = 0; i < 205;) {
      control.goTo(i, { focus: false });
      let last = -1;
      for (const row of host.querySelectorAll("[data-list-index]")) {
        const pos = Number(row.dataset.listIndex);
        const entry = [Number(row.querySelector("dt").dataset.attributeIndex), row.querySelector("dd").textContent];
        if (rows.has(pos) && rows.get(pos)[0] !== entry[0]) throw Error("Viewport regrouped an annotation");
        rows.set(pos, entry);
        seen.add(row.getAttribute("aria-label"));
        last = pos;
      }
      if (last < i) throw Error("Missing annotation " + i);
      i = last + 1;
    }
    return { rows: [...rows].sort(([a],[b]) => a - b).map(([,row]) => row), groups: [...seen] };
  });
  assert.deepEqual(result.rows, indexes.map(i => [i, prefix + "_" + i]));
  assert.deepEqual(result.groups.sort(), [category, "ordinary"]);
}

await runAttributeTest(async ({ page, inspector, attributes, tab, load, compare }) => {
  const connections = list(inspector.locator("[data-object-connections]"), "pin-signals");
  const cell = name => page.locator(`#schematicMount [data-node-id="cell:${name}"] .node-shape`).first();
  const signals = list(attributes, "pin-signals");
  const object = list(attributes, "attributes:object");
  const child = list(attributes, "attributes:module");
  const pinToggle = attributes.locator("details[data-inspector-pin-details] > summary");
  const remotePage = (ref, number) => page.evaluate(async args => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    return createPanelCommands({ document, context: () => ({ mode: "Single" }) })({ name: "ui page", args });
  }, [ref, String(number)]);
  const active = (container, index) => container.locator('[data-list-index="' + index + '"]');
  const pin = active(signals, 100);

  await load("pins", macro);
  await cell("one").click();
  await active(connections, 0).waitFor();
  await tab("attributes");
  assert.equal(await connections.count(), 0, "inactive pin table is released");
  assert.equal((await page.locator("#inspectorPanel").boundingBox()).width, 320);
  await jump(signals, 100);
  await checkLanding(page, pin, "103 pins");
  assert.deepEqual((await signals.locator("tbody th code").allInnerTexts()).slice(-3), ["P100", "P101", "Y"]);
  await cell("one").click();
  await checkLanding(page, pin, "reselected pins", false);
  await tab("connections");
  await active(connections, 0).waitFor();
  assert.equal(await signals.count(), 0);
  await tab("attributes");
  await pin.waitFor();
  await pinToggle.press("Enter");
  await pin.waitFor({ state: "detached" });
  await assert.rejects(remotePage("pin-signals", 1), /unavailable/);
  await cell("one").click();
  assert.equal(await inspector.locator(".pin-signal-table").count(), 0);
  await pinToggle.press("Enter");
  await pin.waitFor();
  await jump(object, 0);
  const resize = page.locator("#inspectorResizeHandle");
  for (const width of [320, 336, 560, 320]) {
    const delta = width - Number(await resize.getAttribute("aria-valuenow"));
    const key = delta > 0 ? "ArrowLeft" : "ArrowRight";
    for (let i = 0; i < Math.abs(delta) / 16; i++) await resize.press(key);
    assert.equal((await page.locator("#inspectorPanel").boundingBox()).width, width);
    await checkText(attributes.locator(".attribute-list dt").first(), pinKey);
    await checkText(attributes.locator(".attribute-list dd").first(), "value_0");
    await checkText(attributes.locator(".attribute-list dd").nth(1), longValue);
  }

  await page.setViewportSize({ width: 1920, height: 1000 });
  await load("catalog", hierarchy);
  await cell("branch").click();
  await tab("attributes");
  await checkText(signals.locator("th code").first(), longPin);
  await checkText(signals.locator("td code").first(), escaped);
  await checkNotes(object, "object");
  await checkNotes(child, "leaf");
  await jump(object, 100);
  await checkLanding(page, active(object, 100), "object notes");
  await jump(object, 200);
  await checkLanding(page, active(object, 200), "object tail");
  assert.deepEqual(await remotePage("attributes:module", 2), { list: "attributes:module", page: 2 });
  await checkLanding(page, active(child, 100), "module notes");
  const anchor = async () => (await active(child, 100).boundingBox()).y;
  const before = await anchor();
  await cell("branch").click();
  await checkLanding(page, active(child, 100), "reselected module notes", false);
  assert.ok(Math.abs((await anchor()) - before) <= 1, "same module selection retains the anchor within 1 CSS pixel");
  await tab("connections");
  await assert.rejects(remotePage("attributes:object", 2), /unavailable/);
  await tab("attributes");
  await checkLanding(page, active(child, 100), "module note after tab switch", false);
  assert.ok(Math.abs((await anchor()) - before) <= 1, "switching tabs retains the anchor within 1 CSS pixel");

  const navigatorToggle = page.locator("#toggleNavigatorButton");
  if (await navigatorToggle.getAttribute("aria-expanded") !== "true") await navigatorToggle.click();
  await page.locator("#designTab").click();
  for (let i = 0; i < 2; i++) await page.locator("#navigatorResizeHandle").press("ArrowLeft");
  assert.equal((await page.locator("#navigatorPanel").boundingBox()).width, 220);
  const navigator = page.locator("#moduleAttributes");
  const single = list(navigator, "attributes:single");
  await jump(single, 0);
  await checkText(single.locator(".attributes-group h4").first(), category);
  await checkText(single.locator(".attribute-list dt").first(), pinKey);
  await checkText(single.locator(".attribute-list dd").first(), "catalog_0");
  await checkNotes(single, "catalog");
  await jump(single, 100);
  await checkLanding(page, active(single, 100), "navigator notes");
  await active(child, 100).waitFor();
  await page.locator('#schematicMount .node[data-kind="output"] .node-shape').first().click();
  await inspector.locator("[data-selection-label]").filter({ hasText: /^z/ }).waitFor();
  await cell("branch").click();
  await active(object, 0).waitFor();

  await compare();
  await page.locator("#designTab").click();
  const left = list(navigator, "attributes:left");
  const right = list(navigator, "attributes:right");
  const peer = await page.locator("#rightModuleSelect").inputValue();
  assert.ok(["peer", "leaf"].includes(peer));
  await checkNotes(left, "catalog");
  await checkNotes(right, peer);
  await jump(right, 100);
  await checkLanding(page, active(right, 100), "Compare B");
  await jump(left, 0);
  assert.equal(await active(left, 0).locator("dd").innerText(), "catalog_0");

  const formula = `!(${longPin} Y)`;
  await load("wide_formula", `module wide_formula(input a,b,output z);
    ODD gate1(.${longPin}(a),.Y(b),.RESULT(z)); endmodule`);
  await page.locator("#libertyInput").setInputFiles(textFile("formula.lib", `library(demo){cell(ODD){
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
});

console.log("Continuous attributes, sticky tabs, focus, hidden rows, long text and independent module scopes passed.");
