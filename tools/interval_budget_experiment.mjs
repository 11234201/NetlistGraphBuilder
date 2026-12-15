// LIM-05. Each arm gets a clean module cache in a disposable Node process.
// Redirect --trees, --capacity or --smoke to separate JSONL files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";

const script = fileURLToPath(import.meta.url);
const target = new URL("../src/netlist/signal_interval_index.js", import.meta.url);
const hash = text => createHash("sha256").update(text).digest("hex");
const limits = [50000, 100000, 200000];

function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error("Missing or repeated interval experiment site");
  return text.replace(from, () => to);
}

export function intervalVariant(text, variant) {
  if (variant === "original") return text;
  const code = text.replaceAll("\r\n", "\n");
  if (limits.includes(variant)) return replaceOnce(code, "  maximumRecords: 100000,", "  maximumRecords: " + variant + ",");
  assert.equal(variant, "lazy", "Unknown interval variant");
  // Keep the original grouping, comparator, recursive tree and search order.
  // The key inventory must still be available before the first lookup.
  const start = "  for (const [signal, group] of groups) {\n    group.sort(";
  const end = "    groups.set(signal, tree(group, 0, group.length));\n  }\n  return groups;";
  return replaceOnce(replaceOnce(code, start,
    "  return { keys: () => groups.keys(), get(signal) {\n" +
    "    const group = groups.get(signal);\n    if (!Array.isArray(group)) return group;\n    group.sort("),
  end, "    const root = tree(group, 0, group.length);\n    groups.set(signal, root);\n    return root;\n  } };");
}

async function loadArm(variant) {
  const original = readFileSync(target, "utf8"), source = intervalVariant(original, variant);
  let loads = 0;
  const hook = registerHooks({ load(url, context, next) {
    if (url !== target.href) return next(url, context);
    loads++;
    return variant === "original" ? next(url, context) : { format: "module", source, shortCircuit: true };
  } });
  try {
    const index = await import(target.href);
    assert.equal(loads, 1, "Interval module already loaded");
    const maximumRecords = index.SIGNAL_INTERVAL_POLICY.maximumRecords;
    assert.equal(maximumRecords, typeof variant === "number" ? variant : 100000);
    return { maximumRecords, originalSha: hash(original), variantSha: hash(source) };
  } finally { hook.deregister(); }
}

async function capacityArm(maximumRecords) {
  const { parseVerilog } = await import("../src/parser/verilogParser.js");
  const { createModuleConnectionResolver } = await import("../src/netlist/connection_resolver.js");
  const { createGraphSignalConnections } = await import("../src/netlist/graph_signal_connections.js");
  const { getSignalConnectionQuery } = await import("../src/netlist/signal_connection_query.js");
  const cases = [];
  for (const [demand, repeat] of [[99999, false], [100000, false], [100001, false], [100000, true]]) {
    // One driver, one output load, one assignment and demand-3 independent
    // padding loads. The repeat needs one additional record during lookup.
    const module = parseVerilog("module t(input [1:0] a, output [" + (repeat ? 3 : 1) +
      ":0] y); BUF u(.A(p)); wire p; assign y=" + (repeat ? "{2{a}}" : "a") + "; endmodule").modules[0];
    const resolver = createModuleConnectionResolver(module);
    const collector = createGraphSignalConnections(module, resolver);
    const nodes = module.ports.map(port => ({ id: port.name, kind: port.direction }));
    module.ports.forEach((port, i) => collector.addPort(port, port, nodes[i]));
    const pin = module.cells[0].pins[0], endpoints = resolver.getPinEndpoints(pin);
    for (let i = 3; i < demand; i++) collector.addPin({ id: "p" + i }, pin, endpoints, "input");
    collector.addAssign(module.assigns[0], "y");
    const facts = collector.finish();
    const retained = facts.drivers.length + facts.loads.length + facts.aliases.length + facts.wiring.length;
    const query = getSignalConnectionQuery({ nodes, signalConnections: facts });
    const result = query.queryDrivers({ signalId: "y", left: 1, right: 0 });
    const stage = demand > maximumRecords ? "collection" : demand + Number(repeat) > maximumRecords ? "query" : null;
    assert.equal(retained, stage === "collection" ? 0 : demand);
    assert.equal(result.recordBudget?.stage ?? null, stage);
    assert.equal(result.partial, !!stage);
    assert.equal(!!query.resolveRange("y[1]"), stage !== "collection");
    const drivers = result.matches.map(match => match.endpoint.nodeId);
    assert.deepEqual(drivers, stage === "collection" ? [] : ["a"]);
    cases.push({ demand, repeat, retained, drivers, stage, budget: result.recordBudget, digest: hash(JSON.stringify(result)) });
  }
  return { cases };
}

// Replicate the arithmetic/slice/concatenation fixture with independent names.
function fixture(groups) {
  const source = readFileSync(new URL("../tests/fixtures/multibit/identity_a.v", import.meta.url), "utf8");
  const [, ports, body] = source.match(/^module t\((.*)\);([\s\S]*)endmodule\s*$/);
  const expand = (text, separator) => Array.from({ length: groups },
    (_, i) => text.replace(/\b(sum|a|b|c|y)\b/g, name => name + "_" + i)).join(separator);
  return "module t(" + expand(ports, ",") + ");\n" + expand(body, "\n") + "endmodule";
}

async function treeArm(groups) {
  const { parseVerilog } = await import("../src/parser/verilogParser.js");
  const { buildWorkspaceGraph } = await import("../src/domains/netlist/netlist_graph_projection.js");
  const { inspectGraphNet } = await import("../src/analysis/graphInspector.js");
  const { getSignalConnectionQuery } = await import("../src/netlist/signal_connection_query.js");
  const source = fixture(groups);
  const module = parseVerilog(source).modules[0];
  assert.equal(module.ports.length, 4 * groups);
  const build = () => buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
  const select = graph => inspectGraphNet(graph, "y_0", { signalRange: { signalId: "y_0", left: 7, right: 4 } });
  const warm = build();
  for (let i = 0; i < 6; i++) select(warm);
  const graph = build(), facts = graph.signalConnections;
  const ranges = Object.values(facts.signalIds).sort().map(signalId => {
    const span = facts.signalRanges[signalId];
    return { signalId, left: span?.msb ?? 0, right: span?.lsb ?? 0 };
  });
  assert.ok(ranges.some(r => r.signalId === "y_0"));
  const started = performance.now();
  const query = getSignalConnectionQuery(graph);
  const indexed = performance.now();
  const first = select(graph);
  const selected = performance.now();
  const repeatMs = [];
  for (let i = 0; i < 36; i++) {
    const before = performance.now();
    select(graph);
    repeatMs.push(performance.now() - before);
  }
  // Measure the cost shifted onto previously cold signals. Include a fresh
  // setup in the full scan, but keep result serialization outside timing.
  const fresh = { ...graph };
  const before = performance.now();
  const scan = getSignalConnectionQuery(fresh);
  for (const range of ranges) scan.query(range);
  const fullScanMs = performance.now() - before;
  const rssKiB = process.resourceUsage().maxRSS;
  const digest = createHash("sha256").update(JSON.stringify(first.signalConnections));
  for (const range of ranges) digest.update(JSON.stringify(query.query(range)) + "\n");
  return { groups, signals: ranges.length, inputSha: hash(source), digest: digest.digest("hex"),
    drivers: facts.drivers.length, loads: facts.loads.length, aliases: facts.aliases.length,
    setupMs: indexed - started, firstMs: selected - started, repeatMs, fullScanMs, rssKiB };
}

export function pairs() {
  const jobs = [];
  for (const phase of ["AA", "AB", "BA"]) for (let pair = 0; pair < 5; pair++) {
    const order = ["original", phase === "AA" ? "original" : "lazy"];
    if ((pair % 2 === 1) !== (phase === "BA")) order.reverse();
    jobs.push({ phase, pair, order });
  }
  return jobs;
}

function runArm(variant, groups = 0) {
  const flags = process.execArgv.filter(option => option.startsWith("--max-old-space-size="));
  const child = spawnSync(process.execPath, [...flags, script, "--worker", JSON.stringify({ variant, groups })],
    { windowsHide: true, encoding: "utf8" });
  if (child.error) throw child.error;
  if (child.status !== 0 || child.signal) throw Object.assign(new Error("Interval experiment child failed"), {
    diagnostic: { variant, groups, status: child.status, signal: child.signal, stderr: child.stderr.slice(-4096) }
  });
  const row = JSON.parse(child.stdout);
  assert.equal(row.variant, variant);
  assert.equal(row.groups ?? 0, groups);
  return row;
}

const quantile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
export function comparePairs(rows) {
  assert.equal(rows.length, 15);
  const summary = {};
  for (const metric of ["setupMs", "firstMs", "repeatMedianMs", "repeatP95Ms", "fullScanMs", "rssKiB"]) {
    const values = rows.map(({ a, b }) => [a, b].map(row => {
      if (metric === "repeatMedianMs") return quantile(row.repeatMs, 0.5);
      if (metric === "repeatP95Ms") return quantile(row.repeatMs, 0.95);
      return row[metric];
    }));
    assert.ok(values.flat().every(value => Number.isFinite(value) && value >= 0));
    const absolute = values.flat().includes(0);
    const effects = values.map(([a, b]) => absolute ? b - a : b / a - 1);
    summary[metric] = { absolute, noise: Math.max(...effects.slice(0, 5).map(Math.abs)),
      change: quantile(effects.slice(5, 10), 0.5), reverse: quantile(effects.slice(10), 0.5) };
  }
  return summary;
}

async function main(args) {
  if (args[0] === "--worker") {
    const { variant, groups } = JSON.parse(args[1]);
    assert.ok([0, 8, 64, 256].includes(groups));
    const identity = await loadArm(variant);
    const result = groups ? await treeArm(groups) : await capacityArm(identity.maximumRecords);
    console.log(JSON.stringify({ variant, ...identity, ...result }));
    return;
  }
  assert.ok(args.length === 1 && ["--capacity", "--trees", "--smoke"].includes(args[0]), "Choose --capacity, --trees or --smoke");
  const write = row => console.log(JSON.stringify(row));
  write({ event: "config", mode: args[0], node: process.version, v8: process.versions.v8 });
  if (args[0] === "--capacity") {
    let original;
    for (const variant of ["original", ...limits]) {
      const row = runArm(variant);
      if (variant === "original") original = row;
      assert.equal(row.originalSha, original.originalSha);
      if (variant === 100000) assert.deepEqual(row.cases, original.cases);
      write({ event: "capacity", ...row });
    }
  } else {
    const smoke = args[0] === "--smoke";
    for (const groups of smoke ? [8] : [8, 64, 256]) {
      const rows = [];
      for (const { phase, pair, order } of smoke ? [pairs()[5]] : pairs()) {
        const [first, second] = order.map(variant => runArm(variant, groups));
        const [a, b] = first.variant === "original" ? [first, second] : [second, first];
        assert.equal(a.inputSha, b.inputSha);
        assert.equal(a.originalSha, b.originalSha);
        assert.equal(a.digest, b.digest);
        assert.equal(a.digest, rows[0]?.a.digest ?? a.digest);
        rows.push({ a, b });
        write({ event: "pair", phase, pair, order, a, b });
      }
      if (!smoke) write({ event: "comparison", groups, metrics: comparePairs(rows) });
    }
  }
  write({ event: "done" });
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  main(process.argv.slice(2)).catch(error => {
    process.exitCode = 1;
    const log = createProcessLog();
    log.append({ level: "error", phase: "graph", message: "Interval experiment failed", details: {
      operation: "interval-budget.experiment", code: "interval-budget.failed", error
    } });
    console.error(log.toJsonLines());
  });
}
