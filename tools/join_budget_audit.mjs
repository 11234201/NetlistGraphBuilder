// LIM-07a/b, offline only. Replay budgets or compare --ranked with the
// original order at 64. Use --probe separately from elapsed-time comparisons.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { measureNetlistGraph } from "../src/domains/netlist/measure_graph.js";
import { placeNetlistBusJoins } from "../src/domains/netlist/netlist_bus_adapter_placement.js";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../src/domains/netlist/netlist_view_query.js";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { analyzeLayoutQuality } from "../src/layout/layoutQuality.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { getRouteLength } from "../src/layout/routeScoring.js";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { createDetails, instrumentDetails } from "./anchor_1m_details.mjs";
import { prepareInput, verifyProduct } from "./anchor_1m_graph.mjs";
import { checkJoin } from "./anchor_1m_local_route.mjs";
import { getProductLayoutProvider } from "./layout_product_graph.mjs";
import { readSpec } from "./profile_anchor_1m.mjs";

const placement = new URL("../src/domains/netlist/netlist_bus_adapter_placement.js", import.meta.url);
const declaration = "const MAXIMUM_JOIN_REROUTE_EDGES = 64;";
const probeFiles = new Set(["positionedRouting", "localOrthogonalRouter", "localRouteCandidates",
  "routeLaneCandidates", "routeCandidateValidation", "detour_column_scores", "routeScoring",
  "orthogonalRouting", "wireRoutes"].map(name => new URL("../src/layout/" + name + ".js", import.meta.url).href));

// Probe modules import this collector instead of installing process globals.
// Placement and its nested router execute synchronously between resets.
export const joinProbe = createDetails();

export function budgetSource(source, budget) {
  if (![32, 64, 128].includes(budget)) throw new RangeError("Invalid Join budget");
  if (source.split(declaration).length !== 2 || source.split("MAXIMUM_JOIN_REROUTE_EDGES").length !== 4 ||
      !source.includes("incidentEdgeCount + incidentEdges > MAXIMUM_JOIN_REROUTE_EDGES") ||
      !source.includes("maximumRerouteEdges: MAXIMUM_JOIN_REROUTE_EDGES")) {
    throw new Error("Join budget declaration or consumers changed");
  }
  return source.replace(declaration, declaration.replace("64", String(budget)));
}

// Match getPort's target precedence once per consumer. Repeatedly searching
// a wide cell's entire port list for each incoming Join would be quadratic.
function targetPorts(node) {
  const ports = node.ports ?? [], byPin = new Map();
  const input = port => port.direction === "input" || port.direction === "inout";
  for (const field of ["id", "pin", "rawPin"]) {
    for (const port of ports) {
      const key = port[field];
      if ((field === "id" && key === undefined) || byPin.has(key)) continue;
      if (input(port) || port.direction === "unknown") byPin.set(key, port);
    }
  }
  const fallback = ports.find(input) ?? ports[0];
  return pin => byPin.get(pin) ?? fallback;
}

// Estimate the endpoint gap at the existing product proposal. Obstacles,
// invalidation, rerouting and the quality veto stay in the original loop.
// Score once, then sort once. No geometry lookup in the comparator.
export function rankInitialJoins(ordered, targets, byId, propose) {
  const ports = new Map(), scores = new Map();
  for (const join of ordered) {
    const trunk = targets.get(join.id + ":trunk"), target = byId.get(trunk.target);
    if (!ports.has(target)) ports.set(target, targetPorts(target));
    const port = ports.get(target)(trunk.targetPin);
    const position = port && propose(join, { ...target, ports: [port] }, trunk, false);
    let saving = 0;
    if (position) {
      const start = trunk.points[0], end = trunk.points.at(-1);
      const next = { x: start.x + (position.x - join.x), y: start.y + (position.y - join.y) };
      saving = Math.max(0, getRouteLength([start, end]) - getRouteLength([next, end]));
    }
    if (!Number.isFinite(saving)) throw new Error("Non-finite Join saving");
    scores.set(join, saving / (join.busAdapter.taps.length + 1));
  }
  ordered.sort((a, b) => scores.get(b) - scores.get(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw new Error("Join ranking source changed: " + anchor);
  return source.replace(anchor, () => replacement);
}

function rankedSource(source) {
  const sort = ".sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);";
  const loop = "for (const join of ordered) {";
  const body = replaceOnce(replaceOnce(source, sort, ";"), loop,
    "rankInitialJoins(ordered, targets, byId, candidateJoinPosition);\n  " + loop);
  return "import { rankInitialJoins } from " + JSON.stringify(import.meta.url) + ";\n" + body;
}

// Query-specific modules keep the normal product module cache untouched.
// An uninstrumented ID-order run at 64 always calls the product export.
async function loadPlacers(budgets, probe, ranked) {
  const source = readFileSync(placement, "utf8");
  const variants = new Map();
  const runs = ranked ? [{ budget: 64, order: "id" }, { budget: 64, order: "gain-per-edge" }]
    : budgets.map(budget => ({ budget }));
  for (const { budget, order } of runs) {
    const base = budgetSource(source, budget);
    const url = placement.href + "?joinBudget=" + budget + (order ? "&order=" + order : "") + (probe ? "&joinProbe" : "");
    variants.set(url, order === "gain-per-edge" ? rankedSource(base) : base);
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (context.parentURL?.endsWith("joinProbe") && probeFiles.has(result.url)) {
        return { ...result, url: result.url + "?joinProbe" };
      }
      return result;
    },
    load(url, context, next) {
      const module = next(url, context);
      const [path] = url.split("?");
      if (!variants.has(url) && !(url.endsWith("?joinProbe") && probeFiles.has(path))) return module;
      let text = variants.get(url) ?? String(module.source);
      if (probe) {
        const header = "const __details = globalThis.__anchor1mDetails;";
        text = instrumentDetails(path, text.replaceAll("\r\n", "\n"));
        if (!text.startsWith(header)) throw new Error("Missing Join probe in " + path);
        text = text.replace(header, () => "import { joinProbe as __details } from " + JSON.stringify(import.meta.url) + ";");
        if (ranked && variants.has(url)) {
          for (const key of ["selected", "incidentRejected"]) {
            const count = "__details.count('" + key + "');";
            text = replaceOnce(text, count, count + " options.recordJoin(join, '" + key + "');");
          }
        }
      }
      return { ...module, source: text };
    }
  });
  try {
    const placers = [];
    for (const [index, url] of [...variants.keys()].entries()) {
      const { budget, order } = runs[index];
      const product = budget === 64 && !probe && order !== "gain-per-edge";
      const place = product ? placeNetlistBusJoins : (await import(url)).placeNetlistBusJoins;
      placers.push({ budget, order, place });
    }
    return placers;
  } finally { hooks.deregister(); }
}

function quality(graph) {
  const { physicalCrossingCount, physicalOverlapCount, outerRouteCount, hiddenLabelCount,
    totalBends, totalLength, uniqueWireLength } = analyzeLayoutQuality(graph);
  let detour = 0;
  for (const { points } of graph.edges) {
    detour += getRouteLength(points) - getRouteLength([points[0], points.at(-1)]);
  }
  return { physicalCrossingCount, physicalOverlapCount, outerRouteCount, hiddenLabelCount,
    totalBends, totalLength, uniqueWireLength, detour };
}

function trunkDistances(layout, candidates) {
  if (!candidates.length) return [];
  const edges = new Map(layout.edges.map(edge => [edge.id, edge]));
  return candidates.map(node => {
    const trunk = edges.get(node.id + ":trunk");
    if (!trunk || trunk.source !== node.id || trunk.target !== node.busAdapter.nodeId) {
      throw new Error("Missing or mismatched Join trunk");
    }
    return getRouteLength([trunk.points[0], trunk.points.at(-1)]);
  });
}

// Keep the initial denominator, including collisions, rejected selections
// and undisturbed Joins. Use actual pin gaps, not the routed path lengths.
function movements(layout, candidates, before) {
  if (!layout || !candidates.length) return { moved: 0, closer: 0, farther: 0, saved: 0, changes: [] };
  const byId = new Map(layout.nodes.map(node => [node.id, node]));
  const after = trunkDistances(layout, candidates);
  const changes = [];
  let closer = 0, farther = 0, saved = 0;
  candidates.forEach((node, index) => {
    const current = byId.get(node.id);
    if (node.x === current.x && node.y === current.y) return;
    if (after[index] < before[index]) closer++;
    if (after[index] > before[index]) farther++;
    saved += before[index] - after[index];
    changes.push({ index, taps: node.busAdapter.taps.length, before: before[index], after: after[index] });
  });
  return { moved: changes.length, closer, farther, saved, changes };
}

// Incident costs are taps + trunk. Actual invalidation is a set union
// across the batch and cannot be allocated independently to these groups.
function coverageByTaps(candidates, probe) {
  const groups = new Map(), dispositions = new Map();
  for (const join of candidates) {
    const taps = join.busAdapter.taps.length;
    if (!groups.has(taps)) groups.set(taps, { taps, candidates: 0, candidateCost: 0,
      ...(probe && { selected: 0, selectedCost: 0, incidentRejected: 0 }),
      moved: 0, movedCost: 0, closer: 0, farther: 0, saved: 0 });
    const group = groups.get(taps);
    group.candidates++;
    group.candidateCost += taps + 1;
  }
  return {
    recordJoin(join, key) {
      if (dispositions.has(join.id)) throw new Error("Repeated Join selection decision");
      dispositions.set(join.id, key);
      const group = groups.get(join.busAdapter.taps.length);
      group[key]++;
      if (key === "selected") group.selectedCost += group.taps + 1;
    },
    finish({ changes }, stats, budget) {
      for (const { index, taps, before, after } of changes) {
        if (probe && dispositions.get(candidates[index].id) !== "selected") throw new Error("Unselected Join moved");
        const group = groups.get(taps);
        group.moved++;
        group.movedCost += taps + 1;
        if (after < before) group.closer++;
        if (after > before) group.farther++;
        group.saved += before - after;
      }
      const rows = [...groups.values()].sort((a, b) => a.taps - b.taps);
      const sum = key => rows.reduce((total, row) => total + row[key], 0);
      if (probe && (sum("selected") !== stats.selected || sum("incidentRejected") !== stats.incidentRejected ||
          sum("selectedCost") > budget)) throw new Error("Inconsistent Join selection costs");
      return rows;
    }
  };
}

export async function createJoinAudit({ budgets = [64], probe = false, ranked = false } = {}) {
  if (!budgets.length || new Set(budgets).size !== budgets.length) throw new Error("Missing or duplicate Join budget");
  if (ranked && (budgets.length !== 1 || budgets[0] !== 64)) throw new Error("Ranked Join requires a fixed budget of 64");
  const placers = await loadPlacers(budgets, probe, ranked);
  return function audit(graph, initial, provider, context = {}) {
    const initialSha = verifyProduct(graph, initial, provider);
    const candidates = initial.busProjection ? initial.nodes.filter(node => node.gateKind === "join" && node.busAdapter)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : [];
    const before = trunkDistances(initial, candidates);
    const hash = createHash("sha256");
    for (const node of candidates) hash.update(JSON.stringify([node.id, node.busAdapter.taps.length]) + "\n");
    // The usual no-op and fallback return the same object. Audit that
    // object once more after all replays for mutation, not once per budget.
    // Rebuilt outputs always get a full identity and physical-tree check.
    const qualities = new Map([[initialSha, quality(initial)]]);
    const results = [];
    for (const { budget, order, place } of placers) {
      context.budget = budget;
      if (ranked) context.order = order;
      const groups = ranked && coverageByTaps(candidates, probe);
      const options = { initial: true, ...(ranked && probe && { recordJoin: groups.recordJoin }) };
      if (probe) joinProbe.reset();
      const start = performance.now();
      const final = place(initial, options);
      const joinMs = performance.now() - start;
      const sha = final === initial ? initialSha : verifyProduct(graph, final, provider);
      if (!qualities.has(sha)) qualities.set(sha, quality(final));
      const movement = movements(sha === initialSha ? null : final, candidates, before);
      const stats = probe ? joinProbe.snapshot().join : undefined;
      if (probe) {
        checkJoin(stats);
        if (stats.calls !== 1 || stats.candidates !== candidates.length || stats.selected < movement.moved ||
            (stats.invalidated > budget) !== Boolean(stats.budgetRejected) || (stats.fallback && movement.moved)) {
          throw new Error("Inconsistent Join budget evidence");
        }
      }
      results.push({ budget, ...(ranked && { order, byTaps: groups.finish(movement, stats, budget) }),
        joinMs, sha, ...movement, quality: qualities.get(sha), stats });
    }
    if (verifyProduct(graph, initial, provider) !== initialSha) throw new Error("Join changed the initial layout");
    return { probe, provider: initial.layoutProvider, nodes: initial.nodes.length, edges: initial.edges.length,
      candidates: candidates.length, candidateSha: hash.digest("hex"), initialSha,
      initialQuality: qualities.get(initialSha), results };
  };
}

// Same Whole Buses preparation as test-one-mapped-case. The module manifest
// path below intentionally retains the historical million-gate projection.
function wholeInput(file) {
  const bytes = readFileSync(file);
  const design = parseVerilog(bytes.toString("utf8"));
  const module = design.modules.find(item => item.name === "tc") ?? design.modules[0];
  if (!module || design.diagnostics?.some(item => item.severity === "error")) throw new Error("Invalid Verilog input");
  const raw = buildWorkspaceGraph(module, { connectionMode: "bus", moduleLibrary: design.modules });
  const { visibleGraph } = queryNetlistView(raw, { mode: "whole" });
  const graph = projectForeignTerminalJoins(projectNetlistBuses(visibleGraph, raw), raw);
  return { graph, rawNodes: raw.nodes.length, rawEdges: raw.edges.length, name: module.name,
    fileSha256: createHash("sha256").update(bytes).digest("hex") };
}

async function main(context) {
  const { values } = parseArgs({ options: {
    input: { type: "string", multiple: true }, manifest: { type: "string" }, key: { type: "string" },
    only: { type: "string", multiple: true }, budgets: { type: "string", default: "64" },
    provider: { type: "string", default: process.env.BENCHMARK_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID },
    probe: { type: "boolean", default: false }, ranked: { type: "boolean", default: false }
  } });
  const { input, manifest, key, only, probe, ranked } = values;
  Object.assign(context, { provider: values.provider, key, probe, budgets: values.budgets, ...(ranked && { ranked }) });
  if (input ? manifest !== undefined || key !== undefined || only !== undefined : !manifest || !key || !only) {
    throw new Error("Use --input FILE or --manifest FILE --key STAGE --only NAME");
  }
  if (!/^(32|64|128)(,(32|64|128))*$/.test(values.budgets)) throw new Error("Invalid Join budgets");
  const audit = await createJoinAudit({ budgets: values.budgets.split(",").map(Number), probe, ranked });
  const provider = await getProductLayoutProvider(values.provider);
  context.phase = "prepare";
  const spec = input ? null : await readSpec(manifest, key);
  if (spec && (spec.kind !== "modules" || only.some(name => !spec.names.includes(name)))) {
    throw new Error("Expected named modules from the manifest");
  }
  const modules = spec && prepareInput(spec);
  for (const sample of input ?? only) {
    Object.assign(context, { phase: "prepare", budget: undefined, order: undefined, fileName: basename(input ? sample : spec.file),
      moduleName: input ? undefined : sample });
    const row = input ? wholeInput(sample) : modules.build(sample);
    const { graph, rawNodes, rawEdges } = row;
    context.moduleName = row.name ?? sample;
    context.phase = "layout";
    const measured = measureNetlistGraph(graph, { focusedOrderGroups: provider.id === "native-layered" });
    const start = performance.now();
    const initial = await provider.layoutMeasured(measured, { strictRouting: true });
    const initialMs = performance.now() - start;
    context.phase = "audit";
    const report = audit(graph, initial, provider, context);
    console.log(JSON.stringify({ entry: input ? "whole" : "anchor-1m", stage: spec?.stage, key,
      fileName: context.fileName, fileSha256: row.fileSha256 ?? spec.fileSha256, name: context.moduleName,
      rawNodes, rawEdges, initialMs, ...report }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const context = { operation: "benchmark.join-budget", jobId: process.pid, phase: "arguments" };
  main(context).catch(error => {
    process.exitCode = 1;
    console.error(JSON.stringify(sanitizeLogDetails({ ...context, code: error.code ?? "join-budget.failed", error })));
  });
}
