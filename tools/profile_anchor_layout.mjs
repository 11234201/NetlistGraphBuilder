import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { createBufferChain } from "./buffer_chain.mjs";

const context = { operation: "benchmark.layout", code: "benchmark.layout-failed", phase: "options" };

function selectCases(cases, cells) {
  if (cells !== undefined) {
    if (cases !== undefined || !/^\d+$/.test(cells) || cells < 2 || cells > 100000) {
      throw new Error("Specify --cells=2..100000 or --cases=name,...");
    }
    return [{ name: "chain" + cells, cells: Number(cells) }];
  }
  const root = "tests/fixtures/mapped";
  const files = readdirSync(root, { recursive: true }).filter(file => file.endsWith("_mapped.v")).sort();
  const byName = new Map(files.map(file => [basename(file, "_mapped.v"), join(root, file)]));
  if (files.length !== 47 || byName.size !== files.length) throw new Error("Expected 47 distinct mapped fixtures");
  const names = cases === undefined ? [...byName.keys()] : cases.split(",");
  if (names.some(name => !byName.has(name)) || names.length !== new Set(names).size) {
    throw new Error("Unknown or duplicate mapped case");
  }
  return names.map(name => ({ name, file: byName.get(name) }));
}

// Keep array order, labels, port geometry, tree membership and diagnostics.
// Hash outside the timer, streaming records so no full-graph string is needed.
function fingerprint(graph) {
  const { nodes, edges, wireRoutes, ...metadata } = graph;
  function digest(items) {
    const hash = createHash("sha256");
    for (const item of items) hash.update(JSON.stringify(item)).update("\n");
    return hash.digest("hex");
  }
  return { nodes: digest(nodes), edges: digest(edges), wireRoutes: digest(wireRoutes ?? []),
    metadata: digest([metadata]) };
}

function summarize(rows, key) {
  const byCase = new Map();
  for (const row of rows) {
    if (!byCase.has(row.name)) byCase.set(row.name, []);
    byCase.get(row.name).push(row[key]);
  }
  const sorted = [...byCase.values()].map(times => times.reduce((a, b) => a + b) / times.length).sort((a, b) => a - b);
  return { count: sorted.length, sum: sorted.reduce((a, b) => a + b),
    median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

async function main() {
  const { values } = parseArgs({ options: {
    cases: { type: "string" }, cells: { type: "string" }, runs: { type: "string", default: "1" },
    plain: { type: "boolean" }, provider: { type: "string", default: process.env.BENCHMARK_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID }
  } });
  context.provider = values.provider;
  const cases = selectCases(values.cases, values.cells);
  if (!/^\d+$/.test(values.runs) || values.runs < 1 || values.runs > 20) throw new Error("Expected --runs=1..20");
  context.phase = "load";
  const probe = values.plain ? null : await import("./anchor_layout_probe.mjs");
  const hooks = probe?.install();
  const { layoutProductGraph, getProductLayoutProvider } = await import("./layout_product_graph.mjs");
  const { applyWorkspaceGraphTransforms } = await import("../src/app/graphWorkspace.js");
  const { projectNetlistBuses } = await import("../src/domains/netlist/netlist_bus_projection.js");
  const { parseVerilog } = await import("../src/parser/verilogParser.js");
  const { buildSchematicGraph } = await import("../src/netlist/graph.js");
  const { validateLayoutGraph } = await import("../src/layout/layoutValidator.js");
  hooks?.deregister();
  const provider = await getProductLayoutProvider(values.provider);
  if (probe && provider.id !== "native-layered") throw new Error("Use --plain for other providers");

  async function run({ name, file, cells }, trial) {
    Object.assign(context, { phase: "prepare", caseName: name, trial, jobId: name + "/" + trial });
    const source = file ? readFileSync(file, "utf8") : createBufferChain(cells);
    const { modules } = parseVerilog(source);
    const module = modules.find(item => item.name === "tc") ?? modules[0];
    const raw = buildSchematicGraph(module, { connectionMode: "bus" });
    const graph = file ? projectNetlistBuses(applyWorkspaceGraphTransforms(raw)) : raw;
    const stats = probe?.reset();
    context.phase = "layout";
    const start = performance.now();
    const result = await layoutProductGraph(provider, graph, { strictRouting: true });
    const totalMs = performance.now() - start;
    const heapBytes = process.memoryUsage().heapUsed;
    const processPeakRssKiB = process.resourceUsage().maxRSS;
    context.phase = "verify";
    if (result.layoutProvider !== provider.id) throw new Error("Unexpected layout provider");
    probe?.assertLoaded(result.layoutMetrics.components.length);
    const issues = validateLayoutGraph(result, { checkObstacles: true, checkOverlaps: true,
      checkBounds: true, maxViolations: 256 });
    if (result.layoutStatus !== "routed" || issues.length) {
      throw new Error("Invalid layout: " + (issues[0]?.code ?? result.layoutStatus));
    }
    if (result.edges.length !== graph.edges.length || result.nodes.length !== graph.nodes.length) {
      throw new Error("Layout changed the number of nodes or edges");
    }
    return { name, trial, nodes: graph.nodes.length, edges: graph.edges.length, totalMs, heapBytes, processPeakRssKiB,
      ...(stats && { mainMs: totalMs - stats.phasesMs.placeNetlistBusJoins, stats }), output: fingerprint(result) };
  }

  await run({ name: "warmup", cells: 96 }, 0);
  const rows = [];
  for (let trial = 1; trial <= Number(values.runs); trial++) {
    for (const item of trial % 2 ? cases : [...cases].reverse()) rows.push(await run(item, trial));
  }
  console.log(JSON.stringify({ node: process.version, provider: provider.id, mode: "bus", fullGraph: true,
    totalMs: summarize(rows, "totalMs"), ...(probe && { mainMs: summarize(rows, "mainMs") }), rows }));
}

main().catch(error => {
  process.exitCode = 1;
  console.error(JSON.stringify(sanitizeLogDetails({ ...context, error })));
});
