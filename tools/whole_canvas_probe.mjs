import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { installInteractionObserver } from "../tests/e2e/interaction_observer.mjs";
import { gestures } from "../tests/e2e/large_shell_gestures.mjs";
import { afterPaint, until } from "../tests/e2e/large_shell_probe.mjs";

// Intercept just this response during startup. Guard every landmark so a
// changed renderer cannot silently produce empty or mislabelled samples.
export function instrumentRenderer(source) {
  function insert(marker, replacement) {
    assert.equal(source.split(marker).length, 2, "Expected one renderer landmark: " + marker);
    source = source.replace(marker, replacement);
  }
  insert("let pendingFrame = null;", `let pendingFrame = null, queuedPaint;`);
  insert("const epoch = paintEpoch;", `const epoch = paintEpoch;
    const phase = window.__wholePhase, sample = phase?.beginPaint();`);
  // A recovery can be queued even when no animation frame is pending.
  // Clear ownership before executing the callback so a nested paint or a
  // late task from an earlier epoch cannot cancel the wrong sample.
  insert("function schedule(callback) {", `function schedule(callback) {
      queuedPaint = sample && { phase, sample };`);
  insert("if (pendingFrame !== null) cancelFrame(pendingFrame);", `if (queuedPaint) {
      queuedPaint.sample.cancelled = pendingFrame === null ? "task" : "frame";
      queuedPaint.phase.cancelled.push(now());
      queuedPaint = null;
    }
    if (pendingFrame !== null) cancelFrame(pendingFrame);`);
  insert("try { callback(); } catch (error) { onError(error); }", `queuedPaint = null;
        const started = now();
        try { callback(); } catch (error) { onError(error); }
        finally { sample?.callbacks.push({ started, ms: now() - started }); }`);
  insert("const visible = visibleGeometry(scene, view);", `const query = now();
      const visible = visibleGeometry(scene, view);
      if (sample) sample.queryMs = now() - query;`);
  const commit = "onPaint({ ...view, nodeIndexes, wireIndexes }, nodeCount, wireCount, detail);";
  insert(commit, `{
        const start = now();
        ${commit}
        phase?.commit(sample, start, now() - start);
      }`);
  return source;
}

// Everything below that runs in the page uses the browser's performance
// clock. Neither DOM geometry reads nor protocol round trips occur per frame.
async function setup() {
  const { getViewportHost } = await import("/src/ui/viewport_host.js");
  const mount = document.querySelector("#schematicMount");
  const canvas = document.querySelector("#canvas");
  const base = mount.querySelector(".schematic-canvas-base");
  const host = getViewportHost(mount);
  window.__canvasBaseline = { readViewportHost: () => host };
  for (const type of ["pointermove", "pointerdown", "pointerup", "wheel"]) {
    canvas.addEventListener(type, event => {
      const phase = window.__wholePhase;
      if (phase && event.isTrusted) phase.inputs.push({ type, time: performance.now(),
        x: event.clientX, y: event.clientY, buttons: event.buttons, delta: event.deltaY });
    }, true);
  }
  window.startWholePhase = kind => {
    window.__interaction.begin(kind);
    const { visibleCount, visibleNodeCount, detail } = host.inspect();
    const data = { started: performance.now(), visibleCount, visibleNodeCount, detail,
      inputs: [], frames: [], paints: [], cancelled: [], tasks: [],
      startCamera: host.getTransform(), startCommits: window.largeProbe.commits };
    const tasks = new PerformanceObserver(list => data.tasks.push(...list.getEntries()));
    tasks.observe({ type: "longtask" });
    let id;
    function frame() {
      data.frames.push({ time: performance.now(), ...host.getTransform(), preview: Boolean(base.style.transform),
        painting: host.inspect().painting });
      id = requestAnimationFrame(frame);
    }
    id = requestAnimationFrame(frame);
    window.__wholePhase = {
      inputs: data.inputs,
      cancelled: data.cancelled,
      beginPaint() {
        const paint = { requested: performance.now(), camera: host.getTransform(), callbacks: [] };
        data.paints.push(paint);
        return paint;
      },
      commit(paint, start, ms) {
        const current = host.getTransform();
        paint.commit = { start, ms, stale: ["x", "y", "scale"].some(key => paint.camera[key] !== current[key]) };
      },
      release() { data.endOfDriver = performance.now(); },
      stop() {
        cancelAnimationFrame(id);
        data.tasks.push(...tasks.takeRecords());
        tasks.disconnect();
        data.tasks = data.tasks.map(({ startTime, duration }) => ({ startTime, duration }));
        const { saves, ...observer } = window.__interaction.end();
        delete window.__wholePhase;
        return { ...data, observer, endCamera: host.getTransform(), ended: performance.now(),
          workspaceCommits: window.largeProbe.commits - data.startCommits };
      }
    };
  };
  const { visibleCount, visibleNodeCount, detail } = host.inspect();
  return { visibleCount, visibleNodeCount, detail, backend: host.backend, dpr: devicePixelRatio,
    viewport: [innerWidth, innerHeight], layers: [...mount.querySelectorAll("canvas")].map(layer =>
      ({ name: layer.className, width: layer.width, height: layer.height, display: layer.style.display })) };
}

function targets(count) {
  const host = window.__canvasBaseline.readViewportHost();
  const mount = document.querySelector("#schematicMount");
  const box = document.querySelector("#canvas").getBoundingClientRect();
  const inside = (x, y) => mount.contains(document.elementFromPoint(x, y));
  if (!count) {
    for (let x = box.left + 40; x < box.right - 40; x += 23) {
      for (let y = box.top + 40; y < box.bottom - 40; y += 23) {
        if (inside(x, y) && !host.hitTest(x, y)) return { x, y };
      }
    }
    throw new Error("No blank canvas position for pan");
  }
  const ids = new Map(window.largeProbe.graph().nodes.map(node => [node.id, node.ref?.instance]));
  const hits = [], selected = host.inspect().selection?.nodeIds || [];
  const min = host.screenToScene(box.left + 20, box.top + 20);
  const max = host.screenToScene(box.right - 20, box.bottom - 20);
  for (const node of window.largeProbe.scene().nodes) {
    if (node.kind !== "cell" || !ids.get(node.id) || selected.includes(node.id)) continue;
    const cx = node.x + node.width / 2, cy = node.y + node.height / 2;
    if (cx < min.x || cx > max.x || cy < min.y || cy > max.y) continue;
    const point = host.sceneToScreen(cx, cy);
    const x = Math.round(point.x), y = Math.round(point.y);
    if (!inside(x, y) || host.hitTest(x, y)?.nodeId !== node.id) continue;
    hits.push({ id: node.id, localId: ids.get(node.id), x, y });
    if (hits.length === count) return hits;
  }
  throw new Error("Insufficient distinct visible cells for clicks");
}

async function settle(page) {
  await afterPaint(page);
  await page.waitForFunction(() => !document.querySelector("#canvas").matches(".is-panning,.is-view-interacting")
    && !document.querySelector("#schematicMount").__ngbViewportInspect().painting, null, { timeout: 5000 });
  await afterPaint(page);
}

async function clickCells({ page, shell }, clicks) {
  // Locate all targets before starting the click clock.
  for (const hit of clicks) {
    const index = shell.selections.length;
    hit.sent = performance.now();
    await page.mouse.click(hit.x, hit.y);
    const event = await until(() => shell.selections[index], "Tcl click callback", 3000);
    hit.tcl = event;
    hit.latencyMs = event.received - hit.sent;
    assert.equal(event.localId, hit.localId, "Wrong Tcl selection identity");
    await sleep(120);
  }
}

async function drive(context) {
  const { page, report, shell } = context;
  const phases = report.phases = {};
  const mouse = page.mouse;
  async function phase(name, kind, run) {
    const index = shell.selections.length;
    await page.evaluate(({ name, kind }) => {
      performance.mark("whole." + name);
      window.startWholePhase(kind);
    }, { name, kind });
    await run();
    await page.evaluate(() => window.__wholePhase.release());
    await settle(page);
    const data = phases[name] = await page.evaluate(() => window.__wholePhase.stop());
    data.tcl = shell.selections.slice(index);
  }
  // Keep the existing mixed gesture driver, including its original warm-up,
  // timing window, click validation and variable number of real iterations.
  await phase("mixed", "select", () => gestures(context));
  await page.locator("#fitButton").click();
  await settle(page);
  const box = await page.locator("#canvas").boundingBox();
  await mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let n = 0; n < 3; n++) await mouse.wheel(0, -120);
  await sleep(350);
  await settle(page);
  await phase("idle", "idle", () => sleep(1750));
  const origin = await page.evaluate(targets);
  const move = (step = 0) => mouse.move(origin.x + step * 3, origin.y + step);
  const sweep = async () => {
    for (let i = 1; i <= 60; i++) {
      await move(Math.min(i % 12, 12 - i % 12));
      await sleep(18);
    }
  };
  await move();
  await phase("hover", "hover", sweep);
  await phase("pan", "pan", async () => {
    await mouse.down();
    await sweep();
    await mouse.up();
  });
  async function shortPans(point, takeover) {
    for (let i = 0; i < 8; i++) {
      const x = point.x + i % 2 * 18, y = point.y + i % 2 * 6;
      const direction = i % 2 ? -1 : 1;
      await mouse.move(x, y);
      if (takeover) await mouse.wheel(0, direction * 40);
      await mouse.down();
      for (let step = 1; step <= 6; step++) {
        await mouse.move(x + 3 * step * direction, y + step * direction);
        await sleep(18);
      }
      await mouse.up();
      await sleep(110);
    }
  }
  await phase("release", "pan", () => shortPans(origin, false));
  await mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (const name of ["wheel", "intermittent"]) {
    await phase(name, "zoom", async () => {
      for (let i = 0; i < 40; i++) {
        await mouse.wheel(0, i % 4 < 2 ? -40 : 40);
        await sleep(name === "intermittent" && i % 4 === 3 ? 150 : 18);
      }
    });
  }
  const blank = await page.evaluate(targets);
  await phase("takeover", "pan", () => shortPans(blank, true));
  const clicks = report.clicks = await page.evaluate(targets, 20);
  await phase("click", "select", () => clickCells(context, clicks));
}

// Traces can contain pairing URLs and JavaScript arguments. Keep only the
// timing tracks and process/thread names needed by the Chrome trace viewer.
export function traceEntry({ cat, name, ph, pid, tid, ts, dur, args }) {
  if (ph === "M" && ["process_name", "thread_name"].includes(name)) {
    return { cat, name, ph, pid, tid, ts, args: { name: args.name } };
  }
  if (!/^[a-zA-Z0-9_: .()-]+$/.test(name) || !["X", "B", "E", "I", "R"].includes(ph)) return null;
  return { cat, name, ph, pid, tid, ts, dur };
}

async function traced(context) {
  const { page, output } = context;
  const session = await page.context().newCDPSession(page);
  const traceEvents = [];
  session.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      const entry = traceEntry(event);
      if (entry) traceEvents.push(entry);
    }
  });
  await session.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing,input,toplevel,cc,viz,gpu",
    transferMode: "ReportEvents" });
  await drive(context);
  const complete = new Promise(resolve => session.once("Tracing.tracingComplete", resolve));
  await session.send("Tracing.end");
  await complete;
  await session.detach();
  assert.ok(traceEvents.length, "Missing trace");
  await writeFile(join(output, "trace.json"), JSON.stringify({ traceEvents }));
}

export async function runProbe(context, { root, whole, plain, trace }) {
  const { page, report, open, server } = context;
  const cdp = await page.context().browser().newBrowserCDPSession();
  const { gpu } = await cdp.send("SystemInfo.getInfo");
  await cdp.detach();
  report.graphics = { renderer: gpu.auxAttributes?.glRenderer, compositing: gpu.featureStatus?.gpu_compositing,
    rasterization: gpu.featureStatus?.rasterization, canvas: gpu.featureStatus?.canvas_oop_rasterization };
  const route = "**/render/canvas/canvas_renderer.js";
  if (!plain) {
    const body = instrumentRenderer(await readFile(join(root, "src/render/canvas/canvas_renderer.js"), "utf8"));
    await page.route(route, request => request.fulfill({ contentType: "text/javascript", body }));
    await page.addInitScript(installInteractionObserver);
  }
  await open();
  await whole(context, 10000);
  if (plain) await gestures(context);
  else {
    await page.unroute(route);
    report.canvas = await page.evaluate(setup);
    if (trace) await traced(context);
    else await drive(context);
  }
  const modules = server.requests().filter(r => r.method === "design.getModuleGraph" && r.includeLeafCells !== false);
  assert.deepEqual(modules.map(r => r.moduleName), ["top"], "Expected one full graph read");
}
