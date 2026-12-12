import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { autoChoices, expectedProductPolicy, policies, withTestPolicy } from "./renderer_auto_cases.mjs";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const candidate = process.env.NGB_AUTO_POLICY;
const policy = candidate || expectedProductPolicy;
assert.ok(Object.hasOwn(policies, policy), "Unknown NGB_AUTO_POLICY");

// In wide_a only four nodes feed z0. In wide_b the entire tree feeds it.
function branches(name, count) {
  const rows = Array.from({ length: count }, (_, i) => i);
  return "module " + name + "(" + rows.map(i => "input a" + i + ", output z" + i).join(",") + ");\n" +
    rows.map(i => "wire n" + i + "; BUF u" + i + "(.A(a" + i + "),.Y(n" + i +
      ")); BUF v" + i + "(.A(n" + i + "),.Y(z" + i + "));").join("\n") + "\nendmodule";
}
function tree() {
  let inputs = Array.from({ length: 512 }, (_, index) => "a" + index);
  const rows = ["module wide_b(input " + inputs.join(",") + ", output z0);"];
  let id = 0;
  while (inputs.length > 1) {
    const outputs = [];
    for (let i = 0; i < inputs.length; i += 2) {
      const output = inputs.length === 2 ? "z0" : "n" + id;
      if (output !== "z0") rows.push("wire " + output + ";");
      rows.push("AND2 u" + id++ + "(.A(" + inputs[i] + "),.B(" + inputs[i + 1] + "),.Y(" + output + "));");
      outputs.push(output);
    }
    inputs = outputs;
  }
  return [...rows, "endmodule"].join("\n");
}
const source = [branches("tiny_a", 1), branches("tiny_b", 2), branches("wide_a", 252), tree()].join("\n");
const counts = { tiny_a: 4, tiny_b: 8, wide_a: 1008, wide_b: 1024 };
const sides = ["left", "right"];

const report = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [], samples = [];
  page.on("pageerror", error => errors.push(error.message));
  // The preference and the selector stay on Auto. The test only changes the
  // candidate constants, and observes graphs after an actual two-side commit.
  if (candidate) await page.route("**/src/render/render_backend_policy.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: withTestPolicy(await response.text(), policy) });
  });
  await page.route("**/src/app/compare_workspace_controller.js", async route => {
    const response = await route.fetch(), body = await response.text();
    const marker = "options.onCommitted?.(workspace.graphs);";
    assert.equal(body.split(marker).length, 2);
    await route.fulfill({ response, body: body.replace(marker,
      "window.__autoCompareGraphs = workspace.graphs; window.__autoCompareCommit = (window.__autoCompareCommit || 0) + 1; " + marker) });
  });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "auto_compare.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("Loaded auto_compare.v"));
  await page.locator("#compareButton").evaluate(button => button.click());
  await page.waitForFunction(() => window.__autoCompareCommit);
  let revision = await page.evaluate(() => window.__autoCompareCommit);

  async function sample(modules, stage, pathSide) {
    await page.waitForFunction(previous => window.__autoCompareCommit > previous && ["left", "right"].every(side =>
      !document.querySelector("#" + side + "SchematicMount").__ngbViewportInspect?.().painting), revision, { timeout: 90000 });
    const result = await page.evaluate(sides => ({
      commit: window.__autoCompareCommit,
      preference: document.querySelector("#rendererSelect").value,
      views: sides.map(side => {
        const mount = document.querySelector("#" + side + "SchematicMount"), graph = window.__autoCompareGraphs[side];
        const wireSegments = graph.wireRoutes?.length
          ? graph.wireRoutes.reduce((sum, route) => sum + (route.segments?.length || 0), 0)
          : graph.edges.reduce((sum, edge) => sum + Math.max(0, (edge.points?.length || 0) - 1), 0);
        return { side, module: graph.moduleName, nodeCount: graph.nodes.length, wireSegments,
          viewMode: graph.view?.mode || "whole", path: Boolean(graph.path), provider: graph.layoutProvider,
          backend: mount.dataset.renderBackend || null,
          actual: mount.querySelector(".schematic-canvas-base") ? "canvas" : mount.querySelector("svg") ? "svg" : null,
          placeholder: Boolean(mount.querySelector(".search-first-empty")), descendants: mount.querySelectorAll("*").length };
      })
    }), sides);
    revision = result.commit;
    assert.equal(result.preference, "auto");
    for (const [index, view] of result.views.entries()) {
      assert.equal(view.module, modules[index]);
      assert.equal(view.path, pathSide === view.side);
      const placeholder = stage === "pair" && view.module.startsWith("wide");
      assert.equal(view.viewMode, placeholder ? "search-first" : "whole");
      assert.equal(view.placeholder, placeholder);
      if (!placeholder) {
        assert.equal(view.provider, DEFAULT_LAYOUT_PROVIDER_ID);
        assert.equal(view.nodeCount, view.path && view.module === "wide_a" ? 4 : counts[view.module]);
      }
      const expected = placeholder ? null : autoChoices(view)[policy];
      assert.equal(view.backend, expected, JSON.stringify(view));
      assert.equal(view.actual, expected);
      if (expected === "canvas") assert.ok(view.descendants <= 8);
    }
    samples.push({ stage, ...result });
    return result;
  }

  async function pair(left, right) {
    const modules = [left, right];
    await page.locator("#leftModuleSelect").selectOption(left);
    await page.locator("#rightModuleSelect").selectOption(right);
    await page.locator("#applyCompareButton").click();
    const initial = await sample(modules, "pair");
    if (initial.views.some(view => view.placeholder)) {
      await page.locator("#wholeViewButton").click();
      await sample(modules, "whole");
    }
  }

  await pair("tiny_a", "tiny_b");
  await pair("wide_a", "tiny_b");
  await page.locator("#syncCompareSelectionInput").check();
  await page.locator("#syncCompareInput").check();
  await page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    window.__autoCompareMounts = ["left", "right"].map(side => {
      const mount = document.querySelector("#" + side + "SchematicMount");
      return { mount, host: getViewportHost(mount), element: mount.firstElementChild };
    });
  });
  await page.locator('#rightSchematicMount [data-node-id="cell:u0"] .node-shape').click();
  await page.locator('#rightSchematicMount [data-node-id="cell:u0"].is-selected').waitFor();
  const target = await page.evaluate(() => {
    const [{ host }] = window.__autoCompareMounts;
    const { left, top, width, height } = host.getViewportRect();
    const x = left + width / 2, y = top + height / 2;
    return { x, y, nodeId: host.hitTest(x, y)?.nodeId,
      scales: window.__autoCompareMounts.map(({ host }) => host.getTransform().scale) };
  });
  assert.equal(target.nodeId, "cell:u0", "Selecting in B must center its counterpart in A");
  await page.mouse.move(target.x, target.y);
  await page.mouse.wheel(0, 180);
  await page.waitForFunction(before => window.__autoCompareMounts.every(({ host }, i) => host.getTransform().scale < before[i]), target.scales);
  const factors = await page.evaluate(before => window.__autoCompareMounts.map(({ host, mount, element }, i) =>
    mount.firstElementChild === element ? host.getTransform().scale / before[i] : null), target.scales);
  assert.ok(factors.every(value => value > 0 && value < 1));
  assert.ok(Math.abs(factors[0] - factors[1]) < 1e-8, "Synchronized zoom must preserve the relative scale on mixed backends");
  assert.equal(await page.evaluate(() => window.__autoCompareCommit), revision);
  await page.evaluate(() => { delete window.__autoCompareMounts; });

  async function applyPath(modules, side) {
    await page.locator("#showPathButton").click();
    await page.locator("#pathSide").selectOption(side);
    await page.locator("#pathFind").fill("output:z0");
    await page.locator("#pathCandidates .path-row").filter({ hasText: /^z0 · output/ }).first()
      .locator('[data-path-action="ends"]').click();
    await page.locator('#pathPanel [data-path-action="apply"]').click();
    await page.locator("#pathReportDialog").waitFor({ timeout: 90000 });
    assert.match(await page.locator("#pathReportBody .path-report-summary").innerText(), /^complete/i);
    const previous = samples.at(-1), opposite = side === "left" ? 1 : 0;
    const result = await sample(modules, "apply", side);
    assert.deepEqual(result.views[opposite], previous.views[opposite]);
    return result;
  }
  const path = await applyPath(["wide_a", "tiny_b"], "left");
  await page.locator('#pathReportDialog [data-path-action="edit-query"]').click();
  await page.locator('#pathPanel [data-path-action="clear"]').click();
  const cleared = await sample(["wide_a", "tiny_b"], "clear");
  assert.deepEqual(cleared.views[1], path.views[1]);
  await pair("tiny_b", "wide_a");
  await pair("wide_a", "wide_b");
  await applyPath(["wide_a", "wide_b"], "right");
  await page.locator('#pathReportDialog [data-path-action="close-report"]').click();

  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").evaluate(button => button.click());
  const rows = (await readFile(await (await pending).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.filter(row => row.level === "error" || row.details?.fallbackBackend), []);
  assert.deepEqual(errors, []);
  return { policy, injected: Boolean(candidate), samples, centered: target.nodeId, zoomFactors: factors };
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log(JSON.stringify(report));
