// Usage: node tests/e2e/offline_worker_smoke.mjs <extracted Windows package directory>
// On Linux use the exact HTTP server and browser files shipped in app/.
// On Windows pass NGB_RELEASE_EXE to exercise the packaged launcher as well.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildModuleGraph, readModuleSources } from "../../tools/module_graph.mjs";
import { createOfflineReleaseTestServer, runBrowserTest } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
assert.ok(process.argv[2], "Pass the extracted package directory");
const directory = resolve(process.argv[2]), app = join(directory, "app");
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const { graph, diagnostics } = buildModuleGraph(readModuleSources(join(root, "src")));
assert.deepEqual(diagnostics, []);
const workers = [...new Set([...graph.values()].flat()
  .filter(edge => edge.kind === "worker entry").map(edge => "src/" + edge.target))].sort();
for (const expected of [
  "app/workspace_compute_controller.js", "app/show_path_worker.js",
  "domains/netlist/parse_worker.js", "domains/aig/parse_worker.js",
  "domains/netlist/golden_export_worker.js", "platform/elk_worker.js"
]) assert.ok(workers.includes("src/" + expected), "Missing Worker dependency: " + expected);
async function matches(relative, packaged) {
  const read = async file => (await readFile(file, "utf8")).replaceAll("\r\n", "\n");
  assert.ok(await read(join(root, relative)) === await read(packaged), "Missing or stale packaged asset: " + relative);
}
for (const name of [...workers, "vendor/elkjs-0.11.1/lib/elk.bundled.js"]) await matches(name, join(app, name));
await matches("vendor/elkjs-0.11.1/LICENSE.md", join(directory, "ELKJS-LICENSE.md"));

const createServer = createOfflineReleaseTestServer() || (() =>
  spawn(process.env.NGB_PYTHON || "python3", ["-B", "tools/serve.py", "--no-open", "--port", "0"],
    { cwd: app, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
await runBrowserTest(async ({ browser, url }) => {
  const origin = new URL(url).origin;
  const external = [], errors = [], requests = new Set();
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: true });
  await context.route("**/*", route => {
    const target = new URL(route.request().url());
    if (target.origin !== origin) {
      external.push(target.origin);
      return route.abort();
    }
    requests.add(target.pathname);
    return route.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(url);
    const mount = page.locator("#schematicMount");
    await mount.locator("svg").waitFor();
    for (const worker of workers) {
      const response = await context.request.get(new URL("/" + worker, origin).href);
      assert.equal(response.status(), 200, worker);
      assert.match(response.headers()["content-type"], /javascript/, worker);
    }
    await page.locator("#fileInput").setInputFiles({ name: "offline.v", mimeType: "text/plain",
      buffer: Buffer.from("module offline(input a,output y); BUF local_buf(.A(a),.Y(y)); endmodule") });
    await mount.locator('[data-node-id="cell:local_buf"]').waitFor();
    const previous = await mount.locator("svg").elementHandle();
    const picker = page.locator("#layoutProviderSelect");
    for (const menu of await picker.locator("xpath=ancestor::details").all()) {
      if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
    }
    await picker.selectOption("elk-layered");
    await page.waitForFunction(old => !old.isConnected, previous);
    await previous.dispose();
    assert.equal(await picker.inputValue(), "elk-layered");
    const pending = page.waitForEvent("download");
    await page.locator("#saveGoldenButton").evaluate(button => button.click());
    const golden = JSON.parse(await readFile(await (await pending).path(), "utf8"));
    assert.equal(golden.moduleName, "offline");
    await page.locator("#aigFileInput").setInputFiles({ name: "offline.blif", mimeType: "text/plain",
      buffer: Buffer.from(".model offline\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n") });
    await mount.locator("[data-aig-node]").first().waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    if (await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded") !== "true") {
      await page.locator("#toggleProcessLogButton").click();
    }
    assert.equal(await page.locator("#processLogList li.level-error").count(), 0);
    console.log(JSON.stringify({ workers, localRequests: requests.size, external, elk: true, golden: true, aig: true }));
  } finally { await context.close(); }
}, { root: app, chromium, executablePath: process.env.NGB_CHROME, createServer });
