// WP-15 core API acceptance only. This is not the WP-16 lazy-hierarchy/live UI suite.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const output = join(root, "dc_runs/phase4_live_provider");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "provider-client-browser-"));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const token = "provider-private-" + randomUUID();
const identity = (canonicalId, escaped = false) => ({ canonicalId, displayName: escaped ? `\\${canonicalId}` : canonicalId, escaped });
const port = (name, direction, escaped = false) => ({ ...identity(name, escaped), direction, range: null, signalSpan: null });
const reference = canonicalId => ({ kind: "reference", ...identity(canonicalId), signalSpan: null });
const info = { designId: "memory-design", sourceRevision: 7, topModules: ["top"], moduleCount: 1, updatedAt: "2026-12-11T00:00:00Z" };
const capabilities = { protocol: "ngb-provider/1.0", protocolVersion: "1.0", providerName: "Memory Core",
  capabilities: ["moduleGraph"], readOnly: true, limits: { maxNodes: 100000, maxDepth: 64, maxResponseBytes: 32 * 1024 * 1024 } };
const dto = { ...identity("top"), designId: info.designId, sourceRevision: 7, occurrencePath: [], parameterBinding: [],
  ports: [port("a", "input"), port("y", "output"), port("flag[0]", "input", true)], nets: [],
  cells: [{ ...identity("u_buf"), type: "BUF", isHinst: false, moduleName: null, parameterBinding: [],
    pins: [{ ...identity("A"), direction: "input", range: null }, { ...identity("Y"), direction: "output", range: null }] }],
  connections: [{ cellId: "u_buf", pinId: "A", signal: reference("a") }, { cellId: "u_buf", pinId: "Y", signal: reference("y") }],
  assigns: [], diagnostics: [] };
let mode = "valid", unauthorized = 0;
const cancellations = [], requests = [];
const mock = createServer(async (req, res) => {
  if (req.url !== "/rpc" || req.headers.authorization !== "Bearer " + token) {
    unauthorized++; res.writeHead(401).end(); return;
  }
  let text = "";
  for await (const part of req) text += part;
  const rpc = JSON.parse(text); requests.push(rpc.method);
  const send = result => { if (!res.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })); };
  if (rpc.method === "design.cancelRequest") { cancellations.push(rpc.params.requestId); send({ cancelled: true }); return; }
  if (mode === "malformed") { res.writeHead(200, { "content-type": "application/json" }).end(token + " PRIVATE_NETLIST_SENTINEL"); return; }
  if (mode === "slow") {
    const timer = setTimeout(() => send(info), 1000);
    res.once("close", () => clearTimeout(timer));
    return;
  }
  send(rpc.method === "design.getInfo" ? info : rpc.method === "provider.getCapabilities" ? capabilities : dto);
});
await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
const adapter = process.env.NGB_PROVIDER_ADAPTER || "node";
assert.ok(["node", "python", "native"].includes(adapter), "Unknown Provider test launcher");
const command = adapter === "native" ? [process.env.NGB_NATIVE_BINARY || join(root, "build/native/ngb")] :
  adapter === "python" ? [process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3"), "tools/serve.py"] :
  [process.execPath, "tools/serve.mjs"];
const launcher = spawn(command[0], [...command.slice(1), "start", "--no-open", "--no-interactive", "--port", "0",
  "--state-file", join(dir, "session.json"), "--provider", `http://127.0.0.1:${mock.address().port}`],
{ cwd: root, env: { ...process.env, NGB_PROVIDER_TOKEN: token, NGB_LOG_DIR: join(dir, "logs") }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let browser, stderr = "";
launcher.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
try {
  const ready = await withBrowserTestTimeout(() => new Promise((resolve, reject) => {
    let buffer = "";
    launcher.stdout.on("data", part => {
      buffer += part;
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try { const record = JSON.parse(line); if (record.event === "ready") resolve(record); } catch {}
      }
    });
    launcher.once("error", reject);
    launcher.once("exit", code => reject(new Error(`Provider launcher exited ${code}: ${stderr}`)));
  }), 15000, "Provider launcher startup");
  const pair = new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
  browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const pageErrors = [], sourceFiles = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => { if (/\.(v|sv)(?:[?#]|$)/.test(request.url())) sourceFiles.push(request.url()); });
  await page.route("**/provider-core-api-test", route => route.fulfill({ contentType: "text/html", body:
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><title>Provider core acceptance</title>' +
    '<body style="display:block;overflow:auto;padding:16px"><h1>Provider core APIs</h1><div id="providerSvg" style="width:640px;height:340px"></div>' +
    '<div style="width:640px;height:340px"><div id="providerCanvas"></div></div><section id="providerLog"></section></body>' }));
  await page.goto(new URL("/provider-core-api-test", ready.url).href);
  const initial = await page.evaluate(async pair => {
    const [{ createProviderClient }, { providerDesignToDocument }, { buildModuleWorkspace }, { getLayoutProvider },
      { DEFAULT_LAYOUT_PROVIDER_ID }, { createNetlistScene }, { renderSvgScene }, { createCanvasViewportHost },
      { createProcessLogController }, { createBrowserDownload }] = await Promise.all([
      import("/src/platform/provider_client.js"), import("/src/domains/netlist/provider_ir_adapter.js"),
      import("/src/app/moduleWorkspace.js"), import("/src/layout/layoutProvider.js"), import("/src/layout/providerDefaults.js"),
      import("/src/domains/netlist/netlist_scene.js"), import("/src/render/svg_scene_renderer.js"),
      import("/src/render/canvas/canvas_viewport_host.js"), import("/src/ui/process_log_controller.js"), import("/src/platform/browser_download.js")
    ]);
    const panel = document.getElementById("providerLog"), elements = {};
    for (const [name, tag] of [["toggleButton", "button"], ["count", "span"], ["list", "ul"], ["controls", "div"],
      ["levelFilter", "select"], ["phaseFilter", "select"], ["autoScroll", "input"], ["copyButton", "button"], ["exportButton", "button"], ["clearButton", "button"]]) {
      const element = document.createElement(tag); element.id = "provider-" + name; elements[name] = element; panel.append(element);
    }
    elements.toggleButton.textContent = "Process Log"; elements.exportButton.textContent = "Export JSONL";
    elements.list.hidden = elements.controls.hidden = true;
    elements.levelFilter.innerHTML = elements.phaseFilter.innerHTML = '<option value="all">All</option>';
    const download = createBrowserDownload();
    const log = createProcessLogController({ elements, setStatus() {}, copyText: async text => { window.providerCopied = text; },
      downloadText: download.text, windowTarget: window });
    const client = createProviderClient({ headers: { authorization: "Bearer " + pair }, logProcess: log.append });
    const info = await client.request("design.getInfo", {});
    const moduleDto = await client.request("design.getModuleGraph", { designId: info.designId, revision: info.sourceRevision,
      moduleName: "top", occurrencePath: [], includeLeafCells: true });
    const documentModel = providerDesignToDocument(info, [moduleDto]);
    const workspace = await buildModuleWorkspace({ module: documentModel.model.modules[0], moduleLibrary: documentModel.model.modules,
      layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID), useFanoutHubs: false });
    const scene = createNetlistScene(workspace.graph);
    const svg = renderSvgScene(scene);
    document.getElementById("providerSvg").innerHTML = svg;
    let resolvePaint, rejectPaint;
    const painted = new Promise((resolve, reject) => { resolvePaint = resolve; rejectPaint = reject; });
    const host = createCanvasViewportHost({ mountElement: document.getElementById("providerCanvas"), displayScene: scene.displayScene,
      onPaintComplete: resolvePaint, onError: rejectPaint });
    await painted;
    const canvas = document.querySelector("#providerCanvas .schematic-canvas-base");
    const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const nonemptyPixels = pixels.reduce((count, value, index) => count + (index % 4 === 3 && value > 0 ? 1 : 0), 0);
    window.providerCore = { client, log, host, canvas, image: canvas.toDataURL(), svg: document.getElementById("providerSvg").innerHTML,
      async request(options) {
        const controller = new AbortController();
        if (options?.abort) setTimeout(() => controller.abort(), 20);
        try { await client.request("design.getInfo", {}, { signal: controller.signal, timeoutMs: options?.timeoutMs,
          context: { documentId: "document:primary", documentRevision: 7, side: "A", sessionId: "provider:core" } }); return { ok: true }; }
        catch (error) { return { code: error.code, causeName: error.cause?.name }; }
      } };
    return { selectedProvider: DEFAULT_LAYOUT_PROVIDER_ID, nodeCount: workspace.graph.nodes.length, edgeCount: workspace.graph.edges.length,
      svgNodes: document.querySelectorAll("#providerSvg .node").length, canvasLayers: document.querySelectorAll("#providerCanvas canvas").length,
      canvasVisibleNodes: host.inspect().visibleNodeCount, nonemptyPixels, hasEscapedName: svg.includes("flag[0]") };
  }, pair);
  assert.equal(initial.selectedProvider, "native-layered");
  assert.ok(initial.nodeCount >= 4 && initial.edgeCount >= 2);
  assert.equal(initial.svgNodes, initial.nodeCount);
  assert.equal(initial.canvasLayers, 3);
  assert.ok(initial.canvasVisibleNodes > 0 && initial.nonemptyPixels > 0 && initial.hasEscapedName);
  mode = "malformed";
  const malformed = await page.evaluate(() => window.providerCore.request());
  assert.equal(malformed.code, "provider.invalid-dto"); assert.equal(malformed.causeName, "SyntaxError");
  await page.locator("#provider-list details summary").first().click();
  const logDetails = await page.locator("#provider-list details[open] pre").first().textContent();
  assert.match(logDetails, /provider.invalid-dto/); assert.match(logDetails, /SyntaxError/); assert.match(logDetails, /documentRevision/);
  assert.ok(!logDetails.includes(token)); assert.doesNotMatch(logDetails, /PRIVATE_NETLIST_SENTINEL/);
  mode = "valid";
  await page.route("**/api/provider/rpc", route => route.fulfill({ status: 503, contentType: "application/json",
    body: JSON.stringify({ error: { code: "provider.busy", message: "PRIVATE_NETLIST_SENTINEL" } }) }));
  const busy = await page.evaluate(() => window.providerCore.request());
  await page.unroute("**/api/provider/rpc");
  assert.equal(busy.code, "provider.busy");
  assert.equal(await page.locator("#provider-list .level-warning").count(), 1);
  mode = "slow";
  const cancelled = await page.evaluate(() => window.providerCore.request({ abort: true }));
  assert.equal(cancelled.code, "CANCELLED");
  const timedOut = await page.evaluate(() => window.providerCore.request({ timeoutMs: 40 }));
  assert.equal(timedOut.code, "provider.timeout");
  mode = "valid";
  const recovered = await page.evaluate(() => window.providerCore.request()); assert.equal(recovered.ok, true);
  const retained = await page.evaluate(() => ({ canvasIdentity: document.querySelector("#providerCanvas .schematic-canvas-base") === window.providerCore.canvas,
    image: window.providerCore.canvas.toDataURL() === window.providerCore.image,
    svg: document.getElementById("providerSvg").innerHTML === window.providerCore.svg,
    logs: window.providerCore.log.model.entries().map(entry => ({ level: entry.level, code: entry.details.code })) }));
  assert.ok(retained.canvasIdentity && retained.image && retained.svg);
  assert.deepEqual(retained.logs.map(entry => entry.code), ["provider.invalid-dto", "provider.busy", "provider.timeout"]);
  const downloading = page.waitForEvent("download");
  await page.locator("#provider-exportButton").click();
  const download = await downloading, chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const jsonl = Buffer.concat(chunks).toString("utf8");
  assert.ok(!jsonl.includes(token) && !jsonl.includes(pair)); assert.doesNotMatch(jsonl, /PRIVATE_NETLIST_SENTINEL/);
  assert.equal(jsonl.trim().split("\n").length, 3);
  await writeFile(join(dir, "provider-core-process-log.jsonl"), jsonl);
  const until = Date.now() + 2000;
  while (cancellations.length < 2 && Date.now() < until) await sleep(20);
  assert.equal(cancellations.length, 2);
  assert.equal(unauthorized, 0); assert.deepEqual(sourceFiles, []); assert.deepEqual(pageErrors, []);
  const autoPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const autoErrors = [], autoSourceFiles = [];
  autoPage.on("pageerror", error => autoErrors.push(error.message));
  autoPage.on("request", request => { if (/\.(v|sv)(?:[?#]|$)/.test(request.url())) autoSourceFiles.push(request.url()); });
  await autoPage.goto(ready.pairUrl);
  await autoPage.locator('#schematicMount [data-node-id="cell:u_buf"]').waitFor({ timeout: 20000 });
  const autoStartup = await autoPage.evaluate(() => ({ providerUrl: new URLSearchParams(location.search).get("provider"),
    status: document.getElementById("statusBar").textContent, hasProviderCell: Boolean(document.querySelector('#schematicMount [data-node-id="cell:u_buf"]')) }));
  assert.equal(autoStartup.providerUrl, "1"); assert.ok(autoStartup.hasProviderCell); assert.match(autoStartup.status, /memory-design/);
  assert.deepEqual(autoErrors, []); assert.deepEqual(autoSourceFiles, []);
  await autoPage.close();
  const report = { adapter, scope: "WP-15 core APIs only", initial, malformed, busy, cancelled, timedOut,
    recovered, retained, autoStartup, cancellations: cancellations.length, rpcRequests: requests.length, sourceFileRequests: 0, pageErrors: [] };
  await writeFile(join(dir, "acceptance.json"), JSON.stringify(report, null, 2) + "\n");
  await page.evaluate(() => { window.providerCore.host.dispose(); window.providerCore.client.close(); window.providerCore.log.dispose(); });
  console.log(JSON.stringify({ ...report, artifactDirectory: dir }));
} finally {
  try { await closeBrowserTestResources({ browser, server: launcher }); }
  finally { mock.closeAllConnections(); await new Promise(resolve => mock.close(resolve)); }
}
