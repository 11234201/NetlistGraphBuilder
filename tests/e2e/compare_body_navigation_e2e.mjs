import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runBrowserTest } from "./browser_test_session.mjs";
import { importDesign, readFailureLog } from "./inspector_test_helpers.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
await mkdir(join(root, "dc_runs"), { recursive: true });
const scratch = await mkdtemp(join(root, "dc_runs", "compare-body-"));
const stateFile = join(scratch, "host.state");
const launcher = join(root, "tools", "serve.mjs");
const env = { ...process.env, NGB_LOG_DIR: join(scratch, "logs") };
const design = `module top(input a,output y,z);
  mid left(.a(a),.y(y)); mid right(.a(a),.y(z)); endmodule
module mid(input a,output y); BUF foo(.A(a),.Y(y)); endmodule
module reference(input a,output y); BUF peer(.A(a),.Y(y)); endmodule`;

async function command(page, ...args) {
  const label = await page.locator("#remotePageLabel").innerText();
  const { stdout } = await promisify(execFile)(process.execPath,
    [launcher, "cmd", "--state-file", stateFile, "--page", label, ...args], { env, timeout: 15000 })
    .catch(error => { if (error.code === 1 && error.stdout) return error; throw error; });
  return JSON.parse(stdout);
}

function createServer() {
  const server = spawn(process.execPath, [launcher, "start", "--no-open", "--no-interactive", "--port", "0",
    "--state-file", stateFile, "--browse-root", scratch], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  server.stdout.on("data", chunk => {
    output += chunk;
    while (output.includes("\n")) {
      const end = output.indexOf("\n"), line = output.slice(0, end);
      output = output.slice(end + 1);
      const entry = JSON.parse(line);
      if (entry.event === "ready") server.pairUrl = entry.pairUrl;
    }
  });
  return server;
}

async function bodyPoint(mount, id) {
  return mount.evaluate((element, target) => {
    const state = element.__ngbViewportInspect?.();
    if (state?.backend === "svg") {
      const shape = element.querySelector('[data-node-id="' + target + '"] .node-shape');
      if (!shape) return null;
      const { x, y, width, height } = shape.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }
    const area = element.getBoundingClientRect(), hits = [];
    for (let x = area.left + 5; x < area.right; x += 8) {
      for (let y = area.top + 5; y < area.bottom; y += 8) {
        const hit = state?.hitTest(x, y);
        if (hit?.nodeId === target && hit.kind !== "pin") hits.push({ x, y });
      }
    }
    return hits[Math.floor(hits.length / 2)] || null;
  }, id);
}

async function run(page, backend, side) {
  const remoteSide = side === "left" ? "A" : "B";
  const opposite = side === "left" ? "right" : "left";
  const mount = page.locator("#" + side + "SchematicMount"), peer = page.locator("#" + opposite + "SchematicMount");
  const picker = page.locator("#" + side + "ModuleSelect"), other = page.locator("#" + opposite + "ModuleSelect");
  const header = page.locator('[data-compare-side="' + side + '"] > header');
  const waitModule = async (name, id) => {
    await header.filter({ hasText: name }).waitFor();
    await page.waitForFunction(({ side, backend, name }) => {
      const state = document.querySelector("#" + side + "SchematicMount").__ngbViewportInspect?.();
      return document.querySelector("#" + side + "ModuleSelect").value === name && state?.backend === backend && !state.painting;
    }, { side, backend, name });
    assert.equal(await picker.inputValue(), name);
    assert.equal(await other.inputValue(), "reference");
    assert.ok(await bodyPoint(mount, id), id + " must be visible");
    assert.ok(await bodyPoint(peer, "cell:peer"));
  };
  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor();
  await picker.selectOption("top");
  await other.selectOption("reference");
  await page.locator("#applyCompareButton").click();
  await page.locator('[data-compare-side="' + opposite + '"] > header').filter({ hasText: "reference" }).waitFor();
  await waitModule("top", "cell:left");
  const enter = async name => {
    const peerNode = await peer.locator(backend === "svg" ? "svg" : "canvas").first().elementHandle();
    const previous = await bodyPoint(peer, "cell:peer");
    const point = await bodyPoint(mount, "cell:" + name);
    await page.mouse.dblclick(point.x, point.y);
    await waitModule("mid", "cell:foo");
    assert.match(await header.innerText(), new RegExp("top / " + name));
    assert.equal(await peerNode.evaluate(el => el.isConnected), true);
    assert.deepEqual(await bodyPoint(peer, "cell:peer"), previous);
  };
  await enter("left");
  const result = await command(page, "search", "find", "foo");
  assert.equal(result.status, "committed", JSON.stringify(result));
  const hit = result.result.find(item => item.side === remoteSide && item.kind === "instance");
  assert.deepEqual(hit.occurrencePath, ["left"]);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitModule("top", "cell:left");
  await enter("right");
  const stale = await command(page, "search", "open", JSON.stringify(hit));
  assert.equal(stale.error?.code, "STALE_REFERENCE", JSON.stringify(stale));
  const fresh = await command(page, "search", "find", "foo");
  const opened = await command(page, "search", "open", fresh.result[0].id);
  assert.equal(opened.status, "committed", JSON.stringify(opened));
  assert.deepEqual(opened.result.selection.occurrencePath, ["right"]);
  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#moduleHierarchyCurrent").innerText(), "top");
  assert.ok(await bodyPoint(page.locator("#schematicMount"), "cell:left"));
}

async function remoteAttachments(page) {
  // A local return to Single can precede the broker's next context update.
  const active = await command(page, "design", "info");
  assert.equal(active.result?.mode, "Single", JSON.stringify(active));
  const current = join(scratch, "current.json"), next = join(scratch, "new.json");
  const sample = slack => JSON.stringify({module:"top", points:{"left/y":{slack}}});
  await writeFile(current, sample(-1));
  await writeFile(next, sample(-9));
  const opened = await command(page, "files", "import", current);
  assert.equal(opened.status, "committed", JSON.stringify(opened));
  const timing = async () => (await command(page, "timing", "show", "left/y")).result;
  const before = await timing();
  assert.equal(before[0].slack, -1);
  const svg = await page.locator("#schematicMount svg").elementHandle();
  const receipt = await command(page, "files", "import", join(scratch, "missing.blif"), next);
  assert.equal(receipt.error?.code, "IMPORT_FAILED", JSON.stringify(receipt));
  assert.deepEqual(receipt.error.files.map(file => file.status), ["failed", "skipped"]);
  assert.ok(await svg.evaluate(node => node.isConnected));
  assert.deepEqual(await timing(), before);
}

async function remotePort(page) {
  const padding = Array.from({ length: 510 }, (_, i) => `wire n${i}; BUF u${i}(.A(spare),.Y(n${i}));`).join("\n");
  await importDesign(page, "ports.v", `module large(input a, spare, output probe_out);
    BUF first(.A(a),.Y(probe_out)); ${padding} endmodule
    module peer(input x, output y); BUF untouched(.A(x),.Y(y)); endmodule`);
  await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent === "large");
  const compare = await command(page, "compare", "enter");
  assert.equal(compare.status, "committed", JSON.stringify(compare));
  const left = page.locator("#leftSchematicMount");
  await page.locator('#rightSchematicMount [data-node-id="cell:untouched"]').waitFor();
  assert.equal(await left.locator('[data-port-name="probe_out"]').count(), 0);
  const found = await command(page, "search", "find", "probe_out");
  assert.equal(found.status, "committed", JSON.stringify(found));
  const hit = found.result.find(row => row.side === "A" && row.kind === "port");
  const opened = await command(page, "search", "open", hit.id);
  assert.equal(opened.status, "committed", JSON.stringify(opened));
  assert.equal(opened.result.selection?.id, "output:probe_out");
  await left.locator('[data-port-name="probe_out"].is-selected').waitFor();
  await left.locator('[data-node-id="cell:first"]').waitFor();
  assert.equal(await left.locator('[data-node-id="cell:u509"]').count(), 0);
}

let server;
await runBrowserTest(async ({ browser }) => {
  for (const backend of ["svg", "canvas"]) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const entry = new URL(server.pairUrl);
    entry.searchParams.set("renderer", backend);
    await page.goto(entry.href);
    await page.locator("#remotePageLabel").waitFor();
    await importDesign(page, "body.v", design);
    await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent === "top");
    for (const side of ["left", "right"]) await run(page, backend, side);
    const { visible, entries } = await readFailureLog(page, "error", "Search again in the applied Compare modules", 2);
    assert.deepEqual(entries.filter(item => item.details?.code === "STALE_REFERENCE").map(item => item.details), visible);
    assert.ok(visible.every(item => item.operation === "search open" && item.requestId && item.error?.stack));
    if (backend === "svg") {
      await remoteAttachments(page);
      await remotePort(page);
    }
    assert.deepEqual(errors, []);
    console.log(backend, "Compare body navigation and scoped command receipts passed");
    await page.close();
  }
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH,
  createServer: () => (server = createServer()) });
