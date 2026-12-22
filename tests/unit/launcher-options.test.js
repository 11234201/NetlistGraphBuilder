import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  buildStartupUrl,
  createReadyRecord,
  parseLauncherArgs
} from "../../tools/launcher-options.mjs";
import { createStartupIr } from "../../tools/workbench_startup_ir.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { requestUrl } from "../../tools/workbench_http.mjs";

const NETLIST = "module top(input a, output y); BUF u0 (.A(a), .Y(y)); endmodule";
const CELL_CONFIG = JSON.stringify({
  kind: "netlist-cell-config",
  version: 1,
  cells: { BUF: { displayName: "BUF", gateKind: "BUF", pins: { A: "input", Y: "output" } } }
});

test("launcher arguments preserve paths with spaces and normalize targets", () => {
  const options = parseLauncherArgs([
    "--netlist", "inputs/design one.v",
    "--timing", "reports/run one.txt",
    "--cell-config", "config/cells one.json",
    "--module", "top",
    "--focus", "u0",
    "--fanin-depth", "2",
    "--fanout-depth", "0",
    "--port", "4317",
    "--no-open"
  ], { cwd: "C:/eda job", env: {} });

  assert.equal(options.inputs.netlist, resolve("C:/eda job", "inputs/design one.v"));
  assert.equal(options.target.focus, "u0");
  assert.equal(options.target.faninDepth, 2);
  assert.equal(options.target.fanoutDepth, 0);
  assert.equal(options.port, 4317);
  assert.equal(options.openBrowser, false);
});

test("launcher supports the shared session commands", () => {
  const start = parseLauncherArgs(["start", "--port", "0", "--state-file", "run/session.json"], {
    cwd: "C:/eda job", env: {}
  });
  assert.equal(start.command, "start");
  assert.equal(start.port, 0);
  assert.equal(start.stateFile, resolve("C:/eda job", "run/session.json"));
  assert.equal(parseLauncherArgs(["status", "--state-file", "run/session.json"], {
    cwd: "C:/eda job", env: {}
  }).command, "status");
});

test("BIND_HOST only selects explicit loopback listeners and never binds a wildcard", () => {
  const hosts = BIND_HOST => parseLauncherArgs([], { env: { BIND_HOST } }).bindHosts;
  for (const value of [undefined, "", "127.0.0.1"]) assert.deepEqual(hosts(value), ["127.0.0.1"]);
  assert.deepEqual(hosts("::1"), ["::1"]);
  assert.deepEqual(hosts("::"), ["::1", "::ffff:127.0.0.1"]);
  for (const value of ["0.0.0.0", "192.0.2.1", "localhost", "[::1]", "::ffff:0.0.0.0", " "]) {
    assert.throws(() => hosts(value), { code: "INVALID_BIND_HOST", exitCode: 2 });
  }
  // A mistaken setting must not prevent inspecting or stopping an existing session.
  for (const arg of ["status", "stop", "--help"]) {
    assert.doesNotThrow(() => parseLauncherArgs([arg], { env: { BIND_HOST: "bad" } }));
  }
});

test("ready records and Host-less requests format the bound address and actual port", () => {
  const manifest = { inputs: {}, target: { module: "top" } };
  const ready = createReadyRecord(4321, manifest, "::1");
  assert.equal(ready.host, "::1");
  assert.equal(ready.url, "http://[::1]:4321/?startup=1");
  const socket = { localAddress: "::1", localPort: 4321 };
  assert.equal(requestUrl({ url: "/?startup=1", headers: {}, socket }).href, ready.url);
  assert.equal(requestUrl({ url: "/", headers: { host: "127.0.0.1:4173" }, socket }).origin, "http://127.0.0.1:4173");
});

test("launcher rejects unknown options and invalid numeric ranges", () => {
  assert.throws(() => parseLauncherArgs(["--remote"]), /Unknown option/);
  assert.equal(parseLauncherArgs(["--port", "0"]).port, 0);
  assert.throws(() => parseLauncherArgs(["--port", "-1"]), /0 to 65535/);
  assert.throws(() => parseLauncherArgs(["--port", "65536"]), /0 to 65535/);
  assert.throws(() => parseLauncherArgs(["--fanin-depth", "100"]), /0 to 99/);
  assert.throws(() => parseLauncherArgs(["--netlist"]), /requires a value/);
});

test("startup manifest validates shared parsers before listening", async t => {
  const cwd = await mkdtemp(resolve(tmpdir(),"ngb launch "));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const options = parseLauncherArgs([
    "--netlist", "design one.v", "--cell-config", "cells one.json",
    "--module", "top", "--focus", "u0", "--no-open"
  ], { cwd, env:{} });
  await writeFile(options.inputs.netlist, NETLIST);
  await writeFile(options.inputs.cellConfig, CELL_CONFIG);
  const {manifest} = await createStartupIr(options, () => false);
  const ready = createReadyRecord(options.port, manifest);

  assert.equal(manifest.inputs.netlist.name, "design one.v");
  assert.equal(manifest.target.focus, "u0");
  assert.equal(ready.host, "127.0.0.1");
  assert.match(ready.url, /\?startup=1$/);
  assert.equal(JSON.stringify(ready).includes(NETLIST), false);
  assert.equal(buildStartupUrl(4173, { version: 1, inputs: {}, target: {} }), "http://127.0.0.1:4173/");
});

test("startup manifest fails before launch for bad config or target", async t => {
  const cwd = await mkdtemp(resolve(tmpdir(),"ngb invalid "));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const badConfig = parseLauncherArgs(["--cell-config","bad.json","--no-open"], {cwd,env:{}});
  await writeFile(badConfig.inputs.cellConfig, "{}");
  await assert.rejects(createStartupIr(badConfig, () => false), /Cell Config/);
  const badTarget = parseLauncherArgs(["--netlist","design.v","--module","missing","--no-open"], {cwd,env:{}});
  await writeFile(badTarget.inputs.netlist, NETLIST);
  await assert.rejects(createStartupIr(badTarget, () => false), /Module not found/);
});
