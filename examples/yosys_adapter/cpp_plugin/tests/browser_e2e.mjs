// Optional real browser lane. All source acquisition uses the authenticated
// product proxy and ordinary UI actions. Instrumentation observes existing reads
// and rendered UI; it never acquires an extra source or response stream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { closeBrowserTestResources, withBrowserTestTimeout } from "../../../../tests/e2e/browser_test_session.mjs";
import { createBrowserRpcObserver, isCompleteRpcConsumption } from "./browser_rpc_observer.mjs";
import { installBrowserFetchObserver } from "./browser_fetch_observer.mjs";

async function until(read, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await sleep(20);
  }
  throw new Error("Timed out: " + label);
}

function post(socketPath, body) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify({ version: 1, ...body });
    const req = request({ socketPath, path: "/", method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(text)
    } }, response => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", part => { data += part; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    req.once("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("Browser control request timed out")));
    req.end(text);
  });
}

export async function browserEvidence({ root, output, url, secret, command, fromRevision, toRevision }) {
  const directory = join(output, "browser");
  await mkdir(directory, { recursive: true });
  const stateFile = join(directory, "session.json");
  const server = spawn(process.execPath, ["tools/serve.mjs", "start", "--no-open", "--no-interactive", "--port", "0",
    "--state-file", stateFile, "--provider", url], { cwd: root, windowsHide: true,
    env: { ...process.env, NGB_PROVIDER_TOKEN: secret, NGB_LOG_DIR: join(directory, "launcher_logs") }, stdio: ["ignore", "pipe", "pipe"] });
  let serverError = "", browser, page, failure, pair;
  const sanitize = text => String(text).replaceAll(secret, "[redacted]").replaceAll(pair || "\0", "[redacted]");
  server.stderr.on("data", part => { serverError = (serverError + part).slice(-6000); });
  const started = new Promise((resolve, reject) => {
    let text = "";
    server.stdout.on("data", part => {
      text += part;
      let end;
      while ((end = text.indexOf("\n")) !== -1) {
        const line = text.slice(0, end); text = text.slice(end + 1);
        try { const row = JSON.parse(line); if (row.event === "ready") resolve(row); } catch {}
      }
    });
    server.once("error", reject);
    server.once("exit", code => reject(new Error("Provider browser launcher exited " + code)));
  });
  void started.catch(() => {});
  const evidence = { stages: [], timingAvailable: false, crossHierarchyTrace: "explicit opaque boundaries; no internal host traversal" };
  const observer = createBrowserRpcObserver({ sanitize });
  const rpc = observer.rows, consumer = [], sourceFiles = [], pageErrors = [], publishedScopes = [];
  let responseListener, requestFailedListener, fetchObserver;
  function hasConsumed(scope, code, requestId) {
    return consumer.some(row => (requestId === undefined || row.requestId === requestId) &&
      rpc.some(request => isCompleteRpcConsumption(row, request, scope, code)));
  }
  function stopObserving() { if (responseListener) page?.off("response", responseListener); observer.stop(); }
  async function finishObserving() {
    stopObserving();
    try { await withBrowserTestTimeout(async () => {
      await fetchObserver?.seal(); await fetchObserver?.drain();
      evidence.cdpBeforeConsumerSeal = rpc.map(row => ({ ...row }));
      observer.stopConsumed(consumer.filter(row => row.kind === "consumer-eof" && row.metadataStatus === "decoded" &&
        (typeof row.requestId === "string" && row.requestId.length > 0 || Number.isSafeInteger(row.requestId))).map(row => row.requestId));
      await observer.drain();
    }, 10000, "Provider RPC observation drain"); }
    catch (error) { observer.reportFailure(error, {}, "provider.observer-drain"); throw error; }
  }
  async function observePublishedScope(current, label) {
    const source = current.providerScope;
    assert.ok(source && typeof source.designId === "string");
    assert.equal(source.sourceRevision, current.sourceRevision); assert.equal(source.moduleName, current.moduleName);
    // The loader preloads definition graphs at occurrencePath=[]; the current
    // UI occurrence is checked separately instead of inventing a scoped RPC.
    const scope = { method: "design.getModuleGraph", designId: source.designId, moduleName: source.moduleName, revision: source.sourceRevision };
    await until(() => hasConsumed(scope), label);
    publishedScopes.push(scope);
  }
  try {
    const ready = await withBrowserTestTimeout(() => started, 30000, "Provider browser startup");
    pair = new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
    const stateText = await readFile(stateFile, "utf8"), state = JSON.parse(stateText);
    assert.ok(!stateText.includes(secret));
    let serial = 0;
    async function uiCommand(...argv) {
      const id = "cpp-browser:" + ++serial;
      let receipt = await post(state.control, { op: "command", id, argv, cwd: root });
      receipt = await until(async () => {
        if (["committed", "failed", "cancelled"].includes(receipt.status)) return receipt;
        receipt = await post(state.control, { op: "status", id });
        return false;
      }, "Browser command " + argv.join(" "), 60000);
      assert.equal(receipt.status, "committed", JSON.stringify({ argv, status: receipt.status, error: receipt.error }));
      return receipt.result;
    }
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true, args: ["--no-sandbox"], timeout: 30000 });
    page = await browser.newPage({ viewport: { width: 1700, height: 1100 }, acceptDownloads: true });
    page.setDefaultTimeout(20000);
    fetchObserver = await installBrowserFetchObserver(page, { onObservation: row => {
      consumer.push(row);
      if (row.kind === "observer-warning") observer.reportFailure(row.error, row, "provider.observer-consumer-warning");
    } });
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("request", req => { if (/\.(?:v|sv|rpt|sdc)(?:[?#]|$)/i.test(req.url())) sourceFiles.push(new URL(req.url()).pathname); });
    responseListener = response => { void observer.observe(response); };
    requestFailedListener = request => observer.observeRequestFailed(request);
    page.on("response", responseListener);
    page.on("requestfailed", requestFailedListener);
    async function settled(ids = ["schematicMount"]) {
      await page.waitForFunction(ids => ids.every(id => {
        const info = document.getElementById(id)?.__ngbViewportInspect?.();
        return info && !info.painting;
      }), ids, { timeout: 60000 });
    }
    async function mounts(ids = ["leftSchematicMount", "rightSchematicMount"]) {
      return page.evaluate(async ids => {
        const { getViewportHost } = await import("/src/ui/viewport_host.js");
        return ids.map(id => {
          const mount = document.getElementById(id), host = getViewportHost(mount), info = mount?.__ngbViewportInspect?.();
          return { id, backend: info?.backend || host?.backend, painting: Boolean(info?.painting), transform: host?.getTransform(),
            visibleNodeCount: info?.visibleNodeCount ?? host?.inspect?.().visibleNodeCount,
            nodes: [...mount.querySelectorAll("[data-node-id]")].map(node => node.dataset.nodeId).sort() };
        });
      }, ids);
    }
    const live = page.locator(".live-provider-status"), mount = page.locator("#schematicMount");
    const dialog = page.getByRole("dialog", { name: "Live Snapshot Compare" });
    const mapping = page.getByRole("region", { name: "Mapping Compare", exact: true });
    async function closeLog() {
      if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
    }
    async function magnifyTarget(target) {
      const box = await target.boundingBox(); assert.ok(box && box.width > 0);
      if (box.width >= 6) return;
      await uiCommand("design", "info"); // Acknowledge the preceding UI navigation scope.
      const rect = await mount.evaluate(async element => {
        const { getViewportHost } = await import("/src/ui/viewport_host.js");
        const rect = getViewportHost(element).getViewportRect();
        return { left: rect.left ?? rect.x, top: rect.top ?? rect.y };
      });
      // Fitted SVG pins can be only 1px wide. Zoom through the normal viewport
      // command around this exact pin, so browser coordinate rounding cannot
      // turn a correct semantic interaction into a flaky neighbouring hit.
      await uiCommand("viewport", "zoom", String(6 / box.width), "--at", String(box.x + box.width / 2 - rect.left), String(box.y + box.height / 2 - rect.top));
      await settled();
    }
    async function openSnapshots() {
      await live.getByRole("button", { name: "Snapshots", exact: true }).click();
      await dialog.waitFor();
      await page.waitForFunction(() => document.querySelector('[aria-label="Live Snapshot Compare"]')?.getAttribute("aria-busy") === "false");
    }
    async function selectPair() {
      await dialog.locator('[data-snapshot-revision="left"]').selectOption(String(fromRevision));
      await dialog.locator('[data-snapshot-revision="right"]').selectOption(String(toRevision));
      await dialog.locator("[data-snapshot-module]").fill("adapter_top");
      await dialog.locator("[data-snapshot-root]").fill("adapter_top");
      await dialog.locator("[data-snapshot-occurrence]").fill("[]");
    }
    async function closeSnapshots() {
      if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close snapshots", exact: true }).click();
    }
    async function logDetails(code, start) {
      if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
      const row = await until(async () => {
        const rows = await page.locator("#processLogList li").evaluateAll(rows => rows.map((row, index) => {
          try { return { index, details: JSON.parse(row.querySelector("pre")?.textContent || "null") }; } catch { return { index }; }
        }));
        return rows.filter(row => row.index >= start && row.details?.code === code).at(-1);
      }, "Process Log details " + code);
      const entry = page.locator("#processLogList li").nth(row.index);
      if (!await entry.locator("details").evaluate(details => details.open)) await entry.locator("summary").click();
      return JSON.parse(await entry.locator("details[open] pre").innerText());
    }
    await page.goto(ready.pairUrl);
    await live.waitFor(); await mount.locator('[data-node-id="cell:u_left"]').waitFor(); await settled();
    await page.waitForFunction(() => document.querySelector(".live-provider-status")?.getAttribute("aria-busy") === "false");
    // Let the real IPC host acknowledge the newly imported document before a
    // scoped display command; painting completion alone does not publish scope.
    const displayed = await uiCommand("design", "info");
    await uiCommand("display", "renderer", "svg"); await settled();
    assert.equal(displayed.moduleName, "adapter_top");
    const rootView = (await mounts(["schematicMount"]))[0];
    assert.equal(rootView.painting, false); assert.ok(rootView.visibleNodeCount > 0);
    assert.ok(rootView.nodes.includes("cell:u_left"));
    await observePublishedScope(displayed, "Actual current root module graph consumption");
    assert.equal(displayed.providerScope.rootModuleName, "adapter_top"); assert.deepEqual(displayed.providerScope.occurrencePath, []);
    assert.ok(await page.locator('input[type="file"]').evaluateAll(inputs => inputs.every(input => !input.files?.length)));
    assert.equal(rpc.filter(row => row.method === "design.getHierarchy").length, 0, "Provider hierarchy is lazy before expansion");
    await page.locator("#hierarchyTab").click();
    if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
    await page.getByRole("button", { name: "Expand adapter_top", exact: true }).click();
    const hierarchyScope = { method: "design.getHierarchy", designId: displayed.providerScope.designId,
      revision: displayed.sourceRevision, parentOccurrencePath: [] };
    await until(() => hasConsumed(hierarchyScope), "Actual hierarchy RPC");
    await page.locator('[data-module-hierarchy-path="u_left"]').waitFor();
    // Load the parameter-specialized definition through the normal lazy tree
    // before exercising pin navigation against its real formal port metadata.
    await page.locator('[data-module-hierarchy-path="u_left"]').click();
    await page.waitForFunction(() => /@ u_left$/.test(document.querySelector("#moduleHierarchyCurrent")?.textContent.trim())); await settled();
    await page.waitForFunction(() => /^Ready\b/.test(document.querySelector("#statusBar")?.textContent.trim()));
    const specialized = await uiCommand("design", "info");
    assert.ok(specialized.moduleName.startsWith("$paramod\\"));
    assert.equal(specialized.sourceRevision, displayed.sourceRevision);
    await observePublishedScope(specialized, "Lazy specialized module graph consumption");
    assert.equal(specialized.providerScope.rootModuleName, "adapter_top"); assert.deepEqual(specialized.providerScope.occurrencePath, ["u_left"]);
    if (!await page.locator("#moduleHierarchyMenu").evaluate(menu => menu.open)) await page.locator("#moduleHierarchySummary").click();
    await page.locator('[data-module-hierarchy-path=""]').click();
    await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent")?.textContent.trim() === "adapter_top"); await settled();
    evidence.stages.push({ name: "real authenticated provider and lazy hierarchy", displayedRevision: displayed.sourceRevision, fileInputs: 0 });

    await page.locator("#overviewViewButton").click();
    await page.waitForFunction(() => document.querySelector("#workspaceMode")?.textContent.trim() === "Hierarchy Overview"); await settled();
    assert.ok(await mount.locator('[data-node-id="cell:u_left"]').count());
    await page.screenshot({ path: join(directory, "hierarchy_overview.png") });
    await page.locator("#wholeViewButton").click();
    await page.waitForFunction(() => document.querySelector("#workspaceMode")?.textContent.trim() !== "Hierarchy Overview", null, { timeout: 60000 }); await settled();
    const pin = mount.locator('[data-node-id="cell:u_left"] circle[data-pin-name="a"]').first();
    await magnifyTarget(pin);
    evidence.pinBefore = await pin.evaluate(node => {
      const box = node.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { attributes: Object.fromEntries([...node.attributes].map(attribute => [attribute.name, attribute.value])), box: { x, y, width: box.width, height: box.height },
        hit: hit && { tag: hit.tagName, attributes: Object.fromEntries([...hit.attributes].map(attribute => [attribute.name, attribute.value])) } };
    });
    await page.evaluate(() => {
      window.__ngbCppPinEvents = [];
      document.addEventListener("dblclick", event => {
        const node = event.target.closest?.("[data-node-id]"), pin = event.target.closest?.("[data-pin-name]");
        window.__ngbCppPinEvents.push({ tag: event.target.tagName, nodeId: node?.dataset.nodeId, pinName: pin?.dataset.pinName,
          terminalId: pin?.dataset.pinTerminal, x: event.clientX, y: event.clientY });
      }, { capture: true });
    });
    await pin.dblclick();
    const pinOutcome = await until(async () => page.evaluate(() => {
      const module = document.querySelector("#moduleHierarchyCurrent")?.textContent.trim(), status = document.querySelector("#statusBar")?.textContent.trim();
      if (/@ u_left$/.test(module)) return { navigated: true, module, status, events: window.__ngbCppPinEvents };
      if (/No verified connection|definition is unavailable|Hierarchy step failed/.test(status)) return { navigated: false, module, status, events: window.__ngbCppPinEvents };
      return false;
    }), "Observed pin-wall navigation or explicit boundary");
    evidence.pinOutcome = pinOutcome;
    if (!pinOutcome.navigated) {
      if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click();
      evidence.pinLogs = await page.locator("#processLogList li pre").evaluateAll(nodes => nodes.map(node => node.textContent));
      throw new Error("Actual pin-wall navigation refused: " + pinOutcome.status);
    }
    const port = mount.locator('[data-port-name="a"].is-selected'); await port.waitFor(); await settled();
    await magnifyTarget(port.locator(".node-shape"));
    await port.locator(".node-shape").dblclick();
    await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent")?.textContent.trim() === "adapter_top");
    await mount.locator('[data-node-id="cell:u_left"] circle[data-pin-name="a"].is-selected').first().waitFor(); await settled();
    evidence.stages.push({ name: "Overview and actual pin wall navigation", descend: ["u_left"], selectedParentTerminal: "u_left/a" });

    await openSnapshots(); await selectPair(); await dialog.locator("[data-snapshot-compare]").click();
    await page.waitForFunction(() => document.querySelector("[data-snapshot-status]")?.textContent.startsWith("Snapshot pair ready"), null, { timeout: 60000 });
    await mapping.waitFor(); await settled(["leftSchematicMount", "rightSchematicMount"]); await closeSnapshots();
    assert.match(await mapping.locator("[data-mapping-pair]").innerText(), new RegExp("A rev " + fromRevision + " / B rev " + toRevision));
    assert.match(await mapping.locator("[data-mapping-source]").innerText(), /Provider Mapping/);
    assert.equal(await page.locator("[data-slack-delta]").count(), 0, "Yosys must not invent STA deltas");
    assert.ok((await mounts()).every(value => value.backend === "svg" && value.nodes.length > 0));
    const headers = await page.locator("#compareMount .compare-side > header").allTextContents();
    assert.match(headers[0], new RegExp("adapter_top.*rev " + fromRevision));
    assert.match(headers[1], new RegExp("adapter_top.*rev " + toRevision));
    await page.screenshot({ path: join(directory, "snapshot_compare_svg.png") });
    await uiCommand("design", "info");
    await uiCommand("display", "renderer", "canvas"); await settled(["leftSchematicMount", "rightSchematicMount"]);
    const canvasMounts = await mounts();
    assert.ok(canvasMounts.every(value => value.backend === "canvas" && value.visibleNodeCount > 0), JSON.stringify(canvasMounts));
    await page.screenshot({ path: join(directory, "snapshot_compare_canvas.png") });
    evidence.stages.push({ name: "historical Compare through product Snapshots UI", fromRevision, toRevision, backends: ["svg", "canvas"],
      canvasVisibleNodes: canvasMounts.map(mount => mount.visibleNodeCount), mapping: "provider", timingAvailable: false });

    const previous = await mounts(), busyLogStart = await page.locator("#processLogList li").count();
    await openSnapshots();
    const ticket = await command("ngb_provider_publish -source-pass browser-busy -hold-ms 3000", { wait: false });
    // This bounded owner-only hold creates a real write lock, not a fake HTTP
    // response. Poll the host only to synchronize the following genuine UI click.
    await until(async () => {
      const response = await fetch(url + "/rpc", { method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "browser-busy-sync", method: "design.getInfo", params: {} }), signal: AbortSignal.timeout(10000) });
      return (await response.json()).error?.data?.code === "PROVIDER_BUSY";
    }, "Real host write-busy window");
    const busyRpcStart = rpc.length;
    await dialog.locator("[data-snapshot-reload]").click();
    await until(() => rpc.slice(busyRpcStart).some(row => row.bodyStatus === "decoded" && row.hasRpcError &&
      row.httpStatus === 200 && row.method === "design.listRevisions" && row.code === "PROVIDER_BUSY") ||
      rpc.slice(busyRpcStart).some(row => hasConsumed({ method: row.method, revision: row.revision, designId: row.designId }, "PROVIDER_BUSY", row.requestId) &&
        row.method === "design.listRevisions"), "UI busy response");
    await ticket.finish(); await closeSnapshots(); await settled(["leftSchematicMount", "rightSchematicMount"]);
    assert.deepEqual(await mounts(), previous, "Busy catalogue read preserves the current Compare pair and camera");
    const busyDetails = await logDetails("provider.busy", busyLogStart);
    assert.equal(busyDetails.operation, "provider.request"); assert.equal(busyDetails.providerMethod, "design.listRevisions");
    assert.ok(busyDetails.requestId && busyDetails.error?.stack); await closeLog();

    await openSnapshots(); await selectPair();
    // The parent lane retains 32 revisions and has already published 25. Busy
    // publication above is 26; nine further real snapshots evict revisions 1..3.
    // The dialog deliberately retains its old, real catalogue for the stale query.
    for (let index = 0; index < 9; ++index) await command("ngb_provider_publish -source-pass browser-retention");
    const staleRpcStart = rpc.length, staleLogStart = await page.locator("#processLogList li").count();
    await dialog.locator("[data-snapshot-compare]").click();
    await until(() => rpc.slice(staleRpcStart).some(row => row.bodyStatus === "decoded" && row.hasRpcError && row.httpStatus === 200 &&
      row.method === "design.getModuleGraph" && row.revision === fromRevision && row.code === "STALE_REVISION") ||
      rpc.slice(staleRpcStart).some(row => row.method === "design.getModuleGraph" && row.revision === fromRevision &&
        hasConsumed({ method: row.method, revision: fromRevision, designId: row.designId, moduleName: row.moduleName }, "STALE_REVISION", row.requestId)), "Actual evicted historical RPC");
    await page.waitForFunction(() => document.querySelector('[aria-label="Live Snapshot Compare"]')?.getAttribute("aria-busy") === "false");
    assert.match(await dialog.locator("[data-snapshot-status]").innerText(), /failed.*[Pp]revious view retained/);
    await closeSnapshots(); await settled(["leftSchematicMount", "rightSchematicMount"]);
    assert.deepEqual(await mounts(), previous, "Evicted snapshot read preserves the previous Compare pair and camera");
    const staleDetails = await logDetails("provider.stale-revision", staleLogStart);
    assert.equal(staleDetails.operation, "provider.request"); assert.equal(staleDetails.providerMethod, "design.getModuleGraph");
    assert.equal(staleDetails.documentRevision, fromRevision); assert.ok(staleDetails.requestId && staleDetails.error?.stack);
    const pendingDownload = page.waitForEvent("download"); await page.locator("#exportProcessLogButton").click();
    const stream = await (await pendingDownload).createReadStream(); assert.ok(stream);
    let jsonl = ""; for await (const part of stream) jsonl += part.toString("utf8");
    for (const sensitive of [secret, pair, "Bearer "]) if (sensitive) assert.ok(!jsonl.includes(sensitive), "Process Log JSONL redacts credentials");
    const logRows = jsonl.split("\n").filter(Boolean).map(JSON.parse);
    for (const details of [busyDetails, staleDetails]) assert.ok(logRows.some(row => JSON.stringify(row.details) === JSON.stringify(details)));
    assert.ok(logRows.filter(row => ["provider.busy", "provider.stale-revision"].includes(row.details?.code)).every(row => row.level === "warning"));
    assert.ok(!logRows.some(row => row.level === "error" && row.details?.code === "CANCELLED"));
    await writeFile(join(directory, "process-log.jsonl"), jsonl);
    await page.screenshot({ path: join(directory, "failure_log_details.png") });
    evidence.stages.push({ name: "real busy and retention failures retain Compare and export original diagnostics", busy: true, stale: true, originalStacks: true, jsonlRows: logRows.length, secrets: 0 });
    await finishObserving();
    for (const scope of publishedScopes) assert.ok(hasConsumed(scope), "Published graph retains same-request consumer EOF and exact scope evidence");
    evidence.publishedUiScopes = publishedScopes; evidence.consumer = consumer;
    assert.deepEqual(pageErrors, []); assert.deepEqual(sourceFiles, []); assert.ok(!serverError.includes(secret));
    evidence.rpc = rpc; evidence.sourceFileRequests = 0; evidence.status = "passed";
  } catch (error) {
    failure = error; evidence.status = "failed";
    evidence.observerAtFailure = rpc.map(row => ({ ...row }));
    evidence.consumerAtFailure = consumer.map(row => ({ ...row }));
    evidence.rpc = rpc;
    try { if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click(); } catch {}
    try { evidence.lastUi = JSON.parse(sanitize(JSON.stringify(await page.evaluate(() => ({ module: document.querySelector("#moduleHierarchyCurrent")?.textContent,
      mode: document.querySelector("#workspaceMode")?.textContent, status: document.querySelector("#statusBar")?.textContent,
      pinEvents: window.__ngbCppPinEvents, logs: [...document.querySelectorAll("#processLogList li pre")].slice(-10).map(node => node.textContent.slice(0, 4096)) }))))); } catch {}
    // Keep diagnostic artifacts scoped and strip the pairing fragment if a
    // browser timeout includes the navigation URL in its message.
    evidence.failure = { name: error.name, message: sanitize(error.message), stack: sanitize(error.stack) };
    try { await page?.screenshot({ path: join(directory, "failure.png") }); } catch {}
  }
  stopObserving();
  try { await withBrowserTestTimeout(() => fetchObserver?.stop(), 10000, "Provider consumer observation stop"); }
  catch (error) { observer.reportFailure(error, {}, "provider.observer-consumer-stop"); failure ||= error; evidence.status = "failed"; }
  try { await closeBrowserTestResources({ browser, server }, 10000); }
  catch (error) { failure = failure ? new AggregateError([failure, error], "Browser acceptance and cleanup failed") : error; evidence.status = "failed"; }
  observer.cancelPending(); await observer.drain();
  if (requestFailedListener) page?.off("requestfailed", requestFailedListener);
  try { await writeFile(join(directory, "observer-log.jsonl"), observer.toJsonLines()); }
  catch (error) {
    observer.reportFailure(error, {}, "provider.observer-log-export");
    if (!failure) failure = error;
    evidence.status = "failed";
  }
  evidence.observerLog = "observer-log.jsonl";
  await writeFile(join(directory, "acceptance.json"), sanitize(JSON.stringify(evidence, null, 2)));
  if (failure) {
    // Keep the original exception as cause in memory, while the parent report
    // receives the same bounded, credential-free browser diagnostic.
    const publicFailure = new Error(sanitize(failure.message), { cause: failure });
    publicFailure.name = failure.name; publicFailure.stack = sanitize(failure.stack);
    throw publicFailure;
  }
  return evidence;
}
