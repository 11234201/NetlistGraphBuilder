import assert from "node:assert/strict";
import { assertSelectedNode, compactViewport, importDesign, macro, runInspectorCases } from "./inspector_test_helpers.mjs";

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

async function checkPages({ page, mount, inspector }) {
  const signals = inspector.locator('[data-inspection-list="pin-signals"]');
  const pinRows = signals.locator(".pin-signal-table > tbody > tr");
  const firstPeer = pinRows.first().locator("[data-selection-target-id]").first();
  const jump = async index => {
    const go = signals.locator("[data-list-go]");
    await go.fill(String(index + 1));
    await go.press("Enter");
    await settle();
  };
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const pin = i => signals.locator('.pin-signal-table > tbody > tr[data-list-index="' + i + '"]');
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
  async function load(source, nodeSelector) {
    await importDesign(page, "pages.v", source);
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
    await pinRows.first().waitFor();
    if (count < 100) assert.equal(await pinRows.count(), count);
    else assert.ok(await pinRows.count() < count);
    assert.equal(await pinRows.first().locator("th code").innerText(), first);
    if (tab === "connections") return visibleTarget(firstPeer);
    assert.equal(await signals.locator("[data-selection-target-id]").count(), 0);
  }
  async function clickFirstPeer() {
    const target = await firstPeer.getAttribute("data-selection-target-id");
    await firstPeer.click();
    await assertSelectedNode(mount, target);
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
    assert.equal(await signals.getByRole("button", { name: "Next", exact: true }).count(), 0);
    if (count === 103) { await clickFirstPeer(); await node.click(); }
    if (count < 206) {
      await jump(count - 1);
      assert.equal(await pinRows.last().locator("th code").innerText(), "Y");
      continue;
    }
    for (const i of [99, 199]) {
      await measure("jump" + i, () => jump(i));
      for (const index of [i, i + 1]) {
        assert.equal(await pin(index).locator("th code").innerText(), "P" + index);
        await visibleTarget(pin(index).locator("button").first());
      }
      assert.ok(await pin(i).evaluate(row => row.contains(document.activeElement)));
      await page.keyboard.press("ArrowDown");
      assert.ok(await pin(i + 1).evaluate(row => row.contains(document.activeElement)));
    }
    await page.keyboard.press("End");
    await settle();
    assert.equal(await pinRows.last().locator("th code").innerText(), "Y");
    assert.ok(await pin(205).evaluate(row => row.contains(document.activeElement)));
    await switchTab("analysis");
    assert.equal(await signals.count(), 0);
    assert.ok(!(await panelCommand(page, "ui controls")).some(item => item.ref === "pin-signals"));
    await switchTab("attributes");
    await checkRows("attributes", 100, "P0");
    const lists = (await panelCommand(page, "ui controls")).filter(item => item.command === "ui page");
    assert.deepEqual(lists.filter(item => item.ref === "pin-signals").map(item => [item.page, item.pages]), [[1, 3]]);
    await panelCommand(page, "ui page", ["pin-signals", "2"]);
    await pin(100).waitFor();
    await switchTab("connections");
    await pin(205).waitFor();
    await switchTab("attributes");
    await pin(100).waitFor();
    await switchTab("connections");
    await panelCommand(page, "ui page", ["pin-signals", "2"]);
    await pin(100).waitFor();
    await settle();
    const disclosure = pin(100).locator("details[data-connection-bit-details]");
    const bits = disclosure.locator("tbody > tr");
    assert.equal(await bits.count(), 0);
    await disclosure.locator("summary").click();
    await bits.last().waitFor();
    assert.equal(await bits.count(), 2);
    assert.match(await disclosure.innerText(), /P100\{1\}[\s\S]*P100\{0\}/);

    // Re-select the current cell while scrolled, then replace it with a different object.
    const original = await signals.elementHandle();
    await settle();
    const previous = await inspector.evaluate(element => element.scrollTop);
    assert.ok(previous > 0);
    await measure("reselect206", async () => {
      await node.click();
      assert.equal(await original.evaluate(element => element.isConnected), false);
      await settle();
    });
    await visibleTarget(pin(100).locator("button").first());
    assert.ok(await disclosure.evaluate(element => element.open));
    assert.equal(await bits.count(), 2);
    await disclosure.locator("summary").click();
    await bits.first().waitFor({ state: "detached" });
    await pin(100).locator('[data-selection-target-id]').first().click();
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
    const button = output.locator("[data-inspection-targets]");
    const group = await button.getAttribute("data-inspection-targets");
    assert.match(await button.innerText(), new RegExp("^" + count + " "));
    await button.click();
    const detail = inspector.locator(".inspection-detail");
    const links = detail.locator('[data-selection-target-id^="cell:load"]');
    await links.first().waitFor();
    const initial = await links.allTextContents();
    assert.equal(new Set(initial).size, initial.length);
    await links.first().press("End");
    await settle();
    const target = await links.last().getAttribute("data-selection-target-id");
    assert.ok(await links.last().evaluate(button => document.activeElement === button));
    await page.keyboard.press("Escape");
    assert.ok(await button.evaluate(button => document.activeElement === button));
    if (count === 21) {
      await panelCommand(page, "ui page", [group, "2"]);
      await settle();
      assert.equal(await links.last().getAttribute("data-selection-target-id"), target);
      assert.ok(await links.last().evaluate(button => document.activeElement === button));
      await detail.locator("[data-inspection-back]").click();
      const query = signals.locator("[data-list-filter]");
      await query.fill("load20");
      assert.match(await button.innerText(), /1 \/ 21/);
      await button.click();
      assert.equal(await detail.locator("[data-list-filter]").inputValue(), "load20");
      assert.equal(await links.count(), 1);
      assert.equal(await links.first().getAttribute("data-selection-target-id"), "cell:load20");
      await links.first().click();
      await assertSelectedNode(mount, "cell:load20");
      await page.keyboard.press("Alt+ArrowLeft");
      await detail.locator('[data-selection-target-id="cell:load20"]').waitFor();
      await detail.locator("[data-inspection-back]").click();
      assert.equal(await query.inputValue(), "load20");
    }
  }

  // The target group belongs to the current logical page even though its
  // parent and sibling bit disclosures are outside the mounted row window.
  const manyPins = Array.from({ length: 60 }, (_, i) => ".P" + i + "(a)").join(",")
    .replace(".P40(a)", ".P40({a[1],a[1]})");
  await load(fanout(22).replace(".P(a)", manyPins), '[data-node-id="cell:source22"]');
  await pin(0).waitFor();
  assert.equal(await pin(60).count(), 0);
  await panelCommand(page, "ui page", ["peers:60", "2"]);
  const peerDetails = inspector.locator('.inspection-detail [data-inspection-list="peers:60"]');
  await peerDetails.locator('[data-list-index="20"]').waitFor();
  await page.keyboard.press("Escape");
  await settle();
  await visibleTarget(pin(60).locator("[data-inspection-targets]"));
  await panelCommand(page, "ui disclosure", ["connection-bits:40", "open"]);
  await jump(40);
  assert.equal(await pin(40).locator(".connection-bit-mapping-table tbody tr").count(), 2);

  await load(macro(2, 104).replace(".P0(a)", ".P0({a[103:1],a[1]})"), '[data-node-id="cell:one2"]');
  const mapping = inspector.locator('.inspection-detail [data-inspection-list="connection-bits:0"]');
  await panelCommand(page, "ui disclosure", ["connection-bits:0", "open"]);
  await panelCommand(page, "ui page", ["connection-bits:0", "2"]);
  await settle();
  assert.match(await mapping.locator('[data-list-index="100"]').innerText(), /P0\{3\}/);
  assert.ok(await mapping.locator("tbody tr").count() < 104);
  await panelCommand(page, "ui disclosure", ["connection-bits:0", "close"]);
  assert.equal(await mapping.count(), 0);
  assert.ok(await pin(0).locator("summary").evaluate(node => document.activeElement === node));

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
  await importDesign(page, "child.v", parent + "\n" + child);
  await mount.locator('[data-node-id="cell:instance"] .node-shape').dblclick();
  const cell = mount.locator('[data-node-id="cell:one103"] .node-shape');
  await cell.waitFor();
  await page.locator("#fitButton").click();
  await cell.click();
  if (!await page.locator("#inspectorPanel").isVisible()) await page.locator("#toggleInspectorButton").click();
  metrics.parent = await checkRows("connections", 100, "P0");
  assert.equal(metrics.parent.panel, 320);
  const parentLink = inspector.locator("[data-inspection-parent]");
  await visibleTarget(parentLink);
  await parentLink.click();
  const boundary = inspector.locator('.hierarchy-connection-section [data-selection-target-module="top"]').first();
  await visibleTarget(boundary);
  return metrics;
}

const [result] = await runInspectorCases({ run: checkPages, viewport: compactViewport, timeout: 15000 });
console.log(JSON.stringify(result));
