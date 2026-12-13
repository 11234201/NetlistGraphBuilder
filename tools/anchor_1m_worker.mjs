import { writeSync } from "node:fs";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { createBufferChain } from "./buffer_chain.mjs";

function send(event, data = {}) {
  const line = Buffer.from(JSON.stringify({ event, ...data }) + "\n");
  for (let offset = 0; offset < line.length;) offset += writeSync(1, line, offset);
}

async function worker({ spec, names, providerId, plain }) {
  let active;
  const instrumentation = plain ? null : await import("./anchor_1m_probe.mjs");
  const probe = instrumentation?.installMillionProbe(data => {
    if (active) send("phase", data);
  });
  const { getProductLayoutProvider } = await import("./layout_product_graph.mjs");
  const { prepareInput, runProduct, verifyProduct } = await import("./anchor_1m_graph.mjs");
  const { parseVerilog } = await import("../src/parser/verilogParser.js");
  const { buildSchematicGraph } = await import("../src/netlist/graph.js");
  probe?.hooks.deregister();
  const provider = await getProductLayoutProvider(providerId);
  const input = prepareInput(spec);
  const catalog = new Set(input.names);
  if (catalog.size !== input.names.length || catalog.size !== spec.names.length
      || spec.names.some(name => !catalog.has(name))) throw new Error("Module inventory mismatch");
  const warmup = buildSchematicGraph(parseVerilog(createBufferChain(96)).modules[0], { connectionMode: "bus" });
  const check = await runProduct(warmup, provider);
  verifyProduct(warmup, check, provider);
  probe?.snapshot(check.layoutMetrics?.components?.length);
  send("ready", { modules: catalog.size, provider: provider.id });
  for (const name of names) {
    const row = { name, provider: provider.id };
    probe?.reset();
    active = true;
    send("start", { name });
    let phase = "prepare";
    try {
      const prep = performance.now();
      let stepStart;
      const { graph, rawNodes, rawEdges } = input.build(name, plain ? null : (phase, state, graph) => {
        const ms = state === "leave" ? performance.now() - stepStart : undefined;
        send("phase", { phase, state, ms, nodes: graph?.nodes.length, edges: graph?.edges.length,
          memory: instrumentation.memorySample() });
        if (state === "enter") stepStart = performance.now();
      });
      Object.assign(row, { prepMs: performance.now() - prep, rawNodes, rawEdges,
        nodes: graph.nodes.length, edges: graph.edges.length });
      phase = "layout";
      const start = performance.now();
      const layout = await runProduct(graph, provider);
      row.ms = performance.now() - start;
      phase = "verify";
      active = false;
      const verification = performance.now();
      if (probe) {
        const components = layout.layoutMetrics?.components?.length;
        if (!components) throw new Error("Missing component evidence");
        row.stats = probe.snapshot(components);
        row.joinMs = row.stats.phasesMs.placeNetlistBusJoins;
        send("phase", { phase: "verifyProduct", state: "enter", memory: instrumentation.memorySample() });
        stepStart = performance.now();
      }
      row.sha = verifyProduct(graph, layout, provider);
      row.verifyMs = performance.now() - verification;
      if (probe) send("phase", { phase: "verifyProduct", state: "leave", ms: performance.now() - stepStart,
        nodes: layout.nodes.length, edges: layout.edges.length, wires: layout.wireRoutes.length,
        memory: instrumentation.memorySample() });
      row.ok = true;
    } catch (error) {
      row.ok = false;
      row.code = error.code ?? error.name;
      row.stats ??= probe?.snapshot();
      row.details = sanitizeLogDetails({ operation: "benchmark.anchor-1m", code: row.code, jobId: process.pid,
        provider: provider.id, moduleName: name, stage: spec.stage, phase, error });
    }
    active = false;
    send("result", row);
  }
  send("done");
}

worker(JSON.parse(process.argv[2])).catch(error => {
  process.exitCode = 1;
  console.error(JSON.stringify(sanitizeLogDetails({ operation: "benchmark.anchor-1m.load",
    code: "worker-failed", jobId: process.pid, error })));
});
