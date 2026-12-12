import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const sessionKey = "netlistGraphBuilder.session.v2";

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const find = selector => page.locator(selector);
  const click = selector => find(selector).click();
  const single = "#schematicMount";
  const badge = (mount, cell) => find(`${mount} [data-node-id="cell:${cell}"] .timing-badge`);
  const choice = (pin, metric) => find(`[data-timing-pin="${pin}"][data-timing-metric="${metric}"]`);
  const settings = async () => {
    for (const id of ["settingsMenu", "timingMenu"]) {
      if (!await find("#" + id).evaluate(el => el.open)) await click("#" + id + " > summary");
    }
  };
  async function metric(value) {
    await settings();
    await find("#timingMetricSelect").selectOption(value);
    await page.waitForFunction(({ value, sessionKey }) => {
      const saved = JSON.parse(sessionStorage.getItem(sessionKey))?.timingDisplayPolicy?.metrics;
      return saved && (value === "all" ? saved.length === 3 : value === "none" ? saved.length === 0 : saved[0] === value);
    }, { value, sessionKey });
    if (await find("#settingsMenu").evaluate(el => el.open)) await click("#settingsMenu > summary");
  }
  async function download(button) {
    const waiting = page.waitForEvent("download");
    await click(button);
    let text = "";
    for await (const chunk of await (await waiting).createReadStream()) text += chunk.toString("utf8");
    return text;
  }
  async function inspect(selector) {
    await find(selector + " .node-shape").first().click();
    await click('[data-inspector-tab="timing"]');
    await find(".timing-table-wrap").waitFor();
  }
  async function verifyGeometry() {
    const results = await find(single + " .timing-badge").evaluateAll(items => items.map(badge => {
      const node = badge.closest(".node");
      const outline = node.querySelector(".node-shape");
      const leads = [...node.querySelectorAll(".gate-port-lead,.node-selection-outline,.gate-extra-shape")];
      const box = badge.getBBox();
      const point = new DOMPoint();
      let collision = false;
      for (let x = box.x; x <= box.x + box.width; x += 0.5) {
        point.x = x;
        for (let y = box.y; y <= box.y + box.height; y += 0.5) {
          point.y = y;
          if (outline.isPointInStroke(point) || leads.some(lead => lead.isPointInStroke(point))) collision = true;
        }
      }
      return { label: node.dataset.label, collision, text: badge.textContent };
    }));
    for (const name of ["y", "u_join", "u_parity"]) {
      const result = results.find(item => item.label === name);
      assert.ok(result && !result.collision, JSON.stringify(results));
      assert.match(result.text, /! .*ns/);
    }
  }
  await page.addInitScript(() => {
    window.timingTestLayouts = 0;
    window.Worker = new Proxy(window.Worker, { construct(target, args) {
      const worker = Reflect.construct(target, args);
      worker.addEventListener("message", ({ data }) => {
        if (["layout.labels", "layout.elk.load"].includes(data?.progress?.phase)) window.timingTestLayouts++;
      });
      return worker;
    } });
  });
  try {
    await page.goto(url);
    await badge(single, "u_join").waitFor();
    await verifyGeometry();
    for (const label of ["y", "u_parity", "u_join"]) {
      await inspect(`${single} [data-label="${label}"]`);
      await verifyGeometry();
    }
    const layouts = await page.evaluate(() => window.timingTestLayouts);
    assert.ok(layouts > 0);
    await choice("A1", "rt").check();
    await find("#timingBadgePositionSelect").selectOption("top-left");
    await find(single + ' [data-label="u_join"] .timing-badge-top-left').waitFor();
    await metric("none");
    await find(single + " .timing-badge").first().waitFor({ state: "detached" });
    assert.ok(await choice("A1", "rt").isChecked());
    assert.equal(await find("#timingBadgePositionSelect").inputValue(), "top-left");
    await click("#fileMenu > summary");
    const hidden = await download("#exportSvgButton");
    assert.doesNotMatch(hidden, /class="timing-badge/);
    assert.match(hidden, /A1: at 0\.100, rt 0\.200, slack 0\.100/);
    for (const mode of ["rt", "all"]) {
      await metric(mode);
      await badge(single, "u_join").filter({ hasText: /A1 .*rt 0\.200/ }).waitFor();
      assert.ok(await choice("A1", "rt").isChecked());
      assert.equal(await find("#timingBadgePositionSelect").inputValue(), "top-left");
    }
    assert.equal(await page.evaluate(() => window.timingTestLayouts), layouts, "Inspector and global badge controls reuse geometry");
    await metric("none");
    await page.reload();
    await find(single + " svg").waitFor();
    assert.equal(await find("#timingMetricSelect").inputValue(), "none");
    await metric("slack");

    // Load only a design, then add the two reports independently in Compare.
    const moduleText = name => `module ${name}(input a, output y); BUF u (.A(a), .Y(y)); endmodule`;
    await find("#fileInput").setInputFiles(file("pair.v", moduleText("top") + "\n" + moduleText("peer")));
    await find("#statusBar").filter({ hasText: "Loaded pair.v" }).waitFor();
    await click("#compareButton");
    const sides = ["#leftSchematicMount", "#rightSchematicMount"];
    for (const mount of sides) {
      await find(mount + " svg").waitFor();
      assert.equal(await find(mount + " .timing-badge").count(), 0);
    }
    async function report(side, unit, value) {
      const input = side ? "#compareRightTimingInput" : "#compareLeftTimingInput";
      await find(input).setInputFiles(file(unit + value + ".rpt",
        `@module ${side ? "peer" : "top"}\n@unit ${unit}\npoint at rt slack\nu/Y 0 ${value} ${value}`));
      await badge(sides[side], "u").filter({ hasText: `${Number(value).toFixed(3)} ${unit}` }).waitFor();
    }
    await report(0, "ns", 0.02);
    await report(1, "ps", 20);
    await settings();
    await find("#timingSlackThresholdInput").fill("0.05");
    await find("#timingSlackThresholdInput").press("Tab");
    const critical = mount => find(mount + ' [data-label="u"].timing-critical .pin-critical').first();
    for (const mount of sides) await critical(mount).waitFor();
    await metric("rt");
    for (const mount of sides) await badge(mount, "u").filter({ hasText: /rt / }).waitFor();
    await report(0, "ps", 20);
    await report(1, "ns", 0.02);
    for (const mount of sides) await critical(mount).waitFor();
    await report(0, "ps", 50);
    await critical(sides[0]).waitFor({ state: "detached" });
    await critical(sides[1]).waitFor();
    await click("#compareButton");
    await find(single + " svg").waitFor();

    const name = "W".repeat(60);
    await find("#fileInput").setInputFiles(file("long.v", `module long_pin(input ${name}, output y); BUF u (.A(${name}),.Y(y)); endmodule`));
    await find("#statusBar").filter({ hasText: "Loaded long.v" }).waitFor();
    await find("#timingInput").setInputFiles(file("long.txt", `@module long_pin\npoint at rt slack delay slew\n${name} 1 2 1 1 1`));
    const target = `${single} [data-label="${name}"]`;
    await find(target + " .timing-badge-port").waitFor();
    await inspect(target);
    assert.equal(await find(".timing-pin-name").textContent(), name);
    assert.equal((await find("#inspectorPanel").boundingBox()).width, 320);
    for (const key of ["at", "rt", "slack"]) {
      const input = choice(name, key);
      const before = await input.isChecked();
      await input.evaluate(el => el.scrollIntoView({ block: "nearest", inline: "center" }));
      await input.click();
      await page.waitForFunction(({ key, before }) => document.querySelector(`[data-timing-metric="${key}"]`)?.checked === !before, { key, before });
      await input.press("Space");
      await page.waitForFunction(({ key, before }) => document.querySelector(`[data-timing-metric="${key}"]`)?.checked === before, { key, before });
    }
    // Simulate a pre-unit Session and verify the recoverable warning in both sinks.
    await page.addInitScript(key => {
      const snapshot = JSON.parse(sessionStorage.getItem(key));
      snapshot.timingDisplayPolicy = { metrics: [], threshold: 50 };
      sessionStorage.setItem(key, JSON.stringify(snapshot));
    }, sessionKey);
    await page.reload();
    await find(single + " svg").waitFor();
    await settings();
    assert.match(await find("#timingThresholdNotice").innerText(), /50.*0 ns/);
    await click("#settingsMenu > summary");
    await click("#toggleProcessLogButton");
    const code = "timing.threshold-unit-unconfirmed";
    const row = find("#processLogList li").filter({ hasText: code });
    await row.locator("summary").click();
    const details = JSON.parse(await row.locator("pre").innerText());
    assert.equal(details.pendingThreshold, 50);
    const jsonl = await download("#exportProcessLogButton");
    const logged = jsonl.trim().split(/\r?\n/).map(JSON.parse).filter(entry => entry.details?.code === code);
    assert.deepEqual(logged.map(entry => entry.details), [details]);
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error({ status: await find("#statusBar").textContent(), errors });
    throw error;
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });
