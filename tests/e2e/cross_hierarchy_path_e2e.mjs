import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const source = `
module top(input a, input b, input unbound, output yl, output yr, output opaque_y);
  tile u_left(.a(a), .y(yl));
  tile u_right(.a(a), .y(yr));
  lane u_incomplete(.a(unbound), .y(opaque_y));
endmodule
module tile(input a, output y);
  mid u_mid(.a(a), .y(y));
endmodule
module mid(input a, output y);
  leaf u_leaf(.a(a), .y(y));
endmodule
module leaf(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule
module lane(input [1:0] a, output y);
  assign y = a[0];
endmodule`;
const leftPath = "u_left/u_mid/u_leaf";
const rightPath = "u_right/u_mid/u_leaf";
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // Count main-thread index reads separately from the lookup and layout Workers.
  await page.route("**/src/domains/netlist/show_path.js", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace("function netlistPathIndex(graph) {",
      "$&\n  if (typeof window !== 'undefined') window.pathIndexReads++;");
    assert.notEqual(body, source, "The index counter must be installed");
    await route.fulfill({ response, body });
  });
  await page.addInitScript(() => {
    window.pathIndexReads = 0;
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    const paints = window.pathCanvasPaints = { labels: new Set(), dashed: 0 };
    CanvasRenderingContext2D.prototype.fillText = function(text, ...args) {
      if (String(text).startsWith("top/u_")) paints.labels.add(text);
      return fillText.call(this, text, ...args);
    };
    CanvasRenderingContext2D.prototype.stroke = function(...args) {
      if (this.getLineDash().join(",") === "5,4") paints.dashed++;
      return stroke.apply(this, args);
    };
  });
  const entry = new URL(url);
  entry.searchParams.set("renderer", "auto");
  await page.goto(entry.href);
  await page.locator("#fileInput").setInputFiles(file("cross-hierarchy.v", source));
  const drawing = page.locator("#schematicMount");
  const panel = page.locator("#pathPanel");
  const report = page.locator("#pathReportDialog");
  const across = page.locator("#pathAcrossHierarchy");
  const leaves = drawing.locator('[data-kind="cell"][data-label="gate0"]');
  await drawing.locator('[data-node-id="cell:u_right"]').waitFor();
  await page.locator("#showPathButton").click();
  await across.check();

  async function closeReport() {
    if (await report.isVisible()) await report.locator('[data-path-action="close-report"]').click();
  }
  async function add(name, side) {
    await closeReport();
    await page.locator("#pathFind").fill(name);
    await panel.locator("#pathCandidates .path-row").filter({ hasText: name }).first()
      .locator(`[data-path-action="${side}"]`).click();
  }
  async function apply() {
    await panel.locator('[data-path-action="apply"]').click();
    await page.waitForFunction(() => document.querySelector("#pathReportDialog").open ||
      document.querySelector('#pathPanel [data-path-action="cancel"]').hidden &&
      document.querySelector("#pathMessage").textContent);
    if (!await report.isVisible()) {
      const failures = await page.locator("#processLogList li pre").allTextContents();
      assert.fail(`${await page.locator("#pathMessage").innerText()}\n${failures.slice(-3).join("\n")}`);
    }
  }
  async function resetDraft() {
    await closeReport();
    const clear = panel.locator('[data-path-action="clear"]');
    if (await clear.isVisible()) await clear.click();
    await page.waitForFunction(() => !document.querySelector("#pathPanel").hasAttribute("data-enabled"));
    await across.check();
  }
  async function download(selector) {
    const pending = page.waitForEvent("download");
    await page.locator(selector).evaluate(button => button.click());
    let text = "";
    for await (const chunk of await (await pending).createReadStream()) text += chunk.toString("utf8");
    return text;
  }
  async function copyReportText(action) {
    await page.evaluate(() => {
      window.copiedPath = null;
      const write = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async text => { window.copiedPath = text; navigator.clipboard.writeText = write; };
    });
    await report.locator(`[data-path-action="${action}"]`).click();
    await page.waitForFunction(() => window.copiedPath);
    return page.evaluate(() => window.copiedPath);
  }
  const outlines = drawing.locator('.hierarchy-group rect[stroke-dasharray="5 4"]');
  async function verifySvg() {
    const ids = await leaves.evaluateAll(nodes => nodes.map(node => node.dataset.nodeId));
    assert.equal(new Set(ids).size, 2);
    const labels = await drawing.locator(".hierarchy-group-label").allTextContents();
    assert.ok(labels.includes("top/" + leftPath) && labels.includes("top/" + rightPath), JSON.stringify(labels));
    assert.ok(await outlines.count() >= 2);
  }
  await add("top/a", "starts");
  await add("top/yl", "ends");
  const beforeReport = await page.evaluate(() => window.pathIndexReads);
  await apply();
  const summary = report.locator(".path-query-summary");
  assert.equal(await summary.innerText(), "Applied query: top/a → top/yl");
  await closeReport();
  await page.locator("#showPathButton").click();
  assert.equal(await summary.innerText(), "Applied query: top/a → top/yl");
  assert.equal(await page.evaluate(() => window.pathIndexReads), beforeReport,
    "Known occurrence labels must not construct a local path index on first open or reopen");
  assert.equal(await page.locator("#rendererSelect").inputValue(), "auto");
  assert.equal(await drawing.getAttribute("data-render-backend"), "svg");
  assert.match(await report.locator(".path-report-summary").innerText(), /Complete.*9 nodes.*8 wires/);
  for (const [section, label] of [["starts", "top/a"], ["ends", "top/yl"]]) {
    await report.locator('[data-path-action="tab-' + section + '"]').click();
    assert.deepEqual(await report.locator("[data-path-sort] option").evaluateAll(options => options.map(o => o.value)),
      ["name-asc", "name-desc"]);
    assert.equal(await report.locator('[data-path-action="from"]').count(), 0);
    assert.match(await report.locator(".path-report-notes").innerText(), /levels are unavailable/i);
    const geometry = await report.evaluate(dialog => {
      const box = selector => dialog.querySelector(selector).getBoundingClientRect();
      return { row: box(".path-report-row").bottom, detail: box(".path-report-detail").top,
        unused: dialog.getBoundingClientRect().bottom - box(".path-report-footer").bottom };
    });
    assert.ok(geometry.detail >= geometry.row && geometry.detail - geometry.row <= 3,
      "A single result fits in full between the notes and its detail");
    assert.ok(geometry.unused <= 16, "Short reports end just below the action bar");
    assert.doesNotMatch(await report.locator("[data-path-count]").innerText(), /unreachable|unknown/);
    assert.equal(await report.locator('.path-reachability[data-connected="true"]').innerText(), "reachable");
    for (const selector of [".path-report-row", ".path-report-detail"]) {
      const text = await report.locator(selector).innerText();
      assert.ok(text.includes(label) && text.includes("—") && text.includes("reachable"), text);
      assert.doesNotMatch(text, /unreachable|unknown/);
    }
    const text = await copyReportText("copy-report");
    assert.ok(text.includes(label));
    assert.match(text, /\t—\t—\t—\t—\treachable$/);
    assert.doesNotMatch(text, /unreachable/);
  }
  const singlePath = await download('#pathReportDialog [data-path-action="export"]');
  assert.match(singlePath, /top\/a · reachable.*top\/yl · reachable/s);
  assert.doesNotMatch(singlePath, /unreachable/);
  await resetDraft();
  await add("top/a", "starts");
  const pinNames = ["A", "Z"].map(pin => `top/${rightPath}/gate0/${pin}`);
  for (const name of pinNames) await add(name, "ends");
  await apply();
  await report.locator('[data-path-action="tab-ends"]').click();
  assert.deepEqual(await report.locator(".path-report-row .path-object-name").allTextContents(), pinNames);
  const pinList = await copyReportText("copy-report");
  const pinSvg = await download('#pathReportDialog [data-path-action="export"]');
  for (const [index, name] of pinNames.entries()) {
    await report.locator(".path-report-row").nth(index).click();
    assert.equal(await report.locator(".path-detail-name").textContent(), name);
    assert.equal(await copyReportText("copy"), name);
    assert.ok(pinList.includes(name));
    assert.ok(pinSvg.includes(name + " · reachable"));
  }
  await resetDraft();
  await add("top/a", "starts");
  await add("top/yl", "ends");
  await add("top/yr", "ends");
  await drawing.evaluate(mount => {
    window.beforeFailedPath = mount.firstElementChild;
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    Object.defineProperty(Element.prototype, "innerHTML", {
      ...descriptor,
      set(value) {
        if (!this.isConnected && String(value).trimStart().startsWith("<svg")) {
          Object.defineProperty(Element.prototype, "innerHTML", descriptor);
          throw Object.assign(new Error("Injected cross-hierarchy SVG failure", { cause: new Error("Detached SVG failed") }),
            { code: "test.cross-hierarchy-mount" });
        }
        descriptor.set.call(this, value);
      }
    });
  });
  await panel.locator('[data-path-action="apply"]').click();
  await page.waitForFunction(() => document.querySelector("#pathMessage").textContent.includes("Injected cross-hierarchy SVG failure"));
  assert.ok(await drawing.evaluate(mount => mount.firstElementChild === window.beforeFailedPath));
  assert.ok(!await report.isVisible());
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") {
    await page.locator("#closeProcessLogButton").click();
  }
  await apply();
  await closeReport();
  await verifySvg();

  // Applying a derived graph preserves the reading camera. Fit explicitly
  // before exercising a pointer target in the newly added right branch.
  await page.locator("#fitButton").click();
  const rightLeaf = drawing.locator('[data-kind="cell"][data-label="gate0"][data-node-id*="u_right"]');
  await rightLeaf.locator(".node-shape").click();
  const inspector = page.locator("#inspectorPanel [data-inspector-summary]");
  const identity = await inspector.getAttribute("data-selection-identity");
  const scope = inspector.locator(".inspector-object-scope"), occurrence = await scope.innerText();
  assert.equal(await inspector.locator("[data-inspector-copy]").getAttribute("data-inspector-copy"), "gate0");
  assert.ok(JSON.parse(identity).includes(await rightLeaf.getAttribute("data-node-id")));
  assert.match(occurrence, /u_right.*u_mid.*u_leaf/s);
  await page.locator('#selectionDetails [data-inspector-action="open-in-module"]').click();
  await page.waitForFunction(() => document.querySelector("#workspaceTitle").textContent.includes("leaf"));
  await drawing.locator('[data-node-id="cell:gate0"].is-selected').waitFor();
  assert.match(await page.locator("#selectionDetails").innerText(), /u_right.*u_mid.*u_leaf/s);
  await page.keyboard.press("Alt+ArrowLeft");
  await drawing.locator(".hierarchy-group-label").first().waitFor();
  await verifySvg();

  // Two occurrences share a leaf name. Start on its sibling so an ignored
  // Canvas click cannot pass by retaining the previous Inspector selection.
  await drawing.locator('[data-kind="cell"][data-label="gate0"][data-node-id*="u_left"] .node-shape').click();
  assert.notEqual(await inspector.getAttribute("data-selection-identity"), identity);
  assert.match(await scope.innerText(), /u_left.*u_mid.*u_leaf/s);
  const target = await rightLeaf.locator(".node-shape").boundingBox();
  await page.locator("#rendererSelect").selectOption("canvas", { force: true });
  await page.locator("#schematicMount[data-render-backend=canvas]").waitFor();
  await page.waitForFunction(({ leftPath, rightPath }) => window.pathCanvasPaints.dashed >= 2 &&
    window.pathCanvasPaints.labels.has("top/" + leftPath) && window.pathCanvasPaints.labels.has("top/" + rightPath),
  { leftPath, rightPath });
  await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
  assert.equal(await inspector.getAttribute("data-selection-identity"), identity);
  assert.equal(await scope.innerText(), occurrence);
  const exported = await download("#exportSvgButton");
  assert.match(exported, /class="hierarchy-group-outline"[^>]+stroke-dasharray="5 4"/);
  assert.ok(exported.includes("top/" + leftPath) && exported.includes("top/" + rightPath));
  await page.locator("#rendererSelect").selectOption("svg", { force: true });
  await drawing.locator(".hierarchy-group-label").first().waitFor();

  await resetDraft();
  await add("top/b", "starts");
  await add("top/yl", "ends");
  await apply();
  assert.match(await page.locator("#pathMessage").innerText(), /No path between these endpoints/);
  assert.match(await report.locator(".path-report-detail").innerText(), /unreachable/);
  assert.equal(await leaves.count(), 0);

  await resetDraft();
  await add("top/a", "starts");
  await add("top/yl", "ends");
  await drawing.evaluate(mount => { window.beforeCancelledPath = mount.firstElementChild; });
  await panel.locator('[data-path-action="apply"]').evaluate(button => {
    button.click();
    const cancel = button.closest("#pathPanel").querySelector('[data-path-action="cancel"]');
    if (cancel.hidden) throw new Error("Cross-hierarchy request must be cancellable before committing");
    cancel.click();
  });
  await page.waitForFunction(() => document.querySelector("#pathMessage").textContent === "Cancelled" &&
    document.querySelector('#pathPanel [data-path-action="cancel"]').hidden);
  assert.ok(await drawing.evaluate(mount => window.beforeCancelledPath === mount.firstElementChild));

  await resetDraft();
  await add("top/unbound", "starts");
  await add("top/opaque_y", "ends");
  await apply();
  assert.match(await page.locator("#pathMessage").innerText(), /Partial path/);
  assert.match(await report.locator(".path-report-detail").innerText(), /unknown connection/);
  assert.doesNotMatch(await report.locator(".path-report-detail").innerText(), /unreachable/);
  assert.equal(await leaves.count(), 0);
  await closeReport();
  const logs = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
  const warnings = logs.filter(row => row.level === "warning" && row.details?.operation === "show-path.cross-hierarchy");
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.equal(warnings[0].level, "warning");
  assert.ok(warnings[0].details.reasons.includes("unresolved-port-binding"), JSON.stringify(warnings));
  assert.equal(warnings[0].details.wireCount, 0);
  const failures = logs.filter(row => row.details?.code === "test.cross-hierarchy-mount");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].details.operation, "show-path.cross-hierarchy");
  assert.equal(failures[0].details.retainedPreviousView, true);
  assert.match(failures[0].details.error.stack, /Injected cross-hierarchy SVG failure/);
  assert.match(failures[0].details.error.cause.stack, /Detached SVG failed/);
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
    await page.locator("#toggleProcessLogButton").click();
  }
  const failedEntry = page.locator(`#processLogList li[data-log-sequence="${failures[0].sequence}"]`);
  await failedEntry.locator("summary").click();
  assert.deepEqual(JSON.parse(await failedEntry.locator("details[open] pre").innerText()), failures[0].details);
  await page.locator("#closeProcessLogButton").click();

  await resetDraft();
  await add("top/a", "starts");
  assert.match(await panel.locator(".path-query-hint").innerText(), /Automatic ends/);
  await apply();
  assert.match(await report.locator(".path-query-summary").innerText(), /top\/a → Auto ends \(2\)/);
  const autoEnds = report.locator('[data-path-action="tab-ends"]');
  assert.equal(await autoEnds.innerText(), "Auto ends (2)");
  await autoEnds.click();
  const outputs = ["top/yl", "top/yr"];
  assert.deepEqual(await report.locator(".path-report-row .path-object-name").allTextContents(), outputs);
  assert.deepEqual(await report.locator(".path-report-row .path-reachability").allTextContents(), ["reachable", "reachable"]);
  const copiedEnds = (await copyReportText("copy-report")).split(/\r?\n/).filter(line => line.startsWith("top/"));
  assert.deepEqual(copiedEnds.map(line => line.split("\t")[0]), outputs);
  const automaticSvg = await download('#pathReportDialog [data-path-action="export"]');
  assert.match(automaticSvg, /Ends \(2, automatic\).*top\/yl · reachable.*top\/yr · reachable/s);

  await resetDraft();
  for (const name of outputs) await add(name, "ends");
  assert.match(await panel.locator(".path-query-hint").innerText(), /Automatic starts/);
  await apply();
  const autoStarts = report.locator('[data-path-action="tab-starts"]');
  assert.equal(await autoStarts.innerText(), "Auto starts (1)");
  await autoStarts.click();
  assert.deepEqual(await report.locator(".path-report-row .path-object-name").allTextContents(), ["top/a"]);

  await resetDraft();
  await page.locator("#timingInput").setInputFiles(file("critical-path.json", JSON.stringify({
    module: "top", paths: [{ id: "cp-right", label: "Critical right data path", starts: ["top/a"],
      through: [`top/${rightPath}/gate0/A`, `top/${rightPath}/gate0/Z`], ends: ["top/yr"], slack: -0.15 }]
  })));
  const timingList = page.locator("#pathTimingPaths");
  await timingList.locator("summary").click();
  const timingRow = timingList.locator(".path-row").filter({ hasText: "Critical right data path" });
  assert.match(await timingRow.innerText(), /Slack -0\.15/);
  await timingRow.locator('[data-path-action="timing-path"]').click();
  await report.waitFor();
  await closeReport();
  assert.equal(await leaves.count(), 1);
  assert.match(await leaves.textContent(), new RegExp(rightPath));
  assert.ok(!(await drawing.locator(".hierarchy-group-label").allTextContents()).includes("top/" + leftPath));

  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("tile");
  await page.locator("#rightModuleSelect").selectOption("top");
  await page.locator("#applyCompareButton").click();
  const leftCompare = page.locator("#leftSchematicMount");
  const rightCompare = page.locator("#rightSchematicMount");
  await rightCompare.locator('[data-node-id="cell:u_right"]').waitFor();
  if (!await panel.isVisible()) await page.locator("#showPathButton").click();
  await page.locator("#pathSide").selectOption("right");
  await across.check();
  await add("top/a", "starts");
  await add("top/yl", "ends");
  await add("top/yr", "ends");
  await apply();
  await closeReport();
  await page.locator("#fitButton").click();
  const peer = leftCompare.locator('[data-node-id="cell:u_mid"]');
  await peer.waitFor();
  await leftCompare.evaluate(mount => { window.leftBeforePathNavigation = mount.firstElementChild; });
  await rightCompare.locator('[data-kind="cell"][data-label="gate0"][data-node-id*="u_right"] .node-shape').click();
  await page.locator('#selectionDetails [data-inspector-action="open-in-module"]').click();
  await rightCompare.locator('[data-node-id="cell:gate0"].is-selected').waitFor();
  assert.match(await page.locator("#selectionDetails").innerText(), /u_right.*u_mid.*u_leaf/s);
  assert.ok(await leftCompare.evaluate(mount => mount.firstElementChild === window.leftBeforePathNavigation));

  await page.locator("#compareButton").click();
  await page.locator("#fileInput").setInputFiles(file("overview-baseline-path.v", `
module overview_root(input a, output y);
  leaf u_child(.a(a), .y(y));
endmodule
module leaf(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule`));
  await drawing.locator('[data-node-id="cell:u_child"]').waitFor();
  assert.deepEqual(errors, [], "Compare to Single design replacement must not read hidden Compare sessions");
  await page.locator("#overviewViewButton").click();
  await page.waitForFunction(() => document.querySelector("#workspaceMode").textContent === "Hierarchy Overview");
  if (!await panel.isVisible()) await page.locator("#showPathButton").click();
  await across.check();
  await add("overview_root/a", "starts");
  await add("overview_root/y", "ends");
  await apply();
  await closeReport();
  await drawing.locator(".hierarchy-group-label").first().waitFor();
  await page.locator("#overviewViewButton").click();
  await page.waitForFunction(() => !document.querySelector("#pathPanel").hasAttribute("data-enabled") &&
    !document.querySelector("#schematicMount .hierarchy-group") &&
    document.querySelector("#workspaceMode").textContent === "Hierarchy Overview");
  await page.locator("#fileInput").setInputFiles(file("same-local-path.v", `
    module topA(input a,output y); leaf u(.a(a),.y(y)); endmodule
    module topB(input b,output z); leaf u(.a(b),.y(z)); endmodule
    module leaf(input a,output y); BUF g(.A(a),.Y(y)); endmodule`));
  await drawing.locator('[data-node-id="cell:u"]').waitFor();
  const waitRoot = name => page.waitForFunction(rootName =>
    document.querySelector("#moduleHierarchySummary").title.includes(rootName + " / u"), name);
  const openLeaf = async name => {
    if (!await page.locator("#navigatorPanel").isVisible()) await page.locator("#toggleNavigatorButton").click();
    await page.locator('[data-nav-tab="hierarchy"]').click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
    await page.locator(`#moduleHierarchyTree [title="${name} / u"]`).click();
    await waitRoot(name);
  };
  const display = async () => JSON.parse(await download("#saveGoldenButton")).layoutOptions.display;
  await openLeaf("topA");
  if (!await panel.isVisible()) await page.locator("#showPathButton").click();
  await across.check();
  await add("topA/a", "starts");
  await add("topA/u/y", "ends");
  await apply();
  await closeReport();
  const previousPath = (await display()).showPath;
  assert.ok(previousPath.enabled && previousPath.acrossHierarchy);
  await openLeaf("topB");
  await drawing.locator('[data-node-id="cell:g"]').waitFor();
  assert.equal(await page.locator("#pathToolbar").isVisible(), false);
  assert.equal((await display()).showPath, null);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitRoot("topA");
  await page.locator("#pathToolbar").waitFor();
  assert.deepEqual((await display()).showPath, previousPath);
  const finalLogs = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(finalLogs.filter(row => row.details?.operation === "viewport.resize.capture"), [],
    "retained hidden mounts must not create capture failures during Single navigation");
  assert.deepEqual(errors, []);
  await page.close();
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log("Cross-hierarchy paths preserve occurrences, both renderers, navigation history, and failure semantics");
