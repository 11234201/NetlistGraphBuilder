import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
await mkdir(join(root, "dc_runs"), { recursive: true });
const scratch = await mkdtemp(join(root, "dc_runs", "aig-command-"));
const state = join(scratch, "session.json");
const env = { ...process.env, NGB_LOG_DIR: join(scratch, "logs") };
const launcher = join(root, "tools", "serve.mjs");
let pairUrl, target;

function createServer() {
  const server = spawn(process.execPath, [launcher, "start", "--no-open", "--no-interactive", "--port", "0",
    "--state-file", state, "--browse-root", scratch], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  createInterface({ input: server.stdout }).once("line", line => { pairUrl = JSON.parse(line).pairUrl; });
  return server;
}

async function command(args, sink = "pipe") {
  const path = join(scratch, "reply.txt");
  const file = sink === "file" ? await open(path, "w") : null;
  const output = [], errors = [];
  try {
    const child = spawn(process.execPath, [launcher, "cmd", "--state-file", state, "--page", target, ...args],
      { cwd: root, env, stdio: ["ignore", file?.fd ?? "pipe", "pipe"], timeout: 20000, windowsHide: true });
    child.stderr.on("data", chunk => errors.push(chunk));
    child.stdout?.on("data", chunk => {
      output.push(chunk);
      if (sink === "close") child.stdout.destroy();
      if (sink === "slow") {
        child.stdout.pause();
        setTimeout(() => child.stdout.resume(), 10);
      }
    });
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null);
    const stderr = Buffer.concat(errors).toString();
    if (sink === "close") {
      assert.ok(output.length, "Reader closed after receiving a partial reply");
      assert.equal(code, 1, stderr);
      const logs = stderr.trim().split("\n").map(JSON.parse);
      const failures = logs.filter(row => row.event === "workbench.stdout_failed");
      assert.equal(failures.length, 1, stderr);
      const saved = await readFile(logs.find(row => row.event === "log.ready").details.error, "utf8");
      assert.deepEqual(saved.trim().split("\n").map(JSON.parse).filter(row => row.event === "workbench.stdout_failed"), failures);
      const { operation, command, code: reason, error } = failures[0].details;
      assert.deepEqual([operation, command], ["cmd.write", "aig objects"]);
      assert.ok(["EPIPE", "ECONNRESET"].includes(reason), stderr);
      assert.equal(error.code, reason);
      assert.ok(error.stack);
      return;
    }
    assert.equal(code, 0, stderr);
  } finally { await file?.close(); }
  const line = file ? await readFile(path, "utf8") : Buffer.concat(output).toString();
  assert.ok(line.endsWith("\n"), "Missing CLI line terminator for " + args.slice(0, 2).join(" "));
  if (args.includes("--tcl")) return line.slice(0, -1);
  const reply = JSON.parse(line);
  assert.equal(reply.status, "committed", reply.error?.message);
  return reply.result;
}

// The Node command emits backslash-quoted Tcl lists. Read that subset only,
// without making a Tcl installation a dependency of the browser suite.
function words(list) {
  return Array.from(list.matchAll(/(?:\\.|[^\\\s])+/g), ([word]) =>
    word === "{}" ? "" : word.replace(/\\(.)/g, (_, c) => ({ n:"\n", r:"\r", t:"\t" })[c] ?? c));
}
function dict(list) {
  const items = words(list);
  assert.equal(items.length % 2, 0);
  return new Map(Array.from({ length: items.length / 2 }, (_, i) => items.slice(2 * i, 2 * i + 2)));
}

async function verifyOutputs() {
  // Long UTF-8 IDs exceed ordinary pipe capacity with only three source pages.
  const aliases = Array.from({ length: 211 }, (_, i) => "BUF_" + "线".repeat(240) + "_" + i);
  const input = join(scratch, "aliases.blif");
  await writeFile(input, [".model m", ".inputs a", ".outputs y",
    ...aliases.map(id => ".names a " + id + "\n1 1"), ".names a inverse\n0 1", ".names a y\n1 1", ".end"].join("\n"));
  const opened = await command(["aig", "open", input, "--view", "search-first"]);
  const objects = ["aig", "objects", "--type", "pi"];
  const search = ["search", "find", "a"];
  const file = await command(objects, "file");
  assert.deepEqual(await command(objects, "slow"), file);
  const [pi] = file.entries;
  const [hit] = await command(search, "slow");
  assert.deepEqual([hit], await command(search, "file"));
  assert.deepEqual(hit.sourceRefs, pi.sourceRefs);
  assert.deepEqual(pi.sourceIds.slice().sort(), ["a", "inverse", "y", ...aliases].sort());
  const tcl = dict(await command(["--tcl", ...objects], "slow"));
  assert.equal(tcl.get("status"), "committed");
  const [entry] = words(dict(tcl.get("result")).get("entries"));
  assert.deepEqual(words(dict(entry).get("sourceRefs")).map(ref => dict(ref).get("id")), pi.sourceIds);
  await command(objects, "close");

  for (const args of [objects, search]) {
    const result = await command([...args, "--compact"]);
    assert.deepEqual([result.page, result.total, result.entries.length], [1, 1, 1]);
    const [row] = result.entries;
    assert.equal(row.id, pi.id);
    assert.equal(row.sourceCount, pi.sourceRefs.length);
    for (const key of ["graphId", "documentId", "sourceRevision"]) {
      assert.ok(row[key] != null, key);
      assert.equal(row[key], opened[key]);
    }
    for (const key of ["text", "sourceIds", "sourceRefs", "nameMappings"]) assert.ok(!(key in row), key);
    assert.ok(JSON.stringify(row).length < 1024);
    if (args === search) assert.deepEqual(row.bindings, hit.bindings);
  }
  const sources = [];
  for (let page = 1; page <= 3; page++) {
    const result = await command(["inspect", "connections", pi.id, "--group", "sources", "--page-number", String(page)]);
    assert.deepEqual([result.object.id, result.group, result.total, result.page], [pi.id, "sources", pi.sourceRefs.length, page]);
    sources.push(...result.items);
  }
  assert.deepEqual(sources, pi.sourceRefs);
  const [inverse] = (await command(["search", "find", "inverse", "--compact"])).entries;
  const { selection } = await command(["search", "open", JSON.stringify(inverse)]);
  assert.deepEqual([selection.id, selection.binding.id, selection.binding.inverted], [pi.id, "inverse", true]);
}

async function verifySearchPages() {
  const names = Array.from({ length: 107 }, (_, i) => "pbus_" + i);
  const text = [".model bus", ".inputs " + names.join(" "), ".outputs y", ".names pbus_0 y", "1 1", ".end"].join("\n");
  await command(["aig", "open", "--text", text, "--name", "bus.blif", "--view", "search-first"]);
  const find = ["search", "find", "pbus_"];
  const first = await command([...find, "--compact"]);
  const next = await command([...find, "--compact", "--page-number", "2"]);
  assert.deepEqual([first.total, next.total, next.page, first.entries.length, next.entries.length], [107, 107, 2, 100, 7]);
  assert.deepEqual([...first.entries, ...next.entries].map(row => row.bindings[0].id).sort(), names.sort());
  const last = next.entries.at(-1);
  assert.equal((await command(["search", "open", last.id])).selection.id, last.id);
}

await runBrowserTest(async ({ browser }) => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(pairUrl);
  assert.deepEqual(errors, []);
  const label = page.locator("#remotePageLabel").filter({ hasText: /^p\d+$/ });
  await label.waitFor();
  target = await label.innerText();
  await verifyOutputs();
  await verifySearchPages();
  assert.deepEqual(errors, []);
}, { root, chromium, executablePath: process.env.NGB_CHROME, createServer });
