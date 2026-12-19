import assert from "node:assert/strict";
import { runInspectorCases } from "./inspector_test_helpers.mjs";

const file = i => ({
  name: "src" + i + ".v", mimeType: "text/plain",
  buffer: Buffer.from(`module src${i}(input a,output y); BUF u_${i}(.A(a),.Y(y)); endmodule`)
});

function measure(count) {
  const samples = { count, parsed: 0, parseAndMergeMs: 0, indexMs: 0 };
  return {
    timeout: 30000,
    async setup(page) {
      await page.route("**/src/parser/verilogParser.js", async route => {
        const response = await route.fetch();
        const body = (await response.text()).replace("export function parseVerilog(source) {", '$& console.log("batch-parse");');
        await route.fulfill({ response, body });
      });
      await page.route("**/src/domains/netlist/parse_request.js", async route => {
        const response = await route.fetch();
        const body = (await response.text())
          .replace('case "verilog": {', '$& const start = performance.now();')
          .replace("return { ...document, searchIndex: index(document, report) };", `
            const parsed = performance.now();
            const searchIndex = index(document, report);
            console.log("batch-ms=" + JSON.stringify([parsed - start, performance.now() - parsed]));
            return { ...document, searchIndex };`);
        await route.fulfill({ response, body });
      });
    },
    async run({ page }) {
      page.on("console", message => {
        const text = message.text();
        if (text === "batch-parse") samples.parsed++;
        if (text.startsWith("batch-ms=")) {
          const [parse, index] = JSON.parse(text.slice(9));
          samples.parseAndMergeMs += parse;
          samples.indexMs += index;
        }
      });
      await page.evaluate(last => {
        const input = document.querySelector("#fileInput");
        input.addEventListener("change", () => {
          const start = performance.now();
          const result = globalThis.batchSample = { sampledHeap: 0 };
          const observe = () => {
            result.sampledHeap = Math.max(result.sampledHeap, performance.memory?.usedJSHeapSize || 0);
            if (!result.firstMs && document.querySelector('#schematicMount [data-node-id="cell:u_0"]')) {
              result.firstMs = performance.now() - start;
            }
            if (!input.value && document.querySelector('#leftModuleSelect option[value="' + last + '"]')) {
              result.totalMs = performance.now() - start;
            } else requestAnimationFrame(observe);
          };
          requestAnimationFrame(observe);
        }, { capture: true, once: true });
      }, "src" + (count - 1));
      await page.locator("#fileInput").setInputFiles(Array.from({ length: count }, (_, i) => file(i)));
      await page.waitForFunction(() => globalThis.batchSample?.totalMs);
      Object.assign(samples, await page.evaluate(() => globalThis.batchSample));
      console.log(JSON.stringify(samples));
      assert.ok(samples.firstMs && samples.firstMs <= samples.totalMs);
      assert.equal(samples.parsed, count);
      assert.equal(await page.locator("#leftModuleSelect option").count(), count);
    }
  };
}

await runInspectorCases(...[1, 10, 30].map(measure));
