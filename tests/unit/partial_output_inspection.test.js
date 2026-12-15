import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectGraphNode, inspectGraphPortGroup } from "../../src/analysis/graphInspector.js";
import { createInspectionBoundary } from "../../src/app/inspection_failures.js";
import { createNetlistNodeInspection, createNetlistPortInspection } from "../../src/app/netlist_object_inspection.js";
import { readRemoteInspection, resolveInspectionFollow } from "../../src/app/remote_netlist_inspection.js";
import { resolveNetlistObject } from "../../src/app/remote_object_queries.js";
import { projectConnectionInspection } from "../../src/domains/netlist/connection_inspection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { buildNodePorts, measureNode } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

function fixture(name) {
  return readFileSync(new URL("../fixtures/multibit/partial_output_" + name + ".v", import.meta.url), "utf8");
}

function workspace(source, connectionMode = "bus") {
  const { modules } = parseVerilog(source);
  const full = buildWorkspaceGraph(modules[0], { connectionMode, moduleLibrary: modules });
  const { visibleGraph } = queryNetlistView(full, { mode: "whole" });
  const graph = connectionMode === "bus" ? projectNetlistBuses(visibleGraph, full) : visibleGraph;
  const output = graph.nodes.find(node => node.outputCoverage);
  return { full, graph, output, moduleName: "top", documentId: "doc", sourceRevision: 7,
    occurrence: { rootModuleName: "top", occurrencePath: [] } };
}

function positioned(node) {
  const size = measureNode(node);
  return { ...node, x: 0, y: 0, ...size, ports: buildNodePorts(node, size) };
}
const svg = node => serializeSvgPrimitive(createNetlistNodePrimitive(positioned(node)));
const expected = { declaredWidth: 16, visibleWidth: 8, visible: "[7:0]", driven: "[7:0]", undriven: "[15:8]" };

for (const mode of ["bus", "bits"]) {
  test(mode + " keeps the 16-bit declaration and all eight missing-driver links across partial output forms", () => {
    for (const form of ["direct", "concat", "via_wire"]) {
      const { full, graph, output } = workspace(fixture(form), mode);
      const before = structuredClone({ full, graph });
      const model = inspectGraphPortGroup(full, "y", "output", { displayGraph: graph });
      assert.deepEqual(model.outputCoverage, expected);
      assert.deepEqual(model.signal, { name: "y[15:0]", width: 16 });
      assert.equal(new Map(model.summary).get("Visible terminals"), 8);
      assert.equal(model.connections.length, 16);
      const projection = projectConnectionInspection(model);
      const missing = projection.presentation.rows.filter(row => row.undriven);
      assert.equal(missing.length, 8);
      assert.ok(missing.every(row => !row.visible && !row.peerTargets.length && row.directionLabel === "Undriven"));
      assert.ok(missing.some(row => row.netTarget.name === "y[11]"));
      const details = {};
      const queries = { readGraph: () => full, readDisplayGraph: () => graph, readHierarchyContext: () => null,
        readOptions: () => ({}), readDetails: () => details, onSelection() {} };
      const inspect = createNetlistPortInspection(queries);
      const selected = { kind: "port", localId: "y" };
      assert.ok(inspect.renderGroup("left", inspect.resolveSource("left", output, selected), selected));
      const [header, body] = details.innerHTML.split("</header>");
      for (const html of [header, body.split("data-object-attributes")[1]]) {
        assert.match(html, /Declared width.*16 bits.*Visible.*\[7:0\].*Undriven.*\[15:8\]/);
      }
      assert.match(body, /data-selection-target-name="y\[11\]"/);
      assert.doesNotMatch(body.split("data-object-attributes")[0], /data-selection-target-id="implicit:/);
      const bit = full.nodes.find(node => node.kind === "output" && node.ref.bitIndex === 3);
      const single = createNetlistNodeInspection(queries)(bit);
      assert.deepEqual(single.outputCoverage, expected);
      assert.equal(single.signal.width, 1);
      assert.equal(single.connections.length, 1);
      const child = graph.nodes.find(node => node.kind === "cell");
      const inspection = inspectGraphNode(full, full.nodes.find(node => node.id === child.id));
      assert.equal(inspection.pinSignals.find(pin => pin.direction === "output").width, form === "direct" ? 8 : 16);
      assert.match(svg(output), /declared 16 bits · visible \[7:0\] · driven \[7:0\] · undriven \[15:8\]/);
      assert.equal(svg(output).includes("port-undriven-hint"), mode === "bus");
      assert.equal(svg(child).includes("output · truncate · 16 → 8 bits"), form === "direct");
      assert.deepEqual({ full, graph }, before);
    }
  });

  test(mode + " remote inspection and precise links respect the original port and side", () => {
    const view = { ...workspace(fixture("direct"), mode), side: "right", selectedRef: { kind: "port", localId: "y" } };
    const read = (name, ...args) => readRemoteInspection({ name, args, opts: {} }, view);
    const receipt = read("inspect show");
    assert.deepEqual(receipt.outputCoverage, expected);
    assert.deepEqual(read("inspect show", receipt.object).outputCoverage, expected);
    const single = readRemoteInspection({ name: "inspect show", args: [], opts: {} }, {
      ...view, selected: view.output.id, selectedRef: { kind: "output", localId: "y[4]" }
    });
    assert.equal(single.connections.length, 1);
    assert.equal(single.connections[0].netTarget.name, "y[4]");
    assert.deepEqual(single.outputCoverage, expected);
    assert.match(read("inspect tooltip", receipt.object).text, /undriven \[15:8\]/);
    const { items, total } = read("inspect connections", receipt.object);
    assert.equal(total, 16);
    const row = items.find(row => row.netTarget.name === "y[11]");
    assert.equal(row.visible, false);
    assert.equal(row.undriven, true);
    assert.deepEqual(resolveInspectionFollow(view, row.netTarget), {});
    const net = read("inspect show", "net:y");
    assert.equal(new Map(net.summary).get("Coverage"), "partly undriven");
    assert.equal(new Map(read("inspect show", "net:y[15:8]").summary).get("Coverage"), "undriven");
    assert.equal(new Map(read("inspect show", "net:y[7:0]").summary).get("Coverage"), "complete");
    const bit = new Map(read("inspect show", "net:y[11]").summary);
    assert.equal(bit.get("Driver"), "-");
    assert.equal(bit.get("Coverage"), "undriven");
    const { netTarget } = net.connections.find(item => item.netTarget?.name === "y[11]");
    assert.deepEqual(netTarget.signalRange, { signalId: "y", left: 11, right: 11 });
    assert.deepEqual(resolveInspectionFollow(view, netTarget), {});
    assert.throws(() => resolveInspectionFollow({ ...view, graph: { ...view.graph, hiddenOutputBits: undefined } },
      netTarget), { code: "OBJECT_NOT_VISIBLE" });
    assert.throws(() => resolveInspectionFollow(view, { ...netTarget, name: "y[7]" }), { code: "STALE_REFERENCE" });
    assert.throws(() => resolveInspectionFollow({ ...view, side: "left" }, row.netTarget), { code: "STALE_REFERENCE" });
    assert.throws(() => resolveNetlistObject(view, receipt.object), { code: "OBJECT_NOT_FOUND" });
  });
}

test("a real read keeps the missing bit visible without promoting it to driven", () => {
  const { full, graph, output } = workspace("module top(input [2:0] x,output [7:0] y,output q);" +
    " assign y[2:0]=x; BUF rd(.A(y[5]),.Y(q)); endmodule");
  const inspection = inspectGraphNode(full, output, { displayGraph: graph });
  assert.deepEqual(inspection.outputCoverage, {
    declaredWidth: 8, visibleWidth: 4, visible: "[5],[2:0]", driven: "[2:0]", undriven: "[7:3]"
  });
  const row = inspection.connections.find(row => row.netTarget.name === "y[5]");
  assert.equal(row.undriven, true);
  assert.equal(row.visible, true);
  assert.match(svg({ ...output, timing: { slack: 1 } }), /undriven \[7:3\].*slack 1/);
});

test("a one-bit display keeps the declaration and escaped ascending disjoint ranges remain safe", () => {
  const single = workspace("module top(input x,output [7:0] y); assign y[1]=x; endmodule");
  assert.equal(inspectGraphNode(single.full, single.output).outputCoverage.visible, "[1]");
  const { full, output } = workspace("module top(input [2:0] x,output [0:7] \\y<&> );" +
    " assign \\y<&> [1:2]=x[2:1]; assign \\y<&> [6]=x[0]; endmodule");
  const model = inspectGraphNode(full, output);
  assert.equal(model.outputCoverage.undriven, "[0],[3:5],[7]");
  assert.match(svg(output), /y&lt;&amp;&gt; \[1:2\],\[6\]/);
  assert.match(renderObjectDetails(projectConnectionInspection(model)), /y&lt;&amp;&gt; \[0:7\]/);
});

test("failure reading coverage clears stale links, reports once per side and recovers on a fresh display", () => {
  const { full, graph, output } = workspace(fixture("direct"));
  const cause = new Error("malformed evidence"), error = new Error("missing interval", { cause });
  const broken = { ...output, get outputCoverage() { throw error; } };
  let display = { ...graph, nodes: [broken] };
  const details = {}, failures = [];
  const readDisplayGraph = () => display;
  const boundary = createInspectionBoundary({ readGraph: readDisplayGraph, readDetails: () => details, report: d => failures.push(d) });
  const inspector = createNetlistPortInspection({ readGraph: () => full, readDisplayGraph,
    readOptions: () => ({}), readDetails: () => details, onSelection() {} });
  const render = side => boundary(side, "output", output.id, () =>
    inspector.renderGroup(side, output, { kind: "port", localId: "y" }));
  render("left");
  render("left");
  render("right");
  assert.deepEqual(failures.map(item => item.side), ["left", "right"]);
  assert.equal(failures[0].code, "netlist.selection-details-unavailable");
  assert.equal(failures[0].operation, "netlist.inspector.selection");
  assert.equal(failures[0].objectId, output.id);
  assert.equal(failures[0].error, error);
  assert.match(details.textContent, /unavailable/);
  display = graph;
  render("left");
  assert.match(details.innerHTML, /Undriven/);
});
