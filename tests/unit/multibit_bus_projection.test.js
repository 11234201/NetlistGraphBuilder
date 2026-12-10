import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { findGraphNetEdges, resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
import { inspectNetlistBusAdapter } from "../../src/domains/netlist/netlist_bus_adapter_inspection.js";
import { projectForeignTerminalJoins, projectNetlistBuses, projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { applyWorkspaceGraphTransforms, buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";

const source = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");
const concatSource = await readFile(new URL("../fixtures/multibit/04_concat_replicate.v", import.meta.url), "utf8");
const splitSource = await readFile(new URL("../fixtures/multibit/11_split_bit_fanout.v", import.meta.url), "utf8");
const makeGraph = input => buildSchematicGraph(parseVerilog(input).modules[0]);

const overlappingSplitSource = (internal = false) => `module t(input [3:0] a${internal ? ",b" : ""},
  output [1:0] wide_out, output bit_out, output [2:0] joined);
  ${internal ? "wire [3:0] w; assign w=a^b;" : ""}
  OP_BUF wide(.A(${internal ? "w" : "a"}[1:0]),.Y(wide_out));
  OP_BUF bit(.A(${internal ? "w" : "a"}[0]),.Y(bit_out));
  assign joined={wide_out,bit_out}; endmodule`;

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

test("Split shares one pin per source bit, preserves every load, and shows unused bits", () => {
  const module = parseVerilog(splitSource).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const before = structuredClone(visible);
  const projected = projectNetlistBuses(visible, full);
  const split = projected.nodes.find(node => node.gateKind === "split" &&
    node.busAdapter.nodeId === 'bus-port:["input","a"]');
  assert.ok(split);
  assert.deepEqual(split.busAdapter.taps.map(tap => [tap.rangeLabel, tap.net]),
    [["[3]", null], ["[2]", "a[2]"], ["[1]", null], ["[0]", "a[0]"]]);
  const bitZero = split.busAdapter.taps[3];
  const branches = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === bitZero.pin);
  assert.equal(branches.length, 2);
  assert.equal(new Set(branches.map(edge => edge.target)).size, 2);
  assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
  assert.ok(branches.every(edge => projected.busProjection.displayEdgeIds[edge.id].includes(edge.id)));
  for (const tap of [split.busAdapter.taps[0], split.busAdapter.taps[2]]) {
    assert.ok(!projected.edges.some(edge => edge.source === split.id && edge.sourcePin === tap.pin));
  }
  const rows = inspectNetlistBusAdapter(projected, split).busMapping.rows;
  assert.deepEqual(rows.map(row => row.bits), ["[3:0]", "[3]", "[2]", "[1]", "[0]"]);
  assert.equal(rows[4].peerTargets.length, 2);
  assert.deepEqual(rows.filter(row => row.pin === "1" || row.pin === "3").map(row => [row.netTarget, row.peerTarget]),
    [[null, null], [null, null]]);
  assert.deepEqual(visible, before);
  const reversed = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
  assert.deepEqual(reversed.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
  assert.deepEqual(reversed.edges.filter(edge => branches.some(branch => branch.id === edge.id))
    .map(edge => [edge.id, edge.sourcePin]).sort(), branches.map(edge => [edge.id, edge.sourcePin]).sort());
});

test("hidden direct assigns still project selected vector bits through one Split pin", () => {
  for (const [range, bit, expected] of [
    ["3:0", 0, ["[3]", "[2]", "[1]", "[0]"]],
    ["0:3", 1, ["[0]", "[1]", "[2]", "[3]"]]
  ]) {
    const module = parseVerilog(`module t(input [${range}] a,output y,z);
      assign y=a[${bit}]; assign z=a[${bit}]; endmodule`).modules[0];
    const full = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
    const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
    const before = structuredClone(visible);
    assert.ok(visible.edges.every(edge => !edge.signalSpan));
    const projected = projectNetlistBuses(visible, full);
    const input = projected.nodes.find(node => node.kind === "input");
    const split = projected.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === input?.id);
    assert.equal(input?.busWidth, 4);
    assert.equal(input.label, `a [${range}]`);
    assert.ok(split);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), expected);
    const used = split.busAdapter.taps.find(tap => tap.rangeLabel === `[${bit}]`);
    const branches = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === used.pin);
    assert.deepEqual(branches.map(edge => edge.target).sort(), ["output:y", "output:z"]);
    assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
    assert.equal(split.busAdapter.taps.filter(tap => !projected.edges.some(edge =>
      edge.source === split.id && edge.sourcePin === tap.pin)).length, 3);
    assert.deepEqual(visible, before);
    const permuted = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(),
      edges: visible.edges.toReversed() }, full);
    assert.deepEqual(permuted.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
  }
});

test("an overlapping slice and bit load share the Split bit pin while Join retains the slice", () => {
  for (const internal of [false, true]) {
    const sourceName = internal ? "w" : "a";
    const full = buildWorkspaceGraph(parseVerilog(overlappingSplitSource(internal)).modules[0], { connectionMode: "bus" });
    const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
    const before = structuredClone(visible);
    const projected = projectNetlistBuses(visible, full);
    const split = projected.nodes.find(node => node.gateKind === "split" &&
      node.busAdapter.taps.some(tap => tap.net === `${sourceName}[0]`));
    assert.ok(split, sourceName);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
    const bitOne = split.busAdapter.taps.find(tap => tap.rangeLabel === "[1]");
    const bitZero = split.busAdapter.taps.find(tap => tap.rangeLabel === "[0]");
    const sliceJoin = projected.nodes.find(node => node.gateKind === "join" &&
      node.busAdapter?.nodeId === "cell:wide" && node.busAdapter.pin === "A");
    assert.ok(sliceJoin, `${sourceName}[1:0] must still reach wide.A`);
    assert.equal(sliceJoin.busWidth, 2);
    const bitOneEdges = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === bitOne.pin);
    const bitZeroEdges = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === bitZero.pin);
    assert.deepEqual(bitOneEdges.map(edge => edge.target), [sliceJoin.id]);
    assert.deepEqual(bitZeroEdges.map(edge => edge.target).sort(), [sliceJoin.id, "cell:bit"].sort());
    assert.equal(new Set(bitZeroEdges.map(edge => edge.sourcePin)).size, 1);
    assert.deepEqual(projected.edges.filter(edge => edge.target === sliceJoin.id).map(edge => edge.sourcePin).sort(),
      [bitOne.pin, bitZero.pin].sort());
    assert.ok(projected.edges.some(edge => edge.source === sliceJoin.id && edge.target === "cell:wide" && edge.targetPin === "A"));
    const wideLogicalEdges = visible.edges.filter(edge => edge.target === "cell:wide");
    assert.equal(wideLogicalEdges.length, 2);
    for (const edge of wideLogicalEdges) assert.ok(projected.busProjection.displayEdgeIds[edge.id]
      .some(id => projected.edges.some(display => display.id === id && display.target === sliceJoin.id)));
    const projectedPath = projectNetlistPath(projected, { edgeIds: new Set(wideLogicalEdges.map(edge => edge.id)),
      nodeIds: new Set(["cell:wide"]) });
    assert.ok(projectedPath.edgeIds.has(`${sliceJoin.id}:trunk`));
    const outputJoin = projected.nodes.find(node => node.gateKind === "join" &&
      node.busAdapter?.nodeId === 'bus-port:["output","joined"]');
    assert.ok(outputJoin);
    assert.deepEqual(projected.edges.filter(edge => edge.target === outputJoin.id).map(edge => edge.source).sort(),
      ["cell:wide", "cell:bit"].sort());
    assert.deepEqual(visible, before);
    const permuted = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
    assert.deepEqual(permuted.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
    assert.deepEqual(permuted.edges.filter(edge => edge.source === split.id).map(edge =>
      [edge.id, edge.sourcePin, edge.target, edge.targetPin]).sort(),
    projected.edges.filter(edge => edge.source === split.id).map(edge =>
      [edge.id, edge.sourcePin, edge.target, edge.targetPin]).sort());
  }
});

test("full-width aliases with different routing groups share bit pins with a scalar load", () => {
  const logical = makeGraph(`module t(input [3:0] a,output [3:0] y,z,output q);
    assign y=a; assign z=a; assign q=a[0]; endmodule`);
  const visible = normalizeGraphAliases(logical, { showAliases: false });
  const before = structuredClone(visible);
  const projected = projectNetlistBuses(visible, logical);
  const split = projected.nodes.find(node => node.gateKind === "split" &&
    node.busAdapter.nodeId === 'bus-port:["input","a"]');
  assert.ok(split);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  const zero = split.busAdapter.taps.at(-1);
  const branches = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === zero.pin);
  assert.equal(branches.length, 3);
  assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
  assert.ok(split.busAdapter.taps.every(tap => findGraphNetEdges(projected, tap.net).length > 0));
  assert.ok(branches.every(edge => findGraphNetEdges(projected, zero.net).includes(edge)));
  assert.deepEqual(visible, before);
  const reversed = projectNetlistBuses({ ...visible, edges: visible.edges.toReversed(), nodes: visible.nodes.toReversed() }, logical);
  assert.deepEqual(reversed.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
});

test("Split Inspector keeps two peers whose id and pin names contain ambiguous colons", () => {
  const split = { id: "bus-split:source", kind: "wiring", gateKind: "split", busWidth: 2,
    busAdapter: { nodeId: "input:a", pin: "a", commonPin: "in", commonNet: "a[1:0]",
      taps: [{ pin: "1", net: "a[0]", rangeLabel: "[0]", sourceSequencePosition: 1 }] } };
  const graph = { nodes: [split,
    { id: "input:a", kind: "input", label: "a", ref: { range: { msb: 1, lsb: 0, width: 2 } } },
    { id: "cell:a:b", label: "first" }, { id: "cell:a", label: "second" }],
  edges: [
    { id: "edge:1", source: split.id, sourcePin: "1", target: "cell:a:b", targetPin: "c",
      net: "a[0]", label: "a[0]", sourceSequencePosition: 1, signalSpan: { signalId: "a", left: 0, right: 0, width: 1 } },
    { id: "edge:2", source: split.id, sourcePin: "1", target: "cell:a", targetPin: "b:c",
      net: "a[0]", label: "a[0]", sourceSequencePosition: 1, signalSpan: { signalId: "a", left: 0, right: 0, width: 1 } }
  ] };
  const peers = inspectNetlistBusAdapter(graph, split).busMapping.rows[1].peerTargets;
  assert.deepEqual(peers.map(peer => [peer.id, peer.label]),
    [["cell:a:b", "first.c"], ["cell:a", "second.b:c"]]);
});

test("Split also appears when only one source bit has several loads, including ascending and internal buses", () => {
  for (const [source, expected] of [
    ["module t(input [3:0] a,input m,output y,z); assign y=a[0]&m; assign z=a[0]|m; endmodule",
      ["[3]", "[2]", "[1]", "[0]"]],
    ["module t(input [0:3] a,input m,output y,z); assign y=a[1]&m; assign z=a[1]|m; endmodule",
      ["[0]", "[1]", "[2]", "[3]"]],
    ["module t(input [3:0] a,b,input m,output y,z); wire [3:0] w; assign w=a^b; assign y=w[0]&m; assign z=w[0]|m; endmodule",
      ["[3]", "[2]", "[1]", "[0]"]]
  ]) {
    const full = buildWorkspaceGraph(parseVerilog(source).modules[0], { connectionMode: "bus" });
    const displayed = projectNetlistBuses(applyWorkspaceGraphTransforms(full, { useFanoutHubs: false }), full);
    const split = displayed.nodes.find(node => node.gateKind === "split" && node.busAdapter.taps.some(tap => tap.rangeLabel === expected.at(-1)));
    assert.ok(split, source);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), expected);
    assert.equal(displayed.edges.filter(edge => edge.source === split.id).length, 2);
    assert.equal(new Set(displayed.edges.filter(edge => edge.source === split.id).map(edge => edge.sourcePin)).size, 1);
  }
});

test("wide Split shares a used bit pin without materializing unused bits past the detail budget", () => {
  const graph = {
    nodes: [{ id: "input:a", kind: "input", label: "a", ref: { name: "a", sequenceIndex: 4097,
      range: { msb: 4097, lsb: 0, width: 4098 } } },
      ...["y", "z"].map(name => ({ id: `output:${name}`, kind: "output", label: name, ref: { name } }))],
    edges: ["y", "z"].map(name => ({ id: `edge:${name}`, source: "input:a", sourcePin: "a",
      target: `output:${name}`, targetPin: name, net: "a[0]", label: "a[0]",
      signalSpan: { signalId: "a", rootName: "a", left: 0, right: 0, width: 1 } })),
    signalConnections: { signalIds: { a: "a" }, signalRanges: { a: { msb: 4097, lsb: 0, width: 4098 } } }
  };
  const projected = projectNetlistBuses(graph);
  const split = projected.nodes.find(node => node.busAdapter?.nodeId === "input:a");
  assert.ok(split);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[0]"]);
  assert.equal(projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === "1").length, 2);
  assert.deepEqual(projected.diagnostics, [{ code: "vector-width-limit", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "bit-detail-budget",
    maximumMaterializedBits: 4096, omittedSplitAdapters: 1 }]);
  const atBudget = structuredClone(graph);
  atBudget.nodes[0].ref.sequenceIndex = 4096;
  atBudget.nodes[0].ref.range = { msb: 4096, lsb: 0, width: 4097 };
  atBudget.signalConnections.signalRanges.a = atBudget.nodes[0].ref.range;
  const complete = projectNetlistBuses(atBudget);
  const completeSplit = complete.nodes.find(node => node.busAdapter?.nodeId === "input:a");
  assert.equal(completeSplit.busAdapter.taps.length, 4097);
  assert.ok(!complete.diagnostics?.some(item => item.operation === "netlist.bus-projection"));
});

test("an overlapping compact interval without scalar evidence reports a bounded partial projection", () => {
  const graph = {
    nodes: [{ id: "cell:u", kind: "cell", label: "u", ref: { name: "u" },
      pinEndpoints: [{ pin: "Y0", rawPin: "Y", sequenceIndex: 1, width: 2 },
        { pin: "Y1", rawPin: "Y", sequenceIndex: 2, width: 1 },
        { pin: "Y2", rawPin: "Y", sequenceIndex: 0, width: 1 }],
      portDescriptors: [{ pin: "Y0", rawPin: "Y", busWidth: 2, direction: "output" },
        { pin: "Y1", rawPin: "Y", busWidth: 1, direction: "output" },
        { pin: "Y2", rawPin: "Y", busWidth: 1, direction: "output" }] },
    { id: "cell:wide", kind: "cell", label: "wide", portDescriptors: [{ pin: "A", busWidth: 2 }] },
    { id: "cell:bit", kind: "cell", label: "bit", portDescriptors: [{ pin: "A", busWidth: 1 }] }],
    edges: [{ id: "edge:wide", source: "cell:u", sourcePin: "Y0", target: "cell:wide", targetPin: "A",
      net: "w[2:1]", label: "w[2:1]", busWidth: 2,
      signalSpan: { signalId: "w", rootName: "w", left: 2, right: 1, width: 2 } },
    { id: "edge:bit", source: "cell:u", sourcePin: "Y1", target: "cell:bit", targetPin: "A",
      net: "w[1]", label: "w[1]", signalSpan: { signalId: "w", rootName: "w", left: 1, right: 1, width: 1 } }],
    signalConnections: { signalRanges: { w: { msb: 3, lsb: 0, width: 4 } } }
  };
  const before = structuredClone(graph);
  const projected = projectNetlistBuses(graph);
  assert.deepEqual(projected.diagnostics, [{ code: "bus-overlap-unresolved", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "compact-source-interval", unresolvedOverlapClusters: 1 }]);
  assert.deepEqual(graph, before);
});

test("Split labels unused concatenated output bits from endpoint order", () => {
  for (const [connection, width, usedBit, expected] of [
    ["{w[0],w[1]}", 2, 0, ["[0]", "[1]"]],
    ["{w[2],w[0],w[1]}", 3, 2, ["[2]", "[0]", "[1]"]]
  ]) {
    const graph = makeGraph(`module t(input [${width - 1}:0] a,output y);wire [${width - 1}:0] w;
      OP_BUF u(.A(a),.Y(${connection})); OP_BUF v(.A(w[${usedBit}]),.Y(y)); endmodule`);
    const projected = projectNetlistBuses(graph);
    const split = projected.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === "cell:u");
    assert.ok(split);
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), expected);
    assert.deepEqual(inspectNetlistBusAdapter(projected, split).busMapping.rows.slice(1).map(row => row.bits), expected);
    assert.deepEqual(split.busAdapter.taps.map(tap => projected.edges.filter(edge =>
      edge.source === split.id && edge.sourcePin === tap.pin).length), [1, ...expected.slice(1).map(() => 0)]);
  }
});

test("Split branch routing identity cannot collide with a real escaped net", () => {
  const branchName = 'bus-split:["cell:u","Y"]:branch:2';
  const graph = makeGraph(`module t(input [1:0] a, \\${branchName} ,output y,z,q);
    wire [1:0] w; OP_BUF u(.A(a),.Y(w));
    OP_BUF v(.A(w[0]),.Y(y)); OP_BUF x(.A(w[0]),.Y(z));
    OP_BUF scalar(.A(\\${branchName} ),.Y(q)); endmodule`);
  const projected = projectNetlistBuses(graph);
  const split = projected.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === "cell:u");
  const branches = projected.edges.filter(edge => edge.source === split.id && edge.sourcePin === "2");
  assert.equal(branches.length, 2);
  assert.equal(branches[0].routingNet, `${branchName}:display:1`);
  assert.equal(branches[1].routingNet, branches[0].routingNet);
  assert.deepEqual(findGraphNetEdges(projected, branchName).map(edge => edge.target), ["cell:scalar"]);
});

test("Buses separates multiple full-width assign drivers at an expression input before AnchorLayered routing", async () => {
  const module = parseVerilog(`module m(input [16:0] a,b,c,output [16:0] y);
    wire [16:0] t; assign t=a; assign t=b; assign y=t&c; endmodule`).modules[0];
  const full = buildWorkspaceGraph(module, { connectionMode: "bus" });
  const visible = applyWorkspaceGraphTransforms(full);
  const before = structuredClone(visible);
  const projected = projectNetlistBuses(visible, full);
  assert.equal(projectForeignTerminalJoins(projected, full), projected);
  const expression = projected.nodes.find(node => node.operatorInfo?.origin === "expression");
  assert.equal(expression.portDescriptors.find(port => port.pin === "A").actualWidth, 17);
  const join = projected.nodes.find(node => node.busAdapter?.nodeId === expression.id && node.busAdapter.pin === "A");
  assert.equal(join.busWidth, 17);
  assert.deepEqual(projected.edges.filter(edge => edge.target === join.id).map(edge => edge.source).sort(),
    ["input:a", "input:b"]);
  assert.deepEqual(projected.edges.filter(edge => edge.target === expression.id && edge.targetPin === "A")
    .map(edge => edge.source), [join.id]);
  const permuted = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, full);
  assert.deepEqual(permuted.nodes.find(node => node.id === join.id).busAdapter, join.busAdapter);
  assert.deepEqual(visible, before);
  const provider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(provider.id, "native-layered");
  const workspace = await buildModuleWorkspace({ module, layoutProvider: provider,
    presentationPolicy: { connectionMode: "bus", gateSymbolMode: "conventional" } });
  assert.equal(workspace.graph.layoutProvider, provider.id);
  assert.equal(workspace.graph.layoutStatus, "routed");
  assert.deepEqual(validateLayoutGraph(workspace.graph), []);
  assert.ok(workspace.graph.diagnostics.some(diagnostic => diagnostic.code === "net-interval-multiple-drivers"));
});

test("scalar Buses and vector Bits project multi-driver input pins without losing paths or diagnostics", async () => {
  const provider = getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID);
  for (const [connectionMode, range] of [["bus", ""], ["bits", "[1:0] "]]) {
    let branchOrder;
    for (const drivers of ["assign t=a; assign t=b;", "assign t=b; assign t=a;"]) {
      const module = parseVerilog(`module m(input ${range}a,b,c,output ${range}y);
        wire ${range}t; ${drivers} assign y=t&c; endmodule`).modules[0];
      const full = buildWorkspaceGraph(module, { connectionMode });
      const visible = applyWorkspaceGraphTransforms(full);
      const displayInput = connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible;
      const before = structuredClone(displayInput);
      const projected = projectForeignTerminalJoins(displayInput, full);
      const expressions = projected.nodes.filter(node => node.operatorInfo?.origin === "expression");
      const joins = projected.nodes.filter(node => node.busAdapter && expressions.some(expression =>
        expression.id === node.busAdapter.nodeId) && node.busAdapter.pin.startsWith("A"));
      assert.equal(joins.length, connectionMode === "bus" ? 1 : 2, connectionMode);
      const ordered = [];
      for (const join of joins) {
        const incoming = projected.edges.filter(edge => edge.target === join.id)
          .sort((a, b) => Number(a.targetPin) - Number(b.targetPin));
        const trunk = projected.edges.find(edge => edge.id === `${join.id}:trunk`);
        assert.equal(join.busWidth, 1, join.id);
        assert.ok(join.portDescriptors.every(port => port.busWidth === 1), join.id);
        assert.deepEqual(incoming.map(edge => {
          const source = projected.nodes.find(node => node.id === edge.source);
          return source.ref?.parentName || source.ref?.name;
        }), ["a", "b"]);
        assert.deepEqual([trunk.source, trunk.target, trunk.targetPin],
          [join.id, join.busAdapter.nodeId, join.busAdapter.pin]);
        assert.equal(trunk.syntheticNet, true);
        assert.equal(join.busAdapter.commonNet, trunk.net);
        const path = projectNetlistPath(projected, { edgeIds: new Set(incoming.flatMap(edge =>
          edge.logicalEdgeIds || [edge.id])), nodeIds: new Set(incoming.map(edge => edge.source)) });
        assert.ok(path.edgeIds.has(trunk.id));
        assert.ok(path.nodeIds.has(join.id));
        assert.ok(findGraphNetEdges(projected, incoming[0].net).includes(trunk));
        const inspection = inspectNetlistBusAdapter(projected, join);
        assert.deepEqual(inspection.summary[0], ["Kind", "Signal Join"]);
        assert.deepEqual(inspection.summary[2], ["Width", "1 bit"]);
        const bits = connectionMode === "bits" ? `[${join.busAdapter.pin.match(/\d+/)?.[0]}]` : null;
        assert.deepEqual(inspection.busMapping.rows.map(row => row.bits), [bits, bits, bits]);
        ordered.push([join.busAdapter.pin, incoming.map(edge => [edge.source, edge.targetPin])]);
      }
      ordered.sort(([a], [b]) => a.localeCompare(b));
      if (branchOrder) assert.deepEqual(ordered, branchOrder, `${connectionMode}: assign order`);
      else branchOrder = ordered;
      const permutedInput = { ...displayInput, nodes: displayInput.nodes.toReversed(), edges: displayInput.edges.toReversed() };
      const permuted = projectForeignTerminalJoins(permutedInput, full);
      assert.deepEqual(permuted.nodes.filter(node => joins.some(join => join.id === node.id)).map(node => node.busAdapter)
        .sort((a, b) => a.pin.localeCompare(b.pin)),
      joins.map(node => node.busAdapter).sort((a, b) => a.pin.localeCompare(b.pin)));
      assert.deepEqual(displayInput, before);
      const workspace = await buildModuleWorkspace({ module, layoutProvider: provider,
        presentationPolicy: { connectionMode, gateSymbolMode: "conventional" } });
      assert.equal(workspace.graph.layoutProvider, provider.id, connectionMode);
      assert.equal(workspace.graph.layoutStatus, "routed", connectionMode);
      assert.deepEqual(validateLayoutGraph(workspace.graph), [], connectionMode);
      assert.ok(workspace.graph.diagnostics.some(diagnostic => ["net-multiple-drivers", "net-interval-multiple-drivers"]
        .includes(diagnostic.code)), connectionMode);
    }
  }
});

test("Bits Signal Join inspection maps branches to the declared common port indices", () => {
  for (const [formalRange, expected] of [["9:8", ["[9]", "[8]"]], ["8:9", ["[8]", "[9]"]]]) {
    const design = parseVerilog(`module child(input [${formalRange}] d,output [${formalRange}] z);
      assign z=d; endmodule
      module m(input [1:0] a,b,output [1:0] y); wire [1:0] t;
      assign t=a; assign t=b; child u(.d(t),.z(y)); endmodule`);
    const full = buildWorkspaceGraph(design.modules.find(module => module.name === "m"),
      { moduleLibrary: design.modules, connectionMode: "bits" });
    const visible = applyWorkspaceGraphTransforms(full);
    const before = structuredClone(visible);
    const projected = projectForeignTerminalJoins(visible, full);
    for (const [pin, bits, net] of [["d{1}", expected[0], "t[1]"], ["d{0}", expected[1], "t[0]"]]) {
      const join = projected.nodes.find(node => node.busAdapter?.nodeId === "cell:u" && node.busAdapter.pin === pin);
      assert.ok(join);
      const rows = inspectNetlistBusAdapter(projected, join).busMapping.rows;
      assert.deepEqual(rows.map(row => row.bits), [bits, bits, bits]);
      assert.deepEqual(rows.slice(1).map(row => row.net), [net, net]);
    }
    assert.deepEqual(visible, before);
  }
});

test("post-projection Join net avoids names already occupied in the display graph", () => {
  const joinId = 'bus-join:["cell:consumer","A"]', trunkId = `${joinId}:trunk`;
  const graph = { nodes: [{ id: "input:a", kind: "input" }, { id: "input:b", kind: "input" },
    { id: "cell:consumer", kind: "cell", portDescriptors: [{ pin: "A", busWidth: 1 }] },
    { id: "cell:other", kind: "cell" }],
  edges: [{ id: "a", source: "input:a", sourcePin: "a", target: "cell:consumer", targetPin: "A", net: "t" },
    { id: "b", source: "input:b", sourcePin: "b", target: "cell:consumer", targetPin: "A", net: "t" },
    { id: "existing", source: "input:a", sourcePin: "a", target: "cell:other", targetPin: "A",
      net: trunkId, syntheticNet: true }] };
  const full = { ...graph, edges: graph.edges.slice(0, 2) };
  const projected = projectForeignTerminalJoins(graph, full);
  assert.equal(projected.edges.find(edge => edge.id === trunkId).net, `${trunkId}:display:1`);
  assert.deepEqual(graph.edges[2].net, trunkId);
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

test("a whole input bus fans out directly and only its actual slice goes through Split", () => {
  for (const [text, wholeBits, tapBits, otherBits] of [
    [concatSource, "[7:0]", "[7:4]", "[3:0]"],
    [concatSource.replaceAll("a[7:0]", "a[4:11]").replace("[7:0] a", "[4:11] a").replace("a[7:4]", "a[4:7]"),
      "[4:11]", "[4:7]", "[8:11]"]
  ]) {
    const graph = buildWorkspaceGraph(parseVerilog(text).modules[0]);
    const visible = applyWorkspaceGraphTransforms(graph);
    const original = structuredClone(visible);
    const projected = projectNetlistBuses(visible, graph);
    const port = projected.nodes.find(node => node.kind === "input" && node.ref?.name === "a");
    const split = projected.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === port.id);
    const repeatJoin = projected.nodes.find(node => node.gateKind === "join" && node.busWidth === 24);
    const concatJoin = projected.nodes.find(node => node.gateKind === "join" && node.busWidth === 13);
    const fanout = projected.edges.filter(edge => edge.source === port.id);
    const trunk = fanout.find(edge => edge.target === split.id);
    const outgoingTap = projected.edges.find(edge => edge.source === split.id);
    const direct = fanout.filter(edge => edge !== trunk);
    assert.equal(direct.length, 4);
    assert.ok(fanout.every(edge => edge.sourcePin === port.label && edge.busWidth === 8 && edge.routingNet === trunk.routingNet));
    assert.equal(trunk.net, `a${wholeBits}`);
    assert.equal(direct.filter(edge => edge.target === concatJoin.id).length, 1);
    assert.deepEqual(direct.filter(edge => edge.target === repeatJoin.id).map(edge => edge.targetPin).sort(), ["1", "2", "3"]);
    const unusedBits = otherBits === "[3:0]" ? ["[3]", "[2]", "[1]", "[0]"] : ["[8]", "[9]", "[10]", "[11]"];
    assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), [tapBits, ...unusedBits]);
    assert.ok(split.busAdapter.taps.slice(1).every(tap => tap.net === null &&
      !projected.edges.some(edge => edge.source === split.id && edge.sourcePin === tap.pin)));
    assert.equal(outgoingTap.busWidth, 4);
    assert.equal(outgoingTap.signalSpan.signalId, "y_slice");
    assert.deepEqual(trunk.logicalEdgeIds, outgoingTap.logicalEdgeIds);
    assert.ok(direct.every(edge => edge.logicalEdgeIds.every(id => projected.busProjection.displayEdgeIds[id].includes(edge.id) &&
      !projected.busProjection.displayEdgeIds[id].includes(trunk.id))));
    assert.ok(findGraphNetEdges(projected, `a${tapBits}`).includes(outgoingTap));
    assert.ok(!findGraphNetEdges(projected, `a${otherBits}`).includes(outgoingTap));
    assert.ok(direct.every(edge => findGraphNetEdges(projected, `a${wholeBits}`).includes(edge)));
    assert.deepEqual(inspectNetlistBusAdapter(projected, split).busMapping.rows.map(row => row.bits), [wholeBits, tapBits, ...unusedBits]);
    const joinRows = inspectNetlistBusAdapter(projected, repeatJoin).busMapping.rows;
    assert.deepEqual(joinRows.slice(1).map(row => [row.bits, row.peerTarget.id]),
      [["[23:16]", port.id], ["[15:8]", port.id], ["[7:0]", port.id]]);
    assert.deepEqual(visible, original);

    const permuted = projectNetlistBuses({ ...visible, edges: visible.edges.toReversed(), nodes: visible.nodes.toReversed() }, graph);
    assert.deepEqual(permuted.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
    assert.deepEqual(permuted.edges.filter(edge => edge.source === port.id || edge.source === split.id)
      .toSorted((a, b) => a.id.localeCompare(b.id)),
    [...fanout, outgoingTap].toSorted((a, b) => a.id.localeCompare(b.id)));
  }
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
    const step = range.startsWith("0:") ? 1 : -1;
    const indices = Array.from({ length: 4 }, (_, index) => first + step * index);
    assert.deepEqual(split.busAdapter.taps.map(({ net }) => net), indices.map(bit => `w[${bit}]`));
    const joinTargets = new Map(displayed.nodes.filter(node => node.gateKind === "join")
      .map(node => [node.id, node.busAdapter.nodeId]));
    const branchesFor = bit => findGraphNetEdges(displayed, `w[${bit}]`)
      .filter(({ source }) => source === split.id);
    const consumersFor = bit => branchesFor(bit).map(edge => joinTargets.get(edge.target) || edge.target).sort();
    assert.deepEqual(indices.map(consumersFor), [
      ["cell:h"], ["cell:h", "cell:m"], ["cell:l0", "cell:l1", "cell:m"], ["cell:l0", "cell:l1"]
    ]);
    for (const bit of indices.slice(1)) {
      const branches = branchesFor(bit);
      assert.equal(new Set(branches.map(edge => edge.routingNet)).size, 1);
      assert.equal(new Set(branches.map(edge => edge.sourcePin)).size, 1);
    }
    assert.deepEqual([...new Set(findGraphNetEdges(displayed, root.net)
      .filter(edge => edge.source === split.id).map(edge => joinTargets.get(edge.target) || edge.target))].sort(),
    ["cell:h", "cell:l0", "cell:l1", "cell:m"]);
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

test("input Split captions follow source bits when hidden aliases reorder destination ranges", () => {
  for (const [range, first, second] of [["7:0", "7:4", "3:0"], ["4:11", "4:7", "8:11"]]) {
    const logical = makeGraph(`module t(input [${range}] a,output [7:0] y);
      assign y={a[${second}],a[${first}]}; endmodule`);
    const visible = normalizeGraphAliases(logical, { showAliases: false });
    const before = structuredClone(visible);
    const projected = projectNetlistBuses(visible, logical);
    const split = projected.nodes.find(node => node.gateKind === "split");
    const trunk = projected.edges.find(edge => edge.id === `${split.id}:trunk`);
    assert.equal(trunk.label, `a[${range}]`);
    assert.equal(trunk.net, `a[${range}]`);
    assert.deepEqual(split.busAdapter.taps.map(tap => [tap.rangeLabel, tap.signalLabel]),
      [[`[${first}]`, "y[3:0]"], [`[${second}]`, "y[7:4]"]]);
    const inspection = inspectNetlistBusAdapter(projected, split);
    assert.deepEqual(inspection.busMapping.rows.slice(1).map(row => row.bits), [`[${first}]`, `[${second}]`]);
    assert.deepEqual(visible, before);
    const permuted = projectNetlistBuses({ ...visible, nodes: visible.nodes.toReversed(), edges: visible.edges.toReversed() }, logical);
    assert.deepEqual(permuted.nodes.find(node => node.id === split.id).busAdapter, split.busAdapter);
  }
});

test("Split captions use source cell bits when a hidden alias renames the full output", () => {
  const logical = makeGraph(`module t(input [3:0] a,output [7:0] y,output z);
    wire [3:0] w; OP_BUF u(.A(a),.Y(w)); assign y[7:4]=w;
    OP_BUF v(.A(w[0]),.Y(z)); endmodule`);
  const visible = normalizeGraphAliases(logical, { showAliases: false });
  const before = structuredClone(visible);
  const projected = projectNetlistBuses(visible, logical);
  const split = projected.nodes.find(node => node.gateKind === "split" && node.busAdapter.nodeId === "cell:u");
  assert.ok(split);
  assert.deepEqual(split.busAdapter.taps.map(tap => tap.rangeLabel), ["[3]", "[2]", "[1]", "[0]"]);
  assert.ok(split.busAdapter.taps.slice(0, 3).every(tap => findGraphNetEdges(projected, tap.net).length > 0));
  assert.equal(split.busAdapter.taps.filter(tap => tap.rangeLabel === "[0]").length, 1);
  assert.deepEqual(inspectNetlistBusAdapter(projected, split).busMapping.rows.slice(1).map(row => row.bits),
    ["[3]", "[2]", "[1]", "[0]"]);
  assert.deepEqual(visible, before);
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
  assert.equal(projectForeignTerminalJoins(scalar), scalar);
});

test("bus projection counts compact source widths and repetitions instead of display slots", () => {
  for (const [connection, width, slots] of [["{a[3:1],b}", 4, 2], ["{32768{a[1:0],b}}", 98304, 2], ["{65536{b}}", 65536, 1]]) {
    const module = parseVerilog(`module top(input [2047:0] a,input b,output [2047:0] y,output z);
      OP_BUF u(.A(a),.Y(y)); OP_AND v(.A(${connection}),.B(1'b1),.Y(z)); endmodule`).modules[0];
    const cellConfig = { kind: "netlist-cell-config", version: 1, cells: {
      OP_BUF: { gateKind: "BUF", pins: { A: "input", Y: "output" } },
      OP_AND: { gateKind: "AND", pins: { A: "input", B: "input", Y: "output" } }
    } };
    const graph = buildSchematicGraph(module, { connectionMode: "bits", cellConfig });
    const before = structuredClone(graph);
    const compact = graph.nodes.find(node => node.ref?.instance === "v").pinEndpoints.filter(endpoint => endpoint.rawPin === "A");
    assert.equal(compact.length, slots);
    assert.ok(compact.every(endpoint => endpoint.compactConnection && !endpoint.unresolved));
    const projected = projectNetlistBuses(graph);
    const port = projected.nodes.find(node => node.ref?.instance === "v").portDescriptors.find(port => port.pin === "A");
    assert.equal(port.busWidth, width);
    const join = projected.nodes.find(node => node.busAdapter?.nodeId === "cell:v" && node.busAdapter.pin === "A");
    assert.equal(join?.busWidth, slots > 1 ? width : undefined);
    assert.deepEqual(graph, before);
    const permuted = projectNetlistBuses({ ...graph, nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() });
    assert.equal(permuted.nodes.find(node => node.ref?.instance === "v").portDescriptors.find(port => port.pin === "A").busWidth, width);
  }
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
