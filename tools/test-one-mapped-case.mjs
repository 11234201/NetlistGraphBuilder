import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { buildWorkspaceGraph } from "../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../src/domains/netlist/netlist_view_query.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { validateLayoutGraph } from "../src/layout/layoutValidator.js";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { getProductLayoutProvider, layoutProductGraph } from "./layout_product_graph.mjs";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../src/domains/netlist/netlist_bus_projection.js";
import { auditDisplayScene } from "./audit_display_scene.mjs";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";

const input = process.argv[2];
const hardInvariants = process.argv.includes("--hard") || process.env.MAPPED_HARD_INVARIANTS === "1";
const providerId = process.env.MAPPED_CASE_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID;
const connectionMode = process.env.MAPPED_CASE_CONNECTION_MODE || "bus";
if (!input) throw new Error("usage: node tools/test-one-mapped-case.mjs <netlist.v> [--no-collapse] [--hard]");
if (!["bus", "bits"].includes(connectionMode)) throw new Error(`Unsupported connection mode: ${connectionMode}`);

const source = await readFile(input, "utf8");
const parseStarted = performance.now();
console.error("stage=parse");
const design = parseVerilog(source);
const parseMs = performance.now() - parseStarted;
const module = design.modules.find((item) => item.name === "tc") ?? design.modules[0];
if (!module) throw new Error(`No Verilog module found in ${input}`);

const graphStarted = performance.now();
console.error("stage=graph");
const rawGraph = buildWorkspaceGraph(module, { connectionMode, moduleLibrary: design.modules });
const { visibleGraph } = queryNetlistView(rawGraph, { mode: "whole" });
const graph = projectForeignTerminalJoins(connectionMode === "bus"
  ? projectNetlistBuses(visibleGraph, rawGraph) : visibleGraph, rawGraph);
const graphMs = performance.now() - graphStarted;
const layoutStarted = performance.now();
console.error("stage=layout");
// Research-only candidate selection does not register a second UI provider.
const provider = providerId === "elk-native-candidate"
  ? new (await import("../src/layout/anchor_layout_provider.js")).NativeLayeredLayoutProvider()
  : await getProductLayoutProvider(providerId);
const laidOut = await layoutProductGraph(provider, graph, {
  strictRouting: hardInvariants
});
const layoutMs = performance.now() - layoutStarted;
console.error("stage=validate");
const violations = validateLayoutGraph(laidOut, {
  checkObstacles: true,
  checkOverlaps: hardInvariants,
  checkBounds: true,
  maxViolations: 256
});
const routedEdges = laidOut.edges.filter((edge) => edge.points?.length >= 2).length;
const edgeById = new Map(laidOut.edges.map((edge) => [String(edge.id), edge]));
let displayScene;
if (process.env.MAPPED_CASE_DISPLAY_SCENE === "1") {
  console.error("stage=display-scene");
  try { displayScene = auditDisplayScene(laidOut); }
  catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "test.mapped.display-scene",
      code: error.code || "test.mapped.display-scene-failed", input, providerId, error })));
    process.exitCode = 1;
  }
}

console.log(JSON.stringify({
  input,
  providerId,
  connectionMode,
  measurementContract: provider.measurementContract || "legacy",
  bytes: Buffer.byteLength(source),
  cells: module.cells.length,
  rawNodes: rawGraph.nodes.length,
  rawEdges: rawGraph.edges.length,
  nodes: graph.nodes.length,
  edges: graph.edges.length,
  routedEdges,
  parseMs: Math.round(parseMs),
  graphMs: Math.round(graphMs),
  layoutMs: Math.round(layoutMs),
  heapUsedMiB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
  noCollapse: true,
  hardInvariants,
  layoutStatus: laidOut.layoutStatus || "unknown",
  layoutMetrics: laidOut.layoutMetrics || null,
  displayScene,
  routingMetrics: laidOut.routingMetrics || null,
  validationMetrics: laidOut.validationMetrics || null,
  violations: violations.length,
  violationCodes: countBy(violations, (item) => item.code),
  violationSamples: violations.slice(0, 12).map((violation) => ({
    ...violation,
    edgePoints: edgeById.get(String(violation.edgeId))?.points || null,
    otherEdgePoints: edgeById.get(String(violation.otherEdgeId))?.points || null
  })),
  providerDiagnosticCodes: countBy(laidOut.providerDiagnostics || [], (item) => item.code || "unknown"),
  providerDiagnosticSamples: diagnosticSamples(laidOut.providerDiagnostics || [], 12)
}));

function countBy(items, keyFor) {
  const counts = {};
  for (const item of items) {
    const key = keyFor(item);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function diagnosticSamples(items, limit) {
  const selected = [];
  const seenCodes = new Set();
  for (const item of items) {
    const code = item?.code || "unknown";
    if (seenCodes.has(code)) continue;
    selected.push(item);
    seenCodes.add(code);
    if (selected.length >= limit) return selected;
  }
  for (const item of items) {
    if (selected.includes(item)) continue;
    selected.push(item);
    if (selected.length >= limit) break;
  }
  return selected;
}
