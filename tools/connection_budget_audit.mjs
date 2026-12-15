// Offline observation, not a layout or release gate. Redirect stdout to a new JSONL file.
// --manifest inputs.json --key proc [--only module]  (million-cell module preparation)
// --stages manifest.json [--only dp_001 [--workspace]]  (matrix settings, Hub off)
// --synthetic  (collector, query and projection boundary cases)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCellRecognitionReporter } from "../src/app/cell_recognition_log.js";
import { buildModuleFullGraph, buildModuleWorkspace } from "../src/app/moduleWorkspace.js";
import { createProcessLog } from "../src/app/processLog.js";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../src/domains/netlist/netlist_bus_projection.js";
import { queryNetlistView } from "../src/domains/netlist/netlist_view_query.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { DEFAULT_MAXIMUM_MATERIALIZED_BITS, createModuleConnectionResolver } from "../src/netlist/connection_resolver.js";
import { createGraphSignalConnections } from "../src/netlist/graph_signal_connections.js";
import { createSignalConnectionQuery, getSignalConnectionQuery } from "../src/netlist/signal_connection_query.js";
import { SIGNAL_INTERVAL_POLICY } from "../src/netlist/signal_interval_index.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { prepareInput } from "./anchor_1m_graph.mjs";
import { getProductLayoutProvider } from "./layout_product_graph.mjs";
import { NETLIST_STAGE_MODES, readStageFixtureNamesSync, validateStageManifest } from "./netlist_stage_policy.mjs";
import { createYosysStageCellConfig, verifyNetlistStageSemantics, verifyStageWorkspaceSemantics } from "./netlist_stage_semantics.mjs";
import { readSpec } from "./profile_anchor_1m.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const size = graph => ({ nodes: graph.nodes.length, edges: graph.edges.length });
const recordLimit = SIGNAL_INTERVAL_POLICY.maximumRecords;
const limitCode = "interval.record-limit";
const countCode = (items, code) => items.filter(item => item.code === code).length;

function collectionSummary(facts) {
  if (!facts) return null;
  const { drivers, loads, aliases, wiring, diagnostics } = facts;
  const retained = drivers.length + loads.length + aliases.length + wiring.length;
  const overflow = diagnostics.some(item => item.code === limitCode && item.reason === "connection-record-budget");
  return {
    retained, drivers: drivers.length, loads: loads.length, aliases: aliases.length, wiring: wiring.length,
    signals: Object.keys(facts.signalIds).length, conflicts: facts.conflicts.length,
    overflow, partial: diagnostics.some(item => item.partial),
    // The production collector stops accepting input on the first rejected record.
    // Neither the final demand nor the number of lost signals can be read back.
    ...(overflow && { demandAtLeast: recordLimit + 1 }), ...(facts.recordBudget && { recordBudget: facts.recordBudget })
  };
}

// Sample one vector in canonical order, with a scalar or surviving edge as
// fallback. An empty set of samples is different from a completed lookup.
function sampleRange(graph) {
  const facts = graph.signalConnections;
  const ranges = facts.signalRanges || {};
  const signalId = Object.keys(ranges).sort()[0];
  if (signalId) return { signalId, left: ranges[signalId].msb, right: ranges[signalId].lsb };
  const id = Object.values(facts.signalIds).sort()[0];
  if (id) return { signalId: id, left: 0, right: 0 };
  return graph.edges.find(edge => edge.signalSpan)?.signalSpan;
}

function probe(graph, range, options) {
  if (!range) return null;
  const { signalId, left, right } = range;
  const query = options ? createSignalConnectionQuery(graph, options) : getSignalConnectionQuery(graph);
  const byName = query.resolveRange(signalId);
  const byBit = query.resolveRange(signalId + "[" + right + "]");
  function read(request) {
    const result = query.query(request);
    const { drivers, loads } = result;
    const diagnostics = [...drivers.diagnostics, ...loads.diagnostics];
    return {
      partial: result.partial, drivers: drivers.matches.length, loads: loads.matches.length,
      codes: [...new Set(diagnostics.map(item => item.code))].sort(),
      queryRecordWarning: diagnostics.some(item => item.code === limitCode && item.operation === "netlist.signal-query"),
      conflictingSegments: drivers.segments.filter(segment => segment.driverCount > 1).length,
      undrivenSegments: drivers.partial ? null : drivers.segments.filter(segment => segment.driverCount === 0).length,
      steps: drivers.stats.steps + loads.stats.steps
    };
  }
  return {
    signalSha256: sha(signalId), left, right, direct: read({ signalId, left, right }),
    // resolveRange intentionally has no whole-range result for a plain scalar.
    byName: byName && read(byName), byBit: byBit && read(byBit)
  };
}

function displaySummary(display) {
  const diagnostics = (display.diagnostics || []).filter(item => item.operation === "netlist.bus-projection");
  const sum = key => diagnostics.reduce((total, item) => total + (item[key] || 0), 0);
  const adapters = { split: 0, join: 0, taps: 0, hiddenTaps: 0, emptyTaps: 0 };
  for (const { busAdapter, gateKind } of display.nodes) {
    if (!busAdapter) continue;
    if (gateKind === "split" || gateKind === "join") adapters[gateKind]++;
    adapters.taps += busAdapter.taps.length;
    adapters.hiddenTaps += busAdapter.hiddenTaps?.length || 0;
    for (const tap of busAdapter.taps) if (tap.net === null) adapters.emptyTaps++;
  }
  return { ...size(display), ...adapters, partial: diagnostics.some(item => item.partial),
    detailBudget: display.busProjection?.detailBudget,
    omittedOverlapClusters: sum("omittedOverlapClusters"), unresolvedOverlapClusters: sum("unresolvedOverlapClusters"),
    omittedSplitAdapters: sum("omittedSplitAdapters"), reasons: [...new Set(diagnostics.map(item => item.reason))].sort() };
}

// Replay the committed-workspace reporter in isolation. No user log is changed.
function reportSamples(graph, displayGraph) {
  const log = createProcessLog();
  createCellRecognitionReporter()((level, phase, message, details) => log.append({ level, phase, message, details }),
    graph, { displayGraph });
  const rows = log.toJsonLines().split("\n").filter(Boolean).map(line => JSON.parse(line).details);
  return rows.filter(item => ["netlist.connections-partial", "netlist.connections-compact", "netlist.bus-projection-partial"].includes(item.code))
    .map(({ code, count, diagnostics, truncated }) => ({ code, count, truncated,
      recordLimitSample: Array.isArray(diagnostics) && diagnostics.some(item => item.code === limitCode),
      bitBudgetSample: Array.isArray(diagnostics) && diagnostics.some(item => item.reason === "bit-detail-budget") }));
}

export function auditConnectionBudget(graph, display, range, queryOptions) {
  const diagnostics = graph.diagnostics;
  const facts = graph.signalConnections;
  return {
    graph: { ...size(graph), partialDiagnostics: diagnostics.filter(item => item.partial).length,
      detailBudget: graph.connectionDetailBudget,
      bitBudgetDiagnostics: diagnostics.filter(item => item.reason === "bit-detail-budget").length,
      compactDiagnostics: diagnostics.filter(item => item.operation === "netlist.compact-display").length,
      recordLimitDiagnostics: countCode(diagnostics, limitCode),
      hiddenOutputBits: Object.values(display.hiddenOutputBits || {}).reduce((sum, bits) => sum + bits.length, 0) },
    collection: collectionSummary(facts),
    sample: facts ? probe(graph, range || sampleRange(graph), queryOptions) : null,
    projection: displaySummary(display), reporterReplay: reportSamples(graph, display)
  };
}

// The template contributes one driver, one load and one assignment. Each
// additional pin contributes exactly one load on a separate padding signal.
// Exercise the real collector without constructing a 100k-cell layout.
export function auditRecordBoundary(count, repeated = false, queryOptions) {
  assert.ok(Number.isSafeInteger(count) && count >= 3 && count <= recordLimit + 1);
  const expression = repeated ? "{2{a}}" : "a";
  const module = parseVerilog("module t(input [1:0] a, output [" + (repeated ? 3 : 1) +
    ":0] y); wire p; BUF u(.A(p)); assign y=" + expression + "; endmodule").modules[0];
  const resolver = createModuleConnectionResolver(module);
  const collector = createGraphSignalConnections(module, resolver);
  const nodes = module.ports.map(port => ({ id: port.name, kind: port.direction }));
  module.ports.forEach((port, index) => collector.addPort(port, port, nodes[index]));
  const pin = module.cells[0].pins[0], endpoints = resolver.getPinEndpoints(pin);
  for (let i = 3; i < count; i++) collector.addPin({ id: "pad" + i }, pin, endpoints, "input");
  collector.addAssign(module.assigns[0], "assignment");
  const facts = collector.finish();
  const graph = { moduleName: "t", nodes, edges: [], signalConnections: facts, diagnostics: facts.diagnostics };
  const observed = auditConnectionBudget(graph, graph, { signalId: "y", left: 1, right: 0 }, queryOptions);
  // A repeated source needs both a synthetic driver and a load in the query.
  return { demand: count, queryDemand: observed.collection.overflow ? null : count + Number(repeated), ...observed };
}

export function splitDemand(demand) {
  const range = { msb: demand, lsb: 0, width: demand + 1 };
  const graph = { nodes: [{ id: "a", kind: "input", label: "a", ref: { name: "a", sequenceIndex: demand, range } },
    ...["y", "z"].map(name => ({ id: name, kind: "output", label: name, ref: { name } }))],
    edges: ["y", "z"].map(name => ({ id: "edge:" + name, source: "a", sourcePin: "a", target: name, targetPin: name,
      net: "a[0]", label: "a[0]", signalSpan: { signalId: "a", rootName: "a", left: 0, right: 0, width: 1 } })),
    signalConnections: { signalIds: { a: "a" }, signalRanges: { a: range } } };
  return displaySummary(projectNetlistBuses(graph));
}

function* syntheticCases() {
  for (const count of [recordLimit - 1, recordLimit, recordLimit + 1]) {
    yield { name: "records-" + count, ...auditRecordBoundary(count) };
  }
  yield { name: "wiring-overflow", ...auditRecordBoundary(recordLimit, true) };
  const budget = DEFAULT_MAXIMUM_MATERIALIZED_BITS;
  for (const demand of [budget - 1, budget, budget + 1]) {
    const module = parseVerilog("module t(input [" + (demand - 1) + ":0] a); endmodule").modules[0];
    const resolver = createModuleConnectionResolver(module, { connectionMode: "bits" });
    resolver.getPortEndpoints(module.ports[0]);
    yield { name: "bit-demand-" + demand, demand, resolverMaterializedBits: resolver.materializedBits,
      bitBudgetDiagnostics: resolver.diagnostics.filter(item => item.reason === "bit-detail-budget").length,
      splitProjection: splitDemand(demand) };
  }
}

function checkedText(path, expected) {
  const bytes = readFileSync(path);
  assert.equal(sha(bytes), expected, "Input hash mismatch: " + path);
  return bytes.toString("utf8");
}

export async function auditWhole(options, provider) {
  const mode = options.presentationPolicy.connectionMode;
  const full = buildModuleFullGraph({ ...options, connectionMode: mode });
  const { visibleGraph } = queryNetlistView(full, { mode: "whole" }, { useFanoutHubs: false });
  const display = projectForeignTerminalJoins(mode === "bus" ? projectNetlistBuses(visibleGraph, full) : visibleGraph, full);
  const report = auditConnectionBudget(full, display);
  if (!provider) return report;
  let initial;
  const layoutProvider = { id: provider.id, label: provider.label, measurementContract: provider.measurementContract,
    async layoutMeasured(graph, policy) {
      initial = await provider.layoutMeasured(graph, { ...policy, strictRouting: true });
      return initial;
    } };
  const workspace = await buildModuleWorkspace({ ...options, layoutProvider, viewMode: "whole", useFanoutHubs: false });
  const { sourceGraph, graph } = workspace;
  assert.deepEqual(size(sourceGraph), size(display), "Whole projection size differs");
  assert.deepEqual(auditConnectionBudget(workspace.fullGraph, sourceGraph), report, "Whole connection evidence differs");
  assert.equal(graph.layoutProvider, provider.id);
  assert.equal(graph.layoutStatus, "routed");
  const joins = new Map(initial.nodes.filter(node => node.gateKind === "join").map(node => [node.id, node]));
  const movedJoins = graph.nodes.filter(node => {
    const previous = joins.get(node.id);
    return previous && (previous.x !== node.x || previous.y !== node.y);
  }).length;
  return { ...report, layout: { provider: graph.layoutProvider, status: graph.layoutStatus,
    initial: size(initial), final: size(graph), movedJoins }, workspace };
}

async function* stageCases(manifest, only, workspace) {
  const entries = validateStageManifest(manifest, { knownCases: readStageFixtureNamesSync() });
  const library = manifest.libraries[0];
  const cellLibrary = buildLibertyModel(parseLiberty(checkedText(library.path, library.sha256)));
  const provider = workspace ? await getProductLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID) : null;
  for (const entry of entries) {
    if (only && entry.name !== only) continue;
    const { name, stage } = entry;
    const config = stage === "mapped" ? { cellLibrary } : { cellConfig: createYosysStageCellConfig() };
    const oracle = JSON.parse(checkedText(entry.design, entry.designSha256)).modules[manifest.top];
    const checked = verifyNetlistStageSemantics(checkedText(entry.netlist, entry.netlistSha256), oracle, { ...config, top: manifest.top });
    for (const mode of NETLIST_STAGE_MODES) {
      const { workspace: actual, ...report } = await auditWhole({
        module: checked.module, moduleLibrary: checked.design.modules, ...config,
        presentationPolicy: { connectionMode: mode, gateSymbolMode: "conventional" }
      }, provider);
      if (actual) verifyStageWorkspaceSemantics(actual, checked.module, oracle, config);
      yield { name, stage, mode, inputSha256: entry.netlistSha256, raw: size(checked.graphs[mode]), ...report };
    }
  }
}

async function* moduleCases(manifest, key, only) {
  const spec = await readSpec(manifest, key);
  assert.equal(spec.kind, "modules", "Only module sweeps are supported");
  const input = prepareInput(spec);
  assert.deepEqual([...input.names].sort(), [...spec.names].sort(), "Input inventory differs");
  for (const name of input.names) {
    if (only && name !== only) continue;
    let raw;
    const { graph } = input.build(name, (phase, state, value) => {
      if (phase === "buildSchematicGraph" && state === "leave") raw = value;
    });
    yield { name, stage: spec.stage, mode: "bus", inputSha256: spec.fileSha256, ...auditConnectionBudget(raw, graph) };
  }
}

export async function runConnectionAudit(args, emit) {
  const { values: { manifest, key, stages, synthetic, only, workspace } } = parseArgs({ args, options: {
    manifest: { type: "string" }, key: { type: "string" }, stages: { type: "string" }, synthetic: { type: "boolean" },
    only: { type: "string" }, workspace: { type: "boolean" }
  } });
  assert.equal([manifest, stages, synthetic].filter(Boolean).length, 1, "Choose --manifest, --stages or --synthetic");
  assert.ok(Boolean(key) === Boolean(manifest) && !(synthetic && only) && only !== "", "Invalid audit selection");
  assert.ok(!workspace || (stages && only), "Use --workspace with --stages and --only");
  const bytes = synthetic ? null : readFileSync(manifest || stages);
  const entry = synthetic ? "synthetic" : manifest ? "anchor-modules" : "matrix-whole";
  emit({ event: "config", entry, key, only, workspace: Boolean(workspace), node: process.version, v8: process.versions.v8,
    manifestSha256: bytes && sha(bytes), hub: synthetic ? null : Boolean(manifest),
    recordLimit, bitLimit: DEFAULT_MAXIMUM_MATERIALIZED_BITS });
  const rows = synthetic ? syntheticCases() : manifest ? moduleCases(manifest, key, only) :
    stageCases(JSON.parse(bytes.toString("utf8")), only, workspace);
  let count = 0;
  for await (const row of rows) {
    emit({ event: "observation", entry, ...row });
    count++;
  }
  assert.ok(count, "No matching input");
  emit({ event: "summary", entry, count });
}

export function auditFailure(error, context) {
  const log = createProcessLog();
  log.append({ level: "error", phase: "graph", message: "Connection budget audit failed",
    details: { operation: "connection-budget.audit", code: "connection-budget.failed", error, ...context } });
  return log.entries()[0];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let context;
  runConnectionAudit(process.argv.slice(2), row => {
    if (row.event === "config") context = { entry: row.entry, moduleName: row.only, key: row.key };
    console.log(JSON.stringify(row));
  }).catch(error => {
    process.exitCode = 1;
    console.error(JSON.stringify(auditFailure(error, context)));
  });
}
