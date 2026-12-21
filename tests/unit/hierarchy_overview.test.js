import assert from "node:assert/strict";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { findGraphNodeById, findGraphPinSelection } from "../../src/domains/netlist/graph_object_refs.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { createHierarchyOverview, hierarchyOverviewSubmoduleCount } from "../../src/domains/netlist/hierarchy_overview.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { resolveStepIntoPinTarget } from "../../src/domains/netlist/pin_hierarchy_jump.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { createNetlistScene, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";

const parallelPaths = 36;
const pathNames = Array.from({ length: parallelPaths }, (_, index) => `extra${String(index).padStart(2, "0")}`);
const largeSource = `
module nested(); endmodule
module producer(input A, output [7:0] Q, output G, output F);
  nested child();
  BUFX1 internal_buf(.A(A), .Y(G));
endmodule
module consumer(input [7:0] D, input [3:0] H, input G1, G4, RM, ${pathNames.join(", ")});
endmodule
module unused(input A, output Y);
  assign Y = A;
endmodule
module top(input start, clock, inout spare, output result);
  wire [7:0] n, alias_n;
  wire data, feedback, g1, g4, joined, left_n, right_n, middle1, middle2, middle3, loop_n;
  wire ${pathNames.join(", ")};
  wire ${Array.from({ length: 1955 }, (_, index) => `unused${index}`).join(", ")};
  producer u_source(.A(start), .Q(n), .G(data), .F(feedback));
  consumer u_sink(.D(alias_n), .H(n[7:4]), .G1(g1), .G4(g4), .RM(joined),
    ${pathNames.map(name => `.${name}(${name})`).join(", ")});
  unused u_closure(.A(feedback), .Y(result));
  ${Array.from({ length: 5 }, (_, index) => `unused spare_module${index}();`).join("\n")}
  assign alias_n[7:0] = n[7:0];
  BUFX1 short_path(.A(data), .Y(g1));
  BUFX1 long_1(.A(data), .Y(middle1));
  AND2_X1 long_2(.A1(middle1), .A2(loop_n), .ZN(middle2));
  DFF_X1 long_3(.D(middle2), .CK(clock), .Q(middle3));
  INV_X1 long_4(.A(middle3), .ZN(g4));
  BUFX1 feedback_path(.A(middle2), .Y(loop_n));
  BUFX1 left_path(.A(data), .Y(left_n));
  BUFX1 right_path(.A(data), .Y(right_n));
  AND2_X1 merge_path(.A1(left_n), .A2(right_n), .ZN(joined));
  ${pathNames.map(name => `BUFX1 path_${name}(.A(data), .Y(${name}));`).join("\n")}
  sky130_fd_sc_hd__conb_1 tie(.HI(unused0));
  ${Array.from({ length: 1954 }, (_, index) => `BUFX1 leaf${index}(.A(unused${index}), .Y(unused${index + 1}));`).join("\n")}
endmodule`;

function graphFrom(source, options = {}) {
  const design = parseVerilog(source);
  const fullGraph = buildWorkspaceGraph(design.modules.at(-1), { moduleLibrary: design.modules, ...options });
  return { design, fullGraph };
}

function overview(fullGraph, design, options = {}) {
  return createHierarchyOverview(fullGraph, { moduleLibrary: design.modules, ...options });
}

function connection(graph, source, target, kind) {
  return graph.edges.find(edge => edge.source === source && edge.target === target && edge.overviewSummary.kind === kind);
}

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function shuffled(values, seed) {
  const shuffled = values.slice();
  for (let index = shuffled.length - 1; index > 0; index--) {
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    const position = seed % (index + 1);
    [shuffled[index], shuffled[position]] = [shuffled[position], shuffled[index]];
  }
  return shuffled;
}

test("projects the large real netlist into direct and glue summaries without modifying its source", () => {
  const { design, fullGraph } = graphFrom(largeSource);
  assert.equal(fullGraph.nodes.filter(node => node.kind === "cell" && !node.referencedModuleName).length, 2000);
  const before = JSON.stringify({ design, fullGraph });
  freeze(design);
  freeze(fullGraph);

  const graph = overview(fullGraph, design);
  assert.equal(JSON.stringify({ design, fullGraph }), before);
  assert.equal(graph.view.mode, "hierarchy-overview");
  assert.equal(graph.view.truncated, false);
  assert.equal(graph.view.partial, false);
  assert.equal(graph.view.summaryStats.hinstCount, 8);
  assert.ok(graph.view.summaryStats.visits < 128, "the disconnected tie and its fanout stay out of traversal");
  assert.equal(graph.nodes.filter(node => node.kind === "cell").length, 8);
  assert.ok(graph.nodes.some(node => node.kind === "input" && node.ref.direction === "inout"));
  assert.ok(graph.nodes.some(node => node.kind === "output" && node.ref.direction === "inout"));
  assert.ok(graph.nodes.every(node => ["cell", "input", "output"].includes(node.kind)));
  const producer = graph.nodes.find(node => node.id === "cell:u_source");
  assert.deepEqual(producer.hierarchySummary, { leafCount: 1, hinstCount: 1 });
  assert.equal(producer.title, "producer");
  assert.deepEqual(producer.navigationTarget, { kind: "unit", id: "producer" });
  assert.equal(connection(graph, "input:start", "cell:u_source", "direct").overviewSummary.bitWidth, 1);
  assert.equal(connection(graph, "input:start", "cell:u_sink", "glue"), undefined, "a child is a one-layer boundary");

  const direct = connection(graph, "cell:u_source", "cell:u_sink", "direct");
  assert.equal(direct.overviewSummary.bitWidth, 8);
  assert.deepEqual(direct.overviewSummary.signals, [{ id: "n", label: "n", bitWidth: 8 }]);
  assert.equal(direct.overviewSummary.glueCellCount, 0);

  const glue = connection(graph, "cell:u_source", "cell:u_sink", "glue").overviewSummary;
  assert.equal(glue.signalCount, parallelPaths + 3);
  assert.equal(glue.bitWidth, parallelPaths + 3);
  assert.deepEqual([glue.minGlueDepth, glue.maxGlueDepth], [1, 4]);
  assert.equal(glue.glueCellCount, parallelPaths + 8);
  assert.equal(glue.glueCellSampleIds.length, 32);
  assert.ok(glue.glueCellSampleIds.includes("cell:left_path"));
  assert.ok(glue.glueCellSampleIds.includes("cell:merge_path"));
  assert.ok(!glue.glueCellSampleIds.includes("cell:feedback_path"));
  assert.deepEqual(glue.glueCellSampleIds, glue.glueCellSampleIds.toSorted());
});

test("five parser-IR permutations preserve canonical overview edges and summary statistics", () => {
  const { design, fullGraph } = graphFrom(largeSource);
  const top = design.modules.at(-1);
  const project = graph => ({
    nodes: graph.nodes.map(node => [node.id, node.title, node.hierarchySummary]),
    edges: graph.edges,
    view: graph.view
  });
  const expected = project(overview(fullGraph, design));
  for (let seed = 1; seed <= 5; seed++) {
    const module = { ...top, cells: shuffled(top.cells, seed), nets: shuffled(top.nets, seed * 31),
      assigns: shuffled(top.assigns, seed * 37) };
    const permuted = buildWorkspaceGraph(module, { moduleLibrary: design.modules });
    assert.deepEqual(project(overview(permuted, design)), expected);
  }
});

test("bounded visits, summary count, and cancellation retain structured outcomes", () => {
  const { design, fullGraph } = graphFrom(largeSource);
  const start = performance.now();
  const limited = overview(fullGraph, design, { limits: { maximumGlueVisits: 3 } });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `three-visit projection took ${elapsed.toFixed(2)} ms`);
  assert.equal(limited.view.truncated, true);
  assert.equal(limited.view.summaryStats.visits, 3);
  const warning = limited.diagnostics.find(diagnostic => diagnostic.code === "hierarchy.overview-truncated");
  const { operation, severity, moduleName, hinstCount, limit, budget, outcome } = warning;
  assert.deepEqual({ operation, severity, moduleName, hinstCount, limit, budget, outcome }, {
    operation: "hierarchy.overview", severity: "warning", moduleName: "top", hinstCount: 8,
    limit: "maximumGlueVisits", budget: 3, outcome: "partial-result"
  });

  const edgeLimited = overview(fullGraph, design, { limits: { maximumSummaryEdges: 1 } });
  assert.equal(edgeLimited.edges.length, 1);
  assert.equal(edgeLimited.view.truncated, true);
  assert.equal(edgeLimited.diagnostics.find(diagnostic => diagnostic.code === warning.code).limit, "maximumSummaryEdges");

  const reason = new Error("superseded");
  const signal = AbortSignal.abort(reason);
  assert.throws(() => overview(fullGraph, design, { signal }), error => error === reason);
});

test("physical output slots keep alias source intervals when repeated lanes narrow a nonzero vector", () => {
  const source = `module producer(output [11:4] Q); endmodule
    module consumer(input [0:7] D); endmodule
    module top;
      wire [11:4] original;
      wire [0:7] repeated;
      producer u_source(.Q(original));
      assign repeated = {original[7:4], original[7:4]};
      consumer u_sink(.D(repeated));
    endmodule`;
  const { design, fullGraph } = graphFrom(source), before = JSON.stringify(fullGraph);
  const result = overview(fullGraph, design), summary = connection(result, "cell:u_source", "cell:u_sink", "direct").overviewSummary;
  assert.equal(summary.bitWidth, 4, "repeated positions must not count the physical source twice");
  assert.deepEqual(summary.signals, [{ id: "original", label: "original", bitWidth: 4 }]);
  assert.equal(JSON.stringify(fullGraph), before, "reading physical source slots cannot alter source geometry or facts");
});

test("compact repeated pin lanes retain one nonzero physical source interval", () => {
  const { design, fullGraph } = graphFrom(`
    module producer(output [4101:4] Q); endmodule
    module consumer(input [0:4097] D); endmodule
    module top;
      wire [4101:4] original;
      producer u_source(.Q(original));
      consumer u_sink(.D({original[2052:4], original[2052:4]}));
    endmodule`);
  const slots = fullGraph.nodes.find(node => node.id === "cell:u_sink").pinEndpoints
    .filter(endpoint => endpoint.rawPin === "D");
  assert.equal(slots.length, 2, "the real graph must retain two compact segments, not expanded bit endpoints");
  assert.ok(slots.every(endpoint => endpoint.materializationLimited === true && endpoint.compactConnection === true &&
    !endpoint.unresolved && endpoint.width === 2049));
  assert.deepEqual(slots.map(endpoint => endpoint.sequenceIndex).toSorted((a, b) => a - b), [0, 2049]);
  assert.ok(fullGraph.nodes.some(node => node.signalFragment), "the source slice must remain a compact graph fragment");
  const before = JSON.stringify({ design, fullGraph });
  freeze(design);
  freeze(fullGraph);
  const result = overview(fullGraph, design);
  const edge = connection(result, "cell:u_source", "cell:u_sink", "direct");
  assert.ok(edge);
  assert.equal(edge.overviewSummary.bitWidth, 2049, "repeated positions must not double-count the source interval");
  assert.deepEqual(edge.overviewSummary.signals, [{ id: "original", label: "original", bitWidth: 2049 }]);
  assert.equal(result.view.truncated, false);
  assert.equal(JSON.stringify({ design, fullGraph }), before);
});

test("the glue depth boundary reports a partial result and retains shallower and later anchor summaries", () => {
  const { design, fullGraph } = graphFrom(`
    module producer(output Y); endmodule
    module consumer(input A); endmodule
    module top(output pass);
      wire signal, middle, deep, shallow;
      producer a_source(.Y(signal));
      producer z_source(.Y(pass));
      BUFX1 deep_first(.A(signal), .Y(middle));
      BUFX1 deep_second(.A(middle), .Y(deep));
      BUFX1 shallow_only(.A(signal), .Y(shallow));
      consumer deep_target(.A(deep));
      consumer shallow_target(.A(shallow));
    endmodule`);
  const complete = overview(fullGraph, design);
  assert.equal(complete.view.partial, false);
  assert.equal(connection(complete, "cell:a_source", "cell:deep_target", "glue").overviewSummary.maxGlueDepth, 2);

  const partial = overview(fullGraph, design, { limits: { maximumGlueDepth: 1 } });
  assert.equal(partial.view.partial, true);
  assert.equal(partial.view.truncated, true);
  assert.equal(connection(partial, "cell:a_source", "cell:deep_target", "glue"), undefined);
  assert.equal(connection(partial, "cell:a_source", "cell:shallow_target", "glue").overviewSummary.maxGlueDepth, 1);
  assert.ok(connection(partial, "cell:z_source", "output:pass", "direct"));
  const warnings = partial.diagnostics.filter(diagnostic => diagnostic.code === "hierarchy.overview-truncated");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].operation, "hierarchy.overview");
  assert.equal(warnings[0].limit, "maximumGlueDepth");
  assert.equal(warnings[0].budget, 1);
  assert.equal(warnings[0].outcome, "partial-result");
});

test("compact slices and joins sum each source's intervals and route disjoint lanes separately", async () => {
  const { design, fullGraph } = graphFrom(`
    module producer(output [65536:0] Q); endmodule
    module receiver(input [131073:0] D, input [31:0] S); endmodule
    module tap(input [31:0] T); endmodule
    module top;
      wire [131073:0] n;
      producer hi(.Q(n[131073:65537]));
      producer lo(.Q(n[65536:0]));
      receiver sink(.D(n), .S(n[131000:130969]));
      tap narrow(.T(n[131000:130969]));
    endmodule`);
  assert.ok(fullGraph.nodes.some(node => node.signalFragment));
  assert.ok(fullGraph.nodes.some(node => node.signalJoin));
  const graph = overview(fullGraph, design);
  assert.equal(graph.view.partial, false);
  for (const name of ["cell:hi", "cell:lo"]) {
    const { overviewSummary } = connection(graph, name, "cell:sink", "direct");
    assert.deepEqual(overviewSummary.signals, [{ id: "n", label: "n", bitWidth: 65537 }]);
  }
  assert.deepEqual(connection(graph, "cell:hi", "cell:narrow", "direct").overviewSummary.signals,
    [{ id: "n", label: "n", bitWidth: 32 }]);
  assert.equal(connection(graph, "cell:lo", "cell:narrow", "direct"), undefined);
  assert.equal(graph.edges.length, 3);

  const formal = fullGraph.nodes.find(node => node.id === "cell:sink").portDescriptors.find(port => port.pin === "D");
  const providers = [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
  for (const provider of providers) {
    const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
    const inputs = positioned.edges.filter(edge => edge.target === "cell:sink");
    assert.equal(new Set(inputs.map(edge => edge.targetPin)).size, 2, provider.id);
    const selection = findGraphPinSelection(positioned, "cell:sink", "D");
    assert.deepEqual(new Set(selection.edgeIds), new Set(inputs.map(edge => edge.id)), provider.id);
    assert.deepEqual(selection.pinIds, ["D"], provider.id);

    const display = createNetlistScene(positioned).readDisplayScene();
    const ports = display.nodes.find(node => node.id === "cell:sink").ports.filter(port => port.pinName === "D");
    assert.equal(ports.length, 2, provider.id);
    assert.ok(ports.every(port => port.busWidth === formal.busWidth), provider.id);
    const index = getSceneSpatialIndex(display);
    const templates = buildModuleConnectivityTemplates(design);
    for (const port of ports) {
      const hit = index.hitTestPoint(port.x, port.y, 1);
      assert.equal(hit?.pinName, "D", provider.id);
      assert.equal(hit?.terminalId, "D", provider.id);
      const step = resolveStepIntoPinTarget(templates, { moduleName: "top" }, "sink", hit.pinName, hit.terminalId);
      assert.equal(step.ok, true, provider.id);
      assert.equal(step.portName, "D", provider.id);
    }
    const markup = renderSchematicSvg(positioned);
    assert.equal([...markup.matchAll(/<circle\b[^>]*data-pin-name="D"[^>]*data-pin-terminal="D"/g)].length, 2, provider.id);
    for (const edge of inputs) {
      const branch = display.wireItems.find(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === edge.id);
      assert.equal(branch?.selectionNet ?? branch?.net, edge.net, provider.id);
    }
  }
});

test("a declaration-level primary output can receive disjoint slices on separate contacts", async () => {
  const { design, fullGraph } = graphFrom(`
    module producer(output [3:0] Q); endmodule
    module top(output [7:0] y);
      producer hi(.Q(y[7:4]));
      producer lo(.Q(y[3:0]));
    endmodule`);
  const graph = overview(fullGraph, design);
  const output = graph.nodes.find(node => node.kind === "output");
  assert.equal(graph.nodes.filter(node => node.kind === "output").length, 1);
  assert.equal(output.ref.name, "y");
  assert.deepEqual(graph.edges.map(edge => edge.overviewSummary.bitWidth), [4, 4]);
  assert.equal(new Set(graph.edges.map(edge => edge.targetPin)).size, 2);
  const providers = [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
  for (const provider of providers) {
    const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
    const scene = createNetlistScene(positioned).readDisplayScene();
    const boundary = scene.nodes.find(node => node.id === output.id);
    assert.equal(boundary.portName, "y", provider.id);
    assert.equal(boundary.ports.length, 2, provider.id);
    const outline = boundary.symbolSpec.children.find(shape => shape.attributes.class === "node-shape");
    const contacts = new Set(outline.attributes.points.split(" "));
    assert.ok(boundary.ports.every(port => contacts.has(`${port.x},${port.y}`) && !port.hitEnabled), provider.id);
  }
});

test("primary ports are declaration-level anchors and both measured providers accept their summaries", async () => {
  const source = `
    module child(input [7:0] A, input [3:0] B, input C, output [7:0] Q); endmodule
    module top(input [7:0] a, input c, output [7:0] y);
      wire [7:0] alias_a;
      wire c_buffered;
      assign alias_a = a;
      BUFX1 buf1(.A(c), .Y(c_buffered));
      child u(.A(alias_a), .B(a[7:4]), .C(c_buffered), .Q(y));
    endmodule`;
  for (const connectionMode of ["bus", "bits"]) {
    const { design, fullGraph } = graphFrom(source, { connectionMode });
    const graph = overview(fullGraph, design);
    const from = graph.nodes.find(node => node.ref.name === "a"), to = graph.nodes.find(node => node.ref.name === "y");
    assert.equal(graph.nodes.length, 4);
    assert.equal(from.logicalPorts.length, 8);
    assert.equal(to.busWidth, 8);
    assert.equal(findGraphNodeById(graph, from.logicalPorts[0].id), from);
    for (const [source, target] of [[from.id, "cell:u"], ["cell:u", to.id]]) {
      const edge = connection(graph, source, target, "direct");
      assert.equal(edge.overviewSummary.bitWidth, 8);
      assert.equal(edge.overviewSummary.signalCount, 1);
    }
    if (connectionMode === "bus") {
      const providers = [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
      for (const provider of providers) {
        const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
        assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
        assert.equal(positioned.edges.length, graph.edges.length, provider.id);
        assert.ok(positioned.edges.every(edge => edge.points.length > 1 && edge.overviewSummary), provider.id);
      }
    }
  }
});

test("a primary bus keeps distinct child pins, repeated taps and one bundled vector input", async () => {
  const source = `module child(input A, B, C, input [1:0] pair); endmodule
    module top(input [7:4] data);
      wire alias_bit;
      assign alias_bit = data[5];
      child u(.A(data[6]), .B(alias_bit), .C(data[6]), .pair(data[7:6]));
    endmodule`;
  for (const options of [{ connectionMode: "bus" }, { connectionMode: "bits", showAliases: true },
    { connectionMode: "bus", maximumMaterializedBits: 0 }]) {
    const { design, fullGraph } = graphFrom(source, options);
    freeze(fullGraph);
    const graph = overview(fullGraph, design);
    assert.equal(graph.view.partial, false);
    assert.equal(graph.nodes.length, 2);
    const input = graph.nodes.find(node => node.kind === "input");
    assert.equal(input.label, "data [7:4]");
    assert.equal(input.busWidth, 4);
    assert.equal(graph.view.summaryStats.directEdges, 4);
    assert.equal(new Set(graph.edges.map(edge => edge.routingNet)).size, 1);
    const byPin = new Map(graph.edges.map(edge => [edge.targetPin, edge]));
    for (const [pin, index] of [["A", 6], ["B", 5], ["C", 6]]) {
      const edge = byPin.get(pin);
      assert.equal(edge.source, input.id);
      assert.equal(edge.busWidth, 1);
      assert.equal(edge.overviewSummary.targetPin, pin);
      assert.deepEqual(edge.overviewSummary.signals, [{ id: "data", label: `data[${index}]`, bitWidth: 1 }]);
      assert.equal(edge.label, `[${index}]`);
      assert.deepEqual(findGraphPinSelection(graph, "cell:u", pin).edgeIds, [edge.id]);
    }
    assert.equal(byPin.get("pair").busWidth, 2);
    assert.deepEqual(overview({ ...fullGraph, nodes: shuffled(fullGraph.nodes, 4),
      edges: shuffled(fullGraph.edges, 7) }, design).edges, graph.edges);
    const partial = overview(fullGraph, design, { limits: { maximumSummaryEdges: 2 } });
    assert.equal(partial.edges.length, 2);
    assert.equal(partial.view.truncated, true);
    assert.equal(partial.diagnostics.filter(item => item.operation === "hierarchy.overview" &&
      item.code === "hierarchy.overview-truncated" && item.limit === "maximumSummaryEdges").length, 1);

    if (options.maximumMaterializedBits === 0 || options.connectionMode === "bits") continue;
    for (const provider of [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
      const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
      assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
      const { wireItems } = createNetlistScene(positioned).readDisplayScene();
      assert.ok(wireItems.some(wire => wire.logicalEdgeIds.length === 4 && wire.busWidth === 4), provider.id);
      for (const edge of graph.edges) {
        const branches = wireItems.filter(wire => wire.logicalEdgeIds.length === 1 && wire.primaryEdgeId === edge.id);
        assert.ok(branches.length > 0, provider.id);
        assert.ok(branches.every(wire => wire.selectionNet === edge.net && (wire.busWidth ?? 1) === edge.busWidth), provider.id);
      }
    }
  }
});

test("a vector connected to a scalar child input uses the rightmost actual bit in both projections", () => {
  const source = `module child(input A, B, C); endmodule
    module top(input [4:7] data, input unused);
      child u(.A(data), .B(data[4:5]), .C({2{unused,data[5:6]}}));
    endmodule`;
  for (const options of [{ connectionMode: "bits" }, { connectionMode: "bus", maximumMaterializedBits: 0 }]) {
    const { design, fullGraph } = graphFrom(source, options);
    const graph = overview(fullGraph, design);
    assert.equal(graph.nodes.find(node => node.ref.name === "data").busWidth, 4);
    assert.deepEqual(graph.edges.map(edge => [edge.targetPin, edge.busWidth, edge.overviewSummary.signals[0].label]),
      [["A", 1, "data[7]"], ["B", 1, "data[5]"], ["C", 1, "data[6]"]]);
    const ports = graph.nodes.find(node => node.id === "cell:u").portDescriptors;
    assert.deepEqual(ports.map(port => [port.pin, port.busWidth ?? 1, port.actualWidth]), [["A", 1, 4], ["B", 1, 2], ["C", 1, 6]]);
  }
});

test("scalar taps keep already resized expressions and only the contributing side of a compact Join", () => {
  const source = `module child(input A, B); endmodule
    module producer(output [3:0] Q); endmodule
    module top(input [3:0] a, b);
      wire [7:0] data;
      producer hi(.Q(data[7:4]));
      producer lo(.Q(data[3:0]));
      child u(.A(data), .B(a & b));
    endmodule`;
  for (const options of [{ connectionMode: "bus" }, { connectionMode: "bits" },
    { connectionMode: "bus", maximumMaterializedBits: 0 }]) {
    const { design, fullGraph } = graphFrom(source, options);
    if (options.maximumMaterializedBits === 0) assert.ok(fullGraph.nodes.some(node => node.signalJoin));
    const graph = overview(fullGraph, design);
    assert.equal(graph.view.partial, false);
    assert.equal(graph.edges.length, 3);
    assert.deepEqual(graph.edges.filter(edge => edge.targetPin === "A").map(edge => [edge.source, edge.busWidth]),
      [["cell:lo", 1]]);
    const glue = graph.edges.filter(edge => edge.overviewSummary.targetPin === "B");
    assert.equal(glue.length, 2);
    assert.ok(glue.every(edge => edge.overviewSummary.kind === "glue" && edge.busWidth === 1));
  }
});

test("an escaped child bus pin keeps its canonical drill-down target next to a scalar tap", async () => {
  const { design, fullGraph } = graphFrom(String.raw`
    module child(input [1:0] \A/B , input D); endmodule
    module top(input [3:0] \data/in );
      child u(.\A/B (\data/in [3:2]), .D(\data/in [1]));
    endmodule`, { connectionMode: "bits" });
  const graph = overview(fullGraph, design);
  const tap = graph.edges.find(edge => edge.targetPin === "D");
  assert.equal(tap.overviewSummary.signals[0].label, "\\data/in [1]");
  const positioned = await new MeasuredAnchorLayoutProvider().layoutMeasured(measureNetlistGraph(graph));
  const { nodes, wireItems } = createNetlistScene(positioned).readDisplayScene();
  assert.ok(wireItems.some(wire => wire.primaryEdgeId === tap.id && wire.showLabel && wire.label === "[1]"));
  const node = nodes.find(node => node.id === "cell:u");
  const port = node.ports.find(port => port.pinName === "A/B");
  const step = resolveStepIntoPinTarget(buildModuleConnectivityTemplates(design), { moduleName: "top" }, "u", port.pinName, port.terminalId);
  assert.equal(step.ok, true);
  assert.equal(step.portName, "A/B");
});

test("missing compact range evidence reports one partial result without inventing scalar taps", () => {
  const { design, fullGraph } = graphFrom(`module child(input A, B, C); endmodule
    module top(input [3:0] data, input ready);
      child u(.A(data), .B(data), .C(ready));
    endmodule`, { connectionMode: "bus" });
  const edges = fullGraph.edges.map(edge => edge.signalSpan ? { ...edge, signalSpan: null, busWidth: 4 } : edge);
  const graph = overview({ ...fullGraph, edges }, design);
  assert.deepEqual(graph.edges.map(edge => edge.targetPin), ["C"]);
  assert.equal(graph.view.partial, true);
  const issues = graph.diagnostics.filter(item => item.operation === "hierarchy.overview");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "hierarchy.overview-unresolved");
  assert.equal(issues[0].outcome, "partial-result");
  assert.deepEqual(issues[0].sampleNodeIds, ["cell:u"]);
  assert.equal(overview(fullGraph, design).view.partial, false);
});

test("shared-source Overview summaries route a common tree and each target branch selects its own edge", async () => {
  const { design, fullGraph } = graphFrom(`
    module child(input A, output Q); assign Q = A; endmodule
    module top(input a, output y_left, y_right, y_glue);
      wire buffered;
      child u_left(.A(a), .Q(y_left));
      child u_right(.A(a), .Q(y_right));
      BUFX1 glue(.A(a), .Y(buffered));
      child u_glue(.A(buffered), .Q(y_glue));
    endmodule`);
  const overviewGraph = overview(fullGraph, design);
  const fanout = overviewGraph.edges.filter(edge => edge.source === "input:a");
  assert.equal(fanout.length, 3);
  assert.equal(new Set(fanout.map(edge => edge.net)).size, 3);
  assert.equal(new Set(fanout.map(edge => edge.routingNet)).size, 1);
  const providers = [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
  for (const provider of providers) {
    const positioned = await provider.layoutMeasured(measureNetlistGraph(overviewGraph));
    assert.deepEqual(validateLayoutGraph(positioned), [], provider.id);
    const route = positioned.wireRoutes.find(item => item.sourceNodeId === "input:a");
    assert.deepEqual(new Set(route.logicalEdgeIds), new Set(fanout.map(edge => edge.id)), provider.id);
    assert.ok(route.segments.some(segment => segment.logicalEdgeIds.length > 1), provider.id);

    const display = createNetlistScene(positioned).readDisplayScene();
    const index = getSceneSpatialIndex(display);
    for (const edge of fanout) {
      const branches = display.wireItems.filter(wire => wire.logicalEdgeIds.length === 1 && wire.logicalEdgeIds[0] === edge.id);
      assert.ok(branches.length, `${provider.id} branch for ${edge.target}`);
      assert.ok(branches.every(wire => wire.selectionNet === edge.net && wire.primaryEdgeId === edge.id), provider.id);
      assert.ok(branches.every(wire => Boolean(wire.className?.includes("overview-glue")) === (edge.overviewSummary.kind === "glue")),
        `${provider.id} style for ${edge.target}`);
      assert.ok(branches.some(wire => {
        const [start, end] = wire.points;
        const hit = index.hitTestPoint((start.x + end.x) / 2, (start.y + end.y) / 2, 1);
        return hit?.netName === edge.net && hit.edgeId === edge.id;
      }), `${provider.id} hit for ${edge.target}`);
      const measured = positioned.edges.find(candidate => candidate.id === edge.id);
      assert.deepEqual(branches.filter(wire => wire.showLabel).map(wire => wire.label),
        measured.showLabel === false ? [] : [edge.label], provider.id);
    }
  }
});

test("overview keeps Debug captions separate from unknown definitions and unverified selector interfaces", () => {
  const { design, fullGraph } = graphFrom(`
    module block(input A, output Y); endmodule
    module top(input start,b,s, output pass,opaque,unverified);
      wire data;
      block src(.A(start),.Y(data));
      BUF_X1 ok(.A(data),.Z(pass));
      OP_XYZ mystery(.A(data),.Y(opaque));
      CORE_PMUX pending(.A(data),.B(b),.S(s),.Y(unverified));
    endmodule`, {
    cellConfig: { cells: {}, operatorProfiles: { namespaces: ["OP_"] } },
    graphOverrides: { nodeProperties: {
      "cell:src": { title: "Debug caption" }, "cell:ok": { gateKind: "blackbox" },
      "cell:mystery": { gateKind: "buf" }, "cell:pending": { gateKind: "mux" }
    } }
  });
  assert.equal(fullGraph.nodes.find(node => node.id === "cell:mystery").operatorInfo.recognized, false);
  const graph = overview(fullGraph, design);
  const anchor = graph.nodes.find(node => node.id === "cell:src");
  assert.equal(anchor.title, "Debug caption");
  assert.deepEqual(anchor.navigationTarget, { kind: "unit", id: "block" });
  assert.ok(connection(graph, "cell:src", "output:pass", "glue"));
  assert.ok(!graph.edges.some(edge => ["output:opaque", "output:unverified"].includes(edge.target)));
  assert.deepEqual(graph.diagnostics.find(issue => issue.code === "hierarchy.overview-blackbox").sampleNodeIds, ["cell:mystery"]);
  assert.deepEqual(graph.diagnostics.find(issue => issue.code === "hierarchy.overview-unresolved").sampleNodeIds, ["cell:pending"]);
});

test("defined instance feedback ends at its own anchor and unknown macros cut coverage", () => {
  const { design, fullGraph } = graphFrom(`
    module block(input A, output Y); endmodule
    module top(output z);
      wire feedback, signal, ghost;
      block u(.A(feedback), .Y(signal));
      BUFX1 path(.A(signal), .Y(feedback));
      MYSTERY_MACRO missing(.A(signal), .Y(ghost));
      BUFX1 result(.A(ghost), .Y(z));
    endmodule`);
  const graph = overview(fullGraph, design);
  assert.equal(graph.view.truncated, false);
  assert.equal(graph.view.partial, true);
  assert.deepEqual(graph.diagnostics.find(item => item.code === "hierarchy.overview-blackbox").sampleNodeIds, ["cell:missing"]);
  const feedback = connection(graph, "cell:u", "cell:u", "glue").overviewSummary;
  assert.deepEqual([feedback.minGlueDepth, feedback.maxGlueDepth, feedback.glueCellCount], [1, 1, 1]);
  assert.equal(graph.edges.some(edge => edge.target === "output:z"), false);
});

test("empty designs and domain query entry points retain explicit view contracts", () => {
  const source = `module child(input A); endmodule
    module top(input x); child u(.A(x)); endmodule`;
  const document = netlistFeature.importSource({ name: "overview.v", text: source });
  const result = netlistFeature.queryView(document, { unitId: "top", mode: "hierarchy-overview",
    showPath: { enabled: false, starts: ["not-in-this-view"] } },
    { presentationPolicy: { connectionMode: "bus" }, graphOverrides: { unroutedNets: ["x"] } });
  assert.equal(result.path, null);
  assert.equal(result.visibleGraph.view.mode, "hierarchy-overview");
  assert.ok(connection(result.visibleGraph, "input:x", "cell:u", "direct"));
  assert.equal(result.visibleGraph.busProjection, undefined);
  assert.equal(hierarchyOverviewSubmoduleCount(result.fullGraph), 1);
  assert.equal(queryNetlistView(result.fullGraph, { mode: "search-first" }).visibleGraph.view.submoduleCount, 1);
  const withPath = starts => netlistFeature.queryView(document, { unitId: "top", mode: "hierarchy-overview",
    showPath: { enabled: true, starts } });
  assert.throws(() => withPath(["not-in-this-view"]), { code: "show-path.stale-endpoint" });
  const active = withPath(["input:x"]);
  assert.ok(active.path.nodeIds.has("input:x"));
  assert.notEqual(active.visibleGraph.view?.mode, "hierarchy-overview");
  assert.ok(active.visibleGraph.edges.every(edge => !edge.overviewSummary));

  const empty = netlistFeature.queryView(document, { unitId: "child", mode: "hierarchy-overview" }).visibleGraph;
  assert.equal(empty.emptyReason, "no-submodules");
  assert.equal(empty.view.partial, false);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);
  assert.equal(empty.diagnostics.some(item => item.operation === "hierarchy.overview"), false);
});
