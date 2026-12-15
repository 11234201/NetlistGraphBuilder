import { debugEditingUrl } from "./debug_editing_helpers.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const fixture = (name) => readFile(new URL(`../fixtures/multibit/${name}.v`, import.meta.url), "utf8");
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

function visibleRows(container) {
  return container.locator("dt:visible + dd:visible").evaluateAll(values => values.map(value =>
    [value.previousElementSibling.innerText, value.innerText]));
}

async function clickWire(page, canvas, net) {
  const paths = canvas.locator(`.edge[data-net=${JSON.stringify(net)}] .wire-hit-area`);
  await paths.first().waitFor({ state: "attached" });
  const point = await paths.evaluateAll((elements, name) => {
    const candidates = elements.map(path => ({ path, length: path.getTotalLength() })).sort((a, b) => b.length - a.length);
    for (const { path, length } of candidates) {
      const transform = path.getScreenCTM();
      for (const fraction of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const { x, y } = path.getPointAtLength(length * fraction).matrixTransform(transform);
        if (document.elementFromPoint(x, y)?.closest("[data-edge-id]")?.dataset.net === name) return { x, y };
      }
    }
    return null;
  }, net);
  assert.ok(point, `${net} has a visible wire hit area`);
  await page.mouse.click(point.x, point.y);
}

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/src/analysis/signal_connection_summaries.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function summarizeSignalConnections(", "function summarize(");
    await route.fulfill({ response, body: body + `
      export function summarizeSignalConnections(...args) {
        if (globalThis.failInspectorConnectionSummary) {
          throw Object.assign(new Error("Injected connection summary failure"), { code: "TEST_SUMMARY_FAILURE" });
        }
        return summarize(...args);
      }
    ` });
  });
  await page.goto(debugEditingUrl(url));
  const canvas = page.locator("#schematicMount");
  const selection = page.locator("#inspectorPanel");
  const family = (mount, kind) => mount.locator(`[data-operator-family="${kind}"]`);
  const add = family(canvas, "ADD"), mux = family(canvas, "MUX");
  const arithmetic = await fixture("02_arith_expr");
  await page.locator("#fileInput").setInputFiles(file("arithmetic.v", `${arithmetic}\n${arithmetic.replace("module top", "module peer")}`));
  await add.waitFor();
  await reveal(page.locator("#gateSymbolModeSelect"));
  await page.locator("#gateSymbolModeSelect").selectOption("rectangle");
  await page.locator("#settingsMenu > summary").click();
  await mux.locator("rect.node-shape").waitFor();
  assert.equal(await canvas.locator("[data-operator-family]").count(), 4);
  assert.equal(await add.getAttribute("data-operator-status"), "verified");
  assert.match(await add.getAttribute("aria-label"), /self 34.*eval 35.*out 35/);
  const muxBefore = await mux.getAttribute("data-node-id");
  const markers = mux.locator(".pin-dot,.pin-bubble");
  const coordinates = (ports) => ports.map((port) => [port.getAttribute("cx"), port.getAttribute("cy")]);
  const before = await markers.evaluateAll(coordinates);
  assert.ok(before.length >= 4);

  async function reveal(locator) {
    for (const menu of await locator.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate((element) => element.open)) await menu.locator(":scope > summary").click();
    }
  }
  const symbols = page.locator("#gateSymbolModeSelect");
  await reveal(symbols);
  await symbols.selectOption("conventional");
  await mux.locator("polygon.node-shape").waitFor();
  assert.equal(await mux.getAttribute("data-node-id"), muxBefore);
  assert.notDeepEqual(await markers.evaluateAll(coordinates), before);

  const search = page.locator("#searchInput");
  await search.fill("ADD");
  const result = page.locator("#searchResults .search-result-main").filter({ hasText: /expression/ }).first();
  await result.click();
  await add.locator("xpath=self::*[contains(@class,'is-selected')]").waitFor();
  const label = selection.locator("[data-selection-label]");
  assert.match(await label.textContent(), /w_add/);
  const attributesTab = page.getByRole("tab", { name: "Attributes", exact: true });
  const connectionsTab = page.getByRole("tab", { name: "Connections", exact: true });
  const definition = selection.locator(".attributes-section").filter({
    has: page.getByRole("heading", { name: "Definition & inference", exact: true })
  });
  const evidence = definition.locator("[data-inspector-inference-details]");
  await attributesTab.click();
  assert.match(await definition.innerText(), /self 34-bit.*evaluation 35-bit/);
  await evidence.locator("summary").click();
  await evidence.locator("dl").waitFor();
  assert.match(await evidence.innerText(), /Verilog operator rule|explicit cast/i);
  await connectionsTab.click();

  const save = page.locator("#exportSvgButton");
  await reveal(save);
  let downloaded = page.waitForEvent("download");
  await save.click();
  const svg = await readFile(await (await downloaded).path(), "utf8");
  assert.match(svg, /data-operator-family="MUX"/);
  assert.match(svg, /data-bus-width="68"/);

  await page.locator("#compareButton").evaluate((element) => element.click());
  const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
  await family(left, "ADD").waitFor();
  await family(right, "ADD").waitFor();
  await search.fill("MUX");
  await page.locator('#searchResults [data-search-side="right"] .search-result-main').filter({ hasText: /expression/ }).first().click();
  await family(right, "MUX").locator("xpath=self::*[contains(@class,'is-selected')]").waitFor();

  await page.locator("#fileInput").setInputFiles(file("unknown.v", await fixture("06_unknown_operator")));
  await family(canvas, "ADD").waitFor();
  await canvas.locator('[data-node-id="cell:u_unknown"]').waitFor();
  assert.equal(await canvas.locator('[data-node-id="cell:u_unknown"]').getAttribute("data-operator-family"), null);
  await page.locator("#cellConfigInput").setInputFiles(file("operator-namespace.json", JSON.stringify({
    kind: "netlist-cell-config", version: 1, cells: {}, operatorProfiles: { namespaces: ["OP_"] }
  })));
  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const warning = page.locator("#processLogList li").filter({ hasText: /cell definition\(s\) could not be verified/ }).last();
  await warning.locator("summary").click();
  const warningDetails = JSON.parse(await warning.locator("pre").textContent());
  assert.equal(warningDetails.operation, "cell.recognize");
  assert.ok(warningDetails.diagnostics.some(({ code, instance, span }) =>
    code === "operator-family-unknown" && instance === "u_unknown" && span?.line));
  downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const report = log.find(({ details }) => details?.diagnostics?.some(({ code }) => code === "operator-family-unknown"));
  assert.deepEqual(report?.details, warningDetails);

  await page.locator("#closeProcessLogButton").click();
  await page.locator("#fileInput").setInputFiles(file("04_concat_replicate.v", await fixture("04_concat_replicate")));
  const sliceSplit = canvas.locator(".node.bus-adapter.split");
  const concatJoin = canvas.locator('.node.bus-adapter.join[data-bus-width="13"]');
  const repeatJoin = canvas.locator('.node.bus-adapter.join[data-bus-width="24"]');
  await repeatJoin.waitFor();
  await sliceSplit.waitFor();
  const navigator = page.locator("#toggleNavigatorButton");
  if (await navigator.getAttribute("aria-expanded") === "true") await navigator.click();
  await page.locator("#fitButton").click();

  const tap = sliceSplit.locator("[data-tap-pin][data-bus-tap-net]");
  assert.equal(await tap.count(), 1, "only the source slice is a connected Split tap");
  assert.equal(await tap.getAttribute("data-tap-range"), "[7:4]");
  assert.equal(await tap.getAttribute("data-bus-tap-net"), "y_slice[3:0]");
  assert.equal(await sliceSplit.locator("[data-bus-common-net]").getAttribute("data-bus-common-net"), "a[7:0]");
  const copyRanges = ["[23:16]", "[15:8]", "[7:0]"];
  const copyNets = copyRanges.map(range => `y_rep${range}`);
  const repeatTaps = repeatJoin.locator("[data-tap-pin]");
  assert.equal(await repeatTaps.count(), copyRanges.length);
  assert.deepEqual(await repeatTaps.evaluateAll(taps => taps.map(tap => tap.dataset.busTapNet)), copyNets);
  const carrier = canvas.locator('.edge[data-net="a[7:0]"][data-bus-width="8"]');
  const carrierRoute = await carrier.first().getAttribute("data-wire-route-id");
  assert.ok(carrierRoute);
  assert.ok(await canvas.locator(`.edge[data-wire-route-id=${JSON.stringify(carrierRoute)}] .wire-junction`).count());
  for (const net of ["y_concat[12:5]", ...copyNets]) {
    const branch = canvas.locator(`.edge[data-net=${JSON.stringify(net)}][data-bus-width="8"]`);
    assert.equal(await branch.first().getAttribute("data-wire-route-id"), carrierRoute);
  }
  assert.notEqual(await canvas.locator('.edge[data-net="y_slice[3:0]"][data-bus-width="4"]').first()
    .getAttribute("data-wire-route-id"), carrierRoute);

  const mapping = kind => selection.locator(`[data-bus-mapping="${kind}"]`);
  const row = (kind, pin) => mapping(kind).locator(`[data-bus-mapping-pin=${JSON.stringify(pin)}]`);
  const clickAdapter = adapter => adapter.locator(".bus-adapter-hit").click({ position: { x: 2, y: 2 } });
  const connections = selection.locator('[data-inspection-list="connections"]');
  const driverPeers = connections.getByRole("row").filter({ has: page.getByText("driver", { exact: true }) }).locator("td:last-child > div");
  await canvas.locator('.wire-label[data-wire-hit-net="a[7:0]"]').click();
  await label.filter({ hasText: /^a\[7:0\]$/ }).waitFor();
  await driverPeers.getByText(/^a\[(?:7:0|0)\]$/).waitFor();
  await clickAdapter(concatJoin);
  assert.match(await row("join", "out").innerText(), /y_concat/);
  assert.deepEqual(await row("join", "1").locator("td").allTextContents(), ["[12:5]", "y_concat[12:5]", "a [7:0]"]);
  await clickAdapter(sliceSplit);
  assert.deepEqual(await row("split", "in").locator("td").allTextContents(), ["[7:0]", "a[7:0]", "a [7:0]"]);
  assert.deepEqual(await row("split", "1").locator("td").allTextContents(), ["[7:4]", "y_slice[3:0]", "y_slice [3:0]"]);
  await tap.locator(".bus-adapter-junction").click();
  await label.filter({ hasText: /^y_slice\[3:0\]$/ }).waitFor();
  await driverPeers.getByText(/^a\[7(?::4)?\]$/).waitFor();
  assert.match(await connections.innerText(), /a\[(?:7:)?4\]/);
  assert.doesNotMatch(await connections.innerText(), /a\[3\]/);

  await clickWire(page, canvas, copyNets[1]);
  await label.filter({ hasText: /^y_rep\[15:8\]$/ }).waitFor();
  await driverPeers.getByText(/^a\[7(?::0)?\]$/).waitFor();
  assert.match(await connections.innerText(), /a\[(?:7:)?0\]/);
  assert.doesNotMatch(await connections.innerText(), /y_rep\[(?:16|7)\]/);
  assert.ok(await canvas.locator('.edge.is-selected[data-net="y_rep[15:8]"]').count());
  assert.equal(await canvas.locator('.edge.is-selected[data-net="y_rep[23:16]"]').count(), 0);

  await reveal(save);
  downloaded = page.waitForEvent("download");
  await save.click();
  const selectedSvg = await readFile(await (await downloaded).path(), "utf8");
  const [canvasSegments, exportedSegments] = await canvas.evaluate((mount, text) => {
    const segments = root => [...root.querySelectorAll(".edge.is-selected")].map(edge => JSON.stringify([
      edge.dataset.net, edge.dataset.edgeIds, edge.querySelector(".wire-hit-area").getAttribute("d")
    ])).sort();
    return [segments(mount), segments(new DOMParser().parseFromString(text, "image/svg+xml"))];
  }, selectedSvg);
  assert.ok(canvasSegments.length);
  assert.deepEqual(exportedSegments, canvasSegments);

  const repeatTrunk = await repeatJoin.locator("[data-bus-common-net]").getAttribute("data-bus-common-net");
  assert.ok(repeatTrunk);
  await clickWire(page, canvas, repeatTrunk);
  await label.filter({ hasText: /^y_rep\[23:0\]$/ }).waitFor();
  await connections.getByRole("row", { name: /Display source.*Join\.out/ }).waitFor();
  await connections.getByRole("row", { name: /Display sink.*y_rep/ }).waitFor();
  await selection.locator("details.connection-adapter-details > summary").click();
  await mapping("join").locator("tbody tr").first().waitFor();
  assert.equal(await mapping("join").locator("tbody tr").count(), copyRanges.length + 1);
  for (const [index, bits] of copyRanges.entries()) {
    assert.deepEqual(await row("join", String(index + 1)).locator("td").allTextContents(), [bits, copyNets[index], "a [7:0]"]);
  }

  await clickWire(page, canvas, "y_slice[3:0]");
  await page.locator("#setFocusedRootButton").click();
  await canvas.locator('.node[data-kind="input"][data-label="a [7:0]"]').waitFor();
  await label.filter({ hasText: /^y_slice\[3:0\]$/ }).waitFor();
  assert.equal(await canvas.locator('.node[data-kind="input"][data-label="a [7:4]"]').count(), 0);
  assert.equal(await sliceSplit.locator("[data-tap-pin][data-bus-tap-net]").count(), 1);
  await page.locator("#wholeViewButton").click();
  await canvas.locator('.node[data-kind="input"][data-label="a [7:0]"]').waitFor();

  const shift = await fixture("03_shift_compare");
  await page.locator("#fileInput").setInputFiles(file("03_shift_compare.v", `${shift}\n${shift.replace("module top", "module peer")}`));
  const connectionRows = connections.locator(":scope > .list-box > table > tbody > tr");
  const compactRows = connectionRows.filter({ has: page.locator("details[data-connection-bit-details]") });
  const pin = (kind) => connectionRows.filter({ has: page.getByText(kind, { exact: true }) });
  const shiftLoads = { and: "y_logic[15:0] (&).A[15:0]", xor: "y_logic[15:0] (^).A[15:0]" };

  async function checkShiftSummary(mount) {
    await family(mount, "AND").waitFor();
    await page.locator("#fitButton").click();
    await clickWire(page, mount, "a[15:0]");
    await label.filter({ hasText: /^a\[15:0\]$/ }).waitFor();
    await pin("driver").first().waitFor();
    assert.equal(await pin("driver").count(), 1);
    assert.equal(await pin("load").count(), 7);
    assert.equal(await compactRows.count(), 8);
    for (const name of Object.values(shiftLoads)) await pin("load").getByText(name, { exact: true }).waitFor();
  }

  async function openBitLinks(summaryRow, width = 16) {
    const details = summaryRow.locator("details[data-connection-bit-details]");
    assert.equal(await details.getAttribute("open"), null);
    await details.locator(":scope > summary").click();
    const links = details.locator('.connection-bit-mapping-table [data-selection-target-kind="node"]');
    await links.first().waitFor();
    assert.equal(await links.count(), width);
    return links.evaluateAll(targets => targets.map(target => [target.textContent, target.dataset.selectionTargetId]));
  }

  await checkShiftSummary(canvas);
  const runPanelCommand = (name, args = []) => page.evaluate(async job => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    return createPanelCommands({ document, context: () => ({ mode: "Single" }) })(job);
  }, { name, args });
  const driverRowIndex = await pin("driver").getAttribute("data-connection-summary");
  const driverDisclosure = pin("driver").locator("details[data-connection-bit-details]");
  const driverControl = `connection-bits:${driverRowIndex}`;
  const bitControls = (await runPanelCommand("ui controls"))
    .filter(({ command, ref }) => command === "ui disclosure" && ref.startsWith("connection-bits:"));
  assert.equal(bitControls.length, 8);
  assert.ok(bitControls.some(({ ref, open }) => ref === driverControl && !open));
  await attributesTab.click();
  await assert.rejects(runPanelCommand("ui disclosure", [driverControl, "open"]), /Unknown or unavailable disclosure/);
  await connectionsTab.click();
  assert.deepEqual(await runPanelCommand("ui disclosure", [driverControl, "open"]), { ref: driverControl, open: true });
  await driverDisclosure.locator(".connection-bit-mapping-table").waitFor();
  assert.equal(await selection.locator("details[data-connection-bit-details][open]").count(), 1);
  await driverDisclosure.locator(":scope > summary").press("Enter");
  await driverDisclosure.locator(".connection-bit-mapping-table").waitFor({ state: "detached" });
  assert.equal(await driverDisclosure.getAttribute("open"), null);
  await driverDisclosure.locator(":scope > summary").press("Enter");
  await driverDisclosure.locator('[data-selection-target-id="input:a_5_"]').click();
  await label.filter({ hasText: /^a\[5\]$/ }).waitFor();
  await canvas.locator('.node.is-selected[data-kind="input"][data-label="a [15:0]"]').waitFor();
  await checkShiftSummary(canvas);
  const bits = Array.from({ length: 16 }, (_, index) => 15 - index);
  assert.deepEqual(await openBitLinks(pin("driver")), bits.map(bit => [`a[${bit}]`, `input:a_${bit}_`]));
  for (const [operator, name] of [["AND", shiftLoads.and], ["XOR", shiftLoads.xor]]) {
    const operatorId = await family(canvas, operator).getAttribute("data-node-id");
    const summaryRow = compactRows.filter({ has: page.getByText(name, { exact: true }) });
    assert.deepEqual(await openBitLinks(summaryRow), bits.map(bit => [`y_logic[15:0].A{${bit}}`, operatorId]));
  }

  await page.locator("#compareButton").evaluate(element => element.click());
  await checkShiftSummary(right);
  assert.match(await selection.locator(".inspector-object-scope").innerText(), /^B · Compare/);
  await page.locator("#compareButton").evaluate(element => element.click());
  await page.locator("#compareMount").waitFor({ state: "hidden" });

  const connectionMode = page.locator("#netlistConnectionModeSelect");
  await reveal(connectionMode);
  await connectionMode.selectOption("bits");
  await canvas.locator('.node[data-kind="input"][data-label="a[5]"]').waitFor();
  await page.locator("#fitButton").click();
  await clickWire(page, canvas, "a[5]");
  await label.filter({ hasText: /^a\[5\]$/ }).waitFor();
  assert.equal(await pin("driver").count(), 1);
  assert.equal(await pin("load").count(), 7);
  assert.equal(await compactRows.count(), 0);
  const singleDriver = await pin("driver").locator("td").last().innerText();
  assert.equal(singleDriver, "a[5]");
  const directLoads = await pin("load").locator('td:last-child [data-selection-target-kind="node"]').allTextContents();
  assert.equal(directLoads.length, 7);
  assert.ok(directLoads.every(name => name.endsWith(".A{5}")));
  await reveal(connectionMode);
  await connectionMode.selectOption("bus");
  await canvas.locator('.node[data-kind="input"][data-label="a [15:0]"]').waitFor();

  await page.evaluate(() => { globalThis.failInspectorConnectionSummary = true; });
  await page.locator("#fitButton").click();
  await clickWire(page, canvas, "a[15:0]");
  await label.filter({ hasText: /^a\[15:0\]$/ }).waitFor();
  const allFallback = await connections.evaluate(async list => {
    const { continuousListAt } = await import("/src/ui/continuous_list.js");
    const result = new Map();
    for (let i = 0; i < 23; i += 5) {
      continuousListAt(list).goTo(i, { focus: false });
      for (const row of list.querySelectorAll("tbody > tr[data-list-index]")) {
        result.set(Number(row.dataset.listIndex), row.firstElementChild.textContent);
      }
    }
    return [...result.values()];
  });
  assert.equal(allFallback.filter(name => name === "driver").length, 16);
  assert.equal(allFallback.filter(name => name === "load").length, 7);
  assert.equal(await compactRows.count(), 0);
  await clickWire(page, canvas, "a[15:0]");
  await page.locator("#toggleProcessLogButton").click();
  const failure = page.locator("#processLogList li").filter({ hasText: "Connection summary unavailable for selected signal" });
  await failure.locator("summary").click();
  const failureDetails = JSON.parse(await failure.locator("pre").textContent());
  assert.equal(await failure.count(), 1);
  assert.equal(failureDetails.operation, "netlist.inspector.connection-summary");
  assert.equal(failureDetails.code, "netlist.connection-summary-unavailable");
  assert.equal(failureDetails.view, "single");
  assert.equal(failureDetails.netName, "a[15:0]");
  assert.ok(failureDetails.documentId && failureDetails.sessionId);
  assert.equal(failureDetails.error.code, "TEST_SUMMARY_FAILURE");
  assert.match(failureDetails.error.stack, /Injected connection summary failure/);
  downloaded = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const exportedWarnings = (await readFile(await (await downloaded).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(exportedWarnings.filter(({ details }) => details?.code === failureDetails.code)
    .map(({ details }) => details), [failureDetails]);
  await page.locator("#closeProcessLogButton").click();
  await page.evaluate(() => { globalThis.failInspectorConnectionSummary = false; });

  const escaped = await fixture("10_attr_escape");
  await page.locator("#fileInput").setInputFiles(file("escaped-arithmetic.v", escaped));
  await family(canvas, "MUL").waitFor();
  await page.locator("#fitButton").click();
  await clickWire(page, canvas, "a");
  await label.filter({ hasText: /^a\[0:7\]$/ }).waitFor();
  assert.deepEqual(await openBitLinks(pin("driver"), 8), Array.from({ length: 8 }, (_, bit) =>
    [`a[${bit}]`, `input:a_${bit}_`]));
  await family(canvas, "MUL").locator(".node-shape").click();
  await attributesTab.click();
  const { definitionRows, definitionPresentation } = await page.evaluate(async source => {
    const { parseVerilog } = await import("/src/parser/verilogParser.js");
    const { buildSchematicGraph } = await import("/src/netlist/graph.js");
    const { inspectGraphNode } = await import("/src/analysis/graphInspector.js");
    const graph = buildSchematicGraph(parseVerilog(source).modules[0]);
    const node = graph.nodes.find(item => item.operatorInfo?.family === "MUL");
    const { definitionRows, definitionPresentation } = inspectGraphNode(graph, node);
    return { definitionRows, definitionPresentation };
  }, escaped);
  assert.deepEqual(definitionPresentation.overview, [
    ["Expression", "a[0:7] * b[7:0]"], ["Target", String.raw`\w[0] [7:0]`],
    ["Type", "8-bit unsigned"], ["Source", "Line 12, column 26"]
  ]);
  assert.equal(definitionRows.length, 16);
  assert.deepEqual(definitionPresentation.details, definitionRows);
  assert.equal(await evidence.evaluate(element => element.open), false);
  assert.equal(await evidence.locator("dl").isVisible(), false);
  assert.deepEqual(await visibleRows(definition), definitionPresentation.overview);
  await evidence.getByText("Inference details", { exact: true }).press("Enter");
  await evidence.locator("dl dt").first().waitFor({ state: "visible" });
  const expanded = [...await visibleRows(selection.locator(".inspector-object-summary")), ...await visibleRows(definition)];
  for (const [field, value] of [...definitionPresentation.overview, ...definitionRows]) {
    assert.deepEqual(expanded.filter(([key]) => key === field), [[field, value]], field);
  }
  const details = new Map(await visibleRows(evidence));
  assert.match(details.get("Profile"), /verilog\.integral-expression\.v1/);
  assert.match(details.get("Pin Y"), /Verilog operator rule/);

  await page.locator("#adjustLayoutButton").click();
  assert.equal(await evidence.evaluate(element => element.open), true, "Adjust refresh keeps the same object's details open");
  await reveal(symbols);
  const nextSymbolMode = await symbols.inputValue() === "rectangle" ? "conventional" : "rectangle";
  await symbols.selectOption(nextSymbolMode);
  await page.locator("#statusBar").filter({ hasText: `Gate symbols: ${nextSymbolMode}` }).waitFor();
  assert.equal(await evidence.evaluate(element => element.open), true, "symbol refresh keeps the same object's details open");
  await canvas.locator('.node[data-kind="input"]').first().locator(".node-shape").click();
  await evidence.waitFor({ state: "detached" });
  await family(canvas, "MUL").locator(".node-shape").click();
  assert.equal(await evidence.evaluate(element => element.open), false, "a new selection starts with collapsed inference details");

  await page.locator("#fileInput").setInputFiles(file("comparison.v",
    "module top(input [7:0] a,b,output [8:0] less); assign less=$signed(a) < $signed(b); endmodule"));
  await family(canvas, "LT").locator(".node-shape").first().click();
  await attributesTab.click();
  const conversionRows = rows => rows.filter(([key]) => key.endsWith(" conversion"));
  const conversions = conversionRows(await visibleRows(definition));
  assert.deepEqual(conversions.map(([key]) => key).sort(), ["A conversion", "B conversion", "Result conversion"]);
  await evidence.locator("summary").click();
  await evidence.locator("dl").waitFor();
  const comparison = await visibleRows(selection);
  assert.deepEqual(conversionRows(comparison), conversions, "expansion keeps each independent conversion visible once");
  const conversionValues = new Map(conversions);
  assert.match(conversionValues.get("Result conversion"), /zero-extend.*1-bit → 9-bit/);
  assert.match(conversionValues.get("A conversion"), /reinterpret/);
  assert.equal(conversionValues.get("A conversion"), conversionValues.get("B conversion"));
  assert.match(new Map(comparison).get("Pin Y"), /result.*connection 9-bit/);
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer: createOfflineReleaseTestServer() });

console.log("Expression Inspector, compact bus connections, Search, Compare, operator SVG, concat/replicate/slice routing and structured diagnostics passed.");
