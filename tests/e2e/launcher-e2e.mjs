import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workbenchCall } from "../../tools/workbench_ipc.mjs";
import { fetchStartupIr } from "../../src/app/startup_ir.js";
import { verifyLoopbackForwarding } from "./loopback_forwarding.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const env = { ...process.env };
delete env.BIND_HOST;
const childOptions = { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env };
const hasIPv6 = await supportsIPv6Loopback();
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
  await verifyBindFailure("0.0.0.0");
  if (hasIPv6) {
    await verifySessionLifecycle(process.execPath, ["tools/serve.mjs"], "node", "::1");
    await verifySessionLifecycle(process.execPath, ["tools/serve.mjs"], "node", "::");
    await withReservedPort("127.0.0.1", (port) => verifyBindFailure("::", port));
  }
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
  const failure = await verifyFailedStart(command, [...prefix, "--cell-config", cellConfigPath], {
    logs, event: "startup.failed", exitCode: 2
  });
  assert.match(failure.details.error.message, /cell.config|schema|kind/i);
  assert.equal(failure.details.operation,"startup.parse");
  assert.ok(failure.details.error.name);
  assert.match((label === "python" ? failure.details.inputDiagnostic : failure.details.error).stack, /parseCellConfig|cellConfig\.js|parse_text\.js/);
  if (cellConfigPath === badGateKindPath) assert.match(failure.details.error.message, /gate kind/i);
}

async function withReservedPort(host, check) {
  const server = createServer();
  try {
    server.listen(0, host);
    await once(server, "listening");
    return await check(server.address().port);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

async function supportsIPv6Loopback() {
  try {
    return await withReservedPort("::1", () => true);
  } catch (error) {
    if (!["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"].includes(error.code)) throw error;
    console.warn(`IPv6 loopback unavailable (${error.code}), skipping IPv6 launcher cases`);
    return false;
  }
}

async function verifyBindFailure(bindHost, port = 0) {
  const logs = await mkdtemp(join(scratch, "bind failure "));
  const state = join(logs, "state.json");
  const failure = await verifyFailedStart(process.execPath, ["tools/serve.mjs", "--port", String(port), "--state-file", state], {
    bindHost, logs, event: port ? "server.failed" : "startup.failed", exitCode: port ? 1 : 2
  });
  assert.equal(failure.details.operation, port ? "server.listen" : "server.bind");
  assert.equal(failure.details.code, port ? "EADDRINUSE" : "INVALID_BIND_HOST");
  assert.ok(failure.details.error.stack);
  assert.equal(await pathExists(state), false);
  if (port) {
    assert.equal(failure.details.error.code, "EADDRINUSE");
    await assert.rejects(requestHttp10("::1", port), { code: "ECONNREFUSED" });
  }
}

async function verifyFailedStart(command, args, { logs, bindHost, event, exitCode }) {
  const child = spawn(command, [...args, "--no-open"], {
    ...childOptions, env: { ...env, BIND_HOST: bindHost, NGB_LOG_DIR: logs }, timeout: 8000, killSignal: "SIGKILL"
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, exitCode, stderr);
  assert.equal(stdout, "", "Failed startup must not publish ready");
  const records = stderr.split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const failures = records.filter((row) => ["startup.failed", "server.failed"].includes(row.event));
  assert.equal(failures.length, 1, stderr);
  assert.equal(failures[0].event, event);
  assert.equal(failures[0].level, "error");
  assert.equal(records.some((row) => ["server.ready", "process.uncaught", "process.rejection"].includes(row.event)), false);
  const files = (await readdir(logs)).filter((name) => name.endsWith(".error.jsonl"));
  assert.equal(files.length, 1);
  const exported = (await readFile(join(logs, files[0]), "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(exported.filter((row) => row.event === event), failures);
  return failures[0];
}

async function verifyLauncher(command, prefix, label, cellConfigPath = configPath) {
  const args = [...prefix,
    "--netlist", netlistPath, "--cell-config", cellConfigPath,
    "--module", "top", "--focus", "u0",
    "--fanin-depth", "2", "--fanout-depth", "1",
    "--port", "0", "--no-open"
  ];
  const child = spawn(command, args, childOptions);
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
    const response = await fetch(new URL("/__ngb_startup__.json", ready.url));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {version:2});
    const {hash,origin} = new URL(ready.url);
    const token = new URLSearchParams(hash.slice(1)).get("startupIr");
    assert.ok(token && ready.pairUrl.startsWith(ready.url + "&ngb="));
    const manifest = await fetchStartupIr(token, (url,opts) => fetch(origin + url,
      {...opts, headers:{...opts.headers, Origin:origin}}));
    assert.equal(manifest.inputs.netlist.preparedNetlist.parsed.modules[0].cells[0].instance, "u0");
    assert.equal(manifest.inputs.cellConfig.name, basename(cellConfigPath));
    assert.deepEqual(manifest.inputs.cellConfig.preparedAttachment, JSON.parse(await readFile(cellConfigPath, "utf8")));
    assert.deepEqual(manifest.target, { module: "top", focus: "u0", faninDepth: 2, fanoutDepth: 1 });
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.kill();
      await exited;
    }
  }
}

async function requestHttp10(host, port, headers = "") {
  const socket = createConnection({ host, port, signal: AbortSignal.timeout(3000) });
  try {
    await once(socket, "connect");
    socket.write(`HEAD / HTTP/1.0\r\n${headers}\r\n`);
    let response = "";
    for await (const chunk of socket) response += chunk;
    return response;
  } finally {
    socket.destroy();
  }
}

async function verifyLoopback(ready, record, bindHost) {
  const host = bindHost ? "::1" : "127.0.0.1";
  const url = bindHost ? `http://[::1]:${ready.port}/?startup=1` : `http://127.0.0.1:${ready.port}/`;
  assert.equal(ready.host, host);
  assert.equal(ready.url, url);
  assert.ok(ready.pairUrl.startsWith(url + "#ngb="));
  assert.equal(record.host, host);
  assert.equal(record.url, url);
  assert.equal(record.port, ready.port);
  const page = await fetch(url, { signal: AbortSignal.timeout(3000) });
  assert.equal(page.status, 200);
  await page.arrayBuffer();
  for (const address of hasIPv6 ? ["127.0.0.1", "::1"] : ["127.0.0.1"]) {
    const response = requestHttp10(address, ready.port);
    if (address === host || bindHost === "::") assert.match(await response, /^HTTP\/1\.\d 200 /);
    else await assert.rejects(response, { code: "ECONNREFUSED" });
  }
  if (bindHost === "::") {
    assert.match(await requestHttp10("::1", ready.port, "Host: ::1:4173\r\n"), /^HTTP\/1\.\d 400 /);
    // A dual-stack wildcard would also answer on the rest of Linux's 127/8 loopback range.
    if (process.platform === "linux") {
      await assert.rejects(requestHttp10("127.0.0.2", ready.port), { code: "ECONNREFUSED" });
    }
    await verifyLoopbackForwarding(ready);
  }
}

async function verifySessionLifecycle(command, prefix, label, bindHost) {
  const statePath = join(scratch, `${label}-session.json`);
  const args = [...prefix, "start", "--port", "0", "--state-file", statePath, "--no-open"];
  if (bindHost) args.push("--module", "top");
  const child = spawn(command, args, {
    ...childOptions, env: { ...env, BIND_HOST: bindHost }
  });
  try {
    const ready = await waitForReady(child, `${label} session`);
    assert.ok(ready.port > 0);
    const record = JSON.parse(await readFile(statePath, "utf8"));
    if (label === "node") {
      await verifyLoopback(ready, record, bindHost);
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
    if (bindHost) {
      await assert.rejects(requestHttp10("::1", ready.port), { code: "ECONNREFUSED" });
      if (bindHost === "::") await assert.rejects(requestHttp10("127.0.0.1", ready.port), { code: "ECONNREFUSED" });
    }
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
    const child = spawn(command, [...prefix, ...args], childOptions);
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
    "--port", "0", "--state-file", state, "--no-open"], childOptions);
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
