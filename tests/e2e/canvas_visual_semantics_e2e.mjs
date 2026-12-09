import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const input = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const source = `module pixel_colors(input a,b,output y,z);
  BUF ucritical (.A(a), .Y(y));
  BUF uplain (.A(b), .Y(z));
endmodule`;

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const entry = new URL(url);
  entry.searchParams.set("renderer", "svg");
  await page.goto(entry.href);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles(input("pixel_colors.v", source));
  const critical = page.locator('#schematicMount .node[data-node-id="cell:ucritical"]');
  await critical.waitFor();
  await page.locator("#timingInput").setInputFiles(input("pixel_colors.txt", "@module pixel_colors\npoint slack kind\ny -0.5 net"));
  await page.locator('#schematicMount .node.timing-critical[data-node-id="cell:ucritical"] .timing-badge').waitFor();
  const reference = await critical.evaluate(node => {
    function probe(primitive, property) {
      const { x, y, width, height } = primitive.getBoundingClientRect();
      return { bounds: { x, y, width, height }, color: getComputedStyle(primitive)[property] };
    }
    const shape = node.querySelector(".node-shape");
    const { x, y, width, height } = shape.getBoundingClientRect();
    const fill = { ...probe(shape, "fill"), bounds: { x: x + width * 0.12, y: y + height * 0.38, width: width * 0.18, height: height * 0.24 } };
    const criticalStroke = { ...probe(shape, "stroke"), bounds: { x, y: y + height * 0.2, width: 1, height: height * 0.18 } };
    return { point: { x: x + width * 0.4, y: y + height * 0.5 }, fill, criticalStroke,
      badgeText: { ...probe(node.querySelector(".timing-badge"), "fill"), padding: 0 },
      selected: probe(node.querySelector(".node-selection-outline"), "stroke") };
  });

  await page.locator("#rendererSelect").selectOption("canvas", { force: true });
  await page.waitForFunction(() => {
    const info = document.querySelector("#schematicMount").__ngbViewportInspect?.();
    return info?.backend === "canvas" && info.detail === "full" && !info.painting;
  });
  const base = await matchingPixels(page, "base", [reference.fill, reference.criticalStroke, reference.badgeText]);
  assert.ok(base[0] > 4, `Canvas node fill must match SVG: ${JSON.stringify(base)}`);
  assert.ok(base[1] > 4, `Canvas critical shape stroke must match SVG: ${JSON.stringify(base)}`);
  assert.ok(base[2] > 0, `Canvas timing badge ink must match SVG: ${JSON.stringify(base)}`);

  await page.mouse.click(reference.point.x, reference.point.y);
  await page.waitForFunction(() => {
    const info = document.querySelector("#schematicMount").__ngbViewportInspect?.();
    return info?.selection?.nodeIds.includes("cell:ucritical");
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const [selected] = await matchingPixels(page, "overlay", [reference.selected]);
  assert.ok(selected > 4, `Canvas selection stroke must match the SVG theme color: ${selected} pixels`);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ baseFillPixels: base[0], criticalStrokePixels: base[1], timingBadgePixels: base[2], selectionPixels: selected }));
}, { root, chromium, executablePath: process.env.NGB_CHROME });

function matchingPixels(page, layer, probes) {
  return page.evaluate(({ layer, probes }) => {
    const canvas = document.querySelector(`#schematicMount .schematic-canvas-${layer}`);
    const context = canvas.getContext("2d");
    const box = canvas.getBoundingClientRect();
    const scaleX = canvas.width / box.width, scaleY = canvas.height / box.height;
    const colorProbe = document.createElement("canvas");
    colorProbe.width = colorProbe.height = 1;
    const palette = colorProbe.getContext("2d", { willReadFrequently: true });
    return probes.map(({ bounds, color, padding = 3 }) => {
      const left = Math.max(0, Math.floor((bounds.x - box.x - padding) * scaleX));
      const top = Math.max(0, Math.floor((bounds.y - box.y - padding) * scaleY));
      const right = Math.min(canvas.width, Math.ceil((bounds.x + bounds.width - box.x + padding) * scaleX));
      const bottom = Math.min(canvas.height, Math.ceil((bounds.y + bounds.height - box.y + padding) * scaleY));
      if (right <= left || bottom <= top) return 0;
      palette.clearRect(0, 0, 1, 1);
      palette.fillStyle = color;
      palette.fillRect(0, 0, 1, 1);
      const expected = palette.getImageData(0, 0, 1, 1).data;
      const actual = context.getImageData(left, top, right - left, bottom - top).data;
      let matches = 0;
      for (let offset = 0; offset < actual.length; offset += 4) {
        if (actual[offset + 3] >= 180 && Math.abs(actual[offset] - expected[0]) <= 18 &&
            Math.abs(actual[offset + 1] - expected[1]) <= 18 && Math.abs(actual[offset + 2] - expected[2]) <= 18) matches++;
      }
      return matches;
    });
  }, { layer, probes });
}
