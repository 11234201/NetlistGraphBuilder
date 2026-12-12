import { observePage, diagnosticStep } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { closeBrowserTestResources, withBrowserTestTimeout } from "./browser_test_session.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolve(process.argv[2] || join(root, "build/native/ngb"));
const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const output = process.env.NGB_RELEASE_EVIDENCE || join(root, "dc_runs/phase4_live_provider");
await mkdir(output, { recursive: true });
const fixture = "module top(input [7:0] a, output [7:0] y); OP_BUF u(.A(a),.Y(y)); endmodule\n" +
  "module peer(input [7:0] a, output [7:0] y); OP_BUF v(.A(a),.Y(y)); endmodule";
const reports = [];
function post(address, body) {
  return new Promise((accept, reject) => {
    const text = JSON.stringify({ version: 1, ...body });
    const req = request({ ...address, method: "POST", headers: { "content-type": "application/json",
      "content-length": Buffer.byteLength(text) } }, response => {
      let data = ""; response.on("data", chunk => { data += chunk; }); response.on("error", reject);
      response.on("end", () => { try { accept(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.setTimeout(15000, () => req.destroy(new Error("Control request timed out"))); req.end(text);
  });
}
async function until(read, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await sleep(20); }
  throw new Error("Timed out: " + label);
}
function subscribe(ready, token, lastId) {
  const events = [];
  const receivedAt = new WeakMap();
  let response, buffer = "";
  const req = request(new URL("/api/workbench/events?topics=selection", ready.url), {
    headers: { authorization: "Bearer " + token, ...(lastId === undefined ? {} : { "last-event-id": String(lastId) }) }
  });
  const opened = new Promise((accept, reject) => {
    req.on("error", reject); req.on("response", res => {
      response = res;
      if (res.statusCode !== 200) { reject(new Error("SSE status: " + res.statusCode)); res.resume(); return; }
      res.setEncoding("utf8"); res.on("error", () => {});
      res.on("data", chunk => {
        buffer += chunk.replace(/\r/g, ""); let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data:"));
          if (data) {
            const event = JSON.parse(data.slice(5).trim());
            receivedAt.set(event, performance.now());
            events.push(event);
          }
        }
      }); accept();
    }); req.end();
  });
  return { events, receivedAt, opened, close() { response?.destroy(); req.destroy(); } };
}
for (const adapter of (process.env.NGB_EVENT_ADAPTERS || "node,python,native").split(",")) {
  const dir = await mkdtemp(join(output, "selection-" + adapter + "-"));
  const stateFile = join(dir, "session.json");
  const app = adapter === "node" ? [process.execPath, join(root, "tools/serve.mjs")] :
    adapter === "python" ? [process.env.NGB_PYTHON || "python3", join(root, "tools/serve.py")] : [binary];
  const server = spawn(app[0], [...app.slice(1), "start", "--no-open", "--no-interactive", "--port", "0", "--state-file", stateFile],
    { cwd: root, env: { ...process.env, NGB_LOG_DIR: join(dir, "logs") }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let browser, stream, replay, diagnosticStream, stderr = "";
  server.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-6000); });
  try {
    const ready = await withBrowserTestTimeout(() => new Promise((accept, reject) => {
      let text = ""; server.stdout.on("data", chunk => {
        text += chunk; const line = text.split("\n")[0];
        if (text.includes("\n")) { try { accept(JSON.parse(line)); } catch (error) { reject(error); } }
      }); server.once("error", reject); server.once("exit", code => reject(new Error(`Launcher ${adapter} exited ${code}: ${stderr}`)));
    }), 15000, "Selection launcher startup");
    const token = new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    const admin = body => post({ socketPath: state.control, path: "/" }, body);
    let sequence = 0;
    async function command(...argv) {
      const id = "selection-e2e:" + ++sequence;
      let receipt = await admin({ op: "command", id, argv, cwd: root });
      receipt = await until(async () => {
        if (["committed", "failed", "cancelled"].includes(receipt.status)) return receipt;
        receipt = await admin({ op: "status", id }); return false;
      }, argv.join(" "), 15000);
      assert.equal(receipt.error, undefined, JSON.stringify(receipt.error)); return receipt.result;
    }
    browser = await chromium.launch({ headless: true, executablePath: process.env.NGB_CHROME, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
    await observePage(page, adapter);
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(ready.pairUrl);
    await page.locator("#remotePageLabel").waitFor({ state: "visible" });
    await page.locator("#fileInput").setInputFiles({ name: "events.v", mimeType: "text/plain", buffer: Buffer.from(fixture) });
    await page.locator('#schematicMount [data-node-id="cell:u"]').waitFor();
    stream = subscribe(ready, token); await stream.opened;
    await sleep(250);
    const cell = page.locator('#schematicMount [data-node-id="cell:u"]');
    // Measure real input through SSE delivery. Locator resolution and the test's
    // subsequent polling interval aren't part of the application latency.
    await cell.click({ trial: true });
    const box = await cell.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0, "cell must have a clickable area");
    const start = performance.now();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const selected = await until(() => stream.events.find(event => event.objectRef?.localId === "u"), "cell selection");
    const latency = stream.receivedAt.get(selected) - start;
    assert.ok(latency >= 0 && latency < 200, adapter + " click to SSE: " + latency + "ms");
    assert.ok(selected.sessionId && selected.pageId); assert.equal(selected.side, null);
    assert.ok(Number.isInteger(selected.documentRevision)); assert.equal(selected.objectRef.kind, "cell");
    const count = stream.events.length;
    await page.mouse.move(box.x + 5, box.y + 5, { steps: 10 });
    await sleep(150); assert.equal(stream.events.length, count, "hover emits no events");
    await command("selection", "set", "net:a[7:4]");
    const span = await until(() => stream.events.find(event => event.objectRef?.localId === "a[7:4]"), "bus range");
    stream.close(); await command("selection", "set", "net:a[3:0]");
    // Replay the previously published range from the bounded host buffer. With
    // no subscribers the host deliberately does not collect new selections.
    replay = subscribe(ready, token, selected.eventId); await replay.opened;
    await until(() => replay.events.some(event => event.eventId === span.eventId), "replay");
    assert.equal(replay.events.filter(event => event.eventId === span.eventId).length, 1);
    await command("compare", "enter"); await command("compare", "module", "A", "top");
    await command("compare", "module", "B", "peer"); await command("compare", "apply");
    await command("selection", "set", "cell:v", "--side", "B");
    const peer = await until(() => replay.events.find(event => event.side === "B" && event.objectRef?.localId === "v"), "Compare B");
    assert.equal(peer.objectRef.unitId, "peer");
    assert.ok(replay.events.every((event, index, list) => index === 0 || event.eventId > list[index - 1].eventId));
    if (adapter === "node") {
      diagnosticStep(page, "transport");
      await page.route("**/__ngb/workbench", async route => {
        if (route.request().postDataJSON().op !== "events-publish") return route.continue();
        await route.fulfill({ status: 503, json: { error: { code: "EVENT_TEST_FAILURE", message: "Injected selection transport failure" } } });
      });
      await command("selection", "set", "net:a", "--side", "B");
      await page.locator("#toggleProcessLogButton").click();
      const failure = page.locator("#processLogList li").filter({ hasText: "Injected selection transport failure" }).last();
      await failure.locator("summary").click();
      const details = JSON.parse(await failure.locator("details[open] pre").innerText());
      assert.equal(details.operation, "workbench.events"); assert.equal(details.code, "events.disconnected");
      assert.match(details.error.stack, /Injected selection transport failure/); assert.ok(details.documentId);
      const download = page.waitForEvent("download"); await page.locator("#exportProcessLogButton").click();
      let jsonl = ""; for await (const chunk of await (await download).createReadStream()) jsonl += chunk;
      assert.ok(!jsonl.includes(token)); assert.ok(!jsonl.includes(fixture));
      assert.ok(jsonl.split("\n").filter(Boolean).map(JSON.parse).some(row => row.details?.operation === "workbench.events"));
      assert.ok(await page.locator("#compareMount svg").count());
    }
    // Let pagehide cancel both polls and finish the authenticated leave before
    // the cleanup helper stops the host. A SIGTERM can otherwise win the race.
    await page.goto("about:blank");
    await until(async () => !(await command("pages")).some(row => row.id === selected.pageId), "page disconnect");
    assert.deepEqual(errors, []); reports.push({ adapter, latencyMs: latency, canonicalRange: span.objectRef.localId,
      compareSide: peer.side, replay: "passed", hover: "quiet", logDetailsAndJsonl: adapter === "node" ? "passed" : "shared" });
  } finally {
    stream?.close(); replay?.close(); diagnosticStream?.close();
    await closeBrowserTestResources({ browser, server });
  }
}
await writeFile(join(output, "selection_events_browser.json"), JSON.stringify(reports, null, 2));
console.log(JSON.stringify(reports, null, 2));
