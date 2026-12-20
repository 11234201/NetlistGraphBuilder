import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { readAigArchive } from "./aig_archive.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const outputs = Array.from({ length: 240 }, (_, i) => "out" + i);
const text = ".model wide\n.inputs data42 ctrl42\n.outputs " + outputs.join(" ") + "\n" +
  outputs.map(name => ".names data42 ctrl42 " + name + "\n11 1").join("\n") + "\n.end\n";

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1430, height: 940 } });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => errors.push(error.stack));
  page.on("request", request => {
    if (request.url().startsWith("http") && new URL(request.url()).origin !== new URL(url).origin) errors.push(request.url());
  });
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    window.layouts = 0;
    Worker.prototype.postMessage = function (...args) {
      if (args[0]?.dot) window.layouts++;
      return send.apply(this, args);
    };
  });
  const el = selector => page.locator(selector);
  const idle = () => page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden);
  const tabStops = el('[data-domain-object][tabindex="0"]');
  const active = () => page.evaluate(() => document.activeElement?.dataset.domainObject);
  const policy = (name, value) => el('[data-domain-policy="' + name + '"]').evaluate((input, value) => {
    if (input.type === "checkbox") input.checked = value;
    else input.value = String(value);
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  try {
    await page.goto(url);
    await el("#schematicMount svg").waitFor();
    await el("#fileMenu > summary").click();
    await el("#aigExampleButton").click();
    assert.match(await el("#aigExampleDestination").textContent(), /Open.*Whole view/);
    await el("#aigExampleStart").click();
    await el("#sourceBadge").filter({ hasText: "aig_structure_demo.blif" }).waitFor();
    await idle();
    assert.equal(await el("#aigGraphSelect option").count(), 1);
    assert.equal((await readAigArchive(page)).focus.viewMode, "whole");
    await el("#aigFileInput").setInputFiles({ name: "top.blif", mimeType: "text/plain", buffer: Buffer.from(text) });
    await el("#sourceBadge").filter({ hasText: "top.blif" }).waitFor();
    await idle();
    const original = await readAigArchive(page);
    assert.equal(await el("[data-domain-object]").count(), 1202);
    assert.equal(await el("#schematicMount svg").first().getAttribute("role"), "group");
    assert.equal(await tabStops.count(), 1);
    const names = await el('[data-aig-kind="pi"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
    assert.ok(names.some(name => name.includes("ctrl42")) && names.some(name => name.includes("data42")));
    await policy("fanoutThreshold", 3);
    await policy("fanout", true);
    const before = await page.evaluate(() => {
      window.changes = [];
      const changes = window.changes;
      new MutationObserver(items => changes.push(...items.map(item => item.attributeName)))
        .observe(document.getElementById("schematicMount"), { attributes: true, subtree: true });
      return window.layouts;
    });
    await policy("fanoutThreshold", 4);
    assert.deepEqual(await page.evaluate(() => window.changes), []);
    const high = el('.aig-node-shape[stroke="#ea580c"]');
    await policy("fanoutThreshold", 240);
    assert.equal(await high.count(), 2);
    await policy("fanoutThreshold", 241);
    assert.equal(await high.count(), 0);
    assert.equal(await page.evaluate(() => window.layouts), before);
    await el('[data-aig-kind="and"]').first().focus();
    const gate = await active();
    await page.keyboard.press("ArrowDown");
    const slot = await active();
    assert.notEqual(gate, slot);
    await page.keyboard.press("ArrowRight");
    const other = await active();
    assert.notEqual(other, slot);
    await page.keyboard.press("Space");
    assert.equal((await readAigArchive(page)).selectedId, other);
    await page.keyboard.press("ArrowUp");
    assert.equal(await active(), gate);
    await page.keyboard.press("Enter");
    await page.keyboard.press("f");
    assert.equal((await readAigArchive(page)).selectedId, gate);
    await policy("viewStyle", "standard"); await idle();
    assert.equal(await active(), gate);
    assert.equal(await tabStops.count(), 1);
    await page.keyboard.press("Tab");
    assert.equal(await active(), undefined);

    await el("#fileMenu > summary").click();
    await el("#aigExampleButton").press("Enter");
    assert.match(await el("#aigExampleDestination").textContent(), /Add.*collection/);
    await page.keyboard.press("Escape");
    assert.equal((await readAigArchive(page)).graphId, original.graphId);
    await el("#aigExampleButton").evaluate(button => button.click());
    await el("#aigExampleStart").press("Enter");
    await el("#sourceBadge").filter({ hasText: "aig_structure_demo.blif" }).waitFor();
    await idle();
    assert.equal(await el("#aigGraphSelect option").count(), 2);
    if (await el("#navigatorPanel").isHidden()) await el("#toggleNavigatorButton").click();
    await el('[data-aig-nav-tab="analysis"]').click();
    await el('[data-aig-analysis-status="complete"]').waitFor();
    await el('[data-aig-analysis-category="block"]').click();
    await el("#domainNavigator [data-aig-analysis-select]").filter({ hasText: "XOR2 · x" }).first().click();
    if (await el("#inspectorPanel").isHidden()) await el("#toggleInspectorButton").click();
    await el("#domainInspector [data-aig-analysis-select]").filter({ hasText: "MUX2 · y" }).first().press("Enter");
    assert.match(await el(".aig-analysis-formula").textContent(), /s \?/);
    await page.keyboard.press("f");
    const layouts = await page.evaluate(() => window.layouts);
    for (const index of [0, 1, 0]) { await el("#aigGraphSelect").selectOption({ index }); await idle(); }
    assert.equal(await page.evaluate(() => window.layouts), layouts);
    assert.equal((await readAigArchive(page)).graphId, original.graphId);
    assert.equal((await readAigArchive(page)).selectedId, gate);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
