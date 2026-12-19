import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { loadavg, cpus } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { observeBackend, observePage } from "./acceptance_diagnostics.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const rtl = join(root, "examples/yosys_adapter/qa_scenario/soc_opt_demo_large.v");
const provider = process.env.NGB_INTERACTION_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID;

export function p95(samples) {
  assert.ok(samples.length && samples.every(Number.isFinite), "No valid timing samples");
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
}

export const afterPaint = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

// Keep idle waits (e.g. waiting for the new index) out of frame quantiles.
export async function startFrameProbe(page) {
  await page.evaluate(() => {
    const gaps = [], longTasks = [];
    const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(t => t.duration)));
    observer.observe({ type: "longtask" });
    let last, handle;
    function sample(now) {
      if (last !== undefined && now > last) gaps.push(now - last);
      last = now;
      handle = requestAnimationFrame(sample);
    }
    handle = requestAnimationFrame(sample);
    window.largeProbe.stopFrames = () => {
      cancelAnimationFrame(handle);
      longTasks.push(...observer.takeRecords().map(t => t.duration));
      observer.disconnect();
      delete window.largeProbe.stopFrames;
      return { gaps, longTasks };
    };
  });
}

export async function finishFrameProbe({ page, report }) {
  const { gaps, longTasks } = await page.evaluate(() => window.largeProbe.stopFrames());
  const samples = report.interaction ??= { gaps: [], longTasks: [] };
  samples.gaps.push(...gaps);
  samples.longTasks.push(...longTasks);
}

export function verifyDiagnostics(diagnostics, expectedFailure) {
  const errors = diagnostics.filter(entry => entry.level === "error");
  if (expectedFailure) {
    // The negative scenario permits exactly one classified failure. The
    // workflow may surface a recoverable missing object as a warning.
    const expected = diagnostics.filter(entry => entry.code === expectedFailure);
    assert.equal(expected.length, 1, "Missing or duplicate failure diagnostic");
    assert.ok(expected[0].level === "warning" || expected[0].level === "error");
    assert.deepEqual(errors.filter(entry => entry !== expected[0]), []);
  } else assert.deepEqual(errors, [], "Unexpected Process Log error");
}

export async function until(read, reason, timeout = 10000) {
  const started = performance.now();
  do {
    const value = await read();
    if (value) return value;
    await sleep(10);
  } while (performance.now() - started < timeout);
  throw new Error("Missing " + reason);
}

// Never paste names obtained from Yosys, the browser or a receipt as Tcl source.
export const literal = value => "[encoding convertfrom utf-8 [binary format H* " + Buffer.from(value).toString("hex") + "]]";
export const cmd = "::ngb::Cmd [::ngb::CurrentState]";

function createShell(output, env) {
  const child = spawn(process.env.NGB_TCLSH || "tclsh", ["tests/e2e/large_shell_session.tcl"], {
    cwd: root, stdio: ["pipe", "pipe", "pipe"],
    // Keep the launcher's temporary Unix-domain socket below sun_path's 108-byte limit.
    env: { ...process.env, ...env, TMPDIR: process.platform === "win32" ? output : "/tmp",
      NGB_PROBE_DIR: output, NGB_LOG_DIR: join(output, "logs"), NGB_QA_RTL: rtl,
      NGB_QA_BINARY: process.env.NGB_LARGE_LAUNCHER || join(root, "ngb"), SSH_CONNECTION: "large-shell" }
  });
  observeBackend(child, "large-shell");
  const selections = [], controls = [], pending = new Map();
  let serial = 0, closed = false;
  const exit = new Promise(resolve => {
    function stop(status) {
      closed = true;
      for (const { reject } of pending.values()) reject(new Error("Tcl session closed unexpectedly"));
      resolve(status);
    }
    child.once("close", stop);
    child.once("error", () => stop(-1));
    child.stdin.on("error", () => stop(-1));
  });
  child.stderr.resume(); // Diagnostics belong to observeBackend and the launcher's private log.
  createInterface({ input: child.stdout }).on("line", line => {
    const match = /^NGB_PROBE (selection|control|result|error) (\d+) ([0-9a-f]*)$/.exec(line);
    if (!match) return;
    const [, type, id, encoded] = match;
    const value = Buffer.from(encoded, "hex").toString();
    if (type === "control") {
      const [event, requestId, code] = value.split(" ");
      controls.push({ event, requestId, ...(code && { code }), eventId: Number(id), received: performance.now() });
      return;
    }
    if (type === "selection") {
      selections.push({ id: Number(id), localId: value, received: performance.now() });
      return;
    }
    const pair = pending.get(id);
    if (!pair) return;
    pending.delete(id);
    if (type === "result") pair.resolve(value);
    else {
      const code = /^NGB ([\w.-]+)/.exec(value)?.[1] || "TCL_FAILED";
      pair.reject(Object.assign(new Error("Tcl command failed: " + code), { code }));
    }
  });
  async function run(script) {
    assert.ok(!closed && !pending.size, "Tcl requires a single outstanding submission");
    const id = String(++serial);
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error("Tcl submission timed out")), 120000);
        child.stdin.write(id + " " + Buffer.from(script).toString("hex") + "\n");
      });
    } finally { clearTimeout(timer); pending.delete(id); }
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 10000);
    try { assert.equal(await exit, 0, "Tcl cleanup failed"); }
    finally { clearTimeout(timer); }
  }
  return { run, selections, controls, close };
}

async function instrumentation(page, paints, diagnostics) {
  await page.addInitScript(() => {
    window.largeProbe = { commits: 0, peak: 0, history: [] };
    const sample = () => {
      const probe = window.largeProbe;
      probe.peak = Math.max(probe.peak, performance.memory.usedJSHeapSize);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    window.addEventListener("ngb:process-log", ({ detail }) => {
      if (["error", "warning"].includes(detail.level)) void window.recordDiagnostic(detail.level, detail.code);
    });
  });
  await page.exposeFunction("recordDiagnostic", (level, code) => diagnostics.push({ level, code }));
  // The runner owns both ends of the clock. A callback after two RAFs
  // includes a presentation opportunity and the CDP notification overhead.
  await page.exposeFunction("recordPaint", data => paints.push({ ...data, received: performance.now() }));
  // Intercept this single module only. A page-wide route would also pause
  // timed control and data-plane requests on their way through Chrome.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Fetch.enable", { patterns: [
    { urlPattern: "*/app/workspace_render_controller.js", requestStage: "Response" }
  ] });
  cdp.on("Fetch.requestPaused", async ({ requestId }) => {
    try {
      const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
      const code = base64Encoded ? Buffer.from(body, "base64").toString() : body;
      const landmark = "onRendered?.(graph);";
      assert.equal(code.split(landmark).length, 2);
      const instrumented = code.replace(landmark, `
      const probe = window.largeProbe;
      const sequence = ++probe.commits;
      probe.scene = () => options.scene?.readDisplayScene?.();
      probe.graph = () => graph;
      const sample = { sequence, mode: graph.view?.mode || "whole", provider: graph.layoutProvider,
        nodes: graph.nodes.length, edges: graph.edges.length, module: state.currentModule?.name,
        roots: state.focusedRootNodeIds?.slice(), path: Boolean(graph.path),
        revision: graph.view?.providerSourceScope?.sourceRevision };
      // A newer commit can replace a stale drawing before the second RAF.
      // Keep these synchronous markers separate from timed paint samples.
      probe.history.push(sample);
      if (probe.history.length > 128) probe.history.shift();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (probe.commits === sequence) void window.recordPaint(sample);
      }));
      ${landmark}`);
      await cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/javascript; charset=utf-8" }],
        body: Buffer.from(instrumented).toString("base64") });
    } catch (error) {
      diagnostics.push({ level: "error", code: "large-shell.instrumentation", error: sanitizeLogDetails(error) });
      await cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  });
}

export async function scenario(name, fixture, execute, { source, yosysSource, hierarchy, mock = {}, baseline = false, expectedFailure, createProvider, revision = 1 } = {}) {
  const outputBase = process.env.NGB_LARGE_EVIDENCE || join(root, "dc_runs", baseline ? "large_shell_baseline" : "large_shell");
  await mkdir(outputBase, { recursive: true });
  const output = await mkdtemp(join(outputBase, name + "-" + fixture + "-"));
  const secret = randomBytes(32).toString("hex");
  let browser, shell, server, page, pair, pairToken, failure;
  const diagnostics = [], paints = [], pageErrors = [];
  const report = { name, fixture, baseline, provider, node: process.version, commit: process.env.NGB_LARGE_COMMIT,
    platform: process.platform, launcher: process.env.NGB_LARGE_LAUNCHER ? "external" : "checkout",
    started: new Date().toISOString(), cores: cpus().length, initialLoad: loadavg(), diagnostics, paints,
    measurement: "Node performance.now() before writing to Tcl until return, or until second RAF after onRendered reaches Node. Selection uses click dispatch to Tcl callback arrival." };
  const clean = text => String(text).replaceAll(secret, "[redacted]").replaceAll(pairToken || secret, "[redacted]")
    .replace(/#ngb=[^\s"']*/g, "#ngb=[redacted]");
  function fail(error, operation) {
    if (!failure) failure = { operation, code: error.code || "large-shell.failed", error: sanitizeLogDetails(error) };
  }
  function verifyPage() {
    if (pageErrors.length) throw pageErrors[0];
    verifyDiagnostics(diagnostics, expectedFailure);
  }
  try {
    const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
    const env = { NGB_PROVIDER_TOKEN: secret, NGB_SHELL_WAIT: baseline ? "1" : "0" };
    if (createProvider) server = await createProvider({ token: secret });
    else if (fixture === "mock") {
      const { createMock1mProvider } = await import("../../tools/mock_1m_provider.mjs");
      server = createMock1mProvider({ token: secret, ...mock });
    }
    if (server) env.NGB_PROVIDER_URL = "http://127.0.0.1:" + (await server.listen()).port;
    if (yosysSource) assert.ok(fixture === "yosys" && !source, "Choose a single Yosys input");
    if (source || yosysSource) await writeFile(join(output, "synthetic.v"), source || yosysSource);
    if (fixture === "yosys") {
      const binary = process.env.NGB_YOSYS_BINARY || "yosys";
      env.NGB_QA_YOSYS = execFileSync("which", [binary], { encoding: "utf8" }).trim();
      report.yosys = execFileSync(binary, ["-V"], { encoding: "utf8" }).trim();
    }
    if (source || fixture === "yosys") {
      report.sha256 = createHash("sha256").update(source || yosysSource || await readFile(rtl)).digest("hex");
    }
    const shellStart = report.shellStarted = performance.now();
    shell = createShell(output, env);
    const { run } = shell;
    report.tcl = await run("info patchlevel");
    report.shellStartMs = performance.now() - shellStart;
    const launchStart = performance.now();
    if (fixture === "yosys") {
      const input = yosysSource ? "[file join $::env(NGB_PROBE_DIR) synthetic.v]" : "$::env(NGB_QA_RTL)";
      pair = await run("source examples/yosys_adapter/qa_scenario/run_qa_commands.tcl\nqa_init $::env(NGB_QA_YOSYS) $::env(NGB_QA_BINARY) " + input);
      report.launchMs = performance.now() - launchStart;
      report.passMs = {};
      report.revisions = [];
      for (const stage of ["hierarchy", "proc", "opt", "techmap", "abc_clean"]) {
        const started = performance.now();
        report.revisions.push(Number(await run("dict get [qa_pass " + stage + "] result sourceRevision")));
        report.passMs[stage] = performance.now() - started;
      }
      assert.deepEqual(report.revisions, [2, 3, 4, 5, 6]);
    } else if (hierarchy) {
      const { netlist, top, liberty, sdc, sta } = hierarchy;
      assert.ok(!server && !source && !yosysSource && liberty.length && sdc && sta);
      pair = await run("source tools/eda/ngb.tcl\n::ngb::ExportShellCommands\n" +
        "gui_start -headless 1 -binary $::env(NGB_QA_BINARY) -hierarchy " + literal(netlist) +
        " -module " + literal(top) + " -liberty [list " + liberty.map(literal).join(" ") +
        "] -sdc " + literal(sdc) + " -sta " + literal(sta));
      report.launchMs = performance.now() - launchStart;
    } else {
      pair = await run("source tools/eda/ngb.tcl\n::ngb::ExportShellCommands\n" +
        "gui_start -headless 1 -binary " + (source ? "$::env(NGB_QA_BINARY) -netlist [file join $::env(NGB_PROBE_DIR) synthetic.v]" :
          process.env.NGB_LARGE_LAUNCHER ? "$::env(NGB_QA_BINARY) -provider $::env(NGB_PROVIDER_URL)" :
            "examples/yosys_adapter/start_provider_gui.sh"));
      report.launchMs = performance.now() - launchStart;
    }
    await run("::ngb::OnSelection [::ngb::CurrentState] ProbeSelection");
    if (!baseline) await run("::ngb::OnPage [::ngb::CurrentState] ProbeControl\n::ngb::OnJob [::ngb::CurrentState] ProbeControl");
    browser = await chromium.launch({ executablePath: process.env.NGB_CHROME, headless: true,
      args: ["--no-sandbox", "--enable-precise-memory-info"] });
    report.browser = browser.version();
    page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    page.setDefaultTimeout(90000);
    await observePage(page, name);
    page.on("request", request => {
      if (!request.url().endsWith("/__ngb/workbench") || request.method() !== "POST") return;
      const { op, lane } = request.postDataJSON();
      if (op === "join") report.joinStarted ??= performance.now();
      if (op === "poll" && lane === "work") report.firstPoll ??= performance.now();
      if (op === "events-publish") report.published = (report.published || 0) + 1;
    });
    page.on("pageerror", error => pageErrors.push(error));
    page.on("crash", () => pageErrors.push(new Error("Browser page crashed")));
    await instrumentation(page, paints, diagnostics);
    async function open() {
      const start = performance.now();
      await page.goto(pair, { waitUntil: "commit" });
      if (source) await page.locator("#workspaceMode").filter({ hasText: "Search-first" }).waitFor();
      else await displayed(page, fixture === "yosys" ? 6 : revision);
      await until(() => report.firstPoll, "work lane", 30000);
      const picker = page.locator("#layoutProviderSelect");
      if (await picker.inputValue() !== provider) {
        await page.locator("#settingsMenu > summary").click();
        await page.locator("#layoutMenu > summary").click();
        await picker.selectOption(provider);
        await page.keyboard.press("Escape");
      }
      assert.equal(await picker.inputValue(), provider);
      if (fixture === "yosys" && !yosysSource) {
        assert.match(await run("dict get [qa_open_core] moduleName"), /core_pipe_large/);
        report.rawCells = Number(await run("dict get [qa_large_preflight] cellCount"));
        assert.ok(report.rawCells > 2000);
      }
      return start;
    }
    pairToken = new URLSearchParams(new URL(pair).hash.slice(1)).get("ngb");
    await execute({ open, report, shell, run, page, server, paints, secret, pairToken, output });
    report.peakHeapMiB = await page.evaluate(() => window.largeProbe.peak / 2 ** 20);
    assert.ok(report.peakHeapMiB > 0);
    verifyPage();
  } catch (error) {
    fail(pageErrors[0] || error, "large-shell." + name);
    report.lastMode = await page?.locator("#workspaceMode").textContent({ timeout: 1000 }).catch(() => null);
    if (page && !page.isClosed()) {
      try {
        if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click({ timeout: 1500 });
        const details = await page.locator("#processLogList li pre").evaluateAll(items =>
          items.map(item => JSON.parse(item.textContent)).filter(row => row?.error).slice(-3));
        report.failureDiagnostics = sanitizeLogDetails(details);
      } catch { /* Preserve original failure. */ }
    }
  } finally {
    if (server?.requests) {
      const allowed = new Set(["method", "requestId", "moduleName", "queryKind", "depth", "limit",
        "revision", "includeLeafCells", "crossHierarchy", "throughCount"]);
      report.requests = server.requests().slice(-256).map(item => Object.fromEntries(Object.entries(item)
        .filter(([key, value]) => allowed.has(key) && ["number", "boolean", "string"].includes(typeof value))
        .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 256) : value])));
    }
    if (shell) report.controls = shell.controls;
    // Let pagehide retire the authenticated polls before stopping the broker.
    for (const resource of [page, browser, shell, server]) {
      try { await resource?.close(); } catch (error) { fail(error, "large-shell.cleanup"); }
    }
    try { verifyPage(); } catch (error) { fail(error, "large-shell.cleanup"); }
    report.finalLoad = loadavg();
    report.status = failure ? "FAILED" : "PASSED";
    const json = clean(JSON.stringify({ ...report, failure }, null, 2));
    await writeFile(join(output, "report.json"), json);
    console.log(JSON.stringify({ name, fixture, output, status: report.status }));
  }
  if (failure) throw new Error(clean(JSON.stringify(failure)));
  return report;
}

export async function displayed(page, rev) {
  await page.waitForFunction(rev => {
    const bar = document.querySelector(".live-provider-status");
    const shown = bar?.querySelector(".live-provider-revision")?.textContent.match(/\bdisplayed rev (\d+)\b/);
    return bar?.getAttribute("aria-busy") === "false" && shown?.[1] === String(rev);
  }, rev);
}

export async function whole({ page, run, report, paints }, minimum) {
  const started = performance.now();
  await run(cmd + " view whole");
  await page.waitForFunction(minimum => {
    const state = document.querySelector("#schematicMount")?.__ngbViewportInspect?.();
    return state?.backend === "canvas" && !state.painting && state.visibleNodeCount >= minimum;
  }, minimum);
  const paint = await until(() => paints.find(p => p.received > started && p.mode === "whole" && p.nodes >= minimum), "Whole paint");
  report.wholeMs = paint.received - started;
  report.wholeNodes = paint.nodes;
  assert.equal(paint.provider, provider);
}
