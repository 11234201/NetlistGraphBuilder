import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { buildWorkspaceGraph, applyWorkspaceGraphTransforms } from "../src/app/graphWorkspace.js";
import { measureNetlistGraph } from "../src/domains/netlist/measure_graph.js";
import { getProductLayoutProvider } from "./layout_product_graph.mjs";

const netlist = process.argv[2];
if (!netlist) throw new Error("Usage: node tools/profile-mapped-pipeline.mjs <mapped.v>");
const provider = await getProductLayoutProvider(process.env.MAPPED_CASE_PROVIDER);

let checkpoint = performance.now();
function report(stage, detail = null) {
  const current = performance.now();
  process.stderr.write(`${JSON.stringify({
    stage,
    deltaMs: round(current - checkpoint),
    elapsedMs: round(current - startedAt),
    ...(detail ? { detail } : {})
  })}\n`);
  checkpoint = current;
}

const startedAt = performance.now();
const source = await readFile(netlist, "utf8");
report("read");
const design = parseVerilog(source);
const module = design.modules.find((item) => item.name === "tc") ?? design.modules[0];
report("parse", { cells: module?.cells.length || 0 });
const fullGraph = buildWorkspaceGraph(module, {
  moduleLibrary: design.modules,
  showAliases: false
});
report("graph", { nodes: fullGraph.nodes.length, edges: fullGraph.edges.length });
const projected = applyWorkspaceGraphTransforms(fullGraph, {
  useFanoutHubs: false,
  collapseLargeGroups: false
});
report("project");
const measured = measureNetlistGraph(projected, { focusedOrderGroups: provider.id === "native-layered" });
report("measure");
const positioned = await provider.layoutMeasured(measured);
report("complete", {
  providerId: provider.id,
  layoutStatus: positioned.layoutStatus,
  violations: positioned.validationMetrics?.total || 0,
  layoutMetrics: positioned.layoutMetrics || null,
  peakRssKiB: process.resourceUsage().maxRSS
});

function round(value) {
  return Math.round(value * 10) / 10;
}
