import assert from "node:assert/strict";
import { runInspectorCases } from "./inspector_test_helpers.mjs";
import { profileListFilters } from "./list_filter_cases.mjs";

async function windows({ page }) {
  const traces = await page.evaluate(async () => {
    const { mountContinuousList, continuousListAt } = await import("/src/ui/continuous_list.js");
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    const run = createPanelCommands({document, context: () => ({ mode: "Single" })});
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const results = [];
    const ensure = (condition, message) => { if (!condition) throw new Error(message); };
    for (const count of [1000, 10000, 100000]) {
      const root = document.createElement("section");
      root.style.cssText = "position:fixed;inset:10px auto auto 10px;width:300px;height:370px;overflow:auto;background:white;z-index:5000";
      const host = root.appendChild(document.createElement("div"));
      document.body.appendChild(root);
      let reads = 0, renders = 0;
      const state = {};
      const view = mountContinuousList(host, {
        count, ref: "stress", label: "Pins", state, estimate: 30, selectedIndex: 12, scrollRoot: root,
        renderRow(i) { renders++; return '<button style="display:block;width:100%;height:30px">Pin ' + i + '</button>'; },
        keyAt: i => "pin-" + i, textAt(i) { reads++; return "Pin " + i; }
      });
      const row = i => host.querySelector('[data-list-index="' + i + '"]');
      const mounted = () => host.querySelectorAll("[data-list-index]").length;
      const jump = host.querySelector("[data-list-go]");
      const enter = value => {
        jump.value = value;
        jump.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      };
      await frame(); await frame();
      const jumps = [], frames = [];
      let peak = mounted();
      for (let step = 0; step < 52; step++) {
        const i = step % 2 ? count - 1 : 0;
        const start = performance.now();
        enter(i + 1);
        await frame();
        if (step > 1) jumps.push(performance.now() - start);
        const item = row(i);
        ensure(item && item === document.activeElement, "Lost focus at " + i);
        const box = item.getBoundingClientRect();
        ensure(item.contains(document.elementFromPoint(box.x + 50, box.y + 15)), "Covered row " + i);
        peak = Math.max(peak, mounted());
      }
      run({name:"ui page",args:["stress","2"]});
      ensure(row(99) && row(100), "Did not cross the old page");
      const prev = root.scrollTop;
      enter(0);
      enter(count + 1);
      ensure(root.scrollTop === prev, "Invalid jump moved the list");
      enter(101);
      let last = await frame();
      for (let step = 0; step < 60; step++) {
        root.scrollTop += 32;
        const now = await frame();
        if (step > 4) frames.push(now - last);
        last = now;
        peak = Math.max(peak, mounted());
      }
      ensure(reads === 0, "Scroll read the entire series");
      const input = host.querySelector("[data-list-filter]");
      const type = text => {
        input.value = text;
        input.dispatchEvent(new Event("input"));
      };
      if (count === 100000) {
        type("stale");
        ensure(host.getAttribute("aria-busy") === "true" && !view.order, "Exposed an incomplete scan");
        run({ name: "ui page", args: ["stress", "2"] });
        await frame();
        ensure(view.page === 2 && !input.value && !reads && row(100), "Remote page overwritten by stale results");
        type("stale");
        enter(201);
        await frame();
        ensure(row(200) && !input.value && !reads, "Go To overwritten by stale results");
        type("stale");
        input.dispatchEvent(new CompositionEvent("compositionstart"));
        type("P");
        await frame();
        ensure(!reads && !view.order && input.value === "P", "Filtered an unfinished IME composition");
        input.value = "Pin " + (count - 1);
        input.dispatchEvent(new CompositionEvent("compositionend"));
      }
      type("Pin " + (count - 1));
      const deadline = performance.now() + 5000;
      while (host.hasAttribute("aria-busy") && performance.now() < deadline) await frame();
      ensure(mounted() === 1 && row(count - 1), "Filtered the mounted rows only");
      ensure(reads === count && view.pages === 1 && view.page === 1, "Duplicate scan or stale page after filtering");
      enter("1");
      ensure(input.value === "" && row(0), "Cannot reveal a filtered row");
      const active = document.activeElement;
      view.setCount(count + 3);
      ensure(document.activeElement === active, "Append replaced the keyboard target");
      host.hidden = true;
      await frame(); await frame(); await frame();
      ensure(!mounted(), "Hidden list has live rows");
      root.remove();
      await frame();
      ensure(!continuousListAt(host), "Detached controller survived removal");
      const stats = values => {
        const sorted = values.slice().sort((a,b) => a - b);
        return [0.5, 0.95, 1].map(p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)));
      };
      results.push({ count, peak, renders, jumps: stats(jumps), frames: stats(frames) });
    }
    return results;
  });
  for (const { peak } of traces) assert.ok(peak <= 24, JSON.stringify(traces));
  console.log("Continuous lists, ms [median,p95,max]", JSON.stringify(traces));
}
async function filters(context) {
  for (const result of await profileListFilters(context)) {
    const { count, reads, burst, swap, logs } = result;
    assert.deepEqual(logs, []);
    assert.deepEqual(reads, [count, count, 10000, 1000, 100, 10, count, 0]);
    assert.equal(burst.reads, count);
    assert.equal(burst.rows, 1);
    if (swap) assert.deepEqual(swap, { detached: true, query: "", count, reads: 0 });
  }
}
await runInspectorCases({ run: windows, timeout: 30000 }, { run: filters, timeout: 60000 });
