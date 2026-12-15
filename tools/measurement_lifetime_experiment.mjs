// LIM-08a. Diagnostic-only local snapshots. No Phase observer, no source edits.
// node tools/measurement_lifetime_experiment.mjs --cells=1024 [--repeat] [--diagnostic-gc]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createProcessLog } from "../src/app/processLog.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { createBufferChain } from "./buffer_chain.mjs";
import { FULL_STAGE_GATE } from "./netlist_stage_policy.mjs";

const script = fileURLToPath(import.meta.url);
const adapter = new URL("../src/layout/legacy_measurement.js", import.meta.url);
const contract = new URL("../src/contracts/measured_graph.js", import.meta.url);
const digest = value => createHash("sha256").update(value).digest("hex");
const probeName = "ngb.measurement-lifetime.sample";
const variants = ["retain", "release"];

function replaceOnce(source, marker, replacement) {
  assert.equal(source.split(marker).length, 2, "Missing or ambiguous measurement site " + marker);
  return source.replace(marker, () => replacement);
}

// Only the adapter passes the third argument. A caller-owned Map must never
// participate. Reuse the lookup key without reading an id getter a second time.
export function instrumentMeasurement(legacy, snapshot, variant) {
  assert.ok(variants.includes(variant), "Unknown measurement variant");
  const end = "orderChains: options.orderChains || [] });";
  const mark = "  const seen = new WeakMap();";
  const commit = "portLayout: immutableSnapshot(portLayout, {}, seen) }));";
  legacy = replaceOnce(legacy, end, "orderChains: options.orderChains || [] }, globalThis[Symbol.for(" +
    JSON.stringify(probeName) + ")]);");
  snapshot = replaceOnce(snapshot, "function createMeasuredLayoutGraph(diagram, measurements)",
    "function createMeasuredLayoutGraph(diagram, measurements, __sample)");
  snapshot = replaceOnce(snapshot, mark, mark + "\n  __sample?.(measurements.nodes, nodes);");
  snapshot = replaceOnce(snapshot, "const geometry = measurements.nodes.get(node.id);",
    "const __key = node.id; const geometry = measurements.nodes.get(__key);");
  snapshot = replaceOnce(snapshot, commit, commit + "\n    if (__sample) {\n" +
    (variant === "release" ? "      measurements.nodes.set(__key, null);\n" : "") +
    "      __sample(measurements.nodes, nodes);\n    }");
  return { legacy, snapshot };
}

function install(variant) {
  const sources = [adapter, contract].map(url => readFileSync(url, "utf8"));
  const { legacy, snapshot } = instrumentMeasurement(...sources, variant);
  const patches = new Map([[adapter.href, legacy], [contract.href, snapshot]]);
  const hook = registerHooks({ load(url, context, next) {
    if (!patches.has(url)) return next(url, context);
    const source = patches.get(url);
    patches.delete(url);
    return { format: "module", source, shortCircuit: true };
  } });
  return { hook, patches, sourceSha: sources.map(digest), instrumentedSha: [legacy, snapshot].map(digest) };
}

function inventory(map) {
  let slots = 0, ports = 0;
  for (const value of map.values()) {
    if (value === null) continue;
    slots++;
    ports += value.ports.length;
  }
  return { slots, ports };
}

function collector(count, diagnosticGc, samples) {
  const progress = new Set([0, 1, 2, 3, 4].map(n => Math.floor(count * n / 4)));
  return (pending, frozen) => {
    if (!progress.has(frozen.size)) return;
    if (diagnosticGc) globalThis.gc();
    const { heapUsed, rss } = process.memoryUsage();
    const maps = process.platform === "linux" ? readFileSync("/proc/self/maps", "utf8").trimEnd().split("\n").length : null;
    // Count actual non-null entries. A cleared value does not imply immediate
    // garbage collection, and the original Map's keys remain allocated.
    samples.push({ converted: frozen.size, keys: pending.size, pending: inventory(pending),
      frozen: inventory(frozen), heapUsed, rss, maps });
  };
}

function geometryDigest({ measurements }) {
  const hash = createHash("sha256");
  for (const [id, geometry] of measurements.nodes) {
    assert.ok(Object.isFrozen(geometry) && Object.isFrozen(geometry.ports) && geometry.ports.every(Object.isFrozen));
    hash.update(JSON.stringify([id, geometry]) + "\n");
  }
  hash.update(JSON.stringify([measurements.orderGroups, measurements.orderChains]));
  return hash.digest("hex");
}

async function diagnostics() {
  const { measureLegacyLayoutGraph } = await import(adapter.href);
  const { createMeasuredLayoutGraph } = await import(contract.href);
  const node = id => ({ id, kind: "input", label: id });
  const diagram = { nodes: [node("a"), node("b")], edges: [] };
  const geometry = { width: 10, height: 20, ports: [] };
  const external = new Map([["a", geometry], ["b", geometry]]);
  createMeasuredLayoutGraph(diagram, { nodes: external });
  assert.equal(external.get("a"), geometry);
  assert.equal(external.get("b"), geometry);
  const errors = [];
  for (const [input, options, expected] of [
    [diagram, { nodeSpacing: new Map([["b", { vertical: -1 }]]) }, /Invalid measured node spacing/],
    [{ ...diagram, nodes: [node("a"), node("a")] }, {}, /Invalid measured node id/]
  ]) {
    assert.throws(() => measureLegacyLayoutGraph(input, options), error => {
      errors.push({ name: error.name, message: error.message, code: error.code, diagnostic: error.diagnostic });
      return expected.test(error.message);
    });
  }
  assert.equal(errors[0].code, "invalid-node-spacing");
  return errors;
}

async function runArm(variant, cells, diagnosticGc) {
  const { hook, patches, sourceSha, instrumentedSha } = install(variant);
  const key = Symbol.for(probeName);
  try {
    const { parseVerilog } = await import("../src/parser/verilogParser.js");
    const { buildSchematicGraph } = await import("../src/netlist/graph.js");
    const { runProduct, verifyProduct } = await import("./anchor_1m_graph.mjs");
    const { getProductLayoutProvider } = await import("./layout_product_graph.mjs");
    const provider = await getProductLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
    assert.equal(patches.size, 0, "Measurement source was already cached or not reached");
    const source = createBufferChain(cells);
    const graph = buildSchematicGraph(parseVerilog(source).modules[0], { connectionMode: "bus" });
    assert.equal(graph.nodes.length, cells + 2);
    const inputSha = digest(JSON.stringify(graph));
    const samples = [];
    globalThis[key] = collector(graph.nodes.length, diagnosticGc, samples);
    let measuredSha;
    const layout = await runProduct(graph, {
      id: provider.id, measurementContract: provider.measurementContract,
      layoutMeasured(measured, options) {
        measuredSha = geometryDigest(measured);
        return provider.layoutMeasured(measured, options);
      }
    });
    const layoutSha = verifyProduct(graph, layout, provider);
    assert.equal(digest(JSON.stringify(graph)), inputSha, "Measurement or layout mutated the input");
    // Run negative controls through the same variant without adding samples.
    globalThis[key] = () => {};
    const errors = await diagnostics();
    return { variant, pid: process.pid, cells, diagnosticGc, sourceSha, instrumentedSha, samples,
      peakRssKiB: process.resourceUsage().maxRSS,
      evidence: { provider: provider.id, nodes: graph.nodes.length, edges: graph.edges.length, inputSha, measuredSha,
        layoutSha, status: layout.layoutStatus, violations: layout.validationMetrics.total,
        diagnostics: layout.providerDiagnostics, errors } };
  } finally {
    delete globalThis[key];
    hook.deregister();
  }
}

export function compareMeasurementArms(retain, release) {
  assert.equal(retain.variant, "retain");
  assert.equal(release.variant, "release");
  assert.deepEqual(retain.sourceSha, release.sourceSha);
  assert.equal(retain.instrumentedSha[0], release.instrumentedSha[0]);
  assert.notEqual(retain.instrumentedSha[1], release.instrumentedSha[1]);
  assert.equal(retain.cells, release.cells);
  assert.equal(retain.diagnosticGc, release.diagnosticGc);
  assert.deepEqual(retain.evidence, release.evidence);
  const { nodes, measuredSha, layoutSha, status, violations } = retain.evidence;
  assert.equal(nodes, retain.cells + 2);
  assert.equal(status, "routed");
  assert.equal(violations, 0);
  for (const sha of [layoutSha, measuredSha]) assert.match(sha, /^[0-9a-f]{64}$/);
  for (const row of [retain, release]) {
    assert.equal(row.samples.length, 5);
    row.samples.forEach(({ converted, keys, pending, frozen, heapUsed, rss }, index) => {
      assert.equal(converted, Math.floor(nodes * index / 4));
      assert.equal(keys, nodes);
      assert.equal(frozen.slots, converted);
      assert.equal(pending.slots, nodes - (row === release ? converted : 0));
      assert.equal(pending.ports + (row === release ? frozen.ports : 0), retain.samples[0].pending.ports);
      assert.ok(heapUsed > 0 && rss > 0);
      assert.deepEqual(frozen, retain.samples[index].frozen);
    });
  }
  return { measuredSha, layoutSha, matched: true };
}

function isolated(variant, cells, diagnosticGc) {
  const child = spawnSync(process.execPath, [...(diagnosticGc ? ["--expose-gc"] : []), script, "--arm", variant,
    "--cells", String(cells), ...(diagnosticGc ? ["--diagnostic-gc"] : [])],
  { encoding: "utf8", windowsHide: true, timeout: FULL_STAGE_GATE.timeoutMs, killSignal: "SIGKILL" });
  if (child.error || child.status !== 0 || child.signal !== null) {
    throw Object.assign(new Error("Measurement worker failed", { cause: child.error }), {
      diagnostic: { variant, cells, signal: child.signal, status: child.status, stderr: child.stderr?.slice(-4096) }
    });
  }
  const row = JSON.parse(child.stdout);
  assert.equal(row.variant, variant);
  assert.equal(row.cells, cells);
  assert.equal(row.diagnosticGc, diagnosticGc);
  assert.equal(row.pid, child.pid);
  return row;
}

async function main() {
  const { values } = parseArgs({ options: {
    cells: { type: "string", default: "1024" }, repeat: { type: "boolean" },
    "diagnostic-gc": { type: "boolean" }, arm: { type: "string" }
  } });
  const cells = Number(values.cells), diagnosticGc = !!values["diagnostic-gc"];
  assert.ok(Number.isSafeInteger(cells) && cells >= 2 && cells <= 8192, "Expected 2–8192 buffer cells");
  if (values.arm !== undefined) {
    console.log(JSON.stringify(await runArm(values.arm, cells, diagnosticGc)));
    return;
  }
  console.log(JSON.stringify({ event: "config", cells, diagnosticGc, node: process.version, v8: process.versions.v8,
    provider: DEFAULT_LAYOUT_PROVIDER_ID, timeoutMs: FULL_STAGE_GATE.timeoutMs }));
  let first;
  for (const order of values.repeat ? [variants, [...variants].reverse()] : [variants]) {
    const rows = order.map(variant => isolated(variant, cells, diagnosticGc));
    const [retain, release] = order[0] === "retain" ? rows : [...rows].reverse();
    const comparison = compareMeasurementArms(retain, release);
    if (first) assert.deepEqual(first, retain.evidence);
    first = retain.evidence;
    console.log(JSON.stringify({ event: "pair", order, retain, release, ...comparison }));
  }
  console.log(JSON.stringify({ event: "done" }));
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  main().catch(error => {
    process.exitCode = 1;
    const log = createProcessLog();
    log.append({ level: "error", phase: "layout", message: "Measurement lifetime experiment failed",
      details: { operation: "measurement-lifetime.experiment", code: "measurement-lifetime.failed", jobId: process.pid, error } });
    console.error(log.toJsonLines());
  });
}
