import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {chmod, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {closeBrowserTestResources, withBrowserTestTimeout} from "./browser_test_session.mjs";

assert.equal(process.platform, "linux", "Run the browser/permission regression on the Linux test server");
assert.notEqual(process.getuid(), 0, "Permission denial must be verified as an ordinary user");
const {chromium} = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const project = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const adapter = process.env.NGB_BROWSE_ADAPTER || "node";
const launchers = {
  node:[process.execPath, join(project, "tools/serve.mjs")],
  python:[process.env.NGB_PYTHON || "python3", join(project, "tools/serve.py")],
  elf:[process.env.NGB_NATIVE_BINARY || join(project, "build/native/ngb")]
};
assert.ok(launchers[adapter], "NGB_BROWSE_ADAPTER must be node, python or elf");
const base = process.env.NGB_BROWSE_TMPDIR || join(project, "dc_runs");
await mkdir(base, {recursive:true});
const dir = await mkdtemp(join(base, "browse-"));
const workspace = join(dir, "workspace"), data = join(dir, "data"), unreadable = join(dir, "denied");
await Promise.all([workspace, data, unreadable].map(path => mkdir(path)));
await writeFile(join(data, "top.v"), "module browse_top(input a, output y); BUF u_visible(.A(a), .Y(y)); endmodule\n");
await chmod(unreadable, 0);

async function verifySession(browser, restricted) {
  const [executable, ...prefix] = launchers[adapter];
  const label = restricted ? "restricted" : "default";
  const server = spawn(executable, [...prefix, "start", "--no-open", "--no-interactive", "--port", "0",
    "--state-file", join(dir, label + ".state"), ...(restricted ? ["--browse-root", workspace] : [])], {
    cwd:workspace, env:{...process.env, NGB_LOG_DIR:join(dir, label + "-logs")},
    stdio:["ignore", "pipe", "pipe"], windowsHide:true
  });
  const closed = once(server, "close"), lines = createInterface({input:server.stdout});
  let stderr = "", context;
  server.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  try {
    const ready = JSON.parse(await withBrowserTestTimeout(() => Promise.race([
      once(lines, "line").then(([line]) => line),
      closed.then(([code]) => { throw new Error("Server exited before ready: " + code + "\n" + stderr); })
    ]), 15000, adapter + " startup"));
    assert.equal(ready.event, "ready");
    context = await browser.newContext({viewport:{width:1500, height:1000}, acceptDownloads:true});
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(25000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(ready.pairUrl);
    await page.waitForFunction(() => /^p\d+$/.test(document.querySelector("#remotePageLabel")?.textContent));
    const pageId = await page.locator("#remotePageLabel").textContent();
    const picker = page.locator("dialog[open]").filter({has:page.locator("[data-roots]")});
    async function waitDirectory(path) {
      await page.waitForFunction(expected => {
        const dialog = document.querySelector("dialog[open] [data-roots]")?.closest("dialog");
        return dialog?.querySelector("[data-path]").value === expected &&
          dialog.querySelector("[data-list-region]").getAttribute("aria-busy") === "false" &&
          dialog.querySelector("[data-list-state]").dataset.state !== "error";
      }, path);
    }
    async function openPicker() {
      if (!await page.locator("#fileMenu").getAttribute("open")) {
        if (!await page.locator("#serverFiles").isVisible()) await page.locator("#fileMenu > summary").click();
      }
      await page.locator("#serverFiles").click();
      await waitDirectory(workspace);
    }
    async function editPath(path) {
      await picker.locator("[data-edit-path]").click();
      await picker.locator("[data-path]").fill(path);
      await picker.locator("[data-go]").click();
    }
    await openPicker();
    assert.equal(await picker.locator("[data-roots]").inputValue(), restricted ? workspace : "/");
    assert.equal(await picker.locator("[data-up]").isEnabled(), !restricted);
    if (!restricted) {
      await picker.locator("[data-up]").click();
      await waitDirectory(dir);
      await picker.getByRole("button", {name:"Open folder data", exact:true}).click();
      await waitDirectory(data);
      await picker.getByRole("checkbox", {name:"top.v", exact:true}).check();
      await picker.locator("[data-submit]").click();
      await picker.waitFor({state:"hidden"});
      await page.locator('#schematicMount [data-node-id="cell:u_visible"]').first().waitFor();
      await openPicker();
    }
    const forbidden = restricted ? data : unreadable, code = restricted ? "ACCESS_DENIED" : "EACCES";
    const failedResponse = page.waitForResponse(response => {
      const request = response.request();
      if (request.method() !== "POST" || new URL(response.url()).pathname !== "/__ngb/workbench") return false;
      const body = request.postDataJSON();
      return body.op === "list" && body.path === forbidden;
    });
    await editPath(forbidden);
    const response = await failedResponse, receipt = await response.json();
    assert.equal(response.ok(), false);
    assert.equal(receipt.error.code, code);
    await picker.locator('[data-list-state][data-state="error"]').waitFor();
    assert.match(await picker.locator("[data-list-state]").innerText(), /Could not load directory/);
    assert.equal(await picker.locator("[data-submit]").isDisabled(), true);
    await picker.locator("[data-cancel]").click();
    if (!restricted) await page.locator('#schematicMount [data-node-id="cell:u_visible"]').first().waitFor();
    assert.equal(await page.locator("#toggleProcessLogButton").getAttribute("aria-expanded"), "true");
    const failureRows = page.locator("#processLogList li").filter({hasText:'"operation": "files.list"'})
      .filter({hasText:'"code": "' + code + '"'});
    await failureRows.first().waitFor();
    assert.equal(await failureRows.count(), 1, "A rejected directory must produce exactly one browser error");
    await failureRows.locator("summary").click();
    const details = JSON.parse(await failureRows.locator("details[open] pre").innerText());
    assert.equal(details.operation, "files.list");
    assert.equal(details.code, code);
    assert.equal(details.page, pageId);
    assert.equal(details.directory, forbidden);
    assert.match(details.requestId, /^picker-list-\d+$/);
    assert.equal(details.error.code, receipt.error.code);
    assert.equal(details.error.message, receipt.error.message);
    assert.ok(details.error.name && details.error.stack, "Original failure metadata must survive Process Log sanitization");
    if (!restricted) assert.ok(details.documentId && details.documentVersion > 0);

    // Recover through the same UI, then export the displayed failure without creating a second error.
    await openPicker();
    if (!restricted) {
      await picker.locator("[data-up]").click();
      await waitDirectory(dir);
      await picker.getByRole("button", {name:"Open folder data", exact:true}).click();
      await waitDirectory(data);
    }
    await picker.locator("[data-cancel]").click();
    const downloaded = page.waitForEvent("download");
    await page.locator("#exportProcessLogButton").click();
    const download = await downloaded;
    assert.equal(download.suggestedFilename(), "netlist-process-log.jsonl");
    let text = "";
    for await (const chunk of await download.createReadStream()) text += chunk.toString("utf8");
    const entries = text.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const exported = entries.filter(entry => entry.details?.operation === "files.list");
    assert.equal(exported.length, 1, "Failed, cancelled and recovered navigation must not duplicate the failure");
    assert.equal(exported[0].level, "error");
    assert.deepEqual(exported[0].details, details, "Log details and the actual JSONL download must agree");
    assert.deepEqual(errors, []);
    return {scope:label, initialDirectory:workspace, failureCode:code, page:pageId, logVerified:true};
  } finally {
    lines.close();
    await context?.close();
    await closeBrowserTestResources({server});
  }
}

let browser;
try {
  browser = await chromium.launch({executablePath:process.env.NGB_CHROME_BINARY || undefined,
    headless:true, args:["--no-sandbox"], timeout:30000});
  const results = [];
  for (const restricted of [false, true]) results.push(await verifySession(browser, restricted));
  console.log(JSON.stringify({adapter, results}));
} finally {
  await closeBrowserTestResources({browser});
  await chmod(unreadable, 0o700);
  await rm(dir, {recursive:true, force:true});
}
