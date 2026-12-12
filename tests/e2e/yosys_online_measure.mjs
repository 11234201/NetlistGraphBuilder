import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

export async function ready(page, whole = false) {
  const count = await page.waitForFunction(large => {
    const m = document.querySelector("#schematicMount"), v = m?.__ngbViewportInspect?.();
    if (!v || v.painting) return false;
    if (v.backend === "canvas") return v.visibleNodeCount > (large ? 2000 : 0) && v.visibleNodeCount;
    return !large && m.querySelectorAll("svg .node").length;
  }, whole);
  return count.jsonValue();
}

export async function createMeasurements(page, samples) {
  await page.addInitScript(() => {
    let current;
    const observer = new PerformanceObserver(list => {
      if (current) for (const e of list.getEntries()) current.tasks.push({ start: e.startTime, ms: e.duration });
    });
    observer.observe({ type: "longtask" });
    window.startMeasure = () => {
      const sample = current = { browserStart: performance.now(), frameGapMs: 0, frames: 0, tasks: [], worker: [], inputs: [] };
      let previous = performance.now();
      function tick() {
        if (sample !== current) return;
        const now = performance.now();
        sample.frameGapMs = Math.max(sample.frameGapMs, now - previous);
        sample.frames++;
        previous = now;
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    };
    window.recordInput = input => current?.inputs.push(input);
    window.stopMeasure = async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const sample = current;
      current = null;
      return sample;
    };
    // Observe Worker handoffs without reading, cloning or replacing the payload.
    window.Worker = new Proxy(window.Worker, { construct(target, args) {
      const worker = Reflect.construct(target, args), name = String(args[0]).split("/").at(-1);
      const send = worker.postMessage.bind(worker);
      worker.postMessage = (...values) => {
        current?.worker.push({ name, sent: performance.now() });
        return send(...values);
      };
      worker.addEventListener("message", () => current?.worker.push({ name, received: performance.now() }));
      return worker;
    } });
  });
  const pending = new WeakMap();
  let requests;
  page.on("request", r => {
    if (!requests || !r.url().endsWith("/api/provider/rpc")) return;
    const record = { method: r.postDataJSON().method, start: performance.now() };
    requests.push(record);
    pending.set(r, record);
  });
  page.on("requestfinished", r => {
    const record = pending.get(r);
    if (record) record.ms = performance.now() - record.start;
  });
  return async function measure(label, action) {
    await page.evaluate(() => window.startMeasure());
    const row = { label, start: performance.now(), rpc: [] };
    samples.views.push(row);
    requests = row.rpc;
    try {
      const result = await action();
      Object.assign(row, await page.evaluate(() => window.stopMeasure()));
      row.ms = performance.now() - row.start;
      assert.ok(row.frames > 0);
      console.log(label, Math.round(row.ms), "ms, frame gap", Math.round(row.frameGapMs));
      return result;
    } catch (error) {
      row.failed = true;
      row.ms = performance.now() - row.start;
      try { Object.assign(row, await page.evaluate(() => window.stopMeasure())); } catch { /* Preserve the operation error. */ }
      throw error;
    } finally { requests = null; }
  };
}

// Send real pointer input only while the original drawing is connected.
// The Node observer sees both the transformed viewport and the owner reply.
// Never credit a response first seen after the operation finished.
export async function interact(page, waitForCompletion, submit) {
  const drawing = await page.locator("#schematicMount > :first-child").elementHandle();
  const origin = () => drawing.evaluate(async root => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    if (!root.isConnected) return null;
    const host = getViewportHost(root.parentElement), r = host.getViewportRect();
    for (const dx of [.15, .8, .25, .65, .05, .95]) for (const dy of [.2, .75, .4, .6, .05, .95]) {
      const x = r.left + dx * r.width, y = r.top + dy * r.height;
      if (root.parentElement.contains(document.elementFromPoint(x, y)) && !host.hitTest(x, y)) return { x, y };
    }
    throw new Error("Missing blank pan origin");
  });
  const read = () => drawing.evaluate(async root => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    return root.isConnected && getViewportHost(root.parentElement).getTransform();
  });
  // Hold the original mount even if submission itself takes a long time.
  if (submit) await submit();
  const start = performance.now(), overlap = { panMs: null, zoomMs: null, endMs: null };
  const task = waitForCompletion().finally(() => { overlap.endMs = performance.now() - start; });
  async function gestures() {
    for (let i = 0; overlap.endMs === null; i++) {
      const before = await read();
      if (!before || overlap.endMs !== null) break;
      const point = await origin();
      if (!point || overlap.endMs !== null) break;
      const { x, y } = point, dir = i % 4 < 2 ? 1 : -1;
      const kind = i % 2 ? "zoom" : "pan", sent = performance.now();
      await page.mouse.move(x, y);
      if (kind === "zoom") await page.mouse.wheel(0, -dir * 55);
      else {
        await page.mouse.down();
        await page.mouse.move(x + dir * 16, y + dir * 8, { steps: 2 });
        await page.mouse.up();
      }
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const after = await read(), observed = performance.now(), pending = overlap.endMs === null && Boolean(after);
      if (pending && kind === "zoom" && after.scale !== before.scale) overlap.zoomMs ??= observed - start;
      if (pending && kind === "pan" && after.scale === before.scale && (after.x !== before.x || after.y !== before.y))
        overlap.panMs ??= observed - start;
      await page.evaluate(row => window.recordInput(row), { kind, sent, observed, before, after, pending });
      await Promise.race([task, sleep(i === 0 ? 50 : 350)]);
    }
  }
  try {
    await Promise.all([task, gestures()]);
    return overlap;
  } finally { await drawing.dispose(); }
}
