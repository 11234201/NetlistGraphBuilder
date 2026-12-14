import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { buildCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { findGraphNetEdges, resolveGraphSignalRange } from "../../src/domains/netlist/graph_object_refs.js";
import { projectNetlistPath } from "../../src/domains/netlist/netlist_bus_projection.js";
import { netlistPathIndex, netPathKey, signalPathKey } from "../../src/domains/netlist/show_path.js";
import { createEmptyCellConfig, parseCellConfig, setCellConfigDefinition } from "../../src/infer/cellConfig.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const source = await readFile(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");
const parse = (input = source) => parseVerilog(input).modules[0];
const connections = (graph, net) => graph.edges.filter((edge) => edge.net === net)
  .map(({ source, sourcePin, target, targetPin }) => [source, sourcePin, target, targetPin]).sort();

test("the original vector MUX netlist preserves both ordered output lanes and the selected data pin width", () => {
  const graph = buildSchematicGraph(parse());
  for (const id of ["cell:u3", "cell:u5"]) {
    const node = graph.nodes.find((node) => node.id === id);
    assert.equal(node.gateKind, "mux");
    assert.deepEqual(node.namingInference.operatorInterface, {
      profileId: "op-mux-2to1", dataInputs: 2, dataWidth: 2, selectWidth: 1
    });
  }
  assert.deepEqual(connections(graph, "w12[0]"), [["cell:u5", "Y{0}", "cell:q2_reg", "next_state"]]);
  assert.deepEqual(connections(graph, "w12[1]"), [["cell:u5", "Y{1}", "cell:u3", "B{1}"]]);
  assert.deepEqual(connections(graph, "w10[0]"), [["cell:u3", "Y{0}", "cell:q_reg_0_", "next_state"]]);
  assert.deepEqual(connections(graph, "w10[1]"), [["cell:u3", "Y{1}", "cell:q_reg_1_", "next_state"]]);
  assert.deepEqual(connections(graph, "sig"), [["input:sig", "sig", "cell:u3", "B{0}"]]);
  assert.ok(graph.nodes.every((node) => node.kind !== "implicit"));
});

test("the Buses canvas traces each u5 output bit through only its own Split and Join branches", async () => {
  const configInput = await readFile(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url), "utf8");
  const cellConfig = parseCellConfig(configInput);
  const { graph, fullGraph } = await buildModuleWorkspace({
    module: parse(), cellConfig, layoutProvider: getLayoutProvider(), presentationPolicy: { connectionMode: "bus" }
  });
  const source = graph.nodes.find(({ id }) => id === "cell:u5");
  assert.equal(source.operatorInfo.provenance, "premapped");
  const trunk = graph.edges.find(({ source, sourcePin, label }) => source === "cell:u5" && sourcePin === "Y" && label === "w12[1:0]");
  const split = graph.nodes.find(({ id }) => id === trunk?.target);
  assert.equal(split?.gateKind, "split");
  const joinTrunk = graph.edges.find(({ target, targetPin }) => target === "cell:u3" && targetPin === "B");
  const join = graph.nodes.find(({ id }) => id === joinTrunk?.source);
  assert.equal(join?.gateKind, "join");
  const carrier = "w12[1:0]";
  assert.equal(trunk.net, carrier);
  assert.equal(trunk.routingNet, trunk.id);
  const carrierRange = resolveGraphSignalRange(fullGraph, carrier);
  assert.deepEqual(carrierRange, { signalId: "w12", left: 1, right: 0 });
  const carrierInspection = inspectGraphNet(fullGraph, carrier, { signalRange: carrierRange });
  assert.equal(new Map(carrierInspection.summary).get("Name"), carrier);
  for (const row of carrierInspection.connections) {
    assert.deepEqual(row.selectedRange, carrierRange);
    assert.deepEqual(row.netTarget.signalRange, { signalId: "w12", ...row.requestedRange });
  }
  assert.deepEqual(carrierInspection.connections.filter(row => row.pin === "load")
    .map(row => [row.netTarget.name, row.peerTargets[0].terminalId]).sort(),
  [["w12[0]", "next_state"], ["w12[1]", "B{1}"]]);
  assert.deepEqual(new Set(carrierInspection.connections.filter(({ pin }) => pin === "load")
    .flatMap(({ peerTargets }) => peerTargets.map(peer => peer.id))), new Set(["cell:u3", "cell:q2_reg"]));
  const index = netlistPathIndex(fullGraph);
  const cases = [
    { lane: 1, sourcePin: "Y{1}", target: "cell:u3", targetPin: "B{1}", displayTarget: join.id, extraTrunk: joinTrunk },
    { lane: 0, sourcePin: "Y{0}", target: "cell:q2_reg", targetPin: "next_state", displayTarget: "cell:q2_reg" }
  ];
  for (const [position, item] of cases.entries()) {
    const net = `w12[${item.lane}]`, other = cases[1 - position];
    const range = resolveGraphSignalRange(fullGraph, net);
    assert.deepEqual(range, { signalId: "w12", left: item.lane, right: item.lane });
    const inspection = inspectGraphNet(fullGraph, net, { signalRange: range });
    assert.equal(inspection.partial, false);
    assert.equal(new Map(inspection.summary).get("Name"), net);
    assert.ok(inspection.connections.every(({ netTarget }) => netTarget.name === net));
    assert.deepEqual(inspection.connections.map(({ pin, proof, peerTargets }) => [pin, proof.kind, peerTargets.map(peer => peer.id)]),
      [["driver", "exact-slot", ["cell:u5"]], ["load", "exact-slot", [item.target]]]);
    assert.deepEqual(inspection.signalConnections.drivers.matches[0].projections.map(({ pin }) => pin), [item.sourcePin]);
    assert.deepEqual(inspection.signalConnections.loads.matches[0].projections.map(({ pin }) => pin), [item.targetPin]);

    const branch = graph.edges.find(({ source, target, signalSpan }) => source === split.id && target === item.displayTarget &&
      signalSpan?.signalId === "w12" && signalSpan.left === item.lane && signalSpan.right === item.lane);
    assert.ok(branch?.points.length > 1, net);
    const expected = new Set([trunk.id, branch.id, ...(item.extraTrunk ? [item.extraTrunk.id] : [])]);
    assert.deepEqual(new Set(findGraphNetEdges(graph, net).map(({ id }) => id)), expected);

    const terminal = ({ target, targetPin }) => JSON.stringify(["pin", target, targetPin]);
    const showPath = { enabled: true, starts: [signalPathKey(range)], ends: [terminal(item)] };
    const path = index.query(showPath);
    assert.equal(path.status, "complete");
    assert.equal(path.edgeIds.size, 1);
    assert.deepEqual(index.query({ ...showPath, starts: [netPathKey(net)] }).edgeIds, path.edgeIds);
    assert.deepEqual(projectNetlistPath(graph, path).edgeIds, expected);
    assert.equal(index.query({ ...showPath, ends: [terminal(other)] }).status, "no-path");
  }
  const sig = findGraphNetEdges(graph, "sig");
  assert.deepEqual(sig.map(({ source, target }) => [source, target]), [["input:sig", join.id], [join.id, "cell:u3"]]);
  const carrierEdges = findGraphNetEdges(graph, carrier);
  assert.equal(carrierEdges.length, 4);
  assert.ok(carrierEdges.every(({ source }) => source !== "input:sig"));
});

test("configured black boxes preserve the same signal topology and exact Y lane mapping", () => {
  const module = parse();
  const before = structuredClone(module);
  const cellConfig = setCellConfigDefinition(createEmptyCellConfig(), "OP_MUX", {
    gateKind: "BLACKBOX", pins: { A: "input", B: "input", S: "input", Y: "output" }
  });
  const graph = buildSchematicGraph(module, { cellConfig });
  assert.equal(graph.nodes.find((node) => node.id === "cell:u5").gateKind, "blackbox");
  assert.deepEqual(connections(graph, "w12[1]"), [["cell:u5", "Y{1}", "cell:u3", "B{1}"]]);
  assert.deepEqual(connections(graph, "w10[0]"), [["cell:u3", "Y{0}", "cell:q_reg_0_", "next_state"]]);
  assert.deepEqual(module, before);
});

test("the two output aliases retain distinct escaped source and vector-bit identities", () => {
  const graph = buildSchematicGraph(parse());
  const folded = normalizeGraphAliases(graph, { showAliases: false });
  for (const index of [0, 1]) {
    const net = `q[${index}]`;
    const assign = graph.nodes.find((node) => node.kind === "assign" && node.assignConnections[0].lhs.name === net);
    const register = `cell:q_reg_${index}_`;
    const escaped = assign.assignConnections[0].rhs.name;
    assert.notEqual(escaped, net);
    assert.deepEqual(connections(graph, escaped), [[register, "Q", assign.id, "I"]]);
    assert.deepEqual(connections(graph, net), [[assign.id, "Z", `output:q_${index}_`, net]]);
    assert.deepEqual(connections(folded, net), [[register, "Q", `output:q_${index}_`, net]]);
  }
  assert.ok(!graph.diagnostics.some((entry) => entry.driverCount > 1));
  assert.ok(graph.edges.every((edge) => edge.source !== edge.target));
});

test("source ordering and equivalent explicit selections preserve all physical endpoints", () => {
  const module = parse();
  const reordered = parse(source.replace(".Y(w12)", ".Y(w12[1:0])").replace(".Y(w10)", ".Y(w10[1:0])"));
  const reverse = { ...reordered, nets: [...reordered.nets].reverse(), assigns: [...reordered.assigns].reverse(), cells: [...reordered.cells].reverse() };
  const normal = buildSchematicGraph(module);
  const changed = buildSchematicGraph(reverse);
  for (const net of new Set(normal.edges.map((edge) => edge.net))) {
    assert.deepEqual(connections(changed, net), connections(normal, net), net);
  }
});

test("missing and duplicate drivers remain visible, and invalid vector MUX width declines the profile", () => {
  const noDriver = buildSchematicGraph(parse(source.replace(/^ +OP_MUX u5 .*;\r?\n/m, "")));
  assert.ok(noDriver.diagnostics.some((entry) => entry.code === "net-unresolved-driver" && entry.net === "w12[0]"));
  const duplicate = buildSchematicGraph(parse(source.replace("endmodule", "BUF spare (.A(a0), .Y(w12[0]));\nendmodule")));
  assert.ok(duplicate.diagnostics.some((entry) => entry.code === "net-multiple-drivers" && entry.net === "w12[0]" && entry.driverCount === 2));
  const invalid = buildSchematicGraph(parse(source.replace(".S(w13)", ".S(cnt)")));
  assert.equal(invalid.nodes.find((node) => node.id === "cell:u5").gateKind, "blackbox");
  assert.ok(invalid.diagnostics.some(({ code, instance }) => code === "naming-interface-mismatch" && instance === "u5"));
});

test("focused Single and Compare use the corrected graph through layout and Scene", async () => {
  const leftModule = parse();
  const rightModule = parse(source.replace("module top (", "module variant ("));
  const layoutProvider = getLayoutProvider();
  const focus = ["cell:u5"];
  const single = await buildModuleWorkspace({
    module: leftModule, layoutProvider, viewMode: "focused", focusedRootNodeIds: focus, useFanoutHubs: false
  });
  const compare = await buildCompareWorkspace({
    leftModule, rightModule, layoutProvider, useFanoutHubs: false, focusedRootNodeIds: { left: focus, right: focus }
  });
  for (const [graph, scene] of [
    [single.graph, single.scene], [compare.graphs.left, compare.scenes.left], [compare.graphs.right, compare.scenes.right]
  ]) {
    assert.equal(scene.nodeCount, graph.nodes.length);
    const lane = graph.edges.find((edge) => edge.net === "w12[1]" && edge.source === "cell:u5" && edge.target === "cell:u3");
    assert.ok(lane?.points?.length >= 2);
  }
});
