import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixtures = [
  { name: "whole input", outputs: "[3:0]", driver: "", rhs: "a" },
  { name: "whole internal", outputs: "[3:0]", driver: "wire [3:0] w; OP_BUF u(.A(a),.Y(w));", rhs: "w" },
  { name: "shared bit", outputs: "", driver: "", rhs: "a[0]" },
  { name: "shared slice", outputs: "[1:0]", driver: "", rhs: "a[1:0]", netSuffix: "[1:0]" },
  { name: "concatenated output", outputs: "[1:0]", driver: "wire [1:0] w,k; OP_BUF u(.A(a),.Y({w,k}));",
    rhs: "k[1:0]", netSuffix: "[1:0]" },
  { name: "reversed output", outputs: "[1:0]", driver: "wire [3:0] w; OP_BUF u(.A(a),.Y({w[0],w[1],w[2],w[3]}));",
    rhs: "w[2:1]", netSuffix: "[0:1]" }
];

await runBrowserTest(async ({ browser, url }) => {
  for (const fixture of fixtures) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    // Observe the real positioned graph. Probe coordinates come from the logical
    // branch's endpoint, independently of Scene/SVG selection metadata.
    // The Worker compiles the scene. Capture the adopted positioned graph
    // on the page, after cancellation checks and before scene restoration.
    await page.route("**/src/domains/netlist/workspace_compute_runtime.js", async route => {
      const response = await route.fetch();
      const body = await response.text();
      const marker = "try { return { ...data, scene: restoreNetlistScene(scene) }; }";
      assert.equal(body.split(marker).length, 2, "expected one workspace scene restoration");
      await route.fulfill({ response, body: body.replace(marker, `
        (globalThis.carrierProbeGraphs ||= new Map()).set(data.graph.moduleName, data.graph);
        ${marker}
      `) });
    });
    const entry = new URL(url);
    entry.searchParams.set("renderer", "svg");
    await page.goto(entry.href);
    const source = ["top", "peer"].map(name => `module ${name}(input [3:0] a, output ${fixture.outputs} y,z);
      ${fixture.driver} assign y=${fixture.rhs}; assign z=${fixture.rhs}; endmodule`).join("\n");
    await page.locator("#fileInput").setInputFiles({ name: "carrier.v", mimeType: "text/plain", buffer: Buffer.from(source) });
    await page.waitForFunction(() => globalThis.carrierProbeGraphs?.has("top"));
    for (const compare of [false, true]) {
      if (compare) {
        await page.locator("#compareButton").click();
        await page.locator("#statusBar").filter({ hasText: "Compare ready" }).waitFor();
      }
      const mountId = compare ? "rightSchematicMount" : "schematicMount";
      const moduleName = compare ? "peer" : "top";
      for (const backend of ["svg", "canvas"]) {
        await page.locator("#rendererSelect").selectOption(backend, { force: true });
        await page.waitForFunction(({ mountId, backend }) => {
          const info = document.getElementById(mountId).__ngbViewportInspect?.();
          return info?.backend === backend && !info.painting;
        }, { mountId, backend });
        for (const name of ["y", "z"]) {
          const netName = name + (fixture.netSuffix || "");
          const probe = await page.evaluate(async ({ mountId, moduleName, netName }) => {
            const { getViewportHost } = await import("/src/ui/viewport_host.js");
            const graph = globalThis.carrierProbeGraphs.get(moduleName);
            const edge = graph.edges.find(edge => edge.net === netName && graph.nodes.some(node => node.id === edge.target && node.kind === "output"));
            if (!edge) throw new Error("Missing output branch " + netName);
            const end = edge.points.at(-1), start = edge.points.at(-2);
            const length = Math.abs(start.x - end.x) + Math.abs(start.y - end.y);
            if (length < 24) throw new Error(`Fixture output segment is too short to probe independently of its pin: ${netName}, ${length}`);
            const host = getViewportHost(document.getElementById(mountId));
            const point = host.sceneToScreen((start.x + end.x) / 2, (start.y + end.y) / 2);
            return { point: { x: point.x, y: point.y }, expectedEdgeId: edge.id,
              hit: host.hitTest(point.x, point.y) };
          }, { mountId, moduleName, netName });
          const context = `${fixture.name}, ${compare ? "Compare B" : "Single"}, ${backend}, ${netName}`;
          assert.equal(probe.hit?.netName, netName, context);
          assert.equal(probe.hit?.edgeId, probe.expectedEdgeId, context);
          await page.mouse.click(probe.point.x, probe.point.y);
          const expected = netName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          await page.locator("#inspectorPanel [data-selection-label]").filter({ hasText: new RegExp("^" + expected + (!fixture.netSuffix ? "(?:\\[.*\\])?" : "") + "$") }).waitFor();
        }
      }
    }
    assert.deepEqual(errors, [], fixture.name);
    await page.close();
  }
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Whole-bus and shared Split branches select the correct net and edge in SVG/Canvas, Single/Compare.");
