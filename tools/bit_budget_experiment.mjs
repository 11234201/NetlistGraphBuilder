// Offline sensitivity only. Start a new Node process per axis and limit.
// --axis resolver|projection --bits 2048|4096|8192 --synthetic
// ... --stages FILE --only NAME, or ... --manifest FILE --key STAGE --only NAME
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { sha256 } from "./anchor_1m_limits.mjs";

const resolver = new URL("../src/netlist/connection_resolver.js", import.meta.url);
const projection = new URL("../src/domains/netlist/netlist_bus_projection.js", import.meta.url);

function replaceOnce(source, site, replacement) {
  assert.equal(source.split(site).length, 2, "Missing or ambiguous bit experiment site");
  return source.replace(site, replacement);
}

export function bitVariant(axis, bits) {
  assert.ok(["resolver", "projection"].includes(axis) && [2048, 4096, 8192].includes(bits), "Invalid bit experiment");
  const resolverBits = axis === "resolver" ? bits : 4096;
  const projectionBits = axis === "projection" ? bits : 4096;
  const rawResolver = readFileSync(resolver, "utf8"), rawProjection = readFileSync(projection, "utf8");
  const sources = new Map([
    [resolver.href, replaceOnce(rawResolver, "const DEFAULT_MAXIMUM_MATERIALIZED_BITS = 4096;",
      "const DEFAULT_MAXIMUM_MATERIALIZED_BITS = " + resolverBits + ";")],
    [projection.href, replaceOnce(replaceOnce(rawProjection, "MAXIMUM_PROJECTION_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;",
      "MAXIMUM_PROJECTION_BITS = " + projectionBits + ";"), "MAXIMUM_LABEL_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;",
      "MAXIMUM_LABEL_BITS = 4096;")]
  ]);
  return { resolverBits, projectionBits, sources, original: [sha256(rawResolver), sha256(rawProjection)] };
}

async function startArm(axis, bits) {
  const { resolverBits, projectionBits, sources, original } = bitVariant(axis, bits);
  const loaded = new Set();
  const hooks = registerHooks({ load(url, context, next) {
    if (!sources.has(url)) return next(url, context);
    assert.ok(!loaded.has(url), "Unexpected repeated experiment module");
    loaded.add(url);
    return { format: "module", source: sources.get(url), shortCircuit: true };
  } });
  try {
    const r = await import(resolver.href);
    const p = await import(projection.href);
    assert.equal(loaded.size, 2);
    assert.equal(r.DEFAULT_MAXIMUM_MATERIALIZED_BITS, resolverBits);
    assert.equal(p.MAXIMUM_PROJECTION_BITS, projectionBits);
    assert.equal(p.MAXIMUM_LABEL_BITS, 4096);
    assert.equal(r.MAXIMUM_COMPACT_CONNECTION_SEGMENTS, 4096);
    return { axis, bits, resolverBits, projectionBits, labelBits: p.MAXIMUM_LABEL_BITS,
      segmentLimit: r.MAXIMUM_COMPACT_CONNECTION_SEGMENTS, original, variant: [...sources.values()].map(sha256) };
  } finally { hooks.deregister(); }
}

async function boundaries({ resolverBits, projectionBits }, splitDemand) {
  const { parseVerilog } = await import("../src/parser/verilogParser.js");
  const { createModuleConnectionResolver } = await import(resolver.href);
  const rows = [];
  for (const width of new Set([resolverBits - 1, resolverBits, resolverBits + 1, 4095, 4096, 4097, 65535, 65536, 65537])) {
    const module = parseVerilog("module t(input [0:" + (width - 1) + "] a); endmodule").modules[0];
    const query = createModuleConnectionResolver(module, { connectionMode: "bits" });
    const endpoints = query.getPortEndpoints(module.ports[0]);
    assert.equal(query.materializedBits, width <= resolverBits ? width : 0);
    if (width <= resolverBits) {
      assert.equal(endpoints.length, width);
      endpoints.forEach((endpoint, bit) => assert.equal(endpoint.bitIndex, bit));
    } else {
      assert.equal(endpoints.length, 1);
      assert.equal(endpoints[0].width, width);
    }
    rows.push({ width, materialized: query.materializedBits, endpoints: endpoints.length });
  }
  const split = [];
  for (const demand of new Set([projectionBits - 1, projectionBits, projectionBits + 1, 4095, 4096, 4097])) {
    const row = splitDemand(demand);
    assert.equal(row.omittedSplitAdapters, Number(demand > projectionBits));
    assert.equal(row.detailBudget.splitBits, demand <= projectionBits ? demand : 0);
    split.push({ demand, ...row });
  }
  return { rows, split };
}

async function main() {
  const { values } = parseArgs({ options: { axis: { type: "string" }, bits: { type: "string" },
    manifest: { type: "string" }, key: { type: "string" }, stages: { type: "string" }, only: { type: "string" },
    synthetic: { type: "boolean" } } });
  const { axis, bits, synthetic, ...selection } = values;
  const config = await startArm(axis, Number(bits));
  const { splitDemand, runConnectionAudit } = await import("./connection_budget_audit.mjs");
  const emit = row => console.log(JSON.stringify(row));
  if (synthetic) {
    assert.equal(Object.keys(selection).length, 0, "Synthetic experiments cannot select real inputs");
    emit({ event: "config", ...config });
    emit({ event: "boundaries", ...await boundaries(config, splitDemand) });
    emit({ event: "summary", passed: true });
    return;
  }
  const args = Object.entries(selection).flatMap(([key, value]) => ["--" + key, value]);
  await runConnectionAudit(args, row => emit(row.event === "config" ? { ...row, ...config } : row));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.exitCode = 1;
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "benchmark.bit-budget", jobId: process.pid,
      code: "bit-budget.failed", error })));
  });
}
