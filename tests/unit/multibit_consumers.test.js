import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { inspectGraphNode, inspectGraphNet } from "../../src/analysis/graphInspector.js";
import { createModuleConnectivityTemplate, buildModuleConnectivityTemplates, analyzeHierarchicalCone } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { netlistPathIndex, netPathKey } from "../../src/domains/netlist/show_path.js";
import { buildNetSourceIndex, buildPortIndex, getPointCandidates } from "../../src/timing/timing_matches.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const sampleSource = readFileSync(new URL("../fixtures/multibit/01_vector_mux.v", import.meta.url), "utf8");
const sampleModule = () => parseVerilog(sampleSource).modules[0];
const instance = (graph, name) => graph.nodes.find(node => node.ref?.instance === name);

test("sample Inspector and hierarchy templates agree on each real vector MUX output driver", () => {
  const module = sampleModule(), before = JSON.stringify(module);
  const graph = buildSchematicGraph(module), template = createModuleConnectivityTemplate(module);
  const inspection = inspectGraphNode(graph, instance(graph, "u5"));
  const low = inspection.connections.find(connection => connection.netTarget?.name === "w12[0]");
  const high = inspection.connections.find(connection => connection.netTarget?.name === "w12[1]");
  assert.equal(low.pin, "Y{0}");
  assert.deepEqual(low.peerTargets.map(target => target.id), ["cell:q2_reg"]);
  assert.equal(high.pin, "Y{1}");
  assert.deepEqual(high.peerTargets.map(target => target.id), ["cell:u3"]);
  for (const [net, load] of [["w12[0]", "q2_reg"], ["w12[1]", "u3"]]) {
    assert.deepEqual(template.connections.get(net).drivers.map(endpoint => endpoint.localId), ["u5"]);
    assert.deepEqual(template.connections.get(net).loads.map(endpoint => endpoint.localId), [load]);
    const netInspection = inspectGraphNet(graph, net);
    assert.equal(netInspection.connections.find(connection => connection.pin === "driver").peerTargets[0].id, "cell:u5");
  }
  assert.equal(JSON.stringify(module), before);
});

test("sample paths retain both vector output endpoints and isolate the low lane's real load", () => {
  const graph = buildSchematicGraph(sampleModule());
  const index = netlistPathIndex(graph);
  assert.ok(index.endpoints.has(netPathKey("w12[0]")));
  assert.ok(index.endpoints.has(netPathKey("w12[1]")));
  const path = index.query({ enabled: true, starts: [netPathKey("w12[0]")], ends: [] });
  assert.equal(path.status, "complete");
  assert.ok(path.nodeIds.has("cell:q2_reg"));
  assert.equal(path.nodeIds.has("cell:u3"), false);
  for (const showAliases of [true, false]) {
    const projected = normalizeGraphAliases(graph, { showAliases });
    const output = projected.nodes.find(node => node.kind === "output" && node.ref?.name === "q[0]");
    const throughRegister = netlistPathIndex(projected).query({ enabled: true, starts: [netPathKey("w10[0]")], ends: [output.id] });
    assert.equal(throughRegister.status, "complete");
    assert.ok(throughRegister.nodeIds.has(instance(projected, "q_reg[0]").id));
    assert.equal(throughRegister.nodeIds.has(instance(projected, "q_reg[1]").id), false);
  }
});

test("sample net timing follows resolved aliases and records the physical MUX output slot", () => {
  const graph = buildSchematicGraph(sampleModule());
  const timing = parseTimingLog("@module top\npoint slack kind\nw12[0] -0.5 net\nq[0] -0.2 net");
  const annotated = annotateGraphTiming(graph, timing);
  assert.equal(instance(annotated, "u5").timing.pins["Y{0}"].slack, -0.5);
  assert.equal(instance(annotated, "q_reg[0]").timing.pins.Q.slack, -0.2);
  assert.equal(instance(annotated, "q_reg[1]").timing, undefined);
  assert.equal(annotated.netTiming["q[0]"].driverNodeId, instance(annotated, "q_reg[0]").id);
});

const hierarchicalSource = `
module child(input [0:1] d, output [1:0] q);
  assign q[1] = d[0];
  assign q[0] = d[1];
endmodule
module top(input [1:0] a, output [1:0] y);
  child u (.d(a[1:0]), .q(y[1:0]));
endmodule`;

test("hierarchy and parent Inspector map lanes by sequence position across opposite ranges", () => {
  const design = parseVerilog(hierarchicalSource), before = JSON.stringify(design);
  const child = design.modules.find(module => module.name === "child");
  const templates = buildModuleConnectivityTemplates(design);
  const path = analyzeHierarchicalCone(design, { rootModuleName: "top", kind: "net", localId: "y[1]" }, {
    templates, direction: "fanin", faninDepth: 0
  });
  assert.ok(path.nodes.some(node => node.occurrencePath.length === 0 && node.kind === "net" && node.localId === "a[1]"));
  assert.equal(path.nodes.some(node => node.occurrencePath.length === 0 && node.kind === "net" && node.localId === "a[0]"), false);
  assert.equal(path.diagnostics.some(item => /missing|unresolved/.test(item.code)), false);
  const childGraph = buildSchematicGraph(child, { moduleLibrary: design.modules });
  const port = childGraph.nodes.find(node => node.kind === "input" && node.ref?.name === "d[0]");
  const inspected = inspectGraphNode(childGraph, port, { hierarchyContext: {
    design, currentModule: child, rootModuleName: "top", occurrencePath: ["u"]
  } });
  assert.deepEqual(inspected.hierarchyConnections.map(item => item.target.name), ["a[1]"]);
  assert.deepEqual(inspected.hierarchyConnections[0].target.occurrencePath, []);
  assert.equal(JSON.stringify(design), before);
});

test("compatible whole connections project the child's detailed boundary by position", () => {
  const design = parseVerilog(hierarchicalSource.replace("a[1:0]), .q(y[1:0]", "a), .q(y"));
  const templates = buildModuleConnectivityTemplates(design);
  const parent = templates.get("top"), pins = parent.cellByInstance.get("u").pins;
  assert.deepEqual(pins.map(pin => [pin.net, pin.childNet]), [["a[0]", "d[1]"], ["a[1]", "d[0]"], ["y[0]", "q[0]"], ["y[1]", "q[1]"]]);
  const path = analyzeHierarchicalCone(design, { rootModuleName: "top", kind: "net", localId: "y[1]" }, {
    templates, direction: "fanin", faninDepth: 0
  });
  assert.ok(path.nodes.some(node => !node.occurrencePath.length && node.kind === "net" && node.localId === "a[1]"));
  assert.equal(path.nodes.some(node => !node.occurrencePath.length && node.kind === "net" && node.localId === "a[0]"), false);
  assert.equal(path.diagnostics.some(item => item.code === "unresolved-child-port"), false);
});

test("timing lookup normalization cannot merge an escaped scalar with an independent vector bit", () => {
  const module = parseVerilog(String.raw`module isolated(input a, input b, output [0:0] q, output z);
    wire \q[0] ;
    BUF uv (.A(a), .Y(q[0]));
    BUF us (.A(b), .Y(\q[0] ));
    BUF load (.A(\q[0] ), .Y(z));
  endmodule`).modules[0];
  const graph = buildSchematicGraph(module), topology = buildNetSourceIndex(graph);
  const escapedNet = instance(graph, "us").pinEndpoints.find(endpoint => endpoint.rawPin === "Y").name;
  assert.notEqual(escapedNet, "q[0]");
  assert.equal(topology.directDriversByNet.get("q[0]").nodeId, instance(graph, "uv").id);
  assert.equal(topology.directDriversByNet.get(escapedNet).nodeId, instance(graph, "us").id);
  assert.equal(topology.knownNets.get("q[0]"), "q[0]");
  assert.equal(topology.knownNets.get(escapedNet), escapedNet);
  assert.equal(getPointCandidates(escapedNet)[0].text, escapedNet);
  const ports = buildPortIndex([
    { kind: "input", id: "v", label: "q[0]", ref: { name: "q[0]" } },
    { kind: "input", id: "s", label: escapedNet, ref: { name: escapedNet } }
  ]);
  assert.deepEqual(ports.byName.get("q[0]").map(node => node.id), ["v"]);
  assert.deepEqual(ports.byName.get(escapedNet).map(node => node.id), ["s"]);
});

test("hierarchy retains a known compact whole endpoint and its bounded detail diagnostic", () => {
  const module = parseVerilog("module wide(input [8191:0] a, output y); MYSTERY u (.A(a[8191:0]), .Y(y)); endmodule").modules[0];
  const template = createModuleConnectivityTemplate(module);
  assert.ok(template.diagnostics.some(item => item.code === "vector-width-limit"));
  const pin = template.cellByInstance.get("u").pins.find(pin => pin.rawName === "A");
  assert.equal(pin.net, "a");
  assert.equal(pin.unresolved, false);
  assert.equal(pin.actualWidth, 8192);
  const result = analyzeHierarchicalCone({ modules: [module] }, { rootModuleName: "wide", kind: "cell", localId: "u" }, { direction: "fanin" });
  assert.ok(result.diagnostics.some(item => item.code === "vector-width-limit"));
  assert.ok(result.nodes.some(node => node.kind === "net" && node.localId === "a"));
  assert.ok(result.nodes.some(node => node.kind === "port" && node.localId === "a"));
  assert.ok(result.nodes.length < 20);
});

test("hierarchy retains exact compact slice evidence without guessing an unprojected whole-port path", () => {
  const module = parseVerilog("module wide(input [8191:0] a, output y); MYSTERY u (.A(a[8190:0]), .Y(y)); endmodule").modules[0];
  const template = createModuleConnectivityTemplate(module), pin = template.cellByInstance.get("u").pins.find(pin => pin.rawName === "A");
  assert.equal(pin.net, "a[8190:0]");
  assert.equal(pin.unresolved, false);
  assert.equal(pin.actualWidth, 8191);
  const result = analyzeHierarchicalCone({ modules: [module] }, { rootModuleName: "wide", kind: "cell", localId: "u" }, { direction: "fanin" });
  assert.ok(result.diagnostics.some(item => item.code === "vector-width-limit"));
  assert.ok(result.nodes.some(node => node.kind === "net" && node.localId === "a[8190:0]"));
  assert.equal(result.nodes.some(node => node.kind === "net" && node.localId === "a"), false);
  assert.ok(result.nodes.length < 20);
});
