import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { MAX_MULTI_DRIVER_EDGES, MULTI_DRIVER_LIMIT_CODE } from "../../src/netlist/multi_driver_budget.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { multiDriverSource } from "../helpers/multi_driver_fixture.js";

// Each sample has its own process high-water mark. The timer excludes parsing.
async function measure(mode, kind, size) {
  const moduleLibrary = parseVerilog(multiDriverSource(size, kind)).modules;
  const module = moduleLibrary[0];
  const requested = kind === "single" ? size : kind === "inout" ? size * (size - 1) : size * size;
  const reject = kind !== "single" && requested > MAX_MULTI_DRIVER_EDGES;
  const provider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  let graph, failure;
  try {
    if (mode === "graph") graph = buildSchematicGraph(module, { moduleLibrary });
    else {
      const result = await buildModuleWorkspace({ moduleLibrary, module, viewMode: "search-first", layoutProvider: provider });
      assert.equal(result.graph.nodes.length, 0);
      graph = result.fullGraph;
    }
  } catch (error) {
    if (error?.code !== MULTI_DRIVER_LIMIT_CODE) throw error;
    failure = error;
  }
  const elapsedMs = performance.now() - start;
  const peakRssMiB = process.resourceUsage().maxRSS / 1024;
  global.gc();
  const retainedHeapMiB = (process.memoryUsage().heapUsed - before) / 1048576;
  assert.equal(Boolean(failure), reject);
  assert.equal(failure?.diagnostic.requestedEdges ?? graph.edges.length, requested);
  if (graph && kind !== "single") {
    const warning = graph.diagnostics.find(item => item.code === "net-multiple-drivers");
    assert.equal(warning.edgeCount, requested);
  }
  console.log(JSON.stringify({ elapsedMs, peakRssMiB, retainedHeapMiB, requested, rejected: Boolean(failure) }));
}

if (process.argv.length > 2) {
  await measure(process.argv[2], process.argv[3], Number(process.argv[4]));
} else {
  console.log(JSON.stringify({ provider: DEFAULT_LAYOUT_PROVIDER_ID, maximum: MAX_MULTI_DRIVER_EDGES, node: process.version }));
  for (const mode of ["graph", "search-first"]) {
    for (const [kind, size] of [["single", 256], ["inout", 256], ["multi", 512], ["inout", 513], ["inout", 4096]]) {
      const trials = [];
      for (let run = 0; run < 3; run++) {
        const result = spawnSync(process.execPath, ["--expose-gc", process.argv[1], mode, kind, String(size)],
          { encoding: "utf8", timeout: 30000 });
        assert.equal(result.status, 0, result.error?.message || result.stderr);
        trials.push(JSON.parse(result.stdout));
      }
      const median = key => Number(trials.map(item => item[key]).sort((a, b) => a - b)[1].toFixed(2));
      console.log(JSON.stringify({ mode, kind, size, requested: trials[0].requested, rejected: trials[0].rejected,
        medianMs: median("elapsedMs"), medianPeakRssMiB: median("peakRssMiB"), medianRetainedHeapMiB: median("retainedHeapMiB") }));
    }
  }
}
