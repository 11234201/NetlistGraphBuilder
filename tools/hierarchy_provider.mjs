import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hierarchyHttp, logHierarchyFailure } from "./hierarchy_http.mjs";
import { startGateIndex } from "./hierarchy_index.mjs";
import { readProviderToken } from "./provider_proxy.mjs";
import { createTerminalLog } from "./terminal_log.mjs";

const fail = (code, message, cause) => { throw Object.assign(new Error(message, { cause }), { code }); };
const context = { corner: "typical", mode: "setup", unit: "ns" };
const unavailable = cause => fail("PROVIDER_UNREACHABLE", "The requested hierarchy data could not be prepared", cause);
const validInput = value => typeof value === "string" && value.length > 0 && !value.includes("\0");

// Keep the initial handshake below both 15 s RPC deadlines. The client
// can retry a busy handshake within the shell's 30 s startup deadline.
const directoryHandshakeMs = 10000;
async function waitForIndex(indexed, signal, handshake = false) {
  const cancelled = Promise.withResolvers();
  const cancel = () => cancelled.reject(Object.assign(new Error("Hierarchy query stopped"), { code: "CANCELLED" }));
  const timer = handshake && setTimeout(() => cancelled.reject(Object.assign(
    new Error("Hierarchy directory still loading"), { code: "PROVIDER_BUSY" })), directoryHandshakeMs);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try { return await Promise.race([indexed, cancelled.promise]); }
  catch (error) {
    if (error?.code === "CANCELLED" || error?.code === "PROVIDER_BUSY") throw error;
    unavailable(error);
  }
  finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function createHierarchyProvider({ token, netlist, top, liberty, sdc, sta, log,
  signal, notify = () => {}, temp = tmpdir(), timingFactory, earlyListen = false, indexFactory = startGateIndex }) {
  const libraries = Array.isArray(liberty) ? liberty : [liberty];
  if (!libraries.length || ![netlist, top, ...libraries].every(validInput) ||
      (sdc !== undefined && !validInput(sdc)) || (sta !== undefined && (!sdc || !validInput(sta))))
    fail("hierarchy.invalid-input", "Provide a hierarchical netlist, top, Liberty and an SDC for STA");
  const started = performance.now(), elapsed = () => performance.now() - started;
  const designId = basename(netlist, extname(netlist));
  const controller = new AbortController();
  const shutdown = () => controller.abort();
  const data = { designId, topModule: top };
  const output = await mkdtemp(join(temp, "ngb-hierarchy-"));
  let index, directory, full, timing, transport, timingTask, failed, closing;
  signal?.addEventListener("abort", shutdown, { once: true });
  function report(phase) {
    const state = { ...data, phase };
    try { log?.write("info", "hierarchy." + phase, "Hierarchy " + phase, state, false); } catch { /* Optional sink. */ }
    notify(state);
  }
  function markFailed(operation, error) {
    if (controller.signal.aborted || (failed && operation === "hierarchy.timing")) return;
    failed ||= error;
    const code = error?.code || operation + ".failed";
    logHierarchyFailure(log, operation + ".failed", error, { operation, code, designId, elapsedMs: elapsed() }, token);
    transport?.publish(operation + ".failed", "idle");
    notify({ ...data, phase: "failed", code });
  }
  async function dispatch(method, params, requestSignal) {
    if (!directory) await waitForIndex(index.directory, requestSignal, method === "provider.getCapabilities");
    if (method === "provider.getCapabilities") {
      const base = await directory.dispatch(method, params, requestSignal);
      return { ...base, providerName: "Indexed hierarchy", capabilities: [...base.capabilities, "revisionEvents",
        "providerStateEvents", ...(sdc ? ["timing"] : [])], ...(sdc && { timingContexts: [context] }) };
    }
    if (method === "events.subscribe") {
      if (params.designId !== designId || params.sinceRevision > 1) fail("STALE_REVISION", "Unknown hierarchy revision");
      return { subscribed: true, designId, sourceRevision: 1 };
    }
    if (method === "timing.getOverlay") {
      if (!sdc || !Array.isArray(params?.occurrencePath) || params.corner !== context.corner || params.mode !== context.mode ||
          params.scope !== (params.occurrencePath.length ? "occurrence" : "module"))
        fail("OBJECT_NOT_FOUND", "Unknown STA context or occurrence");
      directory.checkScope(params);
      if (failed) unavailable(failed);
      if (timing) return timing.dispatch(params, requestSignal);
      const { revision, scope, ...binding } = params;
      return { ...binding, sourceRevision: revision, unit: context.unit, staRunId: "pending", records: [], paths: [] };
    }
    if (method === "design.getInfo" || method === "design.getHierarchy" ||
        (method === "design.getModuleGraph" && !params.includeLeafCells))
      return directory.dispatch(method, params, requestSignal);
    const adapter = full || (await waitForIndex(index.indexed, requestSignal)).adapter;
    return adapter.dispatch(method, params, requestSignal);
  }
  async function listen() {
    transport = hierarchyHttp({ token, designId, dispatch, log });
    data.port = (await transport.listen()).port;
    controller.signal.throwIfAborted();
  }
  async function close() {
    if (!closing) closing = (async () => {
      signal?.removeEventListener("abort", shutdown);
      shutdown();
      // Drain in-flight reads before releasing SQLite and always attempt each
      // cleanup. Keep the first error if more than one resource fails to close.
      const errors = [];
      try { await transport?.close(); } catch (error) { errors.push(error); }
      const result = await timingTask?.catch(() => null);
      try { await result?.close(); } catch (error) { errors.push(error); }
      try { await index?.close(); } catch (error) { errors.push(error); }
      try { await rm(output, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      if (errors.length) throw errors[0];
    })();
    return closing;
  }
  try {
    signal?.throwIfAborted();
    const inputs = { netlist, top, liberty: libraries, output,
      designId, signal: controller.signal };
    index = indexFactory(inputs);
    if (sdc) {
      timingTask = (async () => {
        const factory = timingFactory || (await import("./hierarchy_timing.mjs")).createHierarchyTiming;
        return factory({ ...inputs, sdc, sta, log, indexReady: index.indexed, indexPath: join(output, "indexed.sqlite") });
      })();
      timingTask.catch(() => {}); // Observe early rejections until the directory has opened.
    }
    // Only a new desktop session may open the workbench ahead of directory
    // validation. Its first RPC is owned by the normal live import activity.
    if (earlyListen) {
      await listen();
      report("listening");
    }
    const first = await index.directory;
    directory = first.adapter;
    controller.signal.throwIfAborted();
    if (!transport) await listen();
    Object.assign(data, { directoryMs: elapsed(), sha256: first.sha256, expandedCells: first.expandedCells,
      modules: first.modules, reachableModules: first.reachableModules });
    transport.publish("hierarchy.index", "busy");
    if (sdc) transport.publish("hierarchy.timing", "busy");
    report("directory");
    const indexed = index.indexed.then(result => {
      controller.signal.throwIfAborted();
      full = result.adapter;
      Object.assign(data, { indexMs: elapsed(), indexPath: result.indexPath, boundaries: result.boundaries });
      transport.publish("hierarchy.index", "idle");
      if (!failed) report("indexed");
    });
    indexed.catch(error => markFailed("hierarchy.index", error));
    // STA can fail before the full index exists. Reject ready and publish the
    // failure now, but keep the independent gate index usable when it finishes.
    const ready = Promise.all([indexed, timingTask]).then(([, analysis]) => {
      controller.signal.throwIfAborted();
      if (sdc) {
        if (analysis.info.netlistSha256 !== first.sha256)
          fail("hierarchy.sta-mismatch", "The timing run belongs to another netlist");
        timing = analysis;
        data.timing = analysis.info;
        transport.publish("hierarchy.timing", "idle");
      }
      data.readyMs = elapsed();
      report("ready");
      return data;
    });
    ready.catch(error => markFailed("hierarchy.timing", error));
    return { port: data.port, ready, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) {
      logHierarchyFailure(log, "hierarchy.close-failed", cleanupError, {
        operation: "hierarchy.close", code: "hierarchy.close-failed", designId
      }, token);
    }
    throw error;
  }
}

async function main() {
  const log = createTerminalLog("hierarchy-provider"), stop = new AbortController();
  const notify = status => process.stdout.write(JSON.stringify(status) + "\n");
  const halt = () => stop.abort();
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  process.stdout.on("error", halt);
  process.stdin.on("end", halt).on("error", halt).on("data", halt);
  let provider;
  try {
    const token = readProviderToken();
    delete process.env.NGB_PROVIDER_TOKEN; // No credential in Python or STA subprocesses.
    const earlyListen = process.argv[2] === "--early-listen";
    const [netlist, top, sdc, sta, ...liberty] = process.argv.slice(earlyListen ? 3 : 2);
    provider = await createHierarchyProvider({ token, netlist, top, earlyListen, sdc: sdc || undefined, sta: sta || undefined,
      liberty, log, signal: stop.signal, notify });
    if (!stop.signal.aborted) await new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
  } catch (error) {
    if (!stop.signal.aborted) {
      const code = error.code || "hierarchy.start-failed";
      log.error("hierarchy.start-failed", error, { operation: "hierarchy.start", code });
      notify({ phase: "failed", code });
      process.exitCode = 1;
    }
  } finally {
    process.stdin.destroy();
    try { await provider?.close(); }
    catch (error) {
      log.error("hierarchy.close-failed", error, { operation: "hierarchy.close", code: "hierarchy.close-failed" });
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
