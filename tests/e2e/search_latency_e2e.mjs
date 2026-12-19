import assert from "node:assert/strict";
import { importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

function chain(name, n) {
  const wires = Array.from({ length: n - 1 }, (_, i) => "n" + i);
  const cells = Array.from({ length: n }, (_, i) =>
    `BUF probe_${i}(.A(${wires[i - 1] || "a"}),.Y(${wires[i] || "y"}));`);
  return `module ${name}(input a,output y); wire ${wires.join(",")};\n${cells.join("\n")}\nendmodule\n`;
}

async function collect({ page }, n) {
  await importDesign(page, "chain.v", chain("coreA", n) + chain("coreB", n));
  await page.locator("#schematicMount .search-first-empty").waitFor();
  for (const mode of ["Single", "Compare"]) {
    if (mode === "Compare") {
      await page.locator("#compareButton").click();
      await page.waitForFunction(() => !document.querySelector("#compareMount").hidden &&
        document.querySelector("#statusBar").textContent.includes("Compare ready"));
    }
    const samples = await page.evaluate(async count => {
      const input = document.querySelector("#searchInput"), host = document.querySelector("#searchResults");
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const submit = query => {
        input.value = query;
        const event = new InputEvent("input", { bubbles: true, inputType: "insertText", data: query.at(-1) });
        const start = performance.now();
        input.dispatchEvent(event);
        return performance.now() - start;
      };
      input.focus();
      const hits = [], empty = [], rapid = [];
      let stale = 0, sampledHeap = 0;
      for (let i = 0; i < 11; i++) {
        for (const query of ["probe_", "zzz_nomatch"]) {
          const duration = submit(query);
          const row = host.querySelector(".search-result");
          if (query === "probe_" ? Number(row?.getAttribute("aria-setsize")) !== 2 * count : row) stale++;
          await frame();
          await frame();
          if (i >= 2) (row ? hits : empty).push(duration);
          sampledHeap = Math.max(sampledHeap, performance.memory?.usedJSHeapSize || 0);
        }
      }
      for (let i = 0; i < 20; i++) {
        const last = "probe_" + (100 + i);
        submit("p");
        submit("probe");
        const start = performance.now();
        submit(last);
        await frame();
        const row = host.querySelector("[data-search-index]");
        if (row?.querySelector(".search-result-label")?.textContent !== last || row.disabled || row.hidden) stale++;
        rapid.push(performance.now() - start);
      }
      submit("");
      const percentile = (values, p) => Number(values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1].toFixed(2));
      return { hitMs: percentile(hits, 0.5), missMs: percentile(empty, 0.5),
        rapidLastInputFrameP95Ms: percentile(rapid, 0.95), sampledHeap, stale };
    }, n);
    console.log(JSON.stringify({ instances: n * 2, mode, ...samples }));
    assert.equal(samples.stale, 0);
  }
}

await runInspectorCases(...[5000, 15000].map(n => ({ run: context => collect(context, n), timeout: 60000 })));
