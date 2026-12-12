import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { p95, until } from "./large_shell_probe.mjs";

async function target(page, used) {
  return page.evaluate(async used => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const mount = document.querySelector("#schematicMount");
    const host = getViewportHost(mount);
    const box = document.querySelector("#canvas").getBoundingClientRect();
    const scene = window.largeProbe.scene();
    const min = host.screenToScene(box.left, box.top);
    const max = host.screenToScene(box.right, box.bottom);
    let seen = 0;
    for (const node of scene.nodes) {
      if (node.kind !== "cell" || !node.id.startsWith("cell:") || used.includes(node.id)) continue;
      // Avoid reading the canvas's DOM bounds once per off-screen gate.
      const cx = node.x + node.width / 2, cy = node.y + node.height / 2;
      if (cx < min.x || cx > max.x || cy < min.y || cy > max.y) continue;
      const p = host.sceneToScreen(cx, cy);
      const x = Math.round(p.x), y = Math.round(p.y);
      if (seen++ === 0) window.largeProbe.lastTarget = { id: node.id, x, y, actual: host.hitTest(x, y)?.nodeId,
        hit: document.elementFromPoint(x, y)?.tagName, used: used.length };
      if (x < box.left + 20 || x > box.right - 20 || y < box.top + 20 || y > box.bottom - 20 ||
          !mount.contains(document.elementFromPoint(x, y))) continue;
      if (host.hitTest(x, y)?.nodeId === node.id) {
        const source = window.largeProbe.graph().nodes.find(n => n.id === node.id)?.ref;
        if (source?.instance) return { x, y, id: node.id, localId: source.instance };
      }
    }
  }, used);
}

async function origin(page) {
  return page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const mount = document.querySelector("#schematicMount"), host = getViewportHost(mount);
    const box = document.querySelector("#canvas").getBoundingClientRect();
    for (let dx = 40; dx < box.width - 40; dx += 23) for (let dy = 40; dy < box.height - 40; dy += 23) {
      const x = box.x + dx, y = box.y + dy;
      if (mount.contains(document.elementFromPoint(x, y)) && !host.hitTest(x, y)) return { x, y };
    }
    throw new Error("Unable to find a blank point for a real pan");
  });
}

async function begin(page) {
  await page.evaluate(async () => {
    const { getViewportHost } = await import("/src/ui/viewport_host.js");
    const mount = document.querySelector("#schematicMount"), host = getViewportHost(mount);
    const gaps = [], tasks = [];
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
    observer.observe({ type: "longtask" });
    let last = performance.now(), old = host.getTransform(), raf, pans = 0, zooms = 0;
    const start = last;
    function frame() {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
      const current = host.getTransform();
      if (current.scale !== old.scale) zooms++;
      else if (current.x !== old.x || current.y !== old.y) pans++;
      old = current;
      raf = requestAnimationFrame(frame);
    }
    window.largeProbe.stop = () => {
      cancelAnimationFrame(raf);
      tasks.push(...observer.takeRecords());
      observer.disconnect();
      const elapsedMs = performance.now() - start;
      return { elapsedMs, gaps, pans, zooms, longTasks: tasks.map(t => t.duration) };
    };
    raf = requestAnimationFrame(frame);
  });
}

export async function gestures({ page, shell, report }, { duration = 3000, click = true, during } = {}) {
  const events = [], used = [];
  if (click) {
    // At Fit a gate may occupy less than a physical pixel. Keep the same
    // Whole graph and zoom in around the centre before timed interactions.
    const box = await page.locator("#canvas").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -120);
    await sleep(350);
  }
  await begin(page);
  const started = performance.now();
  let round = 0;
  while (performance.now() - started < duration || (click && used.length < 3)) {
    const blank = await origin(page);
    const direction = ++round % 2 ? 1 : -1;
    await page.mouse.move(blank.x, blank.y);
    await page.mouse.down();
    for (let i = 1; i <= 6; i++) {
      await page.mouse.move(blank.x + 3 * i * direction, blank.y + i * direction);
      await sleep(18);
    }
    await page.mouse.up();
    if (round === 1) await during?.();
    if (click) {
      const hit = await until(() => target(page, used), "visible cell hit", 2000).catch(async error => {
        report.missingTarget = await page.evaluate(() => window.largeProbe.lastTarget);
        throw error;
      });
      used.push(hit.id);
      const at = performance.now();
      await page.mouse.click(hit.x, hit.y);
      const selected = await until(() => shell.selections.find(value =>
        value.received > at && value.localId === hit.localId), "matching Tcl SSE callback", 3000).catch(async error => {
        report.missingSelection = { hit, events: shell.selections.slice(-3),
          selected: await page.evaluate(() => document.querySelector("#schematicMount").__ngbViewportInspect().selection?.nodeIds?.slice(0, 3)),
          subscribed: await shell.run("dict size $::ngb::selectionStreams"), errors: await shell.run("dict size $::ngb::selectionErrors") };
        throw error;
      });
      events.push({ id: selected.id, node: hit.id, latencyMs: selected.received - at });
    }
    const box = await page.locator("#canvas").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, i < 2 ? -40 : 40);
      await sleep(18);
    }
  }
  const data = await page.evaluate(() => window.largeProbe.stop());
  report.gestures = { ...data, frameP95Ms: p95(data.gaps), longestFrameMs: Math.max(...data.gaps),
    blockingMs: data.longTasks.reduce((n, d) => n + Math.max(0, d - 50), 0), events,
    selectionP95Ms: click ? p95(events.map(event => event.latencyMs)) : null };
  assert.ok(data.pans && data.zooms, "Real pan and zoom transforms required");
  if (click) assert.ok(events.length >= 3, "At least three matching click/SSE pairs required");
  return used;
}
