import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runBrowserTest } from "./browser_test_session.mjs";
import { importDesign, readFailureLog } from "./inspector_test_helpers.mjs";
import { verifyPathAndBatch } from "./path_and_batch_cases.mjs";
import { verifyOccurrenceAppend } from "./compare_occurrence_append.mjs";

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

async function bodyPoint(mount, id, pin = null) {
  return mount.evaluate((element, { target, pin }) => {
    const state = element.__ngbViewportInspect?.();
    if (state?.backend === "svg") {
      const shape = element.querySelector('[data-node-id="' + target + '"] ' +
        (pin ? 'circle[data-pin-name="' + pin + '"]' : '.node-shape'));
      if (!shape) return null;
      const { x, y, width, height } = shape.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }
    const area = element.getBoundingClientRect(), hits = [];
    for (let x = area.left + 5; x < area.right; x += pin ? 4 : 8) {
      for (let y = area.top + 5; y < area.bottom; y += pin ? 4 : 8) {
        const hit = state?.hitTest(x, y);
        if (hit?.nodeId === target && (pin ? hit.kind === "pin" && hit.pinName === pin : hit.kind !== "pin")) hits.push({ x, y });
      }
    }
    return hits[Math.floor(hits.length / 2)] || null;
  }, { target: id, pin });
}

async function parentPin(page) {
  await importDesign(page, "parents.v", `module mid(input a,output y); leaf g(.a(a),.y(y)); endmodule
    module leaf(input a,output y); BUF w(.A(a),.Y(y)); endmodule
    module top(input a,output y,z); mid first(.a(a),.y(y)); mid last(.a(a),.y(z)); endmodule
    module reference(input a,output y); BUF kept(.A(a),.Y(y)); endmodule`);
  await page.locator("#statusBar").filter({ hasText: "Loaded parents.v" }).waitFor();
  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("mid");
  await page.locator("#rightModuleSelect").selectOption("reference");
  await page.locator("#applyCompareButton").click();
  await page.locator('[data-compare-side="right"] > header').filter({ hasText: "reference" }).waitFor();
  const mount = page.locator("#leftSchematicMount"), peer = page.locator("#rightSchematicMount");
  const header = page.locator('[data-compare-side="left"] > header');
  const before = await bodyPoint(peer, "cell:kept");
  assert.ok(before);
  const point = await bodyPoint(mount, "cell:g", "a");
  assert.ok(point);
  await page.mouse.dblclick(point.x, point.y);
  const dialog = page.getByRole("dialog", { name: "Choose a parent occurrence" });
  await dialog.getByRole("button", { name: "top / last" }).click();
  await header.filter({ hasText: "top / last / g" }).waitFor();
  assert.ok(await bodyPoint(mount, "cell:w"));
  assert.deepEqual(await bodyPoint(peer, "cell:kept"), before);
  await page.keyboard.press("Alt+ArrowLeft");
  await header.filter({ hasText: "mid" }).waitFor();
  assert.ok(await bodyPoint(mount, "cell:g"));
  await page.locator("#compareButton").click();
  await page.locator("#compareMount").waitFor({ state: "hidden" });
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

async function committed(page, ...args) {
  const receipt = await command(page, ...args);
  assert.equal(receipt.status, "committed", JSON.stringify(receipt.error));
  return receipt.result;
}

async function remoteIdentity(page) {
  await importDesign(page, "escaped.v", String.raw`module A(input i,output o); BUF \B:u (.A(i),.Z(o)); endmodule
    module \A:B (input i,output o); BUF u(.A(i),.Z(o)); endmodule`);
  await page.locator("#statusBar").filter({ hasText: "Loaded escaped.v" }).waitFor();
  const hits = (await committed(page, "search", "find", "u")).filter(row => row.kind === "instance");
  assert.equal(new Set(hits.map(hit => hit.id)).size, 2);
  assert.equal((await command(page, "search", "open", "cell:A:B:u")).error?.code, "AMBIGUOUS_OBJECT");
  for (const hit of hits) {
    const opened = await committed(page, "search", "open", hit.id);
    assert.equal(opened.moduleName, hit.moduleName);
    assert.equal(opened.selection.name, hit.target.name);
  }
  const { visible, entries } = await readFailureLog(page, "error", "Ambiguous search ID", 1);
  assert.deepEqual(entries.filter(item => item.details?.code === "AMBIGUOUS_OBJECT").map(item => item.details), visible);
  assert.ok(visible[0].operation === "search open" && visible[0].error?.stack);
  await importDesign(page, "prefix.v", String.raw`module T(input i,output o); wire w;
    BUF u(.A(i),.Z(w)); BUF \cell:u (.A(w),.Z(o)); endmodule
    module peer(input i, output o); BUF peer_u(.A(i),.Z(o)); endmodule`);
  await page.locator("#statusBar").filter({ hasText: "Loaded prefix.v" }).waitFor();
  await committed(page, "compare", "enter");
  const [hit] = await committed(page, "search", "find", "cell:u");
  for (const key of [hit.id, "cell:T:cell:u"]) {
    const { selection } = await committed(page, "search", "open", key);
    assert.equal(selection.id, "cell:cell:u");
    assert.deepEqual((await committed(page, "selection", "get", "--side", "A")).selection, selection);
    assert.equal((await committed(page, "inspect", "show", "--side", "A")).object.name, "cell:u");
    await page.locator('#leftSchematicMount [data-node-id="cell:cell:u"].is-selected').waitFor();
    await committed(page, "selection", "set", "cell:u", "--side", "A");
    assert.deepEqual((await committed(page, "selection", "set", JSON.stringify(selection), "--side", "A")).selection, selection);
  }
  await committed(page, "compare", "exit");
}

async function synchronizedCapacity(page) {
  const ids = Array.from({ length: 32 }, (_, index) => "u" + index);
  const cells = ids.map(id => `wire w${id}; BUF ${id}(.A(a),.Y(w${id}));`).join("\n");
  await importDesign(page, "full.v", `module A(input a,output y,z);
    BUF x(.A(a),.Y(y)); BUF local(.A(a),.Y(z)); endmodule
    module B(input a,output y); BUF x(.A(a),.Y(y)); ${cells} endmodule`);
  await page.locator("#statusBar").filter({ hasText: "Loaded full.v" }).waitFor();
  const run = (...args) => committed(page, ...args);
  const roots = async side => run("focus", "list", "--side", side);
  await run("compare", "enter");
  await run("compare", "sync-roots", "off");
  await run("focus", "replace", ...ids.map(id => "cell:" + id), "--side", "B");
  await run("compare", "sync-roots", "on");
  await run("selection", "set", "cell:x", "--side", "A");
  const left = await roots("A"), right = await roots("B");
  assert.equal(left.roots.length, 0);
  assert.equal(right.roots.length, 32);
  await page.locator("#addFocusedRootButton").click();
  await page.locator("#statusBar").filter({ hasText: "Focused root limit reached on Compare B" }).waitFor();
  const failed = await command(page, "focus", "add", "cell:local", "cell:x", "--side", "A");
  assert.equal(failed.error?.code, "FOCUS_LIMIT", JSON.stringify(failed));
  assert.match(failed.error.message, /Compare B/);
  assert.deepEqual(await roots("A"), left);
  assert.deepEqual(await roots("B"), right);
  const { visible, entries } = await readFailureLog(page, "error", "Focused root limit reached on Compare B", 1);
  assert.deepEqual(entries.filter(entry => entry.details?.code === "FOCUS_LIMIT").map(entry => entry.details), visible);
  assert.ok(visible[0].operation === "focus add" && visible[0].error?.stack);
  await run("compare", "exit");
}

async function remotePort(page) {
  const padding = Array.from({ length: 510 }, (_, i) => `wire n${i}; BUF u${i}(.A(spare),.Y(n${i}));`).join("\n");
  await importDesign(page, "ports.v", `module large(input a, spare, output probe_out);
    wire dangling; BUF first(.A(a),.Y(probe_out)); ${padding} endmodule
    module peer(input x, output y); BUF untouched(.A(x),.Y(y)); endmodule`);
  await page.waitForFunction(() => document.querySelector("#moduleHierarchyCurrent").textContent === "large");
  const compare = await command(page, "compare", "enter");
  assert.equal(compare.status, "committed", JSON.stringify(compare));
  const left = page.locator("#leftSchematicMount");
  await page.locator('#rightSchematicMount [data-node-id="cell:untouched"]').waitFor();
  assert.equal(await left.locator('[data-port-name="probe_out"]').count(), 0);
  const roots = () => committed(page, "focus", "list", "--side", "A");
  const [unused] = await committed(page, "search", "find", "dangling");
  assert.equal((await command(page, "search", "open", unused.id)).error?.code, "OBJECT_NOT_VISIBLE");
  for (const [name, kind, id, selector] of [
    ["first", "instance", "cell:first", '[data-node-id="cell:first"].is-selected'],
    ["probe_out", "net", "net:probe_out", '.edge.is-selected[data-net="probe_out"]']
  ]) {
    assert.deepEqual((await roots()).roots, []);
    const hit = (await committed(page, "search", "find", name)).find(row => row.kind === kind);
    const result = await committed(page, "search", "open", hit.id);
    assert.equal(result.selection?.id, id);
    assert.deepEqual((await roots()).roots, [id]);
    assert.ok(await left.locator(selector).count());
    assert.equal((await committed(page, "inspect", "show", "--side", "A")).object.id, id);
    await committed(page, "history", "back");
    assert.equal((await roots()).mode, "search-first");
    assert.equal(await left.locator(".node").count(), 0);
  }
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
      await verifyOccurrenceAppend(page, { command, committed, bodyPoint, scratch });
      await remoteIdentity(page);
      await synchronizedCapacity(page);
      await remotePort(page);
      await page.locator("#compareButton").click();
      await page.locator("#compareMount").waitFor({ state: "hidden" });
    }
    await parentPin(page);
    if (backend === "svg") await verifyPathAndBatch(page, command, scratch);
    assert.deepEqual(errors, []);
    console.log(backend, "Compare body navigation and scoped command receipts passed");
    await page.close();
  }
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH,
  createServer: () => (server = createServer()) });
