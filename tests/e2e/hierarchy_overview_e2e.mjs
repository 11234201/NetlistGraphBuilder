import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const padding = Array.from({ length: 510 }, (_, index) =>
  `wire unused_${index}; BUF pad_${index} (.A(a), .Y(unused_${index}));`).join("\n");
const source = `
module overview_top(input a, input [3:0] data, output y);
  wire q, n;
  overview_leaf left_child (.a(a), .hi(data[2]), .lo(data[0]), .y(q));
  BUF glue (.A(q), .Y(n));
  overview_leaf right_child (.a(n), .y(y));
  ${padding}
endmodule
module overview_peer(input a, output y);
  wire q, n;
  overview_leaf peer_left (.a(a), .y(q));
  INV peer_glue (.A(q), .Y(n));
  overview_leaf peer_right (.a(n), .y(y));
endmodule
module overview_leaf(input a, input hi, input lo, output y);
  assign y = a;
endmodule
`;

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await page.locator("#fileInput").setInputFiles({
    name: "hierarchy-overview.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  const single = page.locator("#schematicMount");
  const overview = page.locator("#overviewViewButton");
  const waitMode = (test) => page.waitForFunction(value =>
    new RegExp(value).test(document.querySelector("#workspaceMode").textContent), test);
  const focusGlue = page.getByRole("button", { name: "Focus glue logic" });
  async function checkBusBranches(mount) {
    await page.locator("#fitButton").click();
    await mount.locator('[data-kind="input"][data-label="data [3:0]"]').waitFor();
    await mount.locator('.edge.bus-wire[data-shared-edge-ids][data-bus-width="4"]').first().waitFor({ state: "attached" });
    for (const [pin, expected] of [["hi", "data[2]"], ["lo", "data[0]"]]) {
      const marker = mount.locator(`[data-node-id="cell:left_child"] circle[data-pin-name="${pin}"]`);
      const point = await marker.evaluate(dot => {
        const paths = dot.ownerSVGElement.querySelectorAll(".edge:not([data-shared-edge-ids]) .wire-hit-area");
        for (const path of paths) {
          const length = path.getTotalLength();
          const touches = [0, length].some(offset => {
            const { x, y } = path.getPointAtLength(offset);
            return Math.hypot(x - dot.cx.baseVal.value, y - dot.cy.baseVal.value) < 0.1;
          });
          if (!touches) continue;
          const { x, y } = path.getPointAtLength(length / 2).matrixTransform(path.getScreenCTM());
          return { x, y };
        }
      });
      assert.ok(point, `Missing branch to left_child.${pin}`);
      await page.mouse.click(point.x, point.y);
      const signal = page.locator('#selectionDetails [data-hierarchy-overview-connection="direct"] li code');
      assert.equal(await signal.textContent(), expected);
      const summary = await page.locator("#selectionDetails [data-inspector-summary]").innerText();
      assert.match(summary, new RegExp(`Target pin\\s*${pin}\\b`));
    }
  }
  async function selectGlue(mount, source, target, sample) {
    const wires = mount.locator(".edge.overview-glue .wire-hit-area");
    await wires.first().waitFor({ state: "attached" });
    const point = await wires.evaluateAll(paths => {
      const path = paths.reduce((longest, candidate) =>
        candidate.getTotalLength() > longest.getTotalLength() ? candidate : longest);
      const screen = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
      return { x: screen.x, y: screen.y };
    });
    await page.mouse.click(point.x, point.y);
    await focusGlue.waitFor();
    const inspector = page.locator("#selectionDetails");
    const values = await inspector.locator("[data-inspector-summary]").innerText();
    assert.ok(values.includes(source) && values.includes(target));
    assert.match(values, /Glue levels\s*1–1/);
    assert.equal(await inspector.locator('[data-hierarchy-overview-connection="glue"] li code').last().textContent(), sample);
    assert.equal(await inspector.getByText("Route net").count(), 0);
  }
  async function rejectNextMount(message, code) {
    await page.evaluate(({ message, code }) => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
      Object.defineProperty(Element.prototype, "innerHTML", {
        ...descriptor,
        set(value) {
          if (!this.isConnected && String(value).trimStart().startsWith("<svg")) {
            Object.defineProperty(Element.prototype, "innerHTML", descriptor);
            throw Object.assign(new Error(message, { cause: new Error("SVG mount rejected") }), { code });
          }
          descriptor.set.call(this, value);
        }
      });
    }, { message, code });
  }
  async function readProcessLog() {
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
    const log = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").evaluate(button => button.click());
    let contents = "";
    for await (const chunk of await (await log).createReadStream()) contents += chunk.toString("utf8");
    return contents.trim().split("\n").map(JSON.parse);
  }
  const searchFirst = single.getByRole("button", { name: "Open Hierarchy Overview (2 submodules)" });
  await searchFirst.waitFor();
  await waitMode("^Search-first$");
  assert.ok(await overview.isEnabled());
  await single.evaluate(mount => { window.searchFirstCard = mount.firstElementChild; });
  await rejectNextMount("Injected Overview mount failure", "test.hierarchy-overview-mount");
  await searchFirst.click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Injected Overview mount failure"));
  await waitMode("^Search-first$");
  assert.ok(await single.evaluate(mount => mount.firstElementChild === window.searchFirstCard));
  const failure = (await readProcessLog()).filter(row => row.details?.code === "test.hierarchy-overview-mount");
  assert.equal(failure.length, 1);
  assert.equal(failure[0].details.operation, "hierarchy.overview");
  assert.deepEqual(failure[0].details.modules, ["overview_top"]);
  assert.match(failure[0].details.error.stack, /Injected Overview mount failure/);
  assert.match(failure[0].details.error.cause.stack, /SVG mount rejected/);
  const row = page.locator(`#processLogList li[data-log-sequence="${failure[0].sequence}"]`);
  await row.locator("summary").click();
  assert.deepEqual(JSON.parse(await row.locator("details[open] pre").innerText()), failure[0].details);
  await page.locator("#closeProcessLogButton").click();
  await searchFirst.click();
  await waitMode("^Hierarchy Overview$");
  await single.locator('[data-node-id="cell:left_child"]').waitFor();
  assert.equal(await single.locator('[data-node-id="cell:pad_0"]').count(), 0);
  await selectGlue(single, "left_child", "right_child", "glue");
  await single.evaluate(mount => { window.overviewDrawing = mount.firstElementChild; });
  await rejectNextMount("Injected glue focus mount failure", "test.hierarchy-glue-focus-mount");
  await focusGlue.click();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Injected glue focus mount failure"));
  await waitMode("^Hierarchy Overview$");
  assert.ok(await single.evaluate(mount => mount.firstElementChild === window.overviewDrawing));
  const focusFailure = (await readProcessLog()).filter(row => row.details?.code === "test.hierarchy-glue-focus-mount");
  assert.equal(focusFailure.length, 1);
  assert.equal(focusFailure[0].details.operation, "hierarchy.overview.focus-glue");
  assert.equal(focusFailure[0].details.outcome, "kept-current-view");
  assert.match(focusFailure[0].details.error.cause.stack, /SVG mount rejected/);
  await page.locator("#closeProcessLogButton").click();
  await focusGlue.click();
  await waitMode("^Focused$");
  await single.locator('[data-node-id="cell:glue"]').waitFor();
  await page.keyboard.press("Alt+ArrowLeft");
  await waitMode("^Hierarchy Overview$");
  await focusGlue.waitFor();
  assert.equal(await single.locator('[data-node-id="cell:glue"]').count(), 0);

  await page.keyboard.press("Alt+ArrowLeft");
  await focusGlue.waitFor({ state: "hidden" });
  await page.keyboard.press("Alt+ArrowLeft");
  await searchFirst.waitFor();
  await waitMode("^Search-first$");
  await page.keyboard.press("Alt+ArrowRight");
  await waitMode("^Hierarchy Overview$");
  await checkBusBranches(single);
  await single.locator('[data-node-id="cell:left_child"] .node-shape').dblclick({ force: true });
  await waitMode("^Whole$");
  assert.match(await page.locator("#workspaceTitle").innerText(), /overview_leaf/);
  assert.ok(await overview.isDisabled());
  assert.match(await overview.getAttribute("title"), /no defined submodules/);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitMode("^Hierarchy Overview$");

  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("overview_top");
  await page.locator("#rightModuleSelect").selectOption("overview_peer");
  await page.locator("#applyCompareButton").click();
  await waitMode("^A: Search-first · B: Whole$");
  const right = page.locator("#rightSchematicMount");
  await right.locator('[data-node-id="cell:peer_glue"]').waitFor();
  await right.evaluate(mount => { window.peerDrawing = mount.firstElementChild; });
  await page.locator("#overviewTargetSelect").selectOption("left");
  await overview.click();
  await waitMode("^A: Hierarchy Overview · B: Whole$");
  assert.ok(await right.evaluate(mount => window.peerDrawing === mount.firstElementChild));
  assert.ok(await right.locator('[data-node-id="cell:peer_glue"]').isVisible());
  await page.locator("#overviewTargetSelect").selectOption("both");
  await overview.click();
  await waitMode("^A: Hierarchy Overview · B: Hierarchy Overview$");
  assert.equal(await right.locator('[data-node-id="cell:peer_glue"]').count(), 0);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitMode("^A: Hierarchy Overview · B: Whole$");
  await page.keyboard.press("Alt+ArrowLeft");
  await waitMode("^A: Search-first · B: Whole$");
  await overview.click();
  await waitMode("^A: Hierarchy Overview · B: Hierarchy Overview$");
  const left = page.locator("#leftSchematicMount");
  for (const [target, peer, source, destination, sample, mode] of [
    [left, right, "left_child", "right_child", "glue", "^A: Focused · B: Hierarchy Overview$"],
    [right, left, "peer_left", "peer_right", "peer_glue", "^A: Hierarchy Overview · B: Focused$"]
  ]) {
    await peer.evaluate(mount => { window.peerDrawing = mount.firstElementChild; });
    await selectGlue(target, source, destination, sample);
    await focusGlue.click();
    await waitMode(mode);
    await target.locator(`[data-node-id="cell:${sample}"]`).waitFor();
    assert.ok(await peer.evaluate(mount => window.peerDrawing === mount.firstElementChild));
    await page.keyboard.press("Alt+ArrowLeft");
    await waitMode("^A: Hierarchy Overview · B: Hierarchy Overview$");
    await focusGlue.waitFor();
  }
  await checkBusBranches(left);
  assert.deepEqual(errors, []);
  await page.close();
  return "Search-first entry, Single and Compare bus taps, drill-down, glue focus and history";
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(result);
