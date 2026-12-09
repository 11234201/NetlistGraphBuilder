import test from "node:test";
import assert from "node:assert/strict";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createModuleConnectionResolver, MAXIMUM_COMPACT_CONNECTION_SEGMENTS } from "../../src/netlist/connection_resolver.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";

const parse = source => parseVerilog(source).modules[0];

test("compact compound pins retain references, slices and literals after the shared bit budget is exhausted", () => {
  const module = parse("module top(input [7:0] a, input b, output y); X u(.A({a[3:1], b, 2'b10}),.Y(y)); endmodule");
  const before = structuredClone(module), resolver = createModuleConnectionResolver(module, { maximumMaterializedBits: 0 });
  const endpoints = resolver.getPinEndpoints(module.cells[0].pins[0]);
  assert.deepEqual(endpoints.map(endpoint => [endpoint.width, endpoint.unresolved]), [[3,undefined],[1,undefined],[2,undefined]]);
  assert.equal(endpoints[0].compactRange, true);
  assert.deepEqual([endpoints[0].left, endpoints[0].right], [3,1]);
  assert.equal(resolver.materializedBits, 0);
  assert.ok(resolver.diagnostics.some(item => item.code === "vector-width-limit" && item.reason === "bit-detail-budget" && item.compactSegments === 3));
  assert.deepEqual(module, before);
});

test("compact repeated connections keep fixed source segments without enumerating the repeat count", () => {
  const module = parse("module top(input a,b,output y); X u(.A({32768{a,b}}),.Y(y)); endmodule");
  const resolver = createModuleConnectionResolver(module, { maximumMaterializedBits: 0 });
  const endpoints = resolver.getPinEndpoints(module.cells[0].pins[0]);
  assert.equal(endpoints.length, 2);
  assert.deepEqual(endpoints.map(endpoint => endpoint.connectionRepetitions), [[{count:32768,width:2}],[{count:32768,width:2}]]);
  assert.equal(resolver.materializedBits, 0);
});

test("compact compound pins do not pair unrelated assignment segments after detail exhaustion", () => {
  const module = parse("module top(input [7:0] x,input y,output [7:0] a,b); assign {a[3:0],b[3:0]}={x[6:0],y}; endmodule");
  const resolver = createModuleConnectionResolver(module, { maximumMaterializedBits: 0, connectionMode: "bits" });
  const [assign] = module.assigns;
  const mapping = resolver.getAssignSequence(assign);
  assert.equal(mapping.issue, null);
  assert.deepEqual(mapping.connections.map(({ width }) => width), [4, 3, 1]);
  assert.ok(resolver.getAssignEndpoints(assign).every(endpoint => endpoint.unresolved));
  assert.ok(resolver.diagnostics.some(item => item.code === "connection-width-mismatch" && item.span));
});

test("compact parameter literals remain distinct from an escaped signal with the same displayed spelling", () => {
  const module = parse(String.raw`module top #(parameter [7:0] P=8'd10)(input [7:0] a, input \(8'd10)[3:0] , output y);
X u(.A({a, P[3:0], \(8'd10)[3:0] }),.Y(y)); endmodule`);
  const resolver = createModuleConnectionResolver(module, {maximumMaterializedBits:0});
  const endpoints = resolver.getPinEndpoints(module.cells[0].pins[0]);
  assert.equal(endpoints.length, 3);
  assert.equal(endpoints[1].literal, true);
  assert.equal(endpoints[1].displayName, "(8'd10)[3:0]");
  assert.notEqual(endpoints[1].name, endpoints[2].name);
});

test("compact compound endpoint ordering is independent of request and statement order", () => {
  const module = parse("module top(input [7:0] a, input b, output y); X u(.A({a[3:1],b}),.Y(y)); X v(.A({b,a[7:4]}),.Y()); endmodule");
  const reordered = { ...module, cells: [...module.cells].reverse(), nets: [...module.nets].reverse(), ports: [...module.ports].reverse() };
  const collect = value => {
    const resolver = createModuleConnectionResolver(value, { maximumMaterializedBits: 0 });
    return value.cells.map(cell => [cell.instance, resolver.getPinEndpoints(cell.pins[0])]).sort(([a],[b]) => a.localeCompare(b));
  };
  assert.deepEqual(collect(module), collect(reordered));
});

test("compact compound sources preserve actual display edges under a real Bits budget overflow", () => {
  const module = parse("module top(input [2047:0] a, input b, output [2047:0] y, output z); OP_BUF u(.A(a),.Y(y)); OP_AND v(.A({a[3:1],b}),.B(4'b1010),.Y(z)); endmodule");
  const cellConfig = { kind:"netlist-cell-config",version:1,cells:{OP_BUF:{gateKind:"BUF",pins:{A:"input",Y:"output"}},OP_AND:{gateKind:"AND",pins:{A:"input",B:"input",Y:"output"}}} };
  const graph = buildSchematicGraph(module, { connectionMode:"bits", cellConfig });
  const node = graph.nodes.find(node => node.ref?.instance === "v");
  const inputs = node.pinEndpoints.filter(endpoint => ["A","B"].includes(endpoint.rawPin));
  assert.ok(inputs.length < 8);
  assert.ok(inputs.every(endpoint => !endpoint.unresolved));
  for (const input of inputs) assert.ok(graph.edges.some(edge => edge.target === node.id && edge.targetPin === input.pin));
  assert.ok(!graph.nodes.some(node => node.kind === "implicit"));

  const query = getSignalConnectionQuery(graph);
  const readLoad = (left, right) => query.queryLoads({ signalId: "a", left, right }).matches
    .find(match => match.endpoint.nodeId === node.id);
  const bit = readLoad(3, 3);
  assert.equal(bit.proof.kind, "boundary");
  assert.deepEqual(bit.projections, []);
  const slice = readLoad(3, 1);
  assert.equal(slice.proof.kind, "exact-slot");
  assert.deepEqual(slice.projections.map(({ pin, requested }) => [pin, requested]),
    [[inputs[0].pin, { left: 3, right: 1 }]]);
});

test("over-segment and invalid compound connections retain bounded partial diagnostics", () => {
  const excessive = Array(MAXIMUM_COMPACT_CONNECTION_SEGMENTS + 1).fill("a").join(",");
  const module = parse(`module top(input a,output y); X u(.A({${excessive}}),.Y(y)); endmodule`);
  const resolver = createModuleConnectionResolver(module, { maximumMaterializedBits:0 });
  assert.ok(resolver.getPinEndpoints(module.cells[0].pins[0]).some(endpoint => endpoint.unresolved));
  assert.ok(resolver.diagnostics.some(item => item.code === "vector-width-limit"));
  const invalid = parse("module top(input [3:0] a,output y); X u(.A({a[9:8],a}),.Y(y)); endmodule");
  const badResolver = createModuleConnectionResolver(invalid, {maximumMaterializedBits:0});
  assert.ok(badResolver.getPinEndpoints(invalid.cells[0].pins[0]).some(endpoint => endpoint.unresolved));
});

test("nested repeated pin facts retain every source lane, outer offsets and compact provenance", () => {
  const module = parse("module top(input a,b,c,d,output y); X u(.A({c,{32768{{2{a}},b}},d}),.Y(y)); endmodule");
  const before = structuredClone(module);
  const cellConfig = { kind: "netlist-cell-config", version: 1, cells: {
    X: { gateKind: "MACRO", pins: { A: "input", Y: "output" } }
  } };
  const graph = buildSchematicGraph(module, { connectionMode: "bits", cellConfig });
  const facts = graph.signalConnections;
  assert.deepEqual(facts.diagnostics, []);
  const loads = facts.loads.filter(record => record.endpoint.rawPin === "A");
  assert.equal(loads.length, 4);
  const bySignal = new Map(loads.map(record => [record.signalId, record]));
  assert.deepEqual([bySignal.get("c").source.left, bySignal.get("a").source.left,
    bySignal.get("b").source.left, bySignal.get("d").source.left], [0, 1, 3, 98305]);
  assert.deepEqual(bySignal.get("a").endpoint.repeat, { count: 32768, width: 3, nested: [{ count: 2, width: 1 }] });
  assert.deepEqual(bySignal.get("b").endpoint.repeat, { count: 32768, width: 3 });
  const result = getSignalConnectionQuery(graph).queryLoads({ signalId: "a", left: 0, right: 0 });
  const match = result.matches.find(match => match.endpoint.rawPin === "A");
  assert.ok(match);
  assert.equal(match.proof.kind, "boundary");
  assert.deepEqual(match.proof.repeat, bySignal.get("a").endpoint.repeat);
  assert.ok(graph.edges.some(edge => edge.source === "input:a" && edge.target === "cell:u"));
  assert.deepEqual(module, before);
});

test("pin interval traversal reports bounded partial diagnostics when segment or nesting budgets end", async () => {
  const { createGraphSignalConnections } = await import("../../src/netlist/graph_signal_connections.js");
  const { SIGNAL_INTERVAL_POLICY } = await import("../../src/netlist/signal_interval_index.js");
  const module = parse("module top(input [0:0] a,output y); X u(.A(a),.Y(y)); endmodule");
  const reference = { kind: "reference", rootName: "a", left: 0, right: 0, width: 1 };
  const span = { start: 42, end: 55, line: 2, column: 3 };
  const wide = { kind: "concat", width: SIGNAL_INTERVAL_POLICY.maximumSegments + 1,
    items: Array(SIGNAL_INTERVAL_POLICY.maximumSegments + 1).fill(reference), span };
  let nested = reference;
  for (let depth = 0; depth <= SIGNAL_INTERVAL_POLICY.maximumAliasDepth; depth++) {
    // Unit-count wrappers keep a valid finite width while isolating the
    // sequence query's nesting budget from the parser's earlier depth gate.
    nested = { kind: "repeat", count: 1, width: 1, item: nested, span };
  }
  for (const sequence of [wide, nested]) {
    const resolver = { getPinSequence: () => sequence, getSignalId: name => name,
      getDeclarationRange: () => ({ msb: 0, lsb: 0, width: 1 }) };
    const builder = createGraphSignalConnections(module, resolver);
    builder.addPin({ id: "cell:u" }, module.cells[0].pins[0], [], "input");
    const facts = builder.finish();
    const diagnostic = facts.diagnostics.find(entry => entry.code === "connection-interval-incomplete");
    assert.ok(diagnostic);
    assert.equal(diagnostic.reason, "sequence-segment-budget");
    assert.equal(diagnostic.moduleName, "top");
    assert.equal(diagnostic.partial, true);
    assert.deepEqual(diagnostic.span, span);
    assert.ok(facts.loads.length <= SIGNAL_INTERVAL_POLICY.maximumSegments);
  }
});
