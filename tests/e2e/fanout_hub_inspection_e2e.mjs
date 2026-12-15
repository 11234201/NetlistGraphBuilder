import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = ["top", "peer"].map(name => `module ${name}(input s,input [24:0] a,output [49:0] y);
  ${Array.from({ length: 25 }, (_, index) =>
    `OP_BUF u${index}(.A({s,a[${index}]}),.Y(y[${index * 2 + 1}:${index * 2}]));`).join("\n")}
  endmodule`).join("\n");

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    globalThis.fanoutInspectionGraphs = new Map();
    globalThis.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        if (String(args[0]).includes("workspace_compute_controller.js")) this.addEventListener("message", ({ data }) => {
          const graph = data?.result?.graph;
          if (graph) globalThis.fanoutInspectionGraphs.set(graph.moduleName, graph);
        });
      }
    };
  });
  await page.route("**/src/domains/netlist/netlist_scene.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function createNetlistScene(", "function buildScene(");
    await route.fulfill({ response, body: body + `
      export function createNetlistScene(graph, options) {
        (globalThis.fanoutInspectionGraphs ||= new Map()).set(graph.moduleName, graph);
        return buildScene(graph, options);
      }
    ` });
  });
  await page.route("**/src/analysis/graphInspector.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function getHubConnections\([^)]*\) \{/, `$&
        if (globalThis.failFanoutInspection) {
          const error = new Error("Injected fanout inspection failure", { cause: new Error("Original fanout cause") });
          error.code = "TEST_FANOUT_INSPECTION";
          throw error;
        }
    `);
    await route.fulfill({ response, body });
  });
  const clickHub = async (mountId, moduleName) => {
    await page.locator("#fitButton").click();
    const point = await page.evaluate(async ({ mountId, moduleName }) => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const graph = globalThis.fanoutInspectionGraphs.get(moduleName);
      const hub = graph.nodes.find(node => node.kind === "hub" && node.ref?.name === "s");
      if (!hub) throw new Error("Missing fanout hub");
      const host = getViewportHost(document.getElementById(mountId));
      const point = host.sceneToScreen(hub.x + hub.width / 2, hub.y + hub.height / 2);
      return { x: point.x, y: point.y };
    }, { mountId, moduleName });
    await page.mouse.click(point.x, point.y);
    await page.locator("#selectionDetails [data-selection-label]").filter({ hasText: /^s$/ }).waitFor();
  };
  const setBackend = async (mountId, backend) => {
    await page.locator("#rendererSelect").selectOption(backend, { force: true });
    await page.waitForFunction(({ mountId, backend }) => {
      const state = document.getElementById(mountId).__ngbViewportInspect?.();
      return state?.backend === backend && !state.painting;
    }, { mountId, backend });
  };
  const assertHubSelection = async (mountId, moduleName) => {
    await page.waitForFunction(({ mountId, moduleName }) => {
      const mount = document.getElementById(mountId);
      const state = mount.__ngbViewportInspect?.();
      const hub = globalThis.fanoutInspectionGraphs.get(moduleName).nodes.find(node => node.kind === "hub" && node.ref?.name === "s");
      const selected = state?.backend === "canvas" ? state.selection?.nodeIds :
        [...mount.querySelectorAll(".node.is-selected[data-node-id]")].map(node => node.dataset.nodeId);
      return state && !state.painting && selected?.length === 1 && selected[0] === hub?.id;
    }, { mountId, moduleName });
    const connections = page.locator('#selectionDetails [data-object-connections]');
    await connections.locator('[data-selection-target-id="input:s"]').waitFor();
    await connections.locator('[data-inspection-targets="peers:1"]').waitFor();
    assert.equal(await page.locator("#selectionDetails [data-selection-label]").innerText(), "s");
  };
  const changeCellSpacing = async (mountId, moduleName, value) => {
    await page.evaluate(moduleName => {
      globalThis.fanoutInspectionBeforeSpacing = globalThis.fanoutInspectionGraphs.get(moduleName);
    }, moduleName);
    const input = page.locator("#cellSpacingNumberInput");
    for (const menu of await input.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await input.fill(String(value));
    await input.press("Tab");
    await page.waitForFunction(moduleName => globalThis.fanoutInspectionGraphs.get(moduleName) !== globalThis.fanoutInspectionBeforeSpacing, moduleName);
    await page.locator("#statusBar").filter({ hasText: /^Ready|Compare ready/ }).waitFor();
    if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
    await assertHubSelection(mountId, moduleName);
  };
  try {
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    await page.goto(entry.href);
    await page.locator("#fileInput").setInputFiles({ name: "fanout_joins.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.waitForFunction(() => globalThis.fanoutInspectionGraphs?.has("top"));
    for (const compare of [false, true]) {
      if (compare) {
        await page.locator("#compareButton").click();
        await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
      }
      const mountId = compare ? "rightSchematicMount" : "schematicMount";
      const moduleName = compare ? "peer" : "top";
      await setBackend(mountId, "svg");
      await clickHub(mountId, moduleName);
      await assertHubSelection(mountId, moduleName);
      await changeCellSpacing(mountId, moduleName, compare ? 16 : 12);
      for (const backend of ["svg", "canvas"]) {
        await setBackend(mountId, backend);
        await assertHubSelection(mountId, moduleName);
        const connections = page.locator('#selectionDetails [data-object-connections]');
        await connections.locator('[data-selection-target-id="input:s"]').waitFor();
        const open = connections.locator('[data-inspection-targets="peers:1"]');
        const detail = connections.locator(".inspection-detail");
        const peers = detail.locator('[data-inspection-list="peers:1"]');
        const links = peers.locator('[data-selection-target-id^="bus-join:"]');
        await open.click();
        const all = new Map();
        for (const index of [1, 10, 20, 25]) {
          const go = peers.locator("[data-list-go]");
          await go.fill(String(index));
          await go.press("Enter");
          for (const [ordinal, label] of await links.evaluateAll(nodes => nodes.map(node =>
            [Number(node.closest("[data-list-index]").dataset.listIndex), node.textContent]))) {
            if (all.has(ordinal)) assert.equal(all.get(ordinal), label);
            all.set(ordinal, label);
          }
        }
        const labels = [...all.values()];
        assert.equal(all.size, 25);
        assert.equal(new Set(labels.map(label => label.split(" · ")[0])).size, 25);
        await detail.locator("[data-inspection-back]").click();
        const labelsToCheck = !compare && backend === "svg" ? labels : [all.get(24)];
        for (const label of labelsToCheck) {
          assert.match(label, /^u\d+\.A · Join\./);
          await open.click();
          await peers.locator("[data-list-filter]").fill(label.split(" · ")[0]);
          const link = links.filter({ hasText: label });
          const joinId = await link.getAttribute("data-selection-target-id");
          await link.click();
          const mapping = page.locator('#selectionDetails [data-bus-mapping="join"]');
          await mapping.waitFor();
          const receiver = mapping.locator('[data-selection-target-id^="cell:"]');
          assert.equal(await receiver.innerText(), label.split(" · ")[0]);
          await page.waitForFunction(({ mountId, joinId }) => {
            const mount = document.getElementById(mountId), state = mount.__ngbViewportInspect?.();
            return state?.backend === "canvas" ? state.selection?.nodeIds?.includes(joinId) :
              mount.querySelector(".node.is-selected")?.dataset.nodeId === joinId;
          }, { mountId, joinId });
          await clickHub(mountId, moduleName);
          await assertHubSelection(mountId, moduleName);
        }
      }
      await setBackend(mountId, "svg");
      await assertHubSelection(mountId, moduleName);
    }
    if (process.env.NGB_FANOUT_SCREENSHOT) await page.screenshot({ path: process.env.NGB_FANOUT_SCREENSHOT });
    await page.evaluate(() => { globalThis.failFanoutInspection = true; });
    await clickHub("rightSchematicMount", "peer");
    const connections = page.locator('#selectionDetails [data-object-connections]');
    await connections.locator('[data-selection-target-id="cell:u0"]').waitFor();
    await clickHub("rightSchematicMount", "peer");
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const failure = page.locator("#processLogList li.level-warning").filter({ hasText: "Fanout connections unavailable for selected node" });
    assert.equal(await failure.count(), 1);
    await failure.locator("summary").click();
    const details = JSON.parse(await failure.locator("pre").innerText());
    assert.equal(details.operation, "netlist.inspector.fanout-hub");
    assert.equal(details.code, "netlist.fanout-hub-connections-unavailable");
    assert.equal(details.moduleName, "peer");
    assert.equal(details.view, "compare");
    assert.equal(details.side, "right");
    assert.equal(details.sessionId, "compare:right");
    assert.ok(details.documentId);
    assert.equal(details.netName, "s");
    assert.equal(details.error.code, "TEST_FANOUT_INSPECTION");
    assert.equal(details.error.cause.message, "Original fanout cause");
    assert.match(details.error.stack, /getHubConnections/);
    const downloaded = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const exported = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(exported.filter(entry => entry.details?.code === details.code).map(entry => entry.details), [details]);
    await page.locator("#closeProcessLogButton").click();
    await page.evaluate(() => { globalThis.failFanoutInspection = false; });
    await clickHub("rightSchematicMount", "peer");
    await connections.locator('[data-inspection-targets="peers:1"]').waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("Fanout hubs retain all Join connections, continuous browsing and navigation through spacing renders and SVG/Canvas switches in Single/Compare; failure Log/JSONL and recovery passed.");
