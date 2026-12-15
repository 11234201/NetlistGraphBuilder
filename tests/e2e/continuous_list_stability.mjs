import assert from "node:assert/strict";
import { importDesign, macro, runInspectorCases } from "./inspector_test_helpers.mjs";

const source = macro(206).replace(".P100(a)", ".P100({a[1],a[1]})")
  .replace("output y", "output [20:0] y").replace("CUSTOM_MACRO", "wire s; CUSTOM_MACRO")
  .replace(".Y(y)", ".Y(s)").replace("endmodule", Array.from({ length: 21 },
    (_, i) => "BUF load" + i + "(.A(s),.Y(y[" + i + "]));").join("\n") + "\nendmodule");

async function run({ page, mount, inspector }) {
  await importDesign(page, "continuity.v", source);
  const node = mount.locator('[data-node-id="cell:one206"] .node-shape').first();
  await node.waitFor();
  await page.locator("#fitButton").click();
  await node.click();
  const panel = page.locator("#inspectorPanel");
  const signals = inspector.locator('[data-inspection-list="pin-signals"]');
  const go = signals.locator("[data-list-go]");
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  async function jump(number) {
    await go.fill(String(number));
    await go.press("Enter");
    await settle();
    const data = await signals.evaluate(host => {
      const button = document.activeElement;
      const rect = button.getBoundingClientRect();
      return { index: button.closest("[data-list-index]")?.dataset.listIndex, viewport: [innerWidth, innerHeight],
        y: rect.y, bottom: rect.bottom, blocker: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.outerHTML.slice(0, 100),
        clickable: button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        width: host.closest("#inspectorPanel").clientWidth, overflow: host.scrollWidth - host.clientWidth,
        mounted: host.querySelectorAll("[data-list-index]").length };
    });
    if (!data.clickable) await page.screenshot({ path: "dc_runs/list_trace/occlusion.png" });
    assert.equal(data.index, String(number - 1), JSON.stringify(data));
    assert.ok(data.clickable && data.overflow <= 1 && data.mounted < 30, JSON.stringify(data));
    return data;
  }
  const sizes = [];
  for (const [width, height] of [[760, 680], [1024, 600], [1366, 768], [1440, 900], [1600, 900], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await settle();
    if (!await panel.isVisible()) await page.locator("#toggleInspectorButton").click();
    await go.waitFor();
    sizes.push({ width, height, ...await jump(100) });
    await jump(201);
    await jump(206);
  }
  // 125% of the CSS layout size exercises non-integer row measurements.
  await page.evaluate(() => { document.documentElement.style.zoom = "125%"; });
  await settle();
  sizes.push({ zoom: 1.25, ...await jump(101) });
  await page.evaluate(() => { document.documentElement.style.zoom = ""; });
  await settle();
  const resize = page.locator("#inspectorResizeHandle");
  for (let i = 0; i < 16; i++) await resize.press("ArrowLeft");
  await settle();
  sizes.push(await jump(100));
  console.log("Viewports", sizes);

  const session = await page.context().newCDPSession(page);
  async function resources() {
    await session.send("HeapProfiler.collectGarbage");
    return { ...await session.send("Memory.getDOMCounters"), heap: (await session.send("Runtime.getHeapUsage")).usedSize };
  }
  const samples = [], marks = [], frameTimes = [];
  const before = await mount.locator("svg").first().getAttribute("viewBox");
  for (let run = 0; run < 50; run++) {
    const metrics = await inspector.evaluate(async panel => {
      const api = await import("/src/ui/continuous_list.js");
      const next = () => new Promise(resolve => requestAnimationFrame(resolve));
      const host = panel.querySelector('[data-inspection-list="pin-signals"]');
      const list = api.continuousListAt(host);
      const start = performance.now();
      list.goTo(0);
      await next();
      const last = performance.now();
      list.goTo(205);
      const script = performance.now() - last;
      await next();
      const target = host.querySelector('[data-list-index="205"] [data-inspection-targets]');
      if (!target || !target.textContent.includes("21")) throw Error("Lost the output target");
      const opened = performance.now();
      target.click();
      const detail = panel.querySelector(".inspection-detail [data-continuous-list]");
      api.continuousListAt(detail).goTo(20);
      await next();
      const selected = document.activeElement.closest("[data-list-index]")?.dataset.listIndex;
      if (selected !== "20") throw Error("Missing load #21");
      const back = performance.now();
      panel.querySelector("[data-inspection-back]").click();
      await next();
      const restored = document.activeElement.closest("[data-list-index]")?.dataset.listIndex;
      if (restored !== "205") throw Error("Lost source row");
      const done = performance.now();
      for (const tab of ["attributes", "connections"]) {
        panel.querySelector('[data-inspector-tab="' + tab + '"]').click();
        await next();
      }
      return { start: last - start, end: opened - last, script, open: back - opened, back: done - back,
        mounted: panel.querySelectorAll("[data-list-index]").length };
    });
    if (run >= 5) samples.push(metrics);
    if ([4, 24, 49].includes(run)) marks.push(await resources());
  }
  let commits = 0;
  for (let i = 0; i < 5; i++) {
    const sample = await inspector.evaluate(async panel => {
      const rows = panel.querySelector(".pin-signal-table > tbody");
      let commits = 0;
      const observer = new MutationObserver(() => commits++);
      observer.observe(rows, { childList: true });
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const values = [];
      let previous = await frame();
      for (let i = 0; i < 30; i++) {
        panel.scrollTop -= 48;
        const now = await frame();
        values.push(now - previous);
        previous = now;
      }
      observer.disconnect();
      return { values, commits };
    });
    frameTimes.push(...sample.values);
    commits += sample.commits;
  }
  console.log("Row window changes in 150 frames", commits);
  assert.ok(commits > 0 && commits < 90);
  function distribution(values) {
    values.sort((a, b) => a - b);
    return { median: values[Math.floor(values.length / 2)], p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) };
  }
  console.log("Timing (ms)", Object.fromEntries(Object.keys(samples[0]).map(k => [k, distribution(samples.map(v => v[k]))])),
    "Frames", distribution(frameTimes), "After GC at 5, 25 and 50 cycles", marks);
  assert.ok(marks[2].jsEventListeners < marks[0].jsEventListeners + 100);
  assert.ok(marks[2].nodes < marks[0].nodes + 500);
  assert.equal(await mount.locator("svg").first().getAttribute("viewBox"), before);
}

await runInspectorCases({ run });
