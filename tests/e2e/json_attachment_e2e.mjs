import assert from "node:assert/strict";
import { readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const tag = "json_attachment_probe";
const padding = tag + "X".repeat(1024 * 1024);
const timing = JSON.stringify({ metadata: padding, module: "compare_demo", points: { "u_parity/Z": [2, 1, -1] } });
const golden = JSON.stringify({ metadata: padding, version: 1, moduleName: "compare_demo",
  nodes: [{ id: "cell:u_parity", x: 510, y: 120 }], kind: "netlist-layout-golden" });
const file = (name, source) => ({ name, mimeType: "application/json", buffer: Buffer.from(source) });
const counts = { main: { read: 0, parse: 0 }, worker: { read: 0, parse: 0 } };

function observe({ tag, side }) {
  const read = Blob.prototype.text, parse = JSON.parse;
  const record = (op, text) => {
    if (typeof text === "string" && text.length > 1024 * 1024 && text.includes(tag)) console.log(tag, side, op);
  };
  Blob.prototype.text = async function() {
    if (this.name === "pending.json" && side === "worker") {
      console.log("pending JSON read");
      return new Promise(() => {});
    }
    const text = await read.call(this);
    record("read", text);
    return text;
  };
  JSON.parse = function(text, ...args) {
    record("parse", text);
    return parse.call(this, text, ...args);
  };
}

async function setup(page) {
  page.on("console", event => {
    const [prefix, side, op] = event.text().split(" ");
    if (prefix === tag) counts[side][op]++;
  });
  await page.addInitScript(observe, { tag, side: "main" });
  await page.route("**/netlist/parse_worker.js", async route => {
    const response = await route.fetch();
    const body = `(${observe})(${JSON.stringify({ tag, side: "worker" })});\n` + await response.text();
    await route.fulfill({ response, body });
  });
}

async function verify({ page, mount }) {
  const input = page.locator("#fileInput");
  const status = page.locator("#statusBar");
  const check = total => {
    console.log("Single automatic JSON import counts", JSON.stringify(counts));
    assert.deepEqual(counts, { main: { read: 0, parse: 0 }, worker: { read: total, parse: total } });
  };
  await input.setInputFiles(file("late.json", timing));
  await status.filter({ hasText: "Loaded timing late.json" }).waitFor();
  check(1);
  await input.setInputFiles(file("layout.json", golden));
  await status.filter({ hasText: "Loaded Golden layout.json" }).waitFor();
  check(2);
  const pending = page.waitForEvent("console", event => event.text() === "pending JSON read");
  await input.setInputFiles(file("pending.json", "invalid"));
  await pending;
  await input.setInputFiles(file("newer.unknown", timing));
  await status.filter({ hasText: "Loaded timing newer.unknown" }).waitFor();
  check(3);
  await input.setInputFiles([file("one.json", timing), file("two.json", timing)]);
  await status.filter({ hasText: "Imported 2/2" }).waitFor();
  assert.equal(counts.main.parse, 0);
  await input.setInputFiles(file("paths.json", JSON.stringify({ module: "compare_demo", paths: [{ starts: ["a"], ends: ["y"] }] })));
  await status.filter({ hasText: /Loaded timing paths.json.*1 critical path/ }).waitFor();
  await input.setInputFiles(file("invalid.json", '{\n "points": }'));
  const { visible: [failure], entries } = await readFailureLog(page, "error", "classify-file.failed", 1);
  assert.equal(failure.fileName, "invalid.json");
  assert.equal(failure.error.name, "SyntaxError");
  assert.match(failure.error.stack, /parse_request/);
  assert.equal(failure.error.line, 2);
  assert.equal(failure.error.column, 12);
  assert.equal(failure.phase, "parse");
  assert.doesNotMatch(JSON.stringify(failure.error), /points/);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), [failure]);
  assert.equal(await mount.locator('[data-node-id="cell:u_parity"]').count(), 1);
}

async function clipboard({ page, mount }) {
  const paste = source => page.evaluate(text => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    document.body.dispatchEvent(new ClipboardEvent("paste", {clipboardData, bubbles:true, cancelable:true}));
  }, source);
  const status = page.locator("#statusBar");
  const start = counts.worker.parse;
  await paste(timing);
  await status.filter({hasText:"Loaded timing pasted timing"}).waitFor();
  await paste(golden);
  await status.filter({hasText:"Loaded Golden pasted Golden"}).waitFor();
  assert.equal(counts.main.parse, 0);
  assert.equal(counts.worker.parse - start, 2);
  const previous = await mount.locator("svg").elementHandle();
  await page.evaluate(() => {
    window.Worker = class extends Worker {
      postMessage(data, ...rest) {
        if (!data.request?.clipboard) return super.postMessage(data, ...rest);
        window.pendingPaste = this;
      }
      terminate() {
        if (window.pendingPaste === this) window.pendingPaste = null;
        super.terminate();
      }
    };
  });
  await paste(timing);
  await page.waitForFunction(() => window.pendingPaste);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.pendingPaste === null);
  const pending = page.waitForEvent("console", event => event.text() === "pending JSON read");
  await page.locator("#fileInput").setInputFiles(file("pending.json", "invalid"));
  await pending;
  await paste(timing);
  await page.waitForFunction(() => window.pendingPaste);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Cancel.*Checking pasted JSON/i }).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.pendingPaste === null);
  await page.evaluate(() => { window.Worker = Object.getPrototypeOf(window.Worker); });
  await paste('{"points":\n}');
  const {visible:[failure], entries} = await readFailureLog(page, "error", "paste-json.failed", 1);
  assert.equal(failure.operation, "paste-json");
  assert.equal(failure.error.line, 2);
  assert.match(failure.error.stack, /parse_request/);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), [failure]);
  assert.ok(await previous.evaluate(node => node.isConnected));
}

async function inline({ page }) {
  await page.evaluate(() => { globalThis.Worker = undefined; });
  await page.locator("#fileInput").setInputFiles(file("inline.json", '{"private":}'));
  const status = page.locator("#statusBar");
  await status.filter({ hasText: "Invalid JSON at line 1 column 12" }).waitFor();
  assert.doesNotMatch(await status.innerText(), /private/);
  const { visible: [failure], entries } = await readFailureLog(page, "error", "classify-file.failed", 1);
  assert.equal(failure.error.name, "SyntaxError");
  assert.match(failure.error.stack, /parse_request/);
  assert.doesNotMatch(JSON.stringify(entries), /private/);
  assert.deepEqual(entries.filter(row => row.level === "error").map(row => row.details), [failure]);
}

await runInspectorCases({ setup, run: verify }, { setup, run: clipboard }, { run: inline });
console.log("Late Timing and v1 Golden use one Worker read and parse each. Invalid JSON Log and JSONL retained the error location.");
