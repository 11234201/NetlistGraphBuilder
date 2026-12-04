import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");
const makeGraph = input => buildSchematicGraph(parseVerilog(input).modules[0]);

test("bus projection bundles adjacent lanes and inserts only needed terminal adapters", () => {
  const logical = normalizeGraphAliases(makeGraph(source), { showAliases: false });
  const original = structuredClone(logical);
  const projected = projectNetlistBuses(logical);
  const mux = projected.nodes.find(({ id }) => id === "cell:u3");
  assert.deepEqual(mux.portDescriptors.map(({ pin }) => pin), ["A", "B", "S", "Y"]);
  const output = projected.nodes.find(({ ref, kind }) => kind === "output" && ref.name === "q");
  assert.equal(output.busWidth, 2);
  assert.equal(output.logicalNodeIds.length, 2);
  assert.ok(projected.nodes.some(({ kind, gateKind }) => kind === "wiring" && gateKind === "split"));
  assert.ok(projected.nodes.some(({ kind, gateKind }) => kind === "wiring" && gateKind === "join"));
  const trunks = projected.edges.filter(edge => edge.id.endsWith(":trunk"));
  assert.equal(trunks.find(({ source }) => source === "cell:u5").label, "w12[1:0]");
  assert.equal(trunks.find(({ source }) => source === "cell:u3").label, "w10[1:0]");
  assert.equal(trunks.find(({ target, targetPin }) => target === "cell:u3" && targetPin === "B").label, "2 bit");
  for (const edge of logical.edges) assert.ok(projected.busProjection.displayEdgeIds[edge.id].length > 0);
  assert.deepEqual(logical, original);
});

test("whole buses preserve compact edges and scalar inputs reuse their graph", () => {
  const logical = normalizeGraphAliases(makeGraph("module t(input [65536:0] a,output [65536:0] y); assign y=a; endmodule"), { showAliases: false });
  const projected = projectNetlistBuses(logical);
  assert.equal(projected.nodes.length, 2);
  assert.equal(projected.edges.length, 1);
  assert.equal(projected.edges[0].busWidth, 65537);
  assert.equal(projected.edges[0].label, "y[65536:0]");
  assert.deepEqual(projected.nodes.map(({ label, busWidth }) => [label, busWidth]), [["a [65536:0]", 65537], ["y [65536:0]", 65537]]);
  assert.deepEqual([projected.edges[0].sourcePin, projected.edges[0].targetPin], ["a [65536:0]", "y [65536:0]"]);
  assert.ok(!projected.nodes.some(({ kind }) => kind === "wiring"));
  const scalar = makeGraph("module t(input a,output y); BUF g(.A(a),.Y(y)); endmodule");
  assert.equal(projectNetlistBuses(scalar), scalar);
});

test("adjacent lanes preserve the declared ascending source ordering", () => {
  const graph = makeGraph("module t(input [0:3] a,output [3:0] y); BUF u (.A(a[0:3]),.Y(y)); endmodule");
  const displayed = projectNetlistBuses(normalizeGraphAliases(graph, { showAliases: false }));
  const edge = displayed.edges.find(({ signalSpan, busWidth }) => signalSpan?.rootName === "a" && busWidth === 4);
  assert.ok(edge);
  assert.equal(edge.sourceSequenceStep, 1);
  assert.equal(edge.targetSequenceStep, 1);
  assert.deepEqual([edge.signalSpan.left, edge.signalSpan.right], [0, 3]);
});

test("bus labels keep escaped spelling and name a trunk only for one contiguous signal", () => {
  const escaped = String.raw`module t(input [0:3] \a[0] , output [3:0] y); assign y = \a[0] [0:3]; endmodule`;
  const graph = projectNetlistBuses(makeGraph(escaped));
  assert.ok(graph.edges.some(({ label }) => label === String.raw`\a[0] [0:3]`));
  const mixed = "module t(input [7:0] a,output [7:0] y); OP_BUF x(.A({a[3:0],a[7:4]}),.Y(y)); endmodule";
  const projected = projectNetlistBuses(makeGraph(mixed));
  assert.equal(projected.edges.find(edge => edge.target === "cell:x" && edge.targetPin === "A").label, "8 bit");
});

test("Bits expands a whole-only vector within the same connection budget", () => {
  const design = parseVerilog("module t(input [3:0] a,output [3:0] y); assign y=a; endmodule");
  const module = design.modules[0];
  const graph = buildSchematicGraph(module, { connectionMode: "bits" });
  const visible = normalizeGraphAliases(graph, { showAliases: false });
  assert.deepEqual(visible.nodes.filter(({ kind }) => kind === "output").map(({ label }) => label), ["y[3]", "y[2]", "y[1]", "y[0]"]);
  assert.equal(visible.edges.length, 4);
  assert.equal(buildSchematicGraph(module, { connectionMode: "bus" }).nodes.filter(({ kind }) => kind === "output").length, 1);
  const huge = parseVerilog("module t(input [65536:0] a,output [65536:0] y); assign y=a; endmodule").modules[0];
  const compact = buildSchematicGraph(huge, { connectionMode: "bits" });
  assert.equal(compact.nodes.length, 3);
  assert.ok(compact.diagnostics.some(({ reason }) => reason === "bit-detail-budget"));
});
