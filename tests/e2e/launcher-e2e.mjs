import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workbenchCall } from "../../tools/workbench_ipc.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const pythonCommand = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
const scratch = await mkdtemp(join(tmpdir(), "ngb launcher "));
const inputs = join(scratch, "inputs with spaces");
await mkdir(inputs);
const netlistPath = join(inputs, "design one.v");
const configPath = join(inputs, "cells one.json");
const autoConfigPath = join(inputs, "automatic cells.json");
const badConfigPath = join(inputs, "bad cells.json");
const badGateKindPath = join(inputs, "bad gate kind.json");
await writeFile(netlistPath, "module top(input a, output y); BUF u0 (.A(a), .Y(y)); endmodule\n", "utf8");
await writeFile(configPath, JSON.stringify({
  kind: "netlist-cell-config",
  version: 1,
  cells: { BUF: { displayName: "BUF", gateKind: "BUF", pins: { A: "input", Y: "output" } } }
}), "utf8");
await writeFile(autoConfigPath, JSON.stringify({
  kind: "netlist-cell-config", version: 1,
  cells: { BUF: { displayName: "Automatic buffer", gateKind: "AUTO", pins: {} },
    AND2_X1: { displayName: "Adjusted AND", gateKind: "AUTO", pins: { A1: "unknown" } } }
}), "utf8");
await writeFile(badConfigPath, "{}", "utf8");
await writeFile(badGateKindPath, JSON.stringify({
  kind: "netlist-cell-config", version: 1,
  cells: { BUF: { gateKind: "AUTOMATIC", pins: {} } }
}), "utf8");

try {
  // Preserve the symlink in import.meta.url so this also tests a linked checkout.
  const linkedRoot = join(scratch, "linked checkout");
  await symlink(root, linkedRoot, process.platform === "win32" ? "junction" : "dir");
  await verifyLauncher(process.execPath, ["--preserve-symlinks-main", join(linkedRoot, "tools/serve.mjs")], "node");
  await verifyLauncher(pythonCommand, ["tools/serve.py"], "python");
  await verifyLauncher(process.execPath, ["tools/serve.mjs"], "node", autoConfigPath);
  await verifyLauncher(pythonCommand, ["tools/serve.py"], "python", autoConfigPath);
  await verifySessionLifecycle(process.execPath, ["tools/serve.mjs"], "node");
  await verifySessionLifecycle(pythonCommand, ["tools/serve.py"], "python");
  await verifyForceStop();
  await verifyInvalidConfig(process.execPath, ["tools/serve.mjs"], "node");
  await verifyInvalidConfig(pythonCommand, ["tools/serve.py"], "python");
  await verifyInvalidConfig(process.execPath, ["tools/serve.mjs"], "node", badGateKindPath);
  await verifyInvalidConfig(pythonCommand, ["tools/serve.py"], "python", badGateKindPath);
  console.log("Launcher end-to-end checks passed for Node and Python.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function verifyInvalidConfig(command, prefix, label, cellConfigPath = badConfigPath) {
  const logs = join(scratch, `${label} invalid ${basename(cellConfigPath)} logs`);
  const child = spawn(command, [...prefix, "--cell-config", cellConfigPath, "--no-open"], {
    cwd: root, env: { ...process.env, NGB_LOG_DIR: logs }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", resolveExit);
  });
  assert.equal(code, 2, `${label} invalid config exit code`);
  assert.equal(stdout, "", `${label} must reject invalid config before ready`);
  assert.match(stderr, /cell.config|schema|kind/i);
  const records = stderr.split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const failures = records.filter((row) => row.event === "startup.failed");
  assert.equal(failures.length, 1, `${label} retains the owning startup error boundary`);
  assert.equal(failures[0].level, "error");
  assert.equal(failures[0].details.error.name, label === "python" ? "ValueError" : "LauncherArgumentError");
  assert.match(failures[0].details.error.stack, label === "python" ? /validate_cell_config/ : /createStartupManifest/);
  assert.equal(records.some((row) => ["server.ready", "process.uncaught"].includes(row.event)), false);
  if (cellConfigPath === badGateKindPath) assert.match(failures[0].details.error.message, /gate kind/i);
  const files = (await readdir(logs)).filter((name) => name.endsWith(".error.jsonl"));
  assert.equal(files.length, 1);
  const exported = (await readFile(join(logs, files[0]), "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(exported.filter((row) => row.event === "startup.failed"), failures);
}

async function verifyLauncher(command, prefix, label, cellConfigPath = configPath) {
  const args = [...prefix,
    "--netlist", netlistPath, "--cell-config", cellConfigPath,
    "--module", "top", "--focus", "u0",
    "--fanin-depth", "2", "--fanout-depth", "1",
    "--port", "0", "--no-open"
  ];
  const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const ready = await waitForReady(child, label);
    assert.equal(ready.event, "ready");
    assert.equal(ready.host, "127.0.0.1");
    assert.ok(Number.isInteger(ready.port) && ready.port > 0, `${label} must report the selected port`);
    assert.equal(ready.startup.netlist, "design one.v");
    assert.equal(ready.startup.cellConfig, basename(cellConfigPath));
    assert.equal(ready.startup.focus, "u0");
    assert.equal(JSON.stringify(ready).includes("module top"), false);
    if (label === "node") {
      for (const [path, expected] of [["/",200], ["/src/app/main.js?tag=%2f",200], ["/package.json",403], ["/absent.txt",403],
        ["/src%2Fapp/main.js",403], ["/src%2fmissing.js",403], ["/examples%5Clabel.v",403]])
        assert.equal((await fetch(new URL(path, ready.url))).status, expected);
    }
    const response = await fetch(`http://127.0.0.1:${ready.port}/__ngb_startup__.json`);
    assert.equal(response.status, 200);
    const manifest = await response.json();
    assert.equal(manifest.inputs.netlist.text.includes("BUF u0"), true);
    assert.equal(manifest.inputs.cellConfig.name, basename(cellConfigPath));
    assert.deepEqual(JSON.parse(manifest.inputs.cellConfig.text), JSON.parse(await readFile(cellConfigPath, "utf8")));
    assert.deepEqual(manifest.target, { module: "top", focus: "u0", faninDepth: 2, fanoutDepth: 1 });
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.kill();
      await exited;
    }
  }
}

async function verifySessionLifecycle(command, prefix, label) {
  const statePath = join(scratch, `${label}-session.json`);
  const child = spawn(command, [...prefix, "start", "--port", "0", "--state-file", statePath, "--no-open"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    const ready = await waitForReady(child, `${label} session`);
    assert.ok(ready.port > 0);
    const record = JSON.parse(await readFile(statePath, "utf8"));
    if (label === "node") {
      await assert.rejects(workbenchCall({...record, pid:process.pid}, {version:1, op:"identity"}));
      const reply = await runLauncherCommand(command, prefix, ["cmd", "--state-file", statePath, "pages", "--json"]);
      assert.equal(JSON.parse(reply.stdout).status, "committed");
    }
    const status = await runLauncherCommand(command, prefix, ["status", "--state-file", statePath]);
    assert.match(status.stdout, /status=running/);
    const stop = await runLauncherCommand(command, prefix, ["stop", "--state-file", statePath]);
    assert.match(stop.stdout, /status=stopped/);
    await waitForExit(child);
    assert.equal(await pathExists(statePath), false);
    if (record.controlSession) assert.equal(await pathExists(join(tmpdir(), record.controlSession)), false);
    const after = await runLauncherCommand(command, prefix, ["status", "--state-file", statePath]);
    assert.equal(after.stdout.trim(), "status=stopped");
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await waitForExit(child);
    }
    await rm(statePath, { force: true });
  }
}

function runLauncherCommand(command, prefix, args) {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, [...prefix, ...args], {
      cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectCommand);
    child.once("exit", (code, signal) => {
      if (code !== 0) rejectCommand(new Error(`launcher command exited ${code || signal}: ${stderr}`));
      else resolveCommand({ stdout, stderr });
    });
  });
}

async function verifyForceStop() {
  const state = join(scratch, "blocked.json");
  const preload = join(scratch, "blocked.cjs");
  const trigger = join(scratch, "block"), entered = join(scratch, "blocked");
  await writeFile(preload, `
    const fs = require("node:fs");
    setInterval(() => {
      if (fs.existsSync(${JSON.stringify(trigger)})) {
        fs.writeFileSync(${JSON.stringify(entered)}, "");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    }, 15).unref();`);
  const child = spawn(process.execPath, ["--require", preload, "tools/serve.mjs", "start",
    "--port", "0", "--state-file", state, "--no-open"], {cwd:root,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  try {
    const ready = await waitForReady(child, "force-stop session");
    const record = JSON.parse(await readFile(state, "utf8"));
    await writeFile(trigger, "");
    const end = Date.now() + 5000;
    while (!(await pathExists(entered)) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15));
    assert.ok(await pathExists(entered), "test service entered its blocked event loop");
    // A mismatched registration must leave our own test process untouched.
    await writeFile(state, JSON.stringify({...record,owner:"unmatched-test-registration"}));
    await assert.rejects(runLauncherCommand(process.execPath, ["tools/serve.mjs"], ["stop","--force","--state-file",state]),
      /owner does not match/);
    assert.equal(child.exitCode, null);
    await writeFile(state, JSON.stringify(record));
    const result = await runLauncherCommand(process.execPath, ["tools/serve.mjs"], ["stop","--force","--state-file",state]);
    assert.match(result.stdout, /status=stopped/);
    await waitForExit(child);
    if (process.platform !== "win32") assert.equal(child.signalCode, "SIGKILL");
    assert.equal(await pathExists(state), false);
    assert.equal(await pathExists(join(tmpdir(), record.forceSession)), false);
    await assert.rejects(fetch(ready.url));
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child);
    }
  }
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => child.once("exit", resolveExit));
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function waitForReady(child, label) {
  return new Promise((resolveReady, rejectReady) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => rejectReady(new Error(`${label} launcher ready timeout: ${stderr}`)), 8000);
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectReady(error);
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const line = stdout.split(/\r?\n/).find((item) => item.trim().startsWith("{"));
      if (!line) return;
      clearTimeout(timer);
      try { resolveReady(JSON.parse(line)); } catch (error) { rejectReady(error); }
    });
    child.once("exit", (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        rejectReady(new Error(`${label} launcher exited ${code}: ${stderr}`));
      }
    });
  });
}
