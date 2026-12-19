import { observePage, diagnosticStep } from "./acceptance_diagnostics.mjs";
// AC-16: real Mock HTTP -> authenticated launcher proxy -> product application.
// Browser evaluate calls below inspect committed DOM/ViewportHost or exported XML;
// they never replace runtime modules, requests, source data or application state.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createMockEdaProvider, MOCK_INVALID_JSON_SENTINEL } from "../../tools/mock_eda_provider.mjs";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const output = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/phase4_live_provider");
await mkdir(output, { recursive: true });
const adapter = process.env.NGB_PROVIDER_ADAPTER || "node";
assert.ok(["node", "python", "native"].includes(adapter), "Unknown Provider test launcher");
const dir = await mkdtemp(join(output, "live-provider-" + adapter + "-"));
const stateFile = join(dir, "session.json");
const token = "mock-provider-private-" + randomUUID();
const provider = createMockEdaProvider({ token, testControls: true, nestedHierarchy: true, hierarchyPageSize: 1 });
const upstream = await provider.listen();
const upstreamUrl = `http://127.0.0.1:${upstream.port}`;
const app = adapter === "native" ? [process.env.NGB_NATIVE_BINARY || join(root, "build/native/ngb")] :
  adapter === "python" ? [process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3"), "tools/serve.py"] :
  [process.execPath, "tools/serve.mjs"];
const launcher = spawn(app[0], [...app.slice(1), "start", "--no-open", "--no-interactive", "--port", "0",
  "--state-file", stateFile, "--provider", upstreamUrl],
{ cwd: root, env: { ...process.env, NGB_PROVIDER_TOKEN: token, NGB_LOG_DIR: join(dir, "logs") },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let stderr = "", browser, page, failure;
const pageErrors = [], sourceFiles = [], networkFailures = [];
launcher.stderr.on("data", part => { stderr = (stderr + part).slice(-6000); });
const evidence = { adapter, stages: [], sourceFiles: 0 };

async function until(read, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
async function stage(name, run) {
  const start = Date.now();
  const result = await run();
  evidence.stages.push({ name, durationMs: Date.now() - start, ...result });
  console.log(JSON.stringify({ event: "ac16-stage", adapter, name }));
}
function post(address, body) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify({ version: 1, ...body });
    const req = request({ ...address, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }, res => {
      let data = ""; res.setEncoding("utf8"); res.on("data", chunk => { data += chunk; }); res.on("error", reject);
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.setTimeout(15000, () => req.destroy(new Error("Control request timed out"))); req.end(text);
  });
}
async function control(body) {
  const response = await fetch(upstreamUrl + "/test/control", { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200); return response.json();
}
const requests = method => provider.requests().filter(row => row.method === method);
async function snapshot() {
  return page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const mount = document.querySelector("#schematicMount"), host = getViewportHost(mount);
    const inspect = mount.__ngbViewportInspect?.();
    return { backend: inspect?.backend || host?.backend, painting: Boolean(inspect?.painting),
      visibleNodeCount: inspect?.visibleNodeCount, transform: host?.getTransform(), bounds: host?.getContentBounds(),
      mode: document.querySelector("#workspaceMode").textContent.trim(),
      module: document.querySelector("#moduleHierarchyCurrent").textContent.trim(),
      nodes: [...mount.querySelectorAll("[data-node-id]")].map(node => [node.dataset.nodeId, node.getAttribute("transform")]).sort((a,b) => a[0].localeCompare(b[0])),
      edgeCount: mount.querySelectorAll(".edge").length,
      critical: mount.querySelectorAll(".timing-critical,.pin-critical").length };
  });
}
async function settled() {
  await page.waitForFunction(() => {
    const mount = document.querySelector("#schematicMount"), info = mount?.__ngbViewportInspect?.();
    return info && !info.painting;
  }, null, { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector(".live-provider-status")?.getAttribute("aria-busy") === "false");
}
async function logRows() {
  return page.locator("#processLogList li").evaluateAll(rows => rows.map((row, index) => {
    try { return { index, details: JSON.parse(row.querySelector("pre")?.textContent || "null") }; } catch { return { index, details: null }; }
  }));
}
async function expandedLog(code, after = 0) {
  // An error may auto-open Log between an aria read and a click. Observe the
  // mounted list after toggling so that this race cannot close the target row.
  await until(async () => {
    if (await page.locator("#processLogList").isVisible()) return true;
    await page.locator("#toggleProcessLogButton").click(); return false;
  }, "Visible Process Log");
  const row = await until(async () => (await logRows()).filter(row => row.index >= after && row.details?.code === code).at(-1), "Log details " + code);
  const element = page.locator("#processLogList li").nth(row.index);
  if (!await element.locator("details").evaluate(details => details.open)) await element.locator("summary").click();
  const details = JSON.parse(await element.locator("details[open] pre").innerText());
  assert.equal(details.code, code); return details;
}
async function closeLog() {
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
}
async function download(button) {
  const pending = page.waitForEvent("download"); await button.click();
  let text = ""; const stream = await (await pending).createReadStream();
  assert.ok(stream, "Download must produce bytes"); for await (const part of stream) text += part.toString("utf8"); return text;
}
async function exportSvg() {
  if (!await page.locator("#fileMenu").evaluate(menu => menu.open)) await page.locator("#fileMenu > summary").click();
  const svg = await download(page.locator("#exportSvgButton"));
  if (await page.locator("#fileMenu").evaluate(menu => menu.open)) await page.locator("#fileMenu > summary").click();
  return svg;
}

try {
  const ready = await withBrowserTestTimeout(() => new Promise((resolve, reject) => {
    let text = "";
    launcher.stdout.on("data", part => {
      text += part; let end;
      while ((end = text.indexOf("\n")) !== -1) {
        const line = text.slice(0, end); text = text.slice(end + 1);
        try { const row = JSON.parse(line); if (row.event === "ready") resolve(row); } catch {}
      }
    });
    launcher.once("error", reject); launcher.once("exit", code => reject(new Error(`Provider launcher exited ${code}: ${stderr}`)));
  }), 15000, "Live Provider launcher startup");
  assert.equal(new URL(ready.pairUrl).searchParams.get("provider"), "1");
  const pair = new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
  const stateText = await readFile(stateFile, "utf8"), state = JSON.parse(stateText);
  assert.ok(!stateText.includes(token), "Provider credential must not enter session state");
  let serial = 0;
  async function command(...argv) {
    const id = "ac16:" + ++serial;
    let receipt = await post({ socketPath: state.control, path: "/" }, { op: "command", id, argv, cwd: root });
    receipt = await until(async () => {
      if (["committed", "failed", "cancelled"].includes(receipt.status)) return receipt;
      receipt = await post({ socketPath: state.control, path: "/" }, { op: "status", id }); return false;
    }, argv.join(" "), 60000);
    assert.equal(receipt.status, "committed", JSON.stringify({ argv, status: receipt.status, error: receipt.error })); return receipt.result;
  }
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  await observePage(page, "live");
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", req => { if (/\.(?:v|sv|rpt|sdc)(?:[?#]|$)/i.test(req.url())) sourceFiles.push(req.url()); });
  page.on("response", response => { if (response.status() >= 400) networkFailures.push({ path: new URL(response.url()).pathname, status: response.status() }); });
  const live = page.locator(".live-provider-status"), mount = page.locator("#schematicMount");
  const refreshDesign = live.getByRole("button", { name: "Refresh design", exact: true });
  const refreshTiming = live.getByRole("button", { name: "Refresh timing", exact: true });
  const pill = page.locator("#workspaceActivities .workspace-activity-pill:visible");
  async function slowRequest(method, start, { background = false, cancel = false } = {}) {
    const before = requests(method).length;
    // Observe the actual network wait. A pill first shown for the subsequent
    // layout or mount cannot satisfy this check.
    let replied = false;
    const observe = response => {
      if (new URL(response.url()).pathname === "/api/provider/rpc" && response.request().postDataJSON()?.method === method) replied = true;
    };
    await control({ action: "mode", mode: "slow", method, delayMs: cancel ? 4000 : 900 });
    page.on("response", observe);
    try {
      await start();
      await until(() => requests(method).length > before, "Upstream " + method);
      await pill.waitFor();
      assert.ok((await pill.locator(".activity-caption").innerText()).trim(), method);
      assert.ok(await pill.locator("progress").isVisible(), method);
      const button = pill.getByRole("button", { name: /^Cancel/ });
      assert.equal(await button.isVisible(), !background, method);
      if (method === "design.getInfo") {
        assert.equal(await page.locator("#sourceBadge").innerText(), "No design");
        assert.equal(await mount.locator("[data-node-id], .timing-badge").count(), 0, "No demo data during live startup");
      }
      assert.equal(replied, false, method + " must show progress before the reply");
      if (cancel) await button.click();
      await pill.waitFor({ state: "hidden" });
      assert.equal(replied, !cancel, method + " progress lifetime");
    } finally {
      page.off("response", observe);
      await control({ action: "mode", mode: "normal" });
    }
  }
  const panel = page.locator("#pathPanel"), report = page.locator("#pathReportDialog");
  async function closeReport() { if (await report.isVisible()) await report.locator('[data-path-action="close-report"]').click(); }
  async function clearPath() {
    await closeReport();
    await command("path", "clear");
  }
  async function timingValue(value) {
    const points = await command("timing", "show", "u0/Y");
    assert.ok(Array.isArray(points));
    if (value === null) assert.equal(points.length, 0, "Stale timing must expose no effective metrics");
    else assert.ok(points.some(point => point.slack === value), JSON.stringify(points));
  }
  async function successfulRefresh(revision) {
    const previousStatus = await live.elementHandle(), timingStart = requests("timing.getOverlay").length;
    await refreshDesign.click();
    // Same-revision refreshes may reuse the drawing. A new source owner/status
    // and its real overlay request distinguish completion from the old idle UI.
    await until(async () => !await previousStatus.evaluate(status => status.isConnected), "Refreshed source owner");
    await until(() => requests("timing.getOverlay").slice(timingStart).some(row => row.revision === revision), "Refreshed source timing request");
    await until(async () => (await live.innerText()).includes("displayed rev " + revision), "Refreshed displayed revision");
    await settled();
  }

  await stage("automatic in-memory design and timing", async () => {
    await slowRequest("design.getInfo", () => page.goto(ready.pairUrl));
    await live.waitFor(); await mount.locator('[data-node-id="cell:u0"]').waitFor();
    await until(() => requests("timing.getOverlay").some(row => row.revision === 1), "Initial automatic timing request"); await settled();
    assert.match(await live.innerText(), /displayed rev 1/);
    assert.equal(await page.locator("#moduleHierarchyCurrent").innerText(), "top");
    assert.equal(await page.locator("#fileInput").inputValue(), "");
    assert.ok(await page.locator('input[type="file"]').evaluateAll(inputs => inputs.every(input => !input.files?.length)), "No source or Timing file is loaded");
    assert.equal(requests("design.getHierarchy").length, 0, "Initial load must not eagerly fetch hierarchy occurrences");
    assert.ok(requests("timing.getOverlay").some(row => row.revision === 1 && row.corner === "slow" && row.mode === "functional"));
    await timingValue(-0.12); await command("timing", "metric", "slack");
    await mount.locator('[data-node-id="cell:u0"] .pin-critical').first().waitFor();
    const drawing = await mount.locator(":scope > *").first().elementHandle(), before = await snapshot();
    await slowRequest("timing.getOverlay", () => refreshTiming.click(), { cancel: true });
    await settled();
    assert.equal(await drawing.evaluate(element => element.isConnected), true, "Cancelled timing retains the drawing");
    const after = await snapshot();
    assert.deepEqual(after.transform, before.transform);
    assert.equal(after.critical, before.critical);
    await timingValue(-0.12);
    const cancelledTiming = await expandedLog("provider.timing.refresh.cancelled");
    assert.ok(cancelledTiming.activityId && cancelledTiming.documentId);
    assert.equal(cancelledTiming.phase, "fetching");
    const jsonl = await download(page.locator("#exportProcessLogButton"));
    const cancelled = jsonl.split("\n").filter(Boolean).map(JSON.parse).filter(row => row.details?.activityId === cancelledTiming.activityId);
    assert.deepEqual(cancelled.map(row => row.level), ["debug"]);
    assert.deepEqual(cancelled[0].details, cancelledTiming);
    await closeLog();
    const timingStart = requests("timing.getOverlay").length;
    await refreshTiming.click();
    await until(() => requests("timing.getOverlay").length > timingStart, "Timing retry after cancellation");
    await settled(); await timingValue(-0.12);
    return { design: "mock-chip", displayedRevision: 1, timing: "slow/functional", initialHierarchyRequests: 0,
      designProgress: true, timingCancelledAndRetried: true };
  });

  await stage("lazy rooted hierarchy and pagination", async () => {
    await page.locator("#hierarchyTab").click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
    const before = requests("design.getHierarchy").length;
    await slowRequest("design.getHierarchy", () => page.getByRole("button", { name: "Expand top", exact: true }).click(),
      { background: true });
    await page.getByRole("button", { name: "Load more instances in top", exact: true }).waitFor();
    assert.equal(requests("design.getHierarchy").length, before + 1);
    assert.equal(await page.getByRole("button", { name: "u1 : child", exact: true }).count(), 0);
    await page.getByRole("button", { name: "Load more instances in top", exact: true }).click();
    await page.getByRole("button", { name: "u1 : child", exact: true }).waitFor();
    await page.getByRole("button", { name: "Expand top / u0", exact: true }).click();
    const nestedLink = page.getByRole("button", { name: /nested\/u\[0\].*: leaf/ });
    await nestedLink.waitFor();
    const calls = requests("design.getHierarchy").slice(before);
    assert.equal(calls.length, 3, JSON.stringify(calls));
    assert.deepEqual(calls.map(row => row.parentOccurrencePath), [[], [], ["u0"]]);
    assert.deepEqual(calls.map(row => row.cursor), [null, "1", null]);
    assert.ok(calls.every(row => row.rootModuleName === "top" && row.depth === 1 && row.limit === 100));
    assert.ok(!calls.some(row => row.parentOccurrencePath.includes("u1")), "Unexpanded sibling must not be fetched");
    await nestedLink.click(); await mount.locator('[data-node-id="cell:leafbuf"]').waitFor();
    const nestedContext = await command("design", "info");
    assert.equal(nestedContext.moduleName, "leaf"); assert.equal(nestedContext.occurrence.rootModuleName, "top");
    assert.deepEqual(nestedContext.occurrence.occurrencePath, ["u0", "nested/u[0]"]);
    await command("module", "open", "top"); await settled();
    return { calls, escapedCanonicalPath: ["u0", "nested/u[0]"], hierarchyProgress: true };
  });

  await stage("overview and pin hierarchy navigation", async () => {
    await page.locator("#overviewViewButton").click();
    await page.waitForFunction(() => document.querySelector("#workspaceMode").textContent.trim() === "Hierarchy Overview");
    await settled();
    assert.equal(await mount.locator('[data-node-id="cell:u0"]').count(), 1);
    assert.equal(await mount.locator('[data-kind="cell"]').count(), 2, "Overview retains the two hierarchical instances and omits the blackbox leaf");
    await page.locator("#wholeViewButton").click(); await settled();
    await mount.locator('[data-node-id="cell:u0"] circle[data-pin-name="A"]').first().dblclick();
    await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent.trim() === "child @ u0");
    const port = mount.locator('[data-port-name="A"].is-selected'); await port.waitFor();
    await until(() => requests("timing.getOverlay").some(row => row.moduleName === "child" && JSON.stringify(row.occurrencePath) === '["u0"]'), "Child occurrence timing request");
    await settled();
    await command("design", "info"); // Acknowledge the UI navigation scope before a scoped IPC query.
    const pinSelection = await command("selection", "get");
    assert.ok(pinSelection.selection, "Automatic timing presentation must retain the pin-navigation terminal selection");
    await port.locator(".node-shape").dblclick();
    await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent.trim() === "top");
    await mount.locator('[data-node-id="cell:u0"] circle[data-pin-name="A"].is-selected').first().waitFor();
    assert.ok(await mount.locator(".edge.is-selected").count() > 0);
    await command("design", "info"); // Publish the completed parent UI scope before Focused IPC.
    return { overview: true, descendOccurrence: ["u0"], ascendSelectedPin: "u0/A" };
  });

  await stage("focused uses actual provider cone RPC", async () => {
    assert.deepEqual(await command("display", "renderer", "auto"), { preference: "auto", backend: "svg" });
    const before = requests("design.traceSubgraph").length;
    await command("focus", "replace", "cell:u0");
    await page.locator("#focusedViewButton").click();
    await until(() => requests("design.traceSubgraph").slice(before).find(row => row.queryKind === "cone"), "Provider Focused cone request");
    await page.waitForFunction(() => /^Focused/.test(document.querySelector("#workspaceMode").textContent.trim()));
    await settled(); await mount.locator('[data-node-id="cell:u0"]').waitFor();
    assert.equal((await snapshot()).backend, "svg");
    const calls = requests("design.traceSubgraph").slice(before);
    assert.ok(calls.some(row => row.queryKind === "cone" && row.rootModuleName === "top" && row.revision === 1));
    await page.locator("#wholeViewButton").click(); await settled();
    return { calls };
  });

  await stage("cross hierarchy and STA path views", async () => {
    async function verifyCrossPath() {
      assert.equal(await page.locator("#rendererSelect").inputValue(), "auto");
      assert.equal((await snapshot()).backend, "svg");
      for (const section of ["starts", "ends"]) {
        const path = await command("path", "report", section);
        assert.equal(path.status, "complete", JSON.stringify(path.reasons));
        assert.equal(path.distancesAvailable, false);
        assert.deepEqual(path.reasons, []);
        assert.equal(path.entries.length, 1);
        assert.equal(path.entries[0].reachable, true);
      }
    }
    await page.locator("#showPathButton").click(); await page.locator("#pathAcrossHierarchy").check();
    for (const [label, side] of [["top/a", "starts"], ["top/y", "ends"]]) {
      await page.locator("#pathFind").fill(label);
      await panel.locator("#pathCandidates .path-row").filter({ hasText: label }).first().locator(`[data-path-action="${side}"]`).click();
    }
    const before = requests("design.traceSubgraph").length;
    await panel.locator('[data-path-action="apply"]').click(); await report.waitFor(); await closeReport(); await settled();
    await verifyCrossPath();
    const calls = requests("design.traceSubgraph").slice(before);
    assert.ok(calls.some(row => row.queryKind === "path" && row.crossHierarchy === true && row.rootModuleName === "top"));
    const labels = await mount.locator(".hierarchy-group-label").allTextContents();
    assert.ok(labels.includes("top/u0") && labels.includes("top/u1"), JSON.stringify(labels));
    const leaves = mount.locator('[data-kind="cell"][data-label="buf0"],[data-kind="cell"][data-label$="/buf0"]');
    assert.equal(await leaves.count(), 2);
    const sourceSelections = [];
    assert.equal(await mount.locator('[data-kind="cell"][data-label="tail"],[data-kind="cell"][data-label$="/tail"]').count(), 0, "Source-only tail is outside the path ROI");
    for (let index = 0; index < 2; index++) {
      await leaves.nth(index).click();
      const { selection } = await command("selection", "get");
      assert.equal(selection.objectRef.unitId, "child"); assert.equal(selection.objectRef.localId, "buf0");
      const occurrence = selection.objectRef.occurrencePath[0];
      assert.ok(["u0", "u1"].includes(occurrence)); assert.deepEqual(selection.objectRef.occurrencePath, [occurrence]); sourceSelections.push(selection.objectRef);
      await command("ui", "tab", "inspector", "connections");
      const details = page.locator("#selectionDetails");
      await until(async () => (await details.locator(".inspector-object-scope").innerText()).includes("top/" + occurrence), "ROI Inspector source scope");
      assert.match(await details.locator(".inspector-object-scope").innerText(), /child/);
      assert.match(await details.locator('[data-inspector-section="connections"]').innerText(), /\btail\b/,
        "Inspector must query the real child source, including connections outside the rendered ROI");
      const roundtrip = await command("selection", "set", JSON.stringify(selection));
      assert.deepEqual(roundtrip.selection.objectRef, selection.objectRef, "Serialized typed source identity round-trips through the real control protocol");
      const inspection = await command("inspect", "show", JSON.stringify(roundtrip.selection));
      assert.deepEqual(inspection.object.objectRef, selection.objectRef);
      assert.match(JSON.stringify(inspection.connections), /\btail\b/, "Remote Inspector uses the same complete source snapshot as the UI");
    }
    assert.notDeepEqual(sourceSelections[0], sourceSelections[1], "Same leaf name in repeated instances has distinct typed identities");
    assert.deepEqual(sourceSelections.map(ref => ref.occurrencePath[0]).sort(), ["u0", "u1"]);
    const openedOccurrence = sourceSelections.at(-1).occurrencePath[0];
    await page.locator('#selectionDetails [data-inspector-action="open-in-module"]').click();
    await page.waitForFunction(path => document.querySelector("#moduleHierarchyCurrent").textContent.trim() === "child @ " + path, openedOccurrence);
    await mount.locator('[data-node-id="cell:buf0"].is-selected').waitFor();
    const opened = await command("design", "info"); assert.equal(opened.moduleName, "child");
    assert.equal(opened.occurrence.rootModuleName, "top"); assert.deepEqual(opened.occurrence.occurrencePath, [openedOccurrence]);
    await command("module", "open", "top");
    await clearPath();
    // Load timing through the real owning UI after navigation, then open its path.
    await refreshTiming.click(); await settled(); await timingValue(-0.12);
    const paths = page.locator("#pathTimingPaths details");
    await paths.waitFor(); if (!await paths.evaluate(details => details.open)) await paths.locator("summary").click();
    const staBefore = requests("design.traceSubgraph").length;
    await paths.locator(".path-row").filter({ hasText: "critical-path" }).locator('[data-path-action="timing-path"]').click();
    await report.waitFor(); await closeReport(); await settled();
    await verifyCrossPath();
    assert.ok(requests("design.traceSubgraph").slice(staBefore).some(row => row.queryKind === "path" && row.throughCount === 1),
      "STA uses one real ordered checkpoint through the Provider RPC");
    assert.equal(await leaves.count(), 2, "STA endpoint path uses the real repeated-instance ROI");
    assert.ok((await mount.locator(".hierarchy-group-label").allTextContents()).includes("top/u0"));
    await clearPath(); await command("view", "whole"); await settled();
    return { crossHierarchy: true, staRunId: "mock-sta-1", sourceSelections, sourceOnlyTailVisibleInInspector: true,
      openInModule: { moduleName: opened.moduleName, occurrencePath: opened.occurrence.occurrencePath },
      traceRequests: requests("design.traceSubgraph").length - before };
  });

  const faultDetails = [];
  await stage("malformed JSON and busy retain canvas and recover", async () => {
    for (const [mode, code] of [["invalid-json", "provider.invalid-dto"], ["busy", "provider.busy"]]) {
      diagnosticStep(page, mode);
      await closeLog();
      const before = await snapshot(), element = await mount.locator(":scope > *").first().elementHandle();
      const logStart = (await logRows()).length;
      await control({ action: "mode", mode, method: "design.getInfo" });
      await refreshDesign.click();
      const details = await expandedLog(code, logStart); faultDetails.push(details);
      assert.equal(details.operation, "provider.request"); assert.equal(details.providerMethod, "design.getInfo");
      assert.ok(details.requestId && details.documentId); assert.ok(details.error?.stack, "Log keeps original failure frames");
      assert.equal(details.error.code, code);
      if (code === "provider.busy") assert.equal(details.error.cause?.data?.code, "PROVIDER_BUSY");
      await settled(); assert.equal(await element.evaluate(element => element.isConnected), true, "Failed refresh retains committed drawing");
      const after = await snapshot(); assert.deepEqual(after.transform, before.transform); assert.deepEqual(after.nodes, before.nodes);
      assert.match(await live.innerText(), /displayed rev 1/);
      await closeLog(); await control({ action: "mode", mode: "normal" }); await successfulRefresh(1);
      await mount.locator('[data-node-id="cell:u0"]').waitFor();
      await refreshTiming.click(); await settled(); await timingValue(-0.12);
    }
    return { failures: faultDetails.map(details => ({ code: details.code, operation: details.operation })), recovery: true };
  });

  let staleDetails;
  await stage("revision notice invalidates timing without switching view or camera", async () => {
    diagnosticStep(page, "stale");
    await command("view", "whole"); await command("viewport", "pan", "37", "-23");
    const before = await snapshot(), moduleReads = requests("design.getModuleGraph").length, timingReads = requests("timing.getOverlay").length;
    await control({ action: "advance-revision" });
    await until(async () => /displayed rev 1/.test(await live.innerText()) && /revision 2 available/.test(await live.innerText()), "Available revision notice");
    await until(async () => /Stale timing/.test(await live.innerText()), "Immediate stale timing status"); await settled();
    const after = await snapshot();
    assert.equal(after.module, before.module); assert.equal(after.mode, before.mode);
    assert.deepEqual(after.nodes, before.nodes); assert.deepEqual(after.transform, before.transform);
    assert.equal(after.critical, 0, "Old revision must not leave active timing highlights"); await timingValue(null);
    assert.equal(requests("design.getModuleGraph").length, moduleReads, "Revision event does not silently replace source graphs");
    assert.equal(requests("timing.getOverlay").length, timingReads, "Revision event does not silently fetch new STA data");
    staleDetails = await expandedLog("timing.stale-revision");
    assert.equal(staleDetails.operation, "timing.freshness"); assert.equal(staleDetails.documentRevision, 1);
    assert.equal(staleDetails.availableRevision, 2);
    assert.equal(staleDetails.timingRevision, 1); assert.equal(staleDetails.staRunId, "mock-sta-1");
    assert.equal(staleDetails.corner, "slow"); assert.equal(staleDetails.mode, "functional"); assert.equal(staleDetails.unit, "ns");
    await closeLog(); await successfulRefresh(2);
    assert.match(await live.innerText(), /displayed rev 2/); assert.doesNotMatch(await live.innerText(), /revision 2 available/);
    await refreshTiming.click(); await settled(); await timingValue(0.04);
    assert.doesNotMatch(await live.innerText(), /Stale timing/);
    assert.ok(requests("timing.getOverlay").some(row => row.revision === 2 && row.corner === "slow" && row.mode === "functional"));
    return { displayedBeforeRefresh: 1, availableRevision: 2, explicitRefresh: 2, cameraPreserved: true, staleMetrics: 0 };
  });

  await stage("large Whole selects Canvas and exports complete standalone SVG", async () => {
    diagnosticStep(page, null);
    await command("module", "open", "large"); await command("view", "whole"); await settled();
    assert.equal(await page.locator("#rendererSelect").inputValue(), "auto");
    const scene = await snapshot(); assert.equal(scene.module, "large"); assert.equal(scene.backend, "canvas"); assert.equal(scene.painting, false);
    assert.ok(scene.visibleNodeCount > 0); assert.ok(await mount.locator("canvas").count() > 0);
    assert.ok(requests("design.getModuleGraph").some(row => row.moduleName === "large" && row.revision === 2));
    const svg = await exportSvg();
    const structure = await page.evaluate(svg => {
      const xml = new DOMParser().parseFromString(svg, "image/svg+xml"), root = xml.documentElement;
      return { invalid: Boolean(xml.querySelector("parsererror")), tag: root.localName,
        cells: xml.querySelectorAll('[data-kind="cell"]').length,
        ids: [...xml.querySelectorAll('[data-kind="cell"]')].map(node => node.getAttribute("data-node-id")),
        styles: xml.querySelector("style")?.textContent || "", canvas: xml.querySelectorAll("canvas,foreignObject").length,
        external: [...xml.querySelectorAll("[href],[src]")].some(node => !/^#/.test(node.getAttribute("href") || node.getAttribute("src") || "")) };
    }, svg);
    assert.equal(structure.invalid, false); assert.equal(structure.tag, "svg"); assert.equal(structure.cells, 2101);
    assert.equal(new Set(structure.ids).size, 2101); assert.equal(structure.canvas, 0); assert.equal(structure.external, false);
    assert.ok(structure.styles.includes(".node-shape") && structure.styles.includes(".wire"));
    const standalone = await browser.newPage();
    await observePage(standalone, "live-svg", { standalone:true });
    try {
      await standalone.setContent(svg);
      const appearance = await standalone.locator("svg").evaluate(svg => {
        const shape = svg.querySelector(".node-shape"), edge = svg.querySelector(".wire");
        return { width: svg.getBoundingClientRect().width, height: svg.getBoundingClientRect().height,
          fill: shape && getComputedStyle(shape).fill, stroke: edge && getComputedStyle(edge).stroke };
      });
      assert.ok(appearance.width > 0 && appearance.height > 0); assert.ok(appearance.fill && appearance.fill !== "none");
      assert.ok(appearance.stroke && appearance.stroke !== "none");
    } finally { await standalone.close(); }
    assert.equal((await snapshot()).backend, "canvas", "Export must preserve Canvas viewport");
    await writeFile(join(dir, "large-provider.svg"), svg);
    return { backend: "canvas", exportedCells: structure.cells, standalone: true };
  });

  await stage("Auto follows a local Provider path and its restored Whole view", async () => {
    const before = requests("design.traceSubgraph").length;
    await command("path", "add", "start", "input:a");
    await command("path", "add", "end", "cell:buf8");
    assert.equal((await command("path", "apply", "--local")).status, "complete");
    await closeReport(); await settled();
    assert.ok(requests("design.traceSubgraph").slice(before).some(row =>
      row.queryKind === "path" && row.crossHierarchy === false && row.moduleName === "large" && row.revision === 2));
    assert.equal(await page.locator("#rendererSelect").inputValue(), "auto");
    assert.equal((await snapshot()).backend, "svg");
    assert.equal(await mount.locator('[data-node-id="cell:buf8"]').count(), 1);
    assert.equal(await mount.locator('[data-node-id="cell:buf9"]').count(), 0);
    const ends = await command("path", "report", "ends");
    assert.equal(ends.entries.length, 1);
    assert.equal(ends.entries[0].reachable, true);
    await clearPath(); await settled();
    assert.equal((await snapshot()).backend, "canvas");
    return { module: "large", pathBackend: "svg", restoredBackend: "canvas" };
  });

  await stage("real Process Log details and JSONL preserve scope without secrets", async () => {
    await expandedLog("timing.stale-revision");
    const jsonl = await download(page.locator("#exportProcessLogButton"));
    const rows = jsonl.split("\n").filter(Boolean).map(JSON.parse);
    assert.deepEqual(rows.filter(row => row.level === "warning" && row.phase === "graph").map(row => row.details?.code), []);
    for (const details of [...faultDetails, staleDetails]) assert.ok(rows.some(row => JSON.stringify(row.details) === JSON.stringify(details)), details.code);
    const busy = rows.filter(row => row.details?.code === "provider.busy"); assert.equal(busy.length, 1); assert.equal(busy[0].level, "warning");
    const malformed = rows.filter(row => row.details?.code === "provider.invalid-dto"); assert.equal(malformed.length, 1); assert.equal(malformed[0].level, "error");
    assert.ok(!jsonl.includes(token) && !jsonl.includes(pair) && !jsonl.includes("Bearer "), "Credentials must not enter Log/JSONL");
    assert.ok(!jsonl.includes("{invalid") && !jsonl.includes(MOCK_INVALID_JSON_SENTINEL), "Original malformed response body must not enter diagnostics");
    assert.ok(!jsonl.includes('"parameterBinding"') && !jsonl.includes('"connections"'), "Source snapshots must not enter diagnostics");
    await writeFile(join(dir, "process-log.jsonl"), jsonl);
    return { errors: malformed.length, busyWarnings: busy.length, staleWarnings: rows.filter(row => row.details?.code === "timing.stale-revision").length, secrets: 0, sourceBodies: 0 };
  });
  assert.deepEqual(pageErrors, []); assert.deepEqual(sourceFiles, []); evidence.sourceFiles = sourceFiles.length;
  await writeFile(join(dir, "requests.json"), JSON.stringify(provider.requests(), null, 2));
  await writeFile(join(output, "live_provider_" + adapter + ".json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  failure = error;
  if (page) {
    try { await page.screenshot({ path: join(dir, "failure.png"), fullPage: false }); } catch {}
    try { if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click({ timeout: 1000 }); } catch {}
    try { await writeFile(join(dir, "failure-log-details.json"), JSON.stringify(await logRows(), null, 2)); } catch {}
    try { await writeFile(join(dir, "failure-browser.json"), JSON.stringify({ pageErrors, networkFailures,
      dom: await page.evaluate(() => ({ status: document.querySelector("#statusBar")?.textContent,
        module: document.querySelector("#moduleHierarchyCurrent")?.textContent, mode: document.querySelector("#workspaceMode")?.textContent,
        selected: [...document.querySelectorAll("#schematicMount .is-selected")].slice(0,16).map(node => ({ tag: node.tagName, id: node.getAttribute("data-node-id"), port: node.getAttribute("data-port-name"), classes: node.getAttribute("class") })),
        ports: [...document.querySelectorAll("#schematicMount [data-port-name]")].slice(0,16).map(node => ({ tag: node.tagName, port: node.getAttribute("data-port-name"), classes: node.getAttribute("class"), children: [...node.children].slice(0,8).map(child=>child.getAttribute("class")) })) })) }, null, 2)); } catch {}
  }
  try { await writeFile(join(dir, "requests.json"), JSON.stringify(provider.requests(), null, 2)); } catch {}
} finally {
  const cleanup = await Promise.allSettled([closeBrowserTestResources({ browser, server: launcher }), provider.close()]);
  const errors = cleanup.filter(result => result.status === "rejected").map(result => result.reason);
  if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "Live Provider test/cleanup failed");
}
if (failure) throw failure;
