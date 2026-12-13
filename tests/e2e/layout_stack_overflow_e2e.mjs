import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { createMultibitRouteScaleSource } from "../helpers/multibit_route_scale.js";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ acceptDownloads: true });
  page.setDefaultTimeout(45000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const waitForStatus = async text => {
    try { await page.locator("#statusBar").filter({ hasText: text }).waitFor(); }
    catch (error) {
      throw new Error(`Expected status ${text}; got ${await page.locator("#statusBar").innerText()}\n` +
        await page.locator("#processLogList").textContent(), { cause: error });
    }
  };
  // Inject invalid geometry at the shared index boundary, leaving both real
  // providers, their fallback lifecycle and Process Log unchanged.
  await page.context().route("**/src/domains/netlist/workspace_compute_worker.js", async route => {
    const response = await route.fetch();
    const body = await response.text();
    const marker = "const sceneFactory = ";
    assert.ok(body.includes(marker));
    await route.fulfill({ response, body: body.replace(marker,
      'globalThis.failRouteIndexForTest = request.moduleName === "stack_failure";\n    ' + marker) });
  });
  await page.context().route("**/src/layout/routeSegmentIndex.js", async route => {
    const response = await route.fetch();
    const body = await response.text();
    const original = "return createStaticRouteSegmentIndex(edges.flatMap(getEdgeRouteSegments));";
    assert.ok(body.includes(original));
    await route.fulfill({ response, body: body.replace(original,
      "return createStaticRouteSegmentIndex(globalThis.failRouteIndexForTest ? " +
      "[{start:{x:NaN,y:0},end:{x:4,y:0}}] : edges.flatMap(getEdgeRouteSegments));") });
  });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({ name: "stack_test.v", mimeType: "text/plain",
    buffer: Buffer.from("module stack_test(input [7:0] a, output [7:0] y); OP_BUF u (.A(a), .Y(y)); endmodule") });
  await page.waitForFunction(() => document.querySelectorAll("#schematicMount .node").length === 3);
  await waitForStatus("Loaded stack_test.v");
  assert.equal(await page.locator("#layoutProviderSelect").inputValue(), "native-layered");
  assert.ok(await page.locator('#schematicMount .edge[data-bus-width="8"]').count() > 0);

  const scale = await page.evaluate(async source => {
    const { placeWireLabels, placeWireLabelsIncremental } = await import("/src/layout/wireLabelPlacement.js");
    const { parseVerilog } = await import("/src/parser/verilogParser.js");
    const { buildWorkspaceGraph, applyWorkspaceGraphTransforms } = await import("/src/domains/netlist/netlist_graph_projection.js");
    const { projectNetlistBuses } = await import("/src/domains/netlist/netlist_bus_projection.js");
    const module = parseVerilog(source).modules[0], results = [];
    for (const connectionMode of ["bus", "bits"]) {
      const full = buildWorkspaceGraph(module, { connectionMode });
      const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
      const graph = connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible;
      // These paths exercise the index boundary, independently of providers.
      const segmentsPerEdge = 10;
      const edges = graph.edges.map((edge, index) => {
        const x = index % 100 * 320, y = Math.floor(index / 100) * 320;
        return { ...edge, showLabel: false,
          points: Array.from({ length: segmentsPerEdge + 1 }, (_, pointIndex) => ({
            x: x + Math.ceil(pointIndex / 2) * 4, y: y + Math.floor(pointIndex / 2) * 4
          })) };
      });
      const placed = placeWireLabels(edges, []);
      const incremental = placeWireLabelsIncremental(edges, [], {
        previousEdges: placed, affectedEdgeIds: new Set([edges.at(-1).id])
      });
      results.push({ connectionMode, cells: module.cells.length, nets: module.nets.length,
        projected: Boolean(graph.busProjection),
        split: graph.nodes.some(node => node.gateKind === "split"),
        join: graph.nodes.some(node => node.gateKind === "join" && node.busAdapter),
        adapters: graph.nodes.some(node => node.busAdapter),
        wideBus: graph.edges.some(edge => edge.busWidth === 40),
        edges: edges.length, full: placed.length, incremental: incremental.length,
        segments: edges.reduce((total, edge) => total + edge.points.length - 1, 0),
        unchanged: incremental.every((edge, index) => edge.points === edges[index].points && edge.showLabel === false) });
    }
    return results;
  }, createMultibitRouteScaleSource());
  assert.deepEqual(scale.map(result => result.connectionMode), ["bus", "bits"]);
  for (const result of scale) {
    assert.equal(result.cells, 2000);
    assert.equal(result.nets, 2001);
    assert.equal(result.full, result.edges);
    assert.equal(result.incremental, result.edges);
    assert.ok(result.segments >= 150000);
    assert.equal(result.unchanged, true);
    assert.equal(result.wideBus, true);
    assert.equal(result.projected, result.connectionMode === "bus");
    assert.equal(result.adapters, result.connectionMode === "bus");
    assert.equal(result.join, result.connectionMode === "bus");
    if (result.connectionMode === "bus") assert.equal(result.split, true);
  }

  const selectProvider = async provider => {
    const select = page.locator("#layoutProviderSelect");
    for (const menu of await select.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await select.selectOption(provider);
    if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
  };
  await selectProvider("elk-layered");
  await waitForStatus(/Ready.*ELK/);
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  await selectProvider("native-layered");
  await waitForStatus(/Ready.*AnchorLayered/);
  await page.locator("#clearProcessLogButton").click();
  // A new document prevents an already successful automatic graph from being
  // served by the workspace cache instead of reaching the injected boundary.
  await page.locator("#fileInput").setInputFiles({ name: "stack_failure.v", mimeType: "text/plain",
    buffer: Buffer.from("module stack_failure(input [7:0] a, output [7:0] y); OP_BUF u_failure (.A(a), .Y(y)); endmodule") });
  const rows = page.locator("#processLogList li").filter({ hasText: "Spatial index requires" });
  try { await rows.nth(1).waitFor(); }
  catch (error) {
    throw new Error(`Missing index failures; status=${await page.locator("#statusBar").innerText()}\n` +
      await page.locator("#processLogList").textContent(), { cause: error });
  }
  assert.equal(await rows.count(), 2, "one failure per provider; AnchorLayered falls back to ELK once");
  const displayed = [];
  for (const row of await rows.all()) {
    await row.locator("summary").click();
    const details = JSON.parse(await row.locator("details[open] pre").innerText());
    assert.equal(details.operation, "layout.provider");
    assert.equal(details.code, "layout.provider-failed");
    assert.equal(details.view, "single");
    assert.equal(details.moduleName, "stack_failure");
    assert.ok(details.documentId && Number.isInteger(details.requestId));
    assert.ok(Number.isInteger(details.documentRevision));
    assert.equal(details.error.name, "RangeError");
    assert.equal(details.error.code, "geometry.spatial-index-invalid");
    assert.match(details.error.stack, /spatialIndex\.js/);
    assert.equal(details.error.diagnostic.reason, "invalid-index-box-or-cell-size");
    displayed.push(details);
  }
  assert.deepEqual(displayed.map(details => details.provider).sort(), ["elk-layered", "native-layered"]);
  assert.equal(new Set(displayed.map(details => details.documentId)).size, 1);
  assert.equal(new Set(displayed.map(details => details.documentRevision)).size, 1);
  assert.equal(displayed.find(details => details.provider === "native-layered").outcome, "fallback");
  assert.equal(displayed.find(details => details.provider === "elk-layered").outcome, "failed");
  const pending = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let jsonl = "";
  for await (const chunk of await (await pending).createReadStream()) jsonl += chunk.toString("utf8");
  const exported = jsonl.trim().split(/\r?\n/).map(JSON.parse)
    .filter(entry => entry.details?.error?.code === "geometry.spatial-index-invalid").map(entry => entry.details);
  assert.deepEqual(exported, displayed);
  await page.locator("#toggleProcessLogButton").click();
  await selectProvider("native-layered");
  await waitForStatus(/Ready.*AnchorLayered/);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME });

console.log("2000-cell multi-bit projections with synthetic routes: 150000+ segments passed; " +
  "small 8-bit provider smoke, fallback, Log/JSONL and recovery passed.");
