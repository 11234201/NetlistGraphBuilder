import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareInput, runProduct, verifyProduct } from "../../tools/anchor_1m_graph.mjs";
import { getProductLayoutProvider } from "../../tools/layout_product_graph.mjs";
import { DEFAULT_LAYOUT_PROVIDER_ID, FALLBACK_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";

const flat = "module top(input a, output z); BUF_X1 u(.A(a), .Z(z)); endmodule";
function sample(t, source = flat) {
  const dir = mkdtempSync(join(tmpdir(), "ngb-anchor-1m-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "design.v");
  writeFileSync(file, source);
  return { file, top: "top", stage: "mapped", kind: "full" };
}

test("module sweep keeps the hierarchy, direct-cell order, bus projection and stage pin precedence", async t => {
  const spec = sample(t, `
    module child(input [1:0] a, output [1:0] z); assign z = a; endmodule
    module top(input [1:0] a, output [1:0] z); child inst(.a(a), .z(z)); endmodule
    module regs(input clk, input d, output q);
      wire w; RAM m(.data(d), .out(w)); $dff r(.CLK(clk), .D(w), .Q(q));
    endmodule`);
  assert.throws(() => prepareInput(spec), /hierarchy/);
  const library = spec.file + ".pins";
  writeFileSync(library, JSON.stringify({ RAM: { data: "input", out: "output" }, $dff: { Q: "input" } }));
  for (const stage of ["proc", "coarse"]) {
    const input = prepareInput({ ...spec, stage, kind: "modules", library });
    assert.deepEqual(input.names, ["regs", "top", "child"]);
    assert.throws(() => input.build("missing"), /module/);
    const top = input.build("top");
    assert.deepEqual(input.build("top"), top);
    assert.equal(top.graph.nodes.find(node => node.kind === "cell").gateKind, "module");
    assert.ok(top.rawNodes >= top.graph.nodes.length && top.rawEdges >= top.graph.edges.length);
    assert.ok(top.graph.edges.some(edge => edge.busWidth === 2));
    const layout = await runProduct(top.graph);
    assert.equal(verifyProduct(top.graph, layout), originalHash(layout));
    const { nodes } = input.build("regs").graph;
    assert.equal(nodes.find(node => node.id === "cell:m").pinDirections.out.direction, "output");
    assert.equal(nodes.find(node => node.id === "cell:r").pinDirections.Q.direction, "output");
  }
});

test("mapped Liberty and flat netcard use separate pin conventions", t => {
  const spec = sample(t, "module top(input a, output z); ms1 u(.z(a), .o(z)); endmodule");
  const liberty = spec.file + ".lib";
  writeFileSync(liberty, 'library(simple){cell(ms1){pin(z){direction:input;}pin(o){direction:output;function:"z";}}}');
  const mapped = prepareInput({ ...spec, liberty }).build("top").graph;
  assert.equal(mapped.nodes.find(node => node.id === "cell:u").inferenceSource, "library");
  const input = prepareInput({ ...spec, netcard: true });
  assert.deepEqual(input.names, ["top"]);
  const { graph, rawEdges, rawNodes } = input.build("top");
  assert.deepEqual([rawNodes, rawEdges], [3, 2]);
  const cell = graph.nodes.find(node => node.id === "cell:u");
  assert.equal(cell.gateKind, "dff");
  assert.equal(cell.pinDirections.o.direction, "output");
  assert.equal(cell.pinDirections.z.direction, "input");
  assert.throws(() => input.build("top"), /consumed/);
  assert.throws(() => prepareInput({ ...spec, netcard: true, liberty }), /Netcard/);
  assert.throws(() => prepareInput({ ...spec, netcard: "false" }), /Netcard/);
});

test("missing and malformed benchmark inputs fail before layout", t => {
  const spec = sample(t);
  assert.throws(() => prepareInput({ ...spec, stage: "unknown" }), /stage/);
  assert.throws(() => prepareInput({ ...spec, top: "absent" }), /top module/);
  assert.throws(() => prepareInput({ ...spec, library: spec.file + ".missing" }), { code: "ENOENT" });
  const library = spec.file + ".pins";
  writeFileSync(library, '{"RAM":{"a":"wrong"}}');
  assert.throws(() => prepareInput({ ...spec, library }), /pin direction/);
  writeFileSync(spec.file, flat + "\n" + flat);
  assert.throws(() => prepareInput(spec), /Duplicate module/);
  writeFileSync(spec.file, flat + "\n(* unfinished");
  assert.throws(() => prepareInput(spec), /Verilog parse failed/);
});

function originalHash({ nodes, edges, wireRoutes, ...metadata }) {
  const hash = createHash("sha256");
  for (const row of [...nodes, ...edges, ...wireRoutes, metadata]) hash.update(JSON.stringify(row)).update("\n");
  return hash.digest("hex");
}

test("product verification matches historical JSON lines, including geometry, labels and nested metadata", async t => {
  const { graph } = prepareInput(sample(t)).build("top");
  const provider = await getProductLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
  const layout = await runProduct(graph, provider);
  const digest = verifyProduct(graph, layout);
  assert.equal(digest, originalHash(layout));
  assert.equal(verifyProduct(graph, await runProduct(graph), provider), digest);
  for (const field of ["nodes", "edges", "wireRoutes"]) {
    const changed = { ...layout, [field]: layout[field].map((row, i) => i ? row : { ...row, label: "different" }) };
    assert.notEqual(verifyProduct(graph, changed), digest);
  }
  const key = "a".repeat(8191) + "😀";
  const extra = { ...layout, width: layout.width + 1,
    providerDiagnostics: [{ [key]: key + 'a"\\\u0000😀\ud800'.repeat(16000), omitted: undefined, values: [, NaN, -0] }] };
  assert.equal(verifyProduct(graph, extra), originalHash(extra));
  assert.notEqual(originalHash(extra), digest);
  const elk = await runProduct(graph, FALLBACK_LAYOUT_PROVIDER_ID);
  assert.equal(verifyProduct(graph, elk, FALLBACK_LAYOUT_PROVIDER_ID), originalHash(elk));
  assert.throws(() => verifyProduct(graph, elk), /provider/);
  await assert.rejects(runProduct(graph, "unknown"), { code: "LAYOUT_PROVIDER_UNSUPPORTED" });
});

test("independent verification rejects provider, identity, tree ownership and geometry failures", async t => {
  const { graph } = prepareInput(sample(t)).build("top");
  const layout = await runProduct(graph);
  const check = changes => verifyProduct(graph, { ...layout, ...changes });
  assert.throws(() => check({ layoutStatus: "unroutable" }), /routed/);
  assert.throws(() => check({ layoutDiagnosticsTruncated: true }), /routed/);
  assert.throws(() => check({ nodes: [] }), /count/);
  assert.throws(() => check({ nodes: layout.nodes.map(() => layout.nodes[0]) }), /node identity/);
  assert.throws(() => check({ nodes: layout.nodes.map(node => ({ ...node, x: Infinity })) }), /node geometry/);
  const edit = changes => layout.edges.map((edge, index) => index ? edge : { ...edge, ...changes });
  assert.throws(() => check({ edges: edit({ source: "other" }) }), /ownership/);
  assert.throws(() => check({ edges: layout.edges.map(() => layout.edges[0]) }), /ownership/);
  assert.throws(() => check({ wireRoutes: [] }), /wire membership/);
  assert.throws(() => check({ wireRoutes: [...layout.wireRoutes, layout.wireRoutes[0]] }), /wire membership/);
  assert.throws(() => check({ wireRoutes: [...layout.wireRoutes, { logicalEdgeIds: [] }] }), /wire membership/);
  const damaged = structuredClone(layout.wireRoutes);
  damaged[0].segments[0].physicalOwner = "other";
  assert.throws(() => check({ wireRoutes: damaged }), /wire geometry or ownership/);
  assert.throws(() => check({ edges: edit({ points: [] }) }), /missing-route/);
  assert.throws(() => check({ width: NaN }), /geometry/);
});
