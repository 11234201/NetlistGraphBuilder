import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

function macro(total, width = 2) {
  const pins = Array.from({ length: total - 1 }, (_, index) => `.P${index}(a)`).join(",");
  return `module pin${total}(input [${width - 1}:0] a, output y);
    CUSTOM_MACRO one${total}(${pins},.Y(y));
  endmodule`;
}

function fanout(count) {
  const loads = Array.from({ length: count }, (_, i) => `BUF load${i}(.A(s),.Y(y[${i}]));`);
  return `module peers${count}(input [1:0] a, output [${count - 1}:0] y);
    wire s;
    CUSTOM_MACRO source${count}(.P(a),.Y(s));
    ${loads.join("\n")}
  endmodule`;
}

async function visibleTarget(target) {
  const box = await target.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const details = document.querySelector("#selectionDetails").getBoundingClientRect();
    const tabs = document.querySelector("[data-inspector-tabs]").getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return {
      panel: document.querySelector("#inspectorPanel").getBoundingClientRect().width,
      top: rect.top, bottom: rect.bottom, tabs: tabs.bottom, limit: details.bottom,
      fits: rect.left >= details.left && rect.right <= details.right,
      clickable: rect.width > 0 && rect.height > 0 && button.contains(hit)
    };
  });
  assert.ok(box.top >= box.tabs - 1 && box.bottom <= box.limit + 1 && box.fits && box.clickable,
    JSON.stringify(box));
  return box;
}

async function panelCommand(page, name, args = []) {
  // Exercise the same remote command handler on the live DOM without a socket.
  return page.evaluate(async command => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    const run = createPanelCommands({ document, context: () => ({ mode: "Netlist" }) });
    return run(command);
  }, { name, args });
}

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  const mount = page.locator("#schematicMount");
  const inspector = page.locator("#selectionDetails");
  const signals = inspector.locator('[data-inspection-list="pin-signals"]');
  const pinRows = signals.locator(".pin-signal-table > tbody > tr");
  const firstPeer = pinRows.first().locator("[data-selection-target-id]").first();
  const next = signals.getByRole("button", { name: "Next", exact: true });
  const switchTab = name => inspector.locator(`[data-inspector-tab="${name}"]`).click();
  const metrics = { playwrightMs: {}, mounted: {} };
  // End-to-end samples include Playwright actionability and round trips. No timing gates.
  async function measure(name, action) {
    const started = performance.now();
    await action();
    metrics.playwrightMs[name] = Math.round(performance.now() - started);
    metrics.mounted[name] = await inspector.evaluate(element => ({
      pinRows: element.querySelectorAll(".pin-signal-table > tbody > tr").length,
      tables: element.querySelectorAll(".pin-signal-table").length,
      nodes: element.querySelectorAll("*").length
    }));
  }
  await mount.locator("svg").waitFor();
  async function load(source, nodeSelector) {
    await page.locator("#fileInput").setInputFiles({
      name: "pages.v", mimeType: "text/plain", buffer: Buffer.from(source)
    });
    const node = mount.locator(nodeSelector).locator(".node-shape").first();
    await node.waitFor();
    await page.locator("#fitButton").click();
    const count = nodeSelector.match(/cell:one(103|206)/)?.[1];
    if (count) await measure("select" + count, async () => {
      await node.click();
      await firstPeer.waitFor();
    });
    else await node.click();
    return node;
  }
  async function checkRows(tab, count, first) {
    assert.equal(await signals.count(), 1, "Only the active tab mounts its pin table");
    assert.equal(await inspector.locator(`[data-object-${tab}] [data-inspector-signals]`).count(), 1);
    assert.equal(await pinRows.count(), count);
    assert.equal(await pinRows.first().locator("th code").innerText(), first);
    if (tab === "connections") return visibleTarget(firstPeer);
    assert.equal(await signals.locator("[data-selection-target-id]").count(), 0);
  }
  async function clickFirstPeer() {
    const target = await firstPeer.getAttribute("data-selection-target-id");
    await firstPeer.click();
    assert.deepEqual(await mount.locator(".node.is-selected").evaluateAll(nodes =>
      nodes.map(node => node.dataset.nodeId)), [target]);
  }
  await load("module compact(input [7:0] lhs,rhs,output same); assign same=lhs==rhs; endmodule",
    '[data-operator-family="EQ"]');
  metrics.eq = await checkRows("connections", 3, "A");
  assert.equal(metrics.eq.panel, 320);
  await clickFirstPeer();

  for (const count of [100, 101, 103, 206]) {
    const source = macro(count, count === 103 ? 8 : 2);
    const node = await load(count === 206 ? source.replace(".P100(a)", ".P100({a[1],a[1]})") : source, `[data-node-id="cell:one${count}"]`);
    metrics[count] = await checkRows("connections", 100, "P0");
    assert.equal(metrics[count].panel, 320);
    assert.equal(await next.count(), count === 100 ? 0 : 1);
    if (count === 100) continue;
    if (count === 103) { await clickFirstPeer(); await node.click(); }
    if (count < 206) {
      await next.click();
      await checkRows("connections", count - 100, count === 101 ? "Y" : "P100");
      assert.equal(await pinRows.last().locator("th code").innerText(), "Y");
      continue;
    }
    await measure("next", async () => {
      await next.click();
      await checkRows("connections", 100, "P100");
    });
    assert.ok(await next.evaluate(button => document.activeElement === button));
    await measure("enter", async () => {
      await page.keyboard.press("Enter");
      await checkRows("connections", 6, "P200");
    });
    assert.equal(await pinRows.last().locator("th code").innerText(), "Y");
    assert.ok(await signals.getByRole("button", { name: "Previous" }).evaluate(button =>
      document.activeElement === button));
    await switchTab("analysis");
    assert.equal(await signals.count(), 0);
    assert.ok(!(await panelCommand(page, "ui controls")).some(item => item.ref === "pin-signals"));
    await switchTab("attributes");
    await checkRows("attributes", 100, "P0");
    const lists = (await panelCommand(page, "ui controls")).filter(item => item.command === "ui page");
    assert.deepEqual(lists.filter(item => item.ref === "pin-signals").map(item => [item.page, item.pages]), [[1, 3]]);
    await panelCommand(page, "ui page", ["pin-signals", "2"]);
    await checkRows("attributes", 100, "P100");
    await switchTab("connections");
    await checkRows("connections", 6, "P200");
    await switchTab("attributes");
    await checkRows("attributes", 100, "P100");
    await switchTab("connections");
    await panelCommand(page, "ui page", ["pin-signals", "2"]);
    await checkRows("connections", 100, "P100");

    const disclosure = pinRows.first().locator("details[data-connection-bit-details]");
    const bits = disclosure.locator("tbody > tr");
    assert.equal(await bits.count(), 0);
    await disclosure.locator("summary").click();
    await bits.last().waitFor();
    assert.equal(await bits.count(), 2);
    assert.match(await disclosure.innerText(), /P100\{1\}[\s\S]*P100\{0\}/);

    // Re-select the current cell while scrolled, then replace it with a different object.
    const original = await signals.elementHandle();
    await inspector.evaluate(element => { element.scrollTop = 265; });
    const previous = await inspector.evaluate(element => element.scrollTop);
    assert.ok(previous > 0);
    await measure("reselect206", async () => {
      await node.click();
      assert.equal(await original.evaluate(element => element.isConnected), false);
      await page.waitForFunction(scroll => document.querySelector("#selectionDetails").scrollTop === scroll, previous);
    });
    assert.equal(await pinRows.first().locator("th code").innerText(), "P100");
    assert.ok(await disclosure.evaluate(element => element.open));
    assert.equal(await bits.count(), 2);
    await disclosure.locator("summary").click();
    await bits.first().waitFor({ state: "detached" });
    await firstPeer.click();
    assert.equal(await inspector.locator("[data-selection-label]").innerText(), "a[1]");
    assert.equal(await mount.locator(".node.is-selected").getAttribute("data-node-id"), 'bus-port:["input","a"]');
    await page.locator("#fitButton").click();
    await node.click();
    await checkRows("connections", 100, "P0");
    assert.equal(await inspector.evaluate(element => element.scrollTop), 0);
  }

  for (const count of [20, 21]) {
    await load(fanout(count), `[data-node-id="cell:source${count}"]`);
    const output = pinRows.filter({ has: page.locator("th code", { hasText: /^Y$/ }) });
    const links = output.locator('[data-selection-target-id^="cell:load"]');
    const pageOne = await links.allTextContents();
    assert.equal(pageOne.length, 20);
    const more = output.getByRole("button", { name: "Next" });
    assert.equal(await more.count(), count === 20 ? 0 : 1);
    if (count === 21) {
      await more.click();
      assert.equal(await links.count(), 1);
      assert.equal(new Set([...pageOne, await links.innerText()]).size, 21);
      const target = await links.getAttribute("data-selection-target-id");
      await links.click();
      assert.equal(await mount.locator(".node.is-selected").getAttribute("data-node-id"), target);
    }
  }

  const longName = "long_<name>&" + "signal_path/".repeat(18);
  await load(`module escaped(input [7:0] a, output y);
    CUSTOM_MACRO \\${longName} (.P(a),.Y(y)); endmodule`, '[data-node-id*="long_"]');
  for (let i = 0; i < 7; i++) await page.locator("#inspectorResizeHandle").press("ArrowLeft");
  metrics.wide = await checkRows("connections", 2, "P");
  assert.ok(metrics.wide.panel >= 420);
  for (let i = 0; i < 7; i++) await page.locator("#inspectorResizeHandle").press("ArrowRight");
  await page.setViewportSize({ width: 760, height: 768 });
  await page.waitForFunction(() => document.querySelector(".workspace").dataset.inspectorMode === "drawer");
  if (!(await page.locator("#inspectorPanel").isVisible())) await page.locator("#toggleInspectorButton").click();
  metrics.drawer = await checkRows("connections", 2, "P");
  assert.ok((await inspector.locator("[data-selection-label]").textContent()).includes(longName));
  await clickFirstPeer();
  const child = macro(103, 8).replace("module pin103", "module child");
  const parent = "module top(input [7:0] bus,output y); child instance(.a(bus),.y(y)); endmodule";
  await page.locator("#fileInput").setInputFiles({
    name: "child.v", mimeType: "text/plain", buffer: Buffer.from(parent + "\n" + child)
  });
  await mount.locator('[data-node-id="cell:instance"] .node-shape').dblclick();
  const cell = mount.locator('[data-node-id="cell:one103"] .node-shape');
  await cell.waitFor();
  await page.locator("#fitButton").click();
  await cell.click();
  if (!await page.locator("#inspectorPanel").isVisible()) await page.locator("#toggleInspectorButton").click();
  metrics.parent = await checkRows("connections", 100, "P0");
  assert.equal(metrics.parent.panel, 320);
  const jump = inspector.locator("[data-inspection-parent]");
  await visibleTarget(jump);
  await jump.click();
  const boundary = inspector.locator('.hierarchy-connection-section [data-selection-target-module="top"]').first();
  await visibleTarget(boundary);
  assert.deepEqual(errors, []);
  return metrics;
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });

console.log(JSON.stringify(result));
