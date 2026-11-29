import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const pins = Array.from({ length: 8 }, (_, index) => `p${index}`);
const inputs = pins.map((_, index) => `a${index}`);
const moduleSource = name => `module ${name}(input ${inputs.join(",")}); sink8 u (${pins.map((pin, i) => `.${pin}(${inputs[i]})`).join(",")}); endmodule`;
const source = `${moduleSource("left_top")}\n${moduleSource("right_top")}\nmodule sink8(input ${pins.join(",")}); endmodule`;

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [], responses = [], pendingHeaders = [], requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  page.on("response", response => pendingHeaders.push(response.allHeaders().then(headers => responses.push({
    path: new URL(response.url()).pathname, status: response.status(), encoding: headers["content-encoding"] || "identity"
  }))));
  async function reveal(target) {
    for (const menu of await target.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
  }
  async function click(selector) { const target = page.locator(selector); await reveal(target); await target.click(); }
  const ready = () => page.waitForFunction(() => document.querySelector("#schematicMount svg") &&
    !document.querySelector("#saveGoldenButton").disabled && !/^(Layout|Rendering)/.test(document.querySelector("#statusBar").textContent));
  async function inspect(selector) {
    const result = await page.locator(selector).evaluate(mount => {
      const boxes = [...mount.querySelectorAll(".node")].map(node => {
        const box = node.querySelector(".node-shape").getBBox();
        return { id: node.dataset.nodeId, input: node.classList.contains("input"), x: box.x, y: box.y, width: box.width, height: box.height };
      });
      const ports = boxes.filter(node => node.input).sort((a, b) => a.y - b.y);
      const paths = [...mount.querySelectorAll(".wire")].map(wire => [...wire.getAttribute("d").matchAll(/[ML]\s+(-?[\d.]+)\s+(-?[\d.]+)/g)].map(match => ({ x: +match[1], y: +match[2] })));
      let overlaps = 0;
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) + 0.01 &&
            Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y) + 0.01) overlaps++;
      }
      return { nodes: boxes.length, inputs: ports.length, portHeights: ports.map(node => node.height),
        gaps: ports.slice(1).map((node, index) => node.y - ports[index].y - ports[index].height),
        wires: paths.length, horizontal: paths.filter(points => points.length >= 2 && points.every(point => Math.abs(point.y - points[0].y) < 0.01)).length,
        overlaps, centerSpan: ports.at(-1).y - ports[0].y };
    });
    assert.equal(result.nodes, 9);
    assert.equal(result.inputs, 8);
    assert.deepEqual(result.portHeights, Array(8).fill(28));
    assert.equal(result.wires, 8);
    assert.equal(result.horizontal, 8);
    assert.equal(result.overlaps, 0);
    assert.equal(result.centerSpan, 252);
    assert.deepEqual(result.gaps, Array(7).fill(8));
    return result;
  }
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  assert.ok(!requests.some(path => path.includes("elk.bundled.js")));
  await page.locator("#fileInput").setInputFiles({ name: "compact_ports.v", mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
  await ready();
  const singleAnchor = await inspect("#schematicMount");
  await mkdir(`${root}/dc_runs`, { recursive: true });
  await page.locator("#canvas").screenshot({ path: `${root}/dc_runs/compact_boundary_single.png` });

  async function selectModule(name) {
    const link = page.locator(`[data-module-hierarchy-name="${name}"]`).first();
    if (await page.locator("#toggleNavigatorButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleNavigatorButton").click();
    }
    await reveal(link);
    await link.click();
    await page.waitForFunction(name => JSON.parse(sessionStorage.getItem("netlistGraphBuilder.session.v2") || "{}").moduleName === name &&
      !document.querySelector("#saveGoldenButton").disabled, name);
    await ready();
  }
  await selectModule("right_top");
  await inspect("#schematicMount");
  const beforeCachedSwitch = requests.length;
  await selectModule("left_top");
  await inspect("#schematicMount");
  const cachedSwitchRequests = requests.length - beforeCachedSwitch;
  await page.reload();
  await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
  await ready();
  const restoredAnchor = await inspect("#schematicMount");

  await click("#compareButton");
  await page.locator("#leftModuleSelect").selectOption("left_top");
  await page.locator("#rightModuleSelect").selectOption("right_top");
  await click("#applyCompareButton");
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready"));
  const compareAnchor = [await inspect("#leftSchematicMount"), await inspect("#rightSchematicMount")];
  await page.screenshot({ path: `${root}/dc_runs/compact_boundary_compare.png` });
  const provider = page.locator("#layoutProviderSelect");
  await reveal(provider);
  await provider.selectOption("elk-layered");
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Compare ready (ELK"));
  const compareElk = [await inspect("#leftSchematicMount"), await inspect("#rightSchematicMount")];
  await click("#exitCompareButton");
  await ready();
  const singleElk = await inspect("#schematicMount");
  await page.reload();
  await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
  await ready();
  const restoredElk = await inspect("#schematicMount");
  await Promise.all(pendingHeaders);
  const gzip = responses.filter(response => response.encoding === "gzip");
  assert.ok(gzip.some(response => response.path.endsWith("/main.js")), "browser must consume compressed app modules");
  assert.ok(gzip.some(response => response.path.endsWith("/elk.bundled.js")), "lazy ELK must load compressed offline assets");
  assert.deepEqual(errors, []);
  return { workflow: "compact-ports-single-compare-module-switch-reload-gzip", singleAnchor, restoredAnchor, compareAnchor,
    singleElk, restoredElk, compareElk, cachedSwitchRequests, responses: responses.length, gzipResponses: gzip.length, errors };
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log(JSON.stringify(report));
