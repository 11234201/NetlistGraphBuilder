// A real C++ Provider and real owner selections inside one Yosys interpreter.
// Only fixed synchronization words go into stdin. Browser text is never evaluated.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const base = join(root, "dc_runs", "yosys_cpp_tcl");
await mkdir(base, { recursive: true });
const dir = await mkdtemp(join(base, "run-"));
await copyFile(join(root, "examples/yosys_adapter/edge_cases.v"), join(dir, "sample.v"));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const token = randomBytes(32).toString("hex");
const owner = spawn(process.env.NGB_YOSYS_BINARY || "yosys", ["-Q", "-T", "-m",
  resolve(process.env.NGB_YOSYS_PLUGIN || "dc_runs/yosys_cpp_build/ngb_provider.so"),
  "-c", join(root, "tests/e2e/yosys_cpp_shell.tcl")], {
  cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: {
    ...process.env, NGB_PROVIDER_TOKEN: token, NGB_LOG_DIR: join(dir, "logs"),
    NGB_TEST_HELPER: join(root, "tools/eda/ngb.tcl"),
    NGB_NATIVE_BINARY: resolve(process.argv[2] || "dc_runs/ngb_native/ngb")
  }
});
const exited = once(owner, "close");
void exited.catch(() => {});
const lines = createInterface({ input: owner.stdout })[Symbol.asyncIterator]();
let browser, stage = "start", transportError, leaked = false, tail = "";
owner.stdin.on("error", error => { transportError = error; });
owner.stderr.on("data", chunk => {
  tail += chunk;
  leaked ||= tail.includes(token);
  tail = tail.slice(1 - token.length);
});
async function expectLine(wanted) {
  stage = wanted;
  return withBrowserTestTimeout(async () => {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw transportError || new Error("Owner stopped before handshake");
      assert.ok(!value.includes(token), "Provider secret escaped");
      if (value.startsWith("Open workbench: ") && wanted === "pair") {
        const url = new URL(value.slice("Open workbench: ".length));
        assert.ok(url.hostname === "127.0.0.1" && url.protocol === "http:" && url.hash.startsWith("#ngb="));
        return url.href;
      }
      if (!value.startsWith("CPP_TCL ")) continue;
      if (/^CPP_TCL failed [a-z_-]{1,48}$/.test(value)) {
        stage = value.split(" ")[2];
        throw new Error("Owner assertion failed");
      }
      assert.equal(value, "CPP_TCL " + wanted);
      return;
    }
  }, 30000, "C++ Tcl handshake");
}
try {
  const url = await expectLine("pair");
  stage = "browser";
  browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const cell = name => page.locator('#schematicMount [data-node-id="cell:' + name + '"] .node-shape').first();
  const displayed = text => page.waitForFunction(value =>
    document.querySelector(".live-provider-revision")?.textContent.includes(value), text);
  async function click(name) {
    await expectLine("click " + name);
    await cell(name).click();
    await expectLine("selected " + name);
  }
  await page.goto(url);
  await displayed("displayed rev 1");
  await cell("u_repeat").waitFor();
  owner.stdin.write("focus\n");
  await expectLine("focused");
  await cell("u_left").waitFor();
  await cell("u_repeat").waitFor({ state: "detached" });
  owner.stdin.write("whole\n");
  await click("u_left");
  await expectLine("stale-rejected");
  await displayed("revision 2 available");
  await displayed("displayed rev 1");
  await page.getByRole("button", { name: "Refresh design", exact: true }).click();
  await displayed("displayed rev 2");
  owner.stdin.write("refreshed\n");
  await click("u_repeat");
  await expectLine("stopped");
  assert.deepEqual(await withBrowserTestTimeout(() => exited, 10000, "Yosys exit"), [0, null]);
  assert.ok(!(await readdir(dir)).includes("ngb.state"));
  assert.deepEqual(errors, []);
  assert.ok(!leaked && !transportError);
} catch (error) {
  // Browser exceptions may contain a private pairing URL. Keep the stage and
  // error class for portable diagnostics, never the command stream or URL.
  console.error(JSON.stringify({ operation: "yosys.cpp-tcl", code: "integration.failed", stage,
    error: { name: error.name, code: error.code } }));
  process.exitCode = 1;
} finally {
  owner.stdin.end();
  await closeBrowserTestResources({ browser, server: owner });
}
if (!process.exitCode) console.log("C++ + embedded Tcl + native NGB: focus, two SSE selections, native readback, scope rejection, stale, refresh and stop passed");
