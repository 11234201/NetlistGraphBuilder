import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { findGraphNetEdges, resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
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
  const joinOutput = trunks.find(({ target, targetPin }) => target === "cell:u3" && targetPin === "B");
  assert.deepEqual(findGraphNetEdges(projected, joinOutput.net), [joinOutput]);
  for (const edge of logical.edges) assert.ok(projected.busProjection.displayEdgeIds[edge.id].length > 0);
  assert.deepEqual(logical, original);
});

test("escaped logical nets and projected Join outputs keep separate selectable identities", () => {
  const trunkId = 'bus-join:["cell:u","B"]:trunk';
  const candidate = `${trunkId}:display:1`;
  const logical = makeGraph(`module t(input a,b,c,d,s, \\${trunkId} , \\${candidate} , output [1:0] y, output z, q);
    OP_MUX u(.A({a,b}),.B({c,d}),.S(s),.Y(y));
    OP_BUF v(.A(\\${trunkId} ),.Y(z)); OP_BUF w(.A(\\${candidate} ),.Y(q)); endmodule`);
  const displayed = projectNetlistBuses(logical);
  const trunk = displayed.edges.find(edge => edge.id === trunkId);
  const join = displayed.nodes.find(node => node.id === trunk.busAdapterNodeId);
  assert.equal(trunk.net, `${trunkId}:display:2`);
  assert.equal(join.busAdapter.commonNet, trunk.net);
  assert.equal(trunk.routingNet ?? trunk.net, trunk.net);
  assert.deepEqual(findGraphNetEdges(displayed, trunk.net), [trunk]);
  assert.deepEqual(findGraphNetEdges(displayed, trunkId).map(edge => edge.target), ["cell:v"]);
  assert.deepEqual(findGraphNetEdges(displayed, candidate).map(edge => edge.target), ["cell:w"]);

  const visible = { ...logical, nodes: logical.nodes.toReversed(), edges: logical.edges
    .filter(edge => ![trunkId, candidate].includes(edge.net)).toReversed() };
  assert.equal(projectNetlistBuses(visible, logical).edges.find(edge => edge.id === trunkId).net, trunk.net);
});

test("a named Split range keeps a separate routing identity from a colliding escaped net", () => {
  const trunkId = 'bus-split:["cell:u","Y"]:trunk';
  const displayed = projectNetlistBuses(makeGraph(`module t(input [1:0] a,b, input s, \\${trunkId} , output x,z,q);
    wire [1:0] w;
    OP_MUX u(.A(a),.B(b),.S(s),.Y(w));
    OP_BUF high(.A(w[1]),.Y(x)); OP_BUF low(.A(w[0]),.Y(z)); OP_BUF scalar(.A(\\${trunkId} ),.Y(q)); endmodule`));
  const trunk = displayed.edges.find(edge => edge.id === trunkId);
  assert.equal(trunk.net, "w[1:0]");
  assert.equal(trunk.routingNet, `${trunkId}:display:1`);
  assert.deepEqual(findGraphNetEdges(displayed, trunkId).map(edge => edge.target), ["cell:scalar"]);
});

test("Split carriers retain one canonical range through repeat and overlapping fanout in both declaration directions", () => {
  for (const [range, high, middle, low, first] of [
    ["3:0", "3:2", "2:1", "1:0", 3], ["0:3", "0:1", "1:2", "2:3", 0]
  ]) {
    const text = `module t(input [${range}] a,b,input s,output [1:0] x,y,z,q);
      wire [${range}] w;
      OP_MUX u(.A(a),.B(b),.S(s),.Y(w));
      OP_BUF h(.A(w[${high}]),.Y(x)); OP_BUF m(.A(w[${middle}]),.Y(y));
      OP_BUF l0(.A(w[${low}]),.Y(z)); OP_BUF l1(.A(w[${low}]),.Y(q)); endmodule`;
    const logical = makeGraph(text), displayed = projectNetlistBuses(logical);
    const split = displayed.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u");
    assert.equal(split?.gateKind, "split");
    const root = displayed.edges.find(({ id }) => id === `${split.id}:trunk`);
    assert.deepEqual([root.label, root.net, root.routingNet], [`w[${range}]`, `w[${range}]`, root.id]);
    assert.deepEqual(split.busAdapter.taps.map(({ net }) => net), [`w[${high}]`, `w[${middle}]`, `w[${low}]`, `w[${low}]`]);
    const select = name => findGraphNetEdges(displayed, name).filter(({ source }) => source === split.id).map(({ target }) => target).sort();
    assert.deepEqual(select(`w[${first}]`), ["cell:h"]);
    assert.deepEqual(select(`w[${low}]`), ["cell:l0", "cell:l1", "cell:m"]);
    assert.deepEqual(select(root.net), ["cell:h", "cell:l0", "cell:l1", "cell:m"]);
    const lowBranches = displayed.edges.filter(({ source, net }) => source === split.id && net === `w[${low}]`);
    assert.equal(lowBranches[0].routingNet, lowBranches[1].routingNet);
    assert.notEqual(lowBranches[0].sourcePin, lowBranches[1].sourcePin);
    const whole = inspectGraphNet(logical, root.net, { signalRange: resolveGraphSignalRange(logical, root.net) });
    assert.equal(whole.partial, false);
    assert.deepEqual(whole.connections.filter(({ pin }) => pin === "load").flatMap(({ peerTargets }) =>
      [...new Set(peerTargets.map(({ id }) => id))]).sort(), ["cell:h", "cell:l0", "cell:l1", "cell:m"]);

    const reordered = makeGraph(text.replace(`.Y(w)`, `.Y({w[${low}],w[${high}]})`));
    const projected = projectNetlistBuses(reordered);
    const reorderedSplit = projected.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u");
    const reorderedTrunk = projected.edges.find(({ id }) => id === `${reorderedSplit.id}:trunk`);
    assert.deepEqual([reorderedTrunk.label, reorderedTrunk.net], ["4 bit", reorderedTrunk.id]);
  }
});

test("Split distinguishes same-index slices on different named signals", () => {
  const graph = makeGraph(`module t(input [3:0] a,b,input s,output [1:0] x,y);
    wire [1:0] hi, lo;
    OP_MUX u(.A(a),.B(b),.S(s),.Y({hi,lo}));
    OP_BUF h(.A(hi),.Y(x)); OP_BUF l(.A(lo),.Y(y)); endmodule`);
  const displayed = projectNetlistBuses(graph);
  const split = displayed.nodes.find(({ busAdapter }) => busAdapter?.nodeId === "cell:u");
  const trunk = displayed.edges.find(({ id }) => id === `${split.id}:trunk`);
  assert.deepEqual(split.busAdapter.taps.map(({ net, rangeLabel }) => [net, rangeLabel]), [["hi[1:0]", "[1:0]"], ["lo[1:0]", "[1:0]"]]);
  assert.deepEqual([trunk.label, trunk.net], ["4 bit", trunk.id]);
  assert.deepEqual(findGraphNetEdges(displayed, "hi[1:0]").map(({ target }) => target), ["cell:h", split.id]);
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
