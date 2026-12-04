import test from "node:test";
import assert from "node:assert/strict";
import { getProductLayoutProvider, layoutProductGraph } from "../../tools/layout_product_graph.mjs";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";

test("offline tools construct the explicitly requested ELK provider", async () => {
  const provider = await getProductLayoutProvider("elk-layered");
  const { modules: [module] } = parseVerilog("module top(input a, output y); BUF u (.A(a), .Y(y)); endmodule");
  const graph = await layoutProductGraph(provider, buildSchematicGraph(module));
  assert.equal(graph.layoutProvider, "elk-layered");
  assert.ok(graph.edges.length > 0);
  assert.ok(graph.edges.every((edge) => edge.points.length >= 2));
});

test("offline tools use the product default and reject unsupported explicit choices", async () => {
  assert.equal((await getProductLayoutProvider()).id, DEFAULT_LAYOUT_PROVIDER_ID);
  await assert.rejects(getProductLayoutProvider("simple-layered"), { code: "LAYOUT_PROVIDER_UNSUPPORTED" });
  await assert.rejects(getProductLayoutProvider("missing"), { code: "LAYOUT_PROVIDER_UNSUPPORTED" });
});
