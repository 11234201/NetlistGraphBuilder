import { realpathSync } from "node:fs";
import { stat, realpath } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createTerminalLog } from "./terminal_log.mjs";
import { createStartupIr } from "./workbench_startup_ir.mjs";
import { formatPromptStartup } from "./workbench_display.mjs";
import { httpResponses } from "./http_responses.mjs";
import { requestUrl } from "./workbench_http.mjs";
import { createProviderProxy, readProviderToken } from "./provider_proxy.mjs";
import {
  STARTUP_ENDPOINT,
  createReadyRecord,
  createStartupManifest,
  getLauncherHelp,
  parseLauncherArgs
} from "./launcher-options.mjs";
import {
  isProcessAlive,
  launcherStatus,
  makeLauncherState,
  prepareLauncherState,
  removeOwnedState,
  stopLauncherState,
  writeLauncherState
} from "./launcher-state.mjs";

const root = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const log = createTerminalLog("node");
process.stderr.on("error", () => {});
if (process.platform === "linux") process.on("SIGXFSZ", () => {});
process.on("exit", (code) => log.write(code ? "error" : "info", "process.exit", "Launcher exiting", { exitCode: code }));
process.on("uncaughtExceptionMonitor", (error) => log.error("process.uncaught", error));
process.on("unhandledRejection", (error) => { log.error("process.rejection", error); process.exit(1); });
import { cli, remoteHost, terminal } from "./workbench_terminal.mjs";
if (process.argv[2] === "cmd") process.exit(await cli(process.argv.slice(3), log));
let options;
let startupManifest;
let startupIr;
let providerToken;
try {
  options = parseLauncherArgs(process.argv.slice(2));
  if (options.help) {
    console.log(getLauncherHelp());
    process.exit(0);
  }
  if (process.env.NGB_EXPERIMENTAL_LIBERTY_IR === "1" && Object.values(options.inputs).some(Boolean)) {
    try {
      startupIr = await createStartupIr(options, path => log.contains(path) ||
        Boolean(options.stateFile && path === resolve(options.stateFile)));
      startupManifest = startupIr.manifest;
    } catch (error) {
      log.error("startup.failed", error, {operation:"startup.parse", code:error.code || "INPUT_PARSE_FAILED"});
      process.exit(2);
    }
  } else startupManifest = await createStartupManifest(options);
  if (options.providerUrl) providerToken = readProviderToken({tokenFd:options.providerTokenFd});
} catch (error) {
  log.error("startup.failed", error, error.code === "INVALID_BIND_HOST"
    ? { operation: "server.bind", code: error.code } : {});
  process.exit(error.exitCode || 1);
}

if (options.command === "stop" || options.command === "status") {
  if (!options.stateFile) {
    log.error("arguments.invalid", new Error(`--state-file is required for ${options.command}`));
    process.exit(2);
  }
  try {
    const result = options.command === "stop"
      ? await stopLauncherState(options.stateFile, { force: options.force })
      : await launcherStatus(options.stateFile);
    if (result.state) console.log(JSON.stringify(result.state));
    console.log(`status=${result.status}`);
    process.exit(result.status === "running" && options.command === "stop" ? 1 : 0);
  } catch (error) {
    log.error("session.command_failed", error, { operation: options.command });
    process.exit(1);
  }
}

const parentPid = process.ppid;
let callerPid = parentPid;
if (options.parentDeath && process.platform === "win32" && process.env.NGB_LAUNCHER_CMD === "1") {
  try {
    const {stdout} = await promisify(execFile)(resolve(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve(root, "tools/launcher_parent.ps1"), String(parentPid)],
      {windowsHide:true, timeout:5000, maxBuffer:16384});
    const identity = JSON.parse(stdout);
    if (identity.error) throw new Error("Could not identify the launching process", {cause:identity.error});
    if (!Number.isSafeInteger(identity.pid) || identity.pid < 0) throw new Error("Invalid launching process identity");
    callerPid = identity.pid;
  } catch (error) {
    log.error("parent.watch_failed", error, {operation:"start", code:"PARENT_WATCH_FAILED"});
    process.exit(1);
  }
}

if (options.stateFile) {
  try {
    await prepareLauncherState(options.stateFile, options.replaceExisting);
  } catch (error) {
    log.error("session.prepare_failed", error);
    process.exit(1);
  }
}

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"], [".v", "text/plain; charset=utf-8"],
  [".sv", "text/plain; charset=utf-8"]
]);

const workbench = await remoteHost(options, log, () => shutdown("control"), startupIr);
const providerProxy = createProviderProxy({providerUrl:options.providerUrl,providerToken,browserToken:workbench.pair,log});
async function handleRequest(request, response) {
  if (started && (request.url === "/__ngb/workbench" || request.url === "/api/workbench/command"))
    return workbench.route(request,response);
  if (!started || shuttingDown) {
    response.writeHead(503, { "connection": "close", "cache-control": "no-store" });
    response.end();
    return;
  }
  if (await providerProxy.route(request,response)) return;
  if (workbench.events(request, response)) return;
  const requestPath = (request.url || "/").split(/[?#]/, 1)[0];
  let reported = false, operationSettled = false, responseError = null;
  response.once("finish", () => log.request(request.method, requestPath, response.statusCode));
  function reportDisconnect() {
    if (!response.writableFinished && !reported) {
      reported = true;
      log.write("warning", "http.disconnected", "Client disconnected", {operation:"http.response", code:"HTTP_DISCONNECTED", method:request.method, path:requestPath});
    }
  }
  // pipeline destroys the response before rejecting with a source I/O error.
  // Let that owning operation settle before classifying its close as a client abort.
  response.once("close", () => { if (operationSettled) reportDisconnect(); });
  function report(error) {
    if (reported) return;
    reported = true;
    if (["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"].includes(error.code)) {
      log.write("warning", "http.disconnected", "Client disconnected", {error, operation:"http.response", code:"HTTP_DISCONNECTED", method:request.method, path:requestPath});
      return;
    }
    log.error("http.failed", error, {operation:"http.response", code:error.code || "HTTP_RESPONSE_FAILED", method:request.method, path:requestPath});
  }
  response.on("error", error => {
    if (operationSettled) report(error); else responseError ||= error;
  });
  function fail(error) {
    if (response.destroyed && ["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"].includes(error.code)) return;
    const invalidUrl = error instanceof URIError || error.code === "ERR_INVALID_URL";
    const status = error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 : invalidUrl ? 400 : error.status || 500;
    if (status >= 500) report(error);
    if (!response.headersSent && !response.destroyed) {
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      response.end(status === 404 ? "Not found" : status === 400 ? "Bad request" : "Internal server error");
    } else response.destroy();
  }
  try {
    if (!["GET", "HEAD"].includes(request.method)) { response.writeHead(405); response.end("Method not allowed"); return; }
    if (/%(?:2f|5c)/i.test(requestPath) || requestPath.includes("\\")) {
      response.writeHead(403); response.end("Forbidden"); return;
    }
    const url = requestUrl(request);
    if (url.pathname === STARTUP_ENDPOINT) {
      await httpResponses.sendJson(request, response, startupIr ? {version:2} : startupManifest);
      return;
    }
    const pathname = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^[/\\]+/, "");
    const filePath = resolve(root, pathname);
    const relativePath = relative(root, filePath);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath) || log.contains(filePath)) {
      response.writeHead(403); response.end("Forbidden"); return;
    }
    const runtimeAsset = /^(?:index\.html$|styles\.css$|(?:src|vendor|examples)\/)/;
    if (!runtimeAsset.test(relativePath.split(sep).join("/"))) { response.writeHead(403); response.end("Forbidden"); return; }
    const canonical = await realpath(filePath);
    if (!runtimeAsset.test(relative(root,canonical).split(sep).join("/")) || workbench.guard(canonical)) { response.writeHead(403); response.end("Forbidden"); return; }
    const fileStat = await stat(canonical);
    if (!fileStat.isFile()) { response.writeHead(404); response.end("Not found"); return; }
    await httpResponses.sendFile(request, response, canonical, fileStat, mimeTypes.get(extname(filePath)) || "application/octet-stream");
  } catch (error) { fail(error); }
  finally {
    operationSettled = true;
    if (responseError) report(responseError);
    if (response.destroyed) reportDisconnect();
  }
}

const servers = [];
let launcherState = null;
let parentCheck = null;
let started = false;
let shuttingDown = false;

async function shutdown(reason = "shutdown") {
  if (shuttingDown) return;
  shuttingDown = true;
  log.write("info", "server.stopping", "Stopping preview server", { reason });
  // A signal can arrive while binding the second socket or writing the state.
  await startup;
  if (parentCheck) clearInterval(parentCheck);
  await workbench.stopPolling();
  providerProxy.close();
  await Promise.all(servers.map(server => new Promise(resolveClose => {
    server.close(resolveClose);
    server.closeIdleConnections?.();
    // The provider streams and workbench jobs were cancelled above. Active
    // keepalive clients must not extend an explicitly requested shutdown.
    server.closeAllConnections?.();
  })));
  await cleanupState();
  await workbench.close();
  process.exit(process.exitCode || 0);
}

async function cleanupState() {
  if (!launcherState) return;
  try {
    await removeOwnedState(launcherState);
  } catch (error) {
    if (error.code !== "ENOENT") log.error("session.cleanup_failed", error);
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

log.write("info", "server.starting", "Starting Netlist Graph Builder preview server");
const startup = start().catch(error => {
  log.error("startup.failed", error, { operation: "server.start", code: error.code || "STARTUP_FAILED" });
  process.exitCode = 1;
});
await startup;
if (!started) await shutdown("startup-failed");

async function start() {
  let port = options.port;
  for (const host of options.bindHosts) {
    const server = createServer(handleRequest);
    const reportFailure = error => {
      log.error("server.failed", error, { operation: "server.listen", code: error.code || "LISTEN_FAILED", host, port });
      process.exitCode = 1;
    };
    try {
      server.listen(port, host);
      await once(server, "listening");
    } catch (error) {
      reportFailure(error);
      return;
    }
    servers.push(server);
    server.on("error", error => {
      reportFailure(error);
      void shutdown("server-failed");
    });
    if (shuttingDown) return;
    // With --port 0 the first listener chooses the port for both families.
    port = server.address().port;
  }

  const { address: host } = servers[0].address();
  const ready = createReadyRecord(port, startupManifest, host);
  if (options.providerUrl) {
    const url = new URL(ready.url);
    url.searchParams.set("provider", "1");
    ready.url = url.href;
  }
  try {
    launcherState = makeLauncherState({ host, port, url: ready.url, stateFile: workbench.state });
    launcherState.control = workbench.socket;
    workbench.identify(launcherState);
    if (startupIr) ready.url += "#startupIr=" + startupIr.token;
    ready.pairUrl = ready.url + (startupIr ? "&" : "#") + "ngb=" + workbench.pair;
    ready.stateFile = workbench.state;
    await writeLauncherState(launcherState);
  } catch (error) {
    log.error("session.write_failed", error, { operation: "session.write", code: error.code || "STATE_WRITE_FAILED" });
    process.exitCode = 1;
    return;
  }
  if (shuttingDown) return;
  const interactive = options.interactive ?? process.stdin.isTTY;
  console.log(interactive && process.stdout.isTTY
    ? formatPromptStartup(ready, { dualLoopback: options.bindHosts.length === 2 })
    : JSON.stringify(ready));
  log.write("info", "server.ready", "Preview server ready", { host, port });
  if (interactive) terminal(workbench, () => shutdown("quit"), log);
  if (options.openBrowser) openBrowser(ready.pairUrl);
  if (options.parentDeath) {
    parentCheck = setInterval(() => {
      if (process.ppid !== parentPid || !isProcessAlive(parentPid) || callerPid === 0 || !isProcessAlive(callerPid)) shutdown("parent-exited");
    }, 500);
  }
  started = true;
}

function openBrowser(url) {
  const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (error) => {
      log.error("browser.open_failed", error);
    });
    child.on("exit", (code) => { if (code) log.error("browser.open_failed", new Error("Browser opener exited unsuccessfully"), { exitCode: code }); });
    child.unref();
  } catch (error) {
    log.error("browser.open_failed", error);
  }
}
