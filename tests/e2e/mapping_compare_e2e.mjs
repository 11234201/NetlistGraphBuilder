// AC-17: real retained Mock snapshots -> authenticated proxy -> product UI.
// Browser evaluate is inspection only; it never replaces source, state or RPCs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createMockEdaProvider } from "../../tools/mock_eda_provider.mjs";
import { createMockCellMapping } from "../../tools/mock_provider_mapping_fixture.mjs";
import { createMappingListProvider, checkMappingLists } from "./mapping_list_cases.mjs";
import { workbenchCall } from "../../tools/workbench_ipc.mjs";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const output = join(root, "dc_runs/phase5_mapping_compare");
await mkdir(output, { recursive: true });
const adapter = process.env.NGB_PROVIDER_ADAPTER || "node";
assert.ok(["node", "python", "native"].includes(adapter));
const dir = await mkdtemp(join(output, "mapping-" + adapter + "-"));
const stateFile = join(dir, "session.json"), token = "mapping-private-" + randomUUID();
const lists = process.argv.includes("--continuous-lists");
const provider = lists ? createMappingListProvider(token) : createMockEdaProvider({ token, testControls: true, mappingFixture: true });
const address = await provider.listen(), upstream = `http://127.0.0.1:${address.port}`;
const executable = adapter === "native" ? [process.env.NGB_NATIVE_BINARY || join(root, "build/native/ngb")] :
  adapter === "python" ? [process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3"), "tools/serve.py"] :
  [process.execPath, "tools/serve.mjs"];
const launcher = spawn(executable[0], [...executable.slice(1), "start", "--no-open", "--no-interactive", "--port", "0",
  "--state-file", stateFile, "--provider", upstream], { cwd: root,
  env: { ...process.env, NGB_PROVIDER_TOKEN: token, NGB_LOG_DIR: join(dir, "logs") },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let stderr = "", browser, page, failure, pair;
const pageErrors = [], sourceFiles = [], evidence = { adapter, stages: [] };
launcher.stderr.on("data", part => { stderr = (stderr + part).slice(-6000); });
const startup = new Promise((resolve, reject) => {
  let text = "";
  launcher.stdout.on("data", part => {
    text += part; let end;
    while ((end = text.indexOf("\n")) !== -1) {
      const line = text.slice(0, end); text = text.slice(end + 1);
      try { const row = JSON.parse(line); if (row.event === "ready") resolve(row); } catch {}
    }
  });
  launcher.once("error", reject); launcher.once("exit", code => reject(new Error(`Mapping launcher exited ${code}: ${stderr}`)));
});
void startup.catch(() => {}); // Spawn failure can precede the first awaited startup turn.
const requests = method => provider.requests().filter(row => row.method === method);
const kinds = ["added", "removed", "replaced", "rewired", "restructured"];
const scope = sourceRevision => ({ designId: "mock-chip", sourceRevision, moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [] });
const originalMapping = createMockCellMapping(scope(1), scope(2));

async function until(read, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
async function stage(name, run) {
  const start = Date.now(), result = await run();
  evidence.stages.push({ name, durationMs: Date.now() - start, ...result });
  await writeFile(join(dir, "stages.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ event: "ac17-stage", adapter, name }));
}
async function control(body) {
  const response = await fetch(upstream + "/test/control", { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200); return response.json();
}
function post(state, body) {
  if (process.platform === "win32") return workbenchCall(state, { version: 1, ...body });
  return new Promise((resolve, reject) => {
    const text = JSON.stringify({ version: 1, ...body });
    const req = request({ socketPath: state.control, path: "/", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }, res => {
      let data = ""; res.setEncoding("utf8"); res.on("data", part => { data += part; }); res.on("error", reject);
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.setTimeout(15000, () => req.destroy(new Error("Control request timed out"))); req.end(text);
  });
}
async function inspectMounts(ids = ["leftSchematicMount", "rightSchematicMount"]) {
  return page.evaluate(async ids => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    return ids.map(id => {
      const mount = document.getElementById(id), host = getViewportHost(mount), inspect = mount?.__ngbViewportInspect?.();
      const origin = host?.sceneToScreen?.(0, 0), unit = host?.sceneToScreen?.(1, 0);
      return { id, painting: Boolean(inspect?.painting), backend: inspect?.backend || host?.backend,
        detail: inspect?.detail, projectionScale: unit && origin ? unit.x - origin.x : undefined,
        transform: host?.getTransform(), nodes: [...mount.querySelectorAll("[data-node-id]")].map(node => ({
          id: node.dataset.nodeId, change: node.getAttribute("data-mapping-change"), classes: node.getAttribute("class"),
          stroke: node.querySelector(".node-shape") && getComputedStyle(node.querySelector(".node-shape")).stroke
        })).sort((a,b) => a.id.localeCompare(b.id)) };
    });
  }, ids);
}
async function settled(ids = ["leftSchematicMount", "rightSchematicMount"]) {
  await page.waitForFunction(ids => ids.every(id => {
    const info = document.getElementById(id)?.__ngbViewportInspect?.(); return info && !info.painting;
  }), ids, { timeout: 60000 });
}
async function logRows() {
  return page.locator("#processLogList li").evaluateAll(rows => rows.map((row, index) => {
    try { return { index, details: JSON.parse(row.querySelector("pre")?.textContent || "null") }; } catch { return { index, details: null }; }
  }));
}
async function expandedLog(code, after = 0) {
  await until(async () => {
    if (await page.locator("#processLogList").isVisible()) return true;
    await page.locator("#toggleProcessLogButton").click(); return false;
  }, "Visible Process Log");
  const row = await until(async () => (await logRows()).filter(row => row.index >= after && row.details?.code === code).at(-1), "Log details " + code);
  const element = page.locator("#processLogList li").nth(row.index);
  if (!await element.locator("details").evaluate(details => details.open)) await element.locator("summary").click();
  return JSON.parse(await element.locator("details[open] pre").innerText());
}
async function closeLog() {
  if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") === "true") await page.locator("#closeProcessLogButton").click();
}
async function download(button) {
  const pending = page.waitForEvent("download"); await button.click();
  let text = ""; const stream = await (await pending).createReadStream();
  assert.ok(stream); for await (const part of stream) text += part.toString("utf8"); return text;
}

try {
  const ready = await withBrowserTestTimeout(() => startup, 15000, "Mapping launcher startup");
  pair = new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
  const stateText = await readFile(stateFile, "utf8"), state = JSON.parse(stateText);
  assert.ok(!stateText.includes(token));
  let serial = 0;
  async function command(...argv) {
    const id = "ac17:" + ++serial;
    let receipt = await post(state, { op: "command", id, argv, cwd: root });
    receipt = await until(async () => {
      if (["committed", "failed", "cancelled"].includes(receipt.status)) return receipt;
      receipt = await post(state, { op: "status", id }); return false;
    }, argv.join(" "), 60000);
    assert.equal(receipt.status, "committed", JSON.stringify({ argv, status: receipt.status, error: receipt.error })); return receipt.result;
  }
  const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1700, height: 1100 }, acceptDownloads: true }); page.setDefaultTimeout(15000);
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", req => { if (/\.(?:v|sv|rpt|sdc)(?:[?#]|$)/i.test(req.url())) sourceFiles.push(new URL(req.url()).pathname); });
  await page.goto(ready.pairUrl);
  const live = page.locator(".live-provider-status"), dialog = page.locator('dialog[aria-label="Live Snapshot Compare"]');
  const mapping = page.getByRole("region", { name: "Mapping Compare", exact: true });
  const mappingButton = page.locator("#toggleMappingButton");
  async function showMapping() {
    if (!await mapping.isVisible()) await mappingButton.click();
    await mapping.waitFor();
  }
  async function expectHit(target) {
    await target.scrollIntoViewIfNeeded();
    const result = await target.evaluate(element => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return { label: element.getAttribute("aria-label") || element.id || element.innerText, left, right, top, bottom,
        visible: left >= -1 && right <= innerWidth + 1 && top >= -1 && bottom <= innerHeight + 1,
        accessible: element.contains(hit), hit: hit?.id || hit?.tagName };
    });
    assert.ok(result.visible && result.accessible, JSON.stringify(result));
  }
  let single, singleSelection, singleCamera, mappingColors;
  async function snapshotDialog() {
    await live.getByRole("button", { name: "Snapshots", exact: true }).click(); await dialog.waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="Live Snapshot Compare"]')?.getAttribute("aria-busy") === "false");
  }
  async function selectPair(left = "1", right = "2") {
    await dialog.locator('[data-snapshot-revision="left"]').selectOption(left);
    await dialog.locator('[data-snapshot-revision="right"]').selectOption(right);
    await dialog.locator("[data-snapshot-module]").fill("mapping_top");
    await dialog.locator("[data-snapshot-root]").fill("mapping_top");
    await dialog.locator("[data-snapshot-advanced] summary").click();
    await dialog.locator("[data-snapshot-occurrence]").fill("[]");
    await dialog.locator("[data-snapshot-advanced] summary").click();
  }
  async function closeDialog() { if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close snapshots", exact: true }).click(); }
  async function openPair(left = "1", right = "2") {
    const before = requests("design.getRevisionMapping").length;
    await snapshotDialog(); await selectPair(left, right);
    if (left === "2") {
      const start = requests("design.listRevisions").length;
      await dialog.locator("[data-snapshot-reload]").click();
      await until(() => requests("design.listRevisions").length > start, "Real refreshed catalogue");
      await dialog.locator("[data-snapshot-compare]:enabled").waitFor();
      assert.equal(await dialog.locator('[data-snapshot-revision="left"]').inputValue(), left);
      assert.equal(await dialog.locator('[data-snapshot-revision="right"]').inputValue(), right);
      await closeDialog(); await snapshotDialog();
      assert.equal(await dialog.locator('[data-snapshot-revision="left"]').inputValue(), left);
      assert.equal(await dialog.locator('[data-snapshot-revision="right"]').inputValue(), right);
      await dialog.locator("[data-snapshot-module]").fill("mapping_top");
      await dialog.locator("[data-snapshot-root]").fill("mapping_top");
    }
    await dialog.locator("[data-snapshot-compare]").click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Live Snapshot Compare"] [data-snapshot-status]')?.textContent.includes("Snapshot pair ready"), null, { timeout: 60000 });
    await closeDialog(); await showMapping(); await settled();
    const mappingRequests = requests("design.getRevisionMapping").slice(before);
    assert.ok(mappingRequests.some(req => req.fromRevision === Number(left) && req.toRevision === Number(right)), JSON.stringify(mappingRequests));
    // Let the real IPC host receive the new Compare scope before scoped queries.
    await command("design", "info");
  }

  await stage("live rev1 and available rev2 retain Single source and camera", async () => {
    await live.waitFor(); await page.locator('#schematicMount [data-node-id="cell:u0"]').waitFor(); await settled(["schematicMount"]);
    await page.waitForFunction(() => document.querySelector(".live-provider-status")?.getAttribute("aria-busy") === "false");
    single = await command("design", "info");
    await page.locator('#schematicMount [data-node-id="cell:u0"] .node-shape').click();
    singleSelection = await command("selection", "get"); assert.equal(singleSelection.selection.name, "u0");
    await command("viewport", "pan", "23", "-11"); singleCamera = (await inspectMounts(["schematicMount"]))[0].transform;
    await control({ action: "advance-revision" });
    await until(async () => (await live.innerText()).includes("revision 2 available"), "Available revision notification");
    assert.match(await live.innerText(), /displayed rev 1/);
    assert.deepEqual(await command("design", "info"), single); assert.deepEqual(await command("selection", "get"), singleSelection);
    assert.deepEqual((await inspectMounts(["schematicMount"]))[0].transform, singleCamera);
    return { displayedRevision: 1, availableRevision: 2, singleRetained: true };
  });
  if (lists) await stage("five mapping lists preserve position, group identity and both cameras", async () => {
    await openPair();
    return checkMappingLists({ page, mapping, mappingButton, kinds, command, until, inspectMounts, settled, expectHit,
      screenshot: join(dir, "mapping-list-tail.png") });
  });
  if (!lists) await stage("retained historical snapshots show five real change classes and Slack delta", async () => {
    await openPair();
    assert.match(await mapping.locator("[data-mapping-pair]").innerText(), /A rev 1 \/ B rev 2/);
    const label = await mapping.locator("[data-mapping-source]").innerText();
    assert.match(label, /Provider Mapping/); assert.match(label, /非形式化等价证明/); assert.ok(!label.includes("heuristics"));
    const groups = {};
    for (const kind of kinds) {
      const row = mapping.locator(`[data-mapping-kind="${kind}"] [data-mapping-group]`);
      assert.equal(await row.count(), 1, kind); groups[kind] = await row.getAttribute("data-mapping-group");
    }
    const restructured = mapping.locator('[data-mapping-kind="restructured"] [data-mapping-group]');
    assert.equal(await restructured.getAttribute("data-mapping-from-count"), "2");
    assert.equal(await restructured.getAttribute("data-mapping-to-count"), "3");
    const mounts = await inspectMounts();
    assert.equal(mounts[0].nodes.filter(node => node.id.startsWith("cell:")).length, 6);
    assert.equal(mounts[1].nodes.filter(node => node.id.startsWith("cell:")).length, 7);
    const expected = [["removed", "gone", 0], ["added", "fresh", 1], ["replaced", "swap", 0], ["replaced", "swap", 1],
      ["rewired", "wire", 0], ["rewired", "wire", 1], ["restructured", "split0", 0], ["restructured", "merge2", 1]];
    for (const [kind, name, side] of expected) {
      const node = mounts[side].nodes.find(node => node.id === "cell:" + name); assert.ok(node, name);
      assert.equal(node.change, kind); assert.ok(node.classes.split(/\s+/).includes("is-mapping-" + kind));
      assert.ok(node.stroke && !["none", "rgba(0, 0, 0, 0)"].includes(node.stroke), "Visible change colour");
    }
    assert.equal(new Set(kinds.map(kind => mounts.flatMap(mount => mount.nodes).find(node => node.change === kind).stroke)).size, 5,
      "All five mapping classes use distinct shared theme colours");
    mappingColors = Object.fromEntries(kinds.map(kind => [kind, mounts.flatMap(mount => mount.nodes).find(node => node.change === kind).stroke.match(/\d+/g).slice(0,3).map(Number)]));
    const headers = await page.locator("#compareMount .compare-side > header").allTextContents();
    assert.match(headers[0], /A.*mapping_top.*rev 1/); assert.match(headers[1], /B.*mapping_top.*rev 2/);
    const slack = mapping.locator("[data-mapping-slack]");
    assert.equal(await slack.getAttribute("data-slack-delta"), "0.16");
    assert.match(await slack.innerText(), /slow \/ functional.*A -0\.12 ns.*B 0\.04 ns.*Δ \+0\.16 ns/);
    assert.ok(requests("design.listRevisions").length > 0 && requests("design.getRevisionMapping").length > 0);
    assert.ok([1, 2].every(revision => requests("design.getModuleGraph").some(row => row.revision === revision && row.moduleName === "mapping_top")));
    return { groups, fromCells: 6, toCells: 7, headers, slackDeltaNs: 0.16, historicalHttp: true };
  });

  if (!lists) await stage("snapshot segments and mapping drawer fit desktop windows and retain focus", async () => {
    const sizes = [[1366, 768], [1920, 1080], [1024, 768], [760, 768], [1700, 1100]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await page.locator("#closeMappingButton").click();
      assert.equal(await page.evaluate(() => document.activeElement.id), "toggleMappingButton");
      await snapshotDialog(); await selectPair();
      await dialog.locator("[data-snapshot-add]").click();
      const segment = dialog.getByRole("textbox", { name: "Instance 1" });
      await segment.fill("u/0");
      await dialog.locator("[data-snapshot-advanced] summary").click();
      assert.equal(await dialog.locator("[data-snapshot-occurrence]").inputValue(), '["u/0"]');
      await dialog.locator("[data-snapshot-occurrence]").fill('["u","0"]');
      await dialog.locator("[data-snapshot-advanced] summary").click();
      assert.equal(await dialog.locator("[data-snapshot-occurrence]").isVisible(), false);
      assert.equal(await segment.inputValue(), "u");
      assert.equal(await dialog.getByRole("textbox", { name: "Instance 2" }).inputValue(), "0");
      await expectHit(dialog.locator("[data-snapshot-compare]"));
      await page.screenshot({ path: join(dir, `snapshots-${width}x${height}.png`) });
      await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.activeElement.textContent), "Snapshots");
      for (const id of ["leftModuleSelect", "rightModuleSelect", "applyCompareButton", "compareLayoutSelect", "toggleMappingButton"])
        await expectHit(page.locator("#" + id));
      await page.waitForTimeout(200); await settled();
      const before = await inspectMounts();
      await showMapping();
      const filter = mapping.locator("[data-mapping-filter]");
      assert.equal(await filter.evaluate(element => element === document.activeElement), true);
      await expectHit(filter); await expectHit(mapping.locator("[data-mapping-import]"));
      for (const kind of kinds) await expectHit(mapping.locator(`[data-mapping-kind="${kind}"] [data-mapping-group]`));
      await filter.selectOption("restructured");
      assert.equal(await mapping.locator("[data-mapping-group]").count(), 1);
      assert.match(await mapping.locator("[data-mapping-group]").innerText(), /split0.*merge0/);
      await filter.selectOption("all");
      const bounds = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        return { config: rect("#comparePanel").height, contentEnd: rect("#compareMount").bottom,
          drawer: rect("#mappingDrawer").top, overflow: document.documentElement.scrollWidth - innerWidth };
      });
      assert.equal(bounds.config, 44);
      if (width >= 1366) assert.ok(await mapping.evaluate(node => node.clientHeight <= 140), "One group per type fits a compact drawer");
      assert.ok(bounds.contentEnd <= bounds.drawer + 1 && bounds.overflow <= 2, JSON.stringify(bounds));
      await page.keyboard.press("Escape"); await mapping.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.activeElement.id), "toggleMappingButton");
      await page.waitForTimeout(200); await settled();
      const after = await inspectMounts();
      for (const [index, mount] of after.entries()) {
        assert.deepEqual(mount.nodes, before[index].nodes);
        for (const key of ["x", "y", "scale"]) assert.ok(Math.abs(mount.transform[key] - before[index].transform[key]) < 0.001,
          "Closing mapping must restore the camera: " + JSON.stringify([mount.transform, before[index].transform]));
      }
      await showMapping();
      await page.locator("#toggleDiagnosticsButton").click();
      await mapping.waitFor({ state: "hidden" }); await showMapping();
      assert.equal(await page.locator("#diagnosticsDrawer").isVisible(), false);
      await page.locator("#toggleProcessLogButton").click();
      await mapping.waitFor({ state: "hidden" }); await showMapping();
      assert.equal(await page.locator("#processLogList").isVisible(), false);
      // Take documentation screenshots after the explicit Fit, separately from
      // the open/close camera preservation assertions above.
      await page.waitForTimeout(200); await page.locator("#fitButton").click(); await settled();
      await page.screenshot({ path: join(dir, `mapping-${width}x${height}.png`) });
    }
    return { sizes, direction: "1 → 2", screenshots: 2 * sizes.length };
  });

  if (!lists && process.env.NGB_MAPPING_EXPORT_ONLY === "1") {
    await stage("independent exported A and B SVG retain source graphs and mapping colours", async () => {
      const exported = [], externalRequests = [];
      for (const backend of ["svg", "canvas"]) {
        if (backend === "canvas") { await command("display", "renderer", "canvas"); await settled(); }
        assert.ok((await inspectMounts()).every(mount => mount.backend === backend));
        for (const [index, side] of ["A", "B"].entries()) {
          const target = join(dir, "snapshot-" + side + "-" + backend + ".svg");
          await command("svg", "export", "--side", side, "--out", target, "--overwrite");
          const svg = await readFile(target, "utf8"); assert.ok(svg.startsWith("<svg") || svg.startsWith("<?xml"));
          const standalone = await browser.newPage({ viewport: { width: 1200, height: 900 } });
          standalone.on("request", req => { if (/^https?:/.test(req.url())) externalRequests.push(new URL(req.url()).pathname); });
          try {
            await standalone.goto(pathToFileURL(target).href);
            const rendered = await standalone.evaluate(() => ({
              cells: document.querySelectorAll(".node.cell").length,
              mappings: [...document.querySelectorAll(".node.cell")].filter(node =>
                [...node.classList].some(name => /^is-mapping-(added|removed|replaced|rewired|restructured)$/.test(name))).map(node => ({
                id: node.getAttribute("data-node-id"), change: [...node.classList].find(name => /^is-mapping-(added|removed|replaced|rewired|restructured)$/.test(name)).slice(11), classes: node.getAttribute("class"),
                color: getComputedStyle(node.querySelector(".node-shape")).stroke.match(/\d+/g).slice(0,3).map(Number)
              }))
            }));
            assert.equal(rendered.cells, index === 0 ? 6 : 7); assert.equal(rendered.mappings.length, index === 0 ? 5 : 6);
            for (const node of rendered.mappings) {
              assert.ok(node.classes.split(/\s+/).includes("is-mapping-" + node.change));
              assert.deepEqual(node.color, mappingColors[node.change]);
            }
            assert.ok(!rendered.mappings.some(node => node.change === (index === 0 ? "added" : "removed")));
            await standalone.screenshot({ path: join(dir, "snapshot-" + side + "-" + backend + ".png") });
            exported.push({ backend, side, cells: rendered.cells, mappingCells: rendered.mappings.length });
          } finally { await standalone.close(); }
        }
      }
      assert.deepEqual(externalRequests, []);
      return { exported, standalone: true, externalRequests: 0 };
    });
  }

  if (!lists && process.env.NGB_MAPPING_SMOKE !== "1" && process.env.NGB_MAPPING_EXPORT_ONLY !== "1") {
    await stage("shared Canvas preserves all five mapping colours at fit and middle detail", async () => {
      await command("display", "renderer", "canvas"); await settled();
      assert.ok((await inspectMounts()).every(mount => mount.backend === "canvas"));
      async function pixelCounts() {
        return page.evaluate(palette => {
          const keys = new Map(Object.entries(palette).map(([kind, [r,g,b]]) => [(r << 16) | (g << 8) | b, kind]));
          const counts = Object.fromEntries(Object.keys(palette).map(kind => [kind, 0]));
          for (const canvas of document.querySelectorAll("#compareMount canvas.schematic-canvas-base")) {
            const bytes = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
            for (let index = 0; index < bytes.length; index += 4) {
              if (!bytes[index + 3]) continue;
              const kind = keys.get((bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2]); if (kind) counts[kind]++;
            }
          }
          return counts;
        }, mappingColors);
      }
      await page.locator("#fitButton").click(); await settled();
      const fitted = await pixelCounts(), fitDetail = (await inspectMounts()).map(mount => mount.detail);
      assert.ok(Object.values(fitted).every(count => count > 0), JSON.stringify({ fitted, fitDetail }));
      await command("compare", "sync-viewport", "off");
      for (const [index, side] of ["A", "B"].entries()) {
        const scale = (await inspectMounts())[index].projectionScale; assert.ok(Number.isFinite(scale) && scale > 0);
        await command("viewport", "zoom", String(0.4 / scale), "--side", side);
      }
      await settled();
      const middle = await pixelCounts(); assert.ok(Object.values(middle).every(count => count > 0), JSON.stringify({ middle }));
      assert.ok((await inspectMounts()).every(mount => mount.detail === "middle"));
      await command("compare", "sync-viewport", "on"); await command("display", "renderer", "svg"); await settled();
      return { backends: ["svg", "canvas"], fitDetail, fitted, middle };
    });
    await stage("mapping regions focus exact A and B root sets without Cartesian pairs", async () => {
      const checked = [];
      for (const group of originalMapping.groups.filter(group => group.change)) {
        const row = mapping.locator(`[data-mapping-kind="${group.change}"] [data-mapping-group="provider:${group.id}"]`);
        await row.click();
        await until(async () => {
          const a = await command("focus", "list", "--side", "A"), b = await command("focus", "list", "--side", "B");
          return a.mode === "focused" && b.mode === "focused" &&
            JSON.stringify([...a.roots].sort()) === JSON.stringify(group.from.map(ref => "cell:" + ref.canonicalId).sort()) &&
            JSON.stringify([...b.roots].sort()) === JSON.stringify(group.to.map(ref => "cell:" + ref.canonicalId).sort());
        }, "Focused mapping region " + group.id, 60000);
        await settled(); checked.push({ change: group.change, leftRoots: group.from.length, rightRoots: group.to.length });
      }
      return { checked, nonCartesian: true };
    });

    await stage("history restores pinned A and B scopes and retains them when the catalogue is unavailable", async () => {
      async function rootsMatch(expected) {
        const values = await Promise.all(["A", "B"].map(side => command("focus", "list", "--side", side)));
        return values.every((value, index) => value.mode === "focused" && JSON.stringify([...value.roots].sort()) === JSON.stringify(expected[index]));
      }
      const restructured = [["cell:split0", "cell:split1"], ["cell:merge0", "cell:merge1", "cell:merge2"]];
      await command("history", "back"); await command("design", "info");
      await until(() => rootsMatch([["cell:wire"], ["cell:wire"]]), "Historical rewired root sets", 60000); await settled();
      let headers = await page.locator("#compareMount .compare-side > header").allTextContents();
      assert.match(headers[0], /mapping_top.*rev 1/); assert.match(headers[1], /mapping_top.*rev 2/);
      await command("history", "forward"); await command("design", "info");
      await until(() => rootsMatch(restructured), "Historical restructured root sets", 60000); await settled();
      // Same-scope history may reuse its live leases without consulting a
      // catalogue. A reversed pair makes the next back require real source
      // acquisition, rather than mislabelling that healthy cache as a failure.
      await openPair("2", "1");
      assert.match(await mapping.locator("[data-mapping-pair]").innerText(), /A rev 2 \/ B rev 1/);
      assert.equal(await mapping.locator('[data-mapping-kind="added"] [data-mapping-group]').getAttribute("data-mapping-group"), "provider:removed");
      assert.equal(await mapping.locator('[data-mapping-kind="removed"] [data-mapping-group]').getAttribute("data-mapping-group"), "provider:added");
      const previous = (await inspectMounts()).map(mount => mount.nodes.map(node => node.id)), after = (await logRows()).length;
      const before = requests("design.listRevisions").length;
      await control({ action: "mode", mode: "http-500", method: "design.listRevisions" });
      await command("history", "back");
      await until(() => requests("design.listRevisions").length > before, "Actual unavailable historical catalogue");
      await page.waitForFunction(() => document.getElementById("statusBar")?.textContent.includes("Historical snapshots are unavailable; previous view retained"));
      const details = await expandedLog("provider.unreachable", after);
      assert.equal(details.providerMethod, "design.listRevisions"); assert.ok(details.error?.stack);
      await control({ action: "mode", mode: "normal" }); await closeLog(); await showMapping(); await settled();
      assert.deepEqual((await inspectMounts()).map(mount => mount.nodes.map(node => node.id)), previous);
      headers = await page.locator("#compareMount .compare-side > header").allTextContents();
      assert.match(headers[0], /mapping_top.*rev 2/); assert.match(headers[1], /mapping_top.*rev 1/);
      await command("history", "back"); await command("design", "info");
      await until(() => rootsMatch(restructured), "Recovered historical source pair and roots", 60000); await settled();
      headers = await page.locator("#compareMount .compare-side > header").allTextContents();
      assert.match(headers[0], /mapping_top.*rev 1/); assert.match(headers[1], /mapping_top.*rev 2/);
      return { historicalScopes: [1, 2], backForward: true, unavailableCatalogueRetainsPair: true, originalFailure: true };
    });

    await stage("each snapshot retains its own source identity and timing", async () => {
      await page.locator("#wholeViewButton").click(); await settled();
      const selected = [];
      for (const [side, revision] of [["A", 1], ["B", 2]]) {
        await command("compare", "side", side);
        const info = await command("design", "info"); assert.equal(info.sourceRevision, revision); assert.equal(info.moduleName, "mapping_top");
        const record = (await command("selection", "set", "cell:keep", "--side", side)).selection;
        assert.equal(record.documentId, info.documentId); assert.equal(record.moduleName, "mapping_top");
        assert.equal(record.name, "keep"); assert.equal(record.sourceRevision, revision); assert.deepEqual(record.occurrencePath, []); selected.push(record);
        assert.deepEqual((await command("selection", "set", JSON.stringify(record), "--side", side)).selection, record);
        const timing = await command("timing", "show", "keep/Y", "--side", side);
        assert.ok(timing.some(row => row.slack === (revision === 1 ? -0.12 : 0.04)));
      }
      assert.notEqual(selected[0].documentId, selected[1].documentId);
      return { independentDocuments: true, sourceRevisions: [1, 2], timingSlacks: [-0.12, 0.04] };
    });

    await stage("cancelled candidate keeps the active snapshot pair", async () => {
      const previous = await inspectMounts(), before = requests("design.getModuleGraph").length;
      await control({ action: "mode", mode: "slow", method: "design.getModuleGraph", delayMs: 2000 });
      await snapshotDialog(); await selectPair(); await dialog.locator("[data-snapshot-compare]").click();
      await until(() => requests("design.getModuleGraph").length > before, "Pending real snapshot query");
      await dialog.locator("[data-snapshot-cancel]").click();
      await page.waitForFunction(() => document.querySelector('[aria-label="Live Snapshot Compare"]')?.getAttribute("aria-busy") === "false");
      assert.match(await dialog.locator("[data-snapshot-status]").innerText(), /Cancelled; previous view retained/);
      await closeDialog(); await control({ action: "mode", mode: "normal" }); await settled();
      assert.deepEqual(await inspectMounts(), previous);
      assert.match(await mapping.locator("[data-mapping-source]").innerText(), /Provider Mapping/);
      return { retainedPair: true, realPendingHttp: true };
    });

    await stage("mixed revision pages block Compare and leave the selected pair available for reload", async () => {
      const previous = await inspectMounts();
      const compare = dialog.locator("[data-snapshot-compare]");
      await control({ action: "mode", mode: "changed-catalogue", method: "design.listRevisions" });
      await snapshotDialog();
      assert.equal(await compare.isDisabled(), true);
      await dialog.locator("[data-snapshot-more]").click();
      await dialog.locator("[data-snapshot-status]").filter({ hasText: "Reload revisions" }).waitFor();
      assert.equal(await compare.isDisabled(), true);
      assert.equal(await dialog.locator("[data-snapshot-more]").isVisible(), false);
      await control({ action: "mode", mode: "normal" });
      await dialog.locator("[data-snapshot-reload]").click();
      await dialog.locator("[data-snapshot-compare]:enabled").waitFor();
      assert.deepEqual(await dialog.locator("select").evaluateAll(nodes => nodes.map(node => node.value)), ["1", "2"]);
      await closeDialog();
      const code = "compare.snapshot-catalogue-changed", details = await expandedLog(code);
      assert.equal(details.operation, "compare.snapshot.list");
      assert.deepEqual([details.designId, details.fromRevision, details.toRevision], ["mock-chip", 1, 2]);
      assert.equal(details.error.code, code);
      assert.ok(details.error.stack);
      const jsonl = await download(page.locator("#exportProcessLogButton"));
      const matching = jsonl.trim().split(/\r?\n/).map(JSON.parse).filter(row => row.details?.code === code);
      assert.deepEqual(matching.map(row => row.details), [details]);
      await closeLog(); await showMapping(); await settled();
      assert.deepEqual(await inspectMounts(), previous);
      return { changedCatalogue: true, selectionsRecovered: true, originalFailure: true };
    });

    await stage("JSON mapping validation warns and falls back without replacing either source", async () => {
      const previous = (await inspectMounts()).map(mount => mount.nodes.map(node => node.id));
      const input = mapping.locator("[data-mapping-import]"), diagnostics = [];
      async function importJson(value) {
        await showMapping();
        await input.setInputFiles({ name: "mapping.json", mimeType: "application/json", buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });
        await page.waitForFunction(() => document.querySelector("[data-mapping-import]")?.disabled === false);
      }
      // Exercise all three visual channels on the same real timing record.
      // Only the imported mapping changes. Both provider snapshots stay intact.
      const overlap = structuredClone(originalMapping);
      const keep = overlap.groups.find(group => group.id === "stable-keep");
      const replaced = overlap.groups.find(group => group.id === "replaced");
      // Map A's timed BUF to B's INV. An unchanged BUF pair is not a replacement.
      [keep.from, replaced.from] = [replaced.from, keep.from];
      await importJson(overlap);
      await until(async () => (await mapping.locator("[data-mapping-source]").innerText()).includes("JSON Mapping（"), "JSON mapping provenance");
      await command("selection", "set", "cell:keep", "--side", "A");
      await page.locator("#fitButton").click(); await settled();
      const scale = (await inspectMounts())[0].projectionScale;
      if (scale < 0.8) await command("viewport", "zoom", String(0.8 / scale), "--side", "A");
      await settled();
      const active = page.locator('#leftSchematicMount [data-node-id="cell:keep"].is-selected.is-mapping-replaced.timing-critical');
      await active.waitFor();
      const overlay = await active.evaluate(node => {
        const shape = getComputedStyle(node.querySelector(".node-shape"));
        const outline = getComputedStyle(node.querySelector(".node-selection-outline"));
        const badge = node.querySelector(".timing-badge");
        return { dash: shape.strokeDasharray, mappingWidth: parseFloat(shape.strokeWidth),
          selectionWidth: parseFloat(outline.strokeWidth), selection: outline.visibility,
          badge: badge?.getBoundingClientRect().width > 0 ? badge.textContent : "" };
      });
      assert.notEqual(overlay.dash, "none");
      assert.equal(overlay.selection, "visible");
      assert.ok(overlay.mappingWidth > overlay.selectionWidth, "Change pattern stays visible behind selection");
      assert.match(overlay.badge, /!.*-0\.120 ns/);
      await page.screenshot({ path: join(dir, "mapping-selected-timing.png") });
      await importJson(originalMapping);
      await page.locator('#leftSchematicMount [data-node-id="cell:keep"].is-mapping-replaced').waitFor({ state: "detached" });
      const invalid = structuredClone(originalMapping), missing = invalid.groups.find(group => group.id === "rewired");
      missing.to[0].canonicalId = "missing-source-cell";
      let after = (await logRows()).length; await importJson(invalid);
      const partial = await expandedLog("compare.mapping-partial", after); diagnostics.push(partial);
      assert.equal(partial.operation, "compare.mapping"); assert.equal(partial.reason, "invalid-or-overlapping-groups");
      assert.equal(partial.fromRevision, 1); assert.equal(partial.toRevision, 2); assert.equal(partial.invalidGroupCount, 1);
      await closeLog(); await showMapping();
      assert.match(await mapping.locator("[data-mapping-source]").innerText(), /JSON Mapping \+ Structural heuristics/);
      const stale = structuredClone(originalMapping); stale.from.sourceRevision = 99;
      after = (await logRows()).length; await importJson(stale);
      const staleDetails = await expandedLog("compare.mapping-partial", after); diagnostics.push(staleDetails);
      assert.equal(staleDetails.reason, "snapshot-scope-mismatch");
      await closeLog(); await showMapping();
      assert.match(await mapping.locator("[data-mapping-source]").innerText(), /JSON Mapping unavailable; Structural heuristics/);
      after = (await logRows()).length; await importJson({ ...originalMapping, version: 2 });
      const version = await expandedLog("compare.mapping-partial", after); diagnostics.push(version);
      assert.equal(version.operation, "compare.mapping.import"); assert.equal(version.error.name, "ProviderSnapshotError");
      assert.ok(version.error.stack); assert.match(version.error.message, /unsupported mapping version/); await closeLog();
      after = (await logRows()).length;
      await importJson(`{"PRIVATE_MAPPING_JSON_BODY ${token} ${pair}": invalid`);
      const malformed = await expandedLog("compare.mapping-partial", after); diagnostics.push(malformed);
      assert.equal(malformed.operation, "compare.mapping.import"); assert.equal(malformed.error.cause.name, "SyntaxError");
      assert.equal(malformed.error.cause.code, "compare.mapping-json-invalid"); assert.ok(malformed.error.cause.stack);
      assert.ok(!JSON.stringify(malformed).includes("PRIVATE_MAPPING_JSON_BODY"));
      const jsonl = await download(page.locator("#exportProcessLogButton"));
      const rows = jsonl.split("\n").filter(Boolean).map(JSON.parse);
      for (const details of diagnostics) assert.ok(rows.some(row => JSON.stringify(row.details) === JSON.stringify(details)));
      const warnings = rows.filter(row => row.details?.code === "compare.mapping-partial");
      assert.equal(warnings.length, 4); assert.ok(warnings.every(row => row.level === "warning"));
      assert.equal(rows.filter(row => row.details?.code === "provider.unreachable").length, 1, "One unavailable catalogue is reported once");
      assert.ok(!rows.some(row => ["error", "warning"].includes(row.level) &&
        (row.details?.code === "CANCELLED" || row.details?.error?.name === "AbortError")), "Expected cancellation is quiet");
      for (const privateText of [token, pair, "Bearer ", "PRIVATE_MAPPING_JSON_BODY"]) assert.ok(!jsonl.includes(privateText));
      await writeFile(join(dir, "process-log.jsonl"), jsonl); await closeLog();
      assert.deepEqual((await inspectMounts()).map(mount => mount.nodes.map(node => node.id)), previous);
      await importJson(originalMapping);
      await until(async () => (await mapping.locator("[data-mapping-source]").innerText()).includes("JSON Mapping（"), "Recovered JSON mapping provenance");
      return { jsonMapping: true, invalidReferenceWarnings: 1, staleScopeWarnings: 1, versionWarnings: 1, originalSyntaxErrors: 1, secrets: 0, sourceBodies: 0 };
    });

    await stage("leaving snapshots restores Single and ordinary Compare keeps its original controls", async () => {
      await page.locator("#compareButton").click(); await page.locator("#schematicMount").waitFor(); await settled(["schematicMount"]);
      const { documentVersion: _currentEpoch, ...source } = await command("design", "info");
      const { documentVersion: _previousEpoch, ...previousSource } = single;
      assert.deepEqual(source, previousSource); assert.deepEqual(await command("selection", "get"), singleSelection);
      const restored = (await inspectMounts(["schematicMount"]))[0].transform;
      for (const key of ["x", "y", "scale"]) assert.ok(Math.abs(restored[key] - singleCamera[key]) < 1e-8, `${key}: ${restored[key]} != ${singleCamera[key]}`);
      const previousViews = await Promise.all(["leftSchematicMount", "rightSchematicMount"].map(id =>
        page.locator("#" + id).evaluateHandle(mount => mount.firstChild)));
      await page.locator("#compareButton").click(); await page.locator("#compareMount").waitFor();
      await until(async () => (await Promise.all(previousViews.map(view => view.evaluate(node => !node?.isConnected)))).every(Boolean), "Ordinary Compare committed new presentations", 60000);
      for (const view of previousViews) await view.dispose(); await settled();
      assert.equal(await page.locator(".mapping-compare-panel").isVisible(), false);
      assert.equal(await page.locator("#applyCompareButton").isVisible(), true);
      // Wait for the broker to observe the new page context before sending a version-bound command.
      const ordinary = await command("design", "info");
      assert.equal(ordinary.mode, "Compare");
      assert.equal(ordinary.documentId, single.documentId);
      const status = await command("compare", "status"); assert.equal(status.active, true); assert.notEqual(status.applied.A, status.applied.B);
      assert.deepEqual(status.timing, { A: null, B: null }, "Pinned historical timing must not leak into ordinary Compare");
      assert.equal(await page.locator("#compareMount [data-mapping-change]").count(), 0);
      for (const side of ["A", "B"]) {
        await command("compare", "side", side);
        const info = await command("design", "info"); assert.equal(info.documentId, single.documentId); assert.equal(info.sourceRevision, 1);
      }
      await page.locator("#compareButton").click(); await settled(["schematicMount"]);
      return { singleSourceSelectionCameraRetained: true, ordinaryCompareCompatible: true };
    });
  }
  assert.deepEqual(pageErrors, []); assert.deepEqual(sourceFiles, []);
  evidence.sourceFiles = sourceFiles.length;
  await writeFile(join(dir, "requests.json"), JSON.stringify(provider.requests(), null, 2));
  const suffix = lists ? "_lists" : process.env.NGB_MAPPING_EXPORT_ONLY === "1" ? "_export" : process.env.NGB_MAPPING_SMOKE === "1" ? "_smoke" : "";
  await writeFile(join(output, "mapping_compare_" + adapter + suffix + ".json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  failure = error;
  if (page) {
    try { await page.screenshot({ path: join(dir, "failure.png"), fullPage: false }); } catch {}
    try { if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") await page.locator("#toggleProcessLogButton").click({ timeout: 1000 }); } catch {}
    try { await writeFile(join(dir, "failure-log-details.json"), JSON.stringify(await logRows(), null, 2)); } catch {}
    try { await writeFile(join(dir, "failure-browser.json"), JSON.stringify({ pageErrors, mounts: await inspectMounts(),
      dom: await page.evaluate(() => ({ status: document.querySelector("#statusBar")?.textContent,
        snapshot: document.querySelector('[aria-label="Live Snapshot Compare"]')?.textContent,
        mapping: document.querySelector(".mapping-compare-panel")?.textContent,
        headers: [...document.querySelectorAll(".compare-side")].map(side => side.textContent.slice(0,1024)) })) }, null, 2)); } catch {}
  }
  try { await writeFile(join(dir, "requests.json"), JSON.stringify(provider.requests(), null, 2)); } catch {}
} finally {
  const cleanup = await Promise.allSettled([closeBrowserTestResources({ browser, server: launcher }), provider.close()]);
  const errors = cleanup.filter(result => result.status === "rejected").map(result => result.reason);
  if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "Mapping Compare test/cleanup failed");
}
if (failure) throw failure;
