import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { createNetlistScene, createProgressiveSchematicRenderPlan, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { buildNodePorts, getConnectionPoint, measureNode } from "../../src/layout/nodeGeometry.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createSchematicScene } from "../../src/render/svgRenderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { renderSvgScene, serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";
import { renderSvgSceneIntoMount } from "../../src/render/progressiveSvgRenderer.js";

const branch = (pin, width, direction) => ({ pin, busWidth: width, direction, side: direction === "input" ? "left" : "right" });
const providers = () => [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
function wiringGraph() {
  return { moduleName: "bus_wiring", moduleDisplayName: "Bus wiring", nodes: [
    { id: "source", kind: "input", label: "a [12:0]", busWidth: 13 },
    { id: "split", kind: "wiring", gateKind: "split", title: "Split", label: "Split", busWidth: 13,
      portDescriptors: [branch("in", 13, "input"), branch("1", 8, "output"), branch("2", 4, "output"), branch("3", 1, "output")] },
    { id: "join", kind: "wiring", gateKind: "join", title: "Join", label: "Join", busWidth: 13,
      portDescriptors: [branch("1", 8, "input"), branch("2", 4, "input"), branch("3", 1, "input"), branch("out", 13, "output")] },
    { id: "target", kind: "output", label: "y [12:0]", busWidth: 13 }
  ], edges: [
    { id: "input", source: "source", target: "split", targetPin: "in", net: "a", label: "a[12:0]", busWidth: 13 },
    ...[[8, "a[12:5]"], [4, "a[4:1]"], [1, "a[0]"]].map(([width, label], index) => ({
      id: "part" + index, source: "split", sourcePin: String(index + 1), target: "join", targetPin: String(index + 1),
      net: "part" + index, label, busWidth: width
    })),
    { id: "output", source: "join", sourcePin: "out", target: "target", net: "y", label: "y[12:0]", busWidth: 13 }
  ] };
}
function simpleGraph(width = 8, label = "a[7:0]") {
  const nodes = [
    { id: "source", kind: "input", label: "a", x: 10, y: 30, width: 92, height: 28, busWidth: width },
    { id: "target", kind: "output", label: "y", x: 310, y: 26, width: 92, height: 36, busWidth: width }
  ];
  const edges = [{ id: "wire", source: "source", target: "target", net: "a", label, busWidth: width,
    points: [{ x: 102, y: 44 }, { x: 310, y: 44 }], labelPoint: { x: 200, y: 38 }, showLabel: true }];
  return { moduleName: "simple", nodes, edges, width: 450, height: 140, layoutProvider: "native-layered" };
}
const geometry = graph => ({ nodes: graph.nodes.map(({ id, x, y, width, height, ports }) => ({ id, x, y, width, height, ports })).sort((a, b) => a.id.localeCompare(b.id)),
  edges: graph.edges.map(({ id, points }) => ({ id, points })).sort((a, b) => a.id.localeCompare(b.id)) });

test("Split/Join measurements reserve real pin pitch and retain compact widths through both active providers", async () => {
  for (const provider of providers()) {
    const source = wiringGraph(), before = structuredClone(source);
    const result = await provider.layoutMeasured(measureNetlistGraph(source));
    assert.equal(result.layoutStatus, "routed", provider.id);
    assert.equal(result.validationMetrics.total, 0, provider.id);
    assert.deepEqual(source, before);
    const byId = new Map(result.nodes.map(node => [node.id, node]));
    for (const id of ["split", "join"]) {
      const node = byId.get(id);
      assert.equal(node.height, 144);
      assert.equal(node.ports.length, 4);
      const multiple = node.ports.filter(port => port.side === (id === "split" ? "right" : "left"));
      assert.deepEqual(multiple.map(port => port.busWidth), [8, 4, 1]);
      assert.equal(multiple[1].y - multiple[0].y, 36);
      assert.equal(multiple[2].y - multiple[1].y, 36);
      assert.ok(multiple.every(port => port.y > 18 && port.y < node.height));
    }
    for (const edge of result.edges) {
      assert.deepEqual(edge.points[0], getConnectionPoint(byId.get(edge.source), edge.sourcePin, "source"));
      assert.deepEqual(edge.points.at(-1), getConnectionPoint(byId.get(edge.target), edge.targetPin, "target"));
    }
    const permuted = { ...source, nodes: source.nodes.toReversed(), edges: source.edges.toReversed() };
    assert.deepEqual(geometry(await provider.layoutMeasured(measureNetlistGraph(permuted))), geometry(result));
    const scene = createNetlistScene(result), original = structuredClone(result);
    for (const group of scene.readEdges(0, scene.edgeCount)) {
      const edge = result.edges.find(edge => edge.id === group.attributes["data-edge-id"]);
      if (edge.busWidth > 1) {
        assert.equal(group.attributes["data-bus-width"], edge.busWidth);
        assert.equal(group.attributes.style, "--wire-width:3px");
        assert.match(group.attributes["aria-label"], new RegExp(edge.busWidth + "-bit bus"));
      } else assert.equal(group.attributes["data-bus-width"], undefined);
    }
    const svg = renderSvgScene(scene);
    assert.match(svg, /class="node wiring split"/);
    assert.match(svg, /class="node wiring join"/);
    assert.match(svg, />in \[13\]<\/text>/);
    assert.match(svg, />1 \[8\]<\/text>/);
    assert.match(svg, /aria-label="Split; 13-bit bus"/);
    assert.deepEqual(result, original);
  }
});

test("projected bus taps use their measured contacts, safe labels and compact SVG rails", async () => {
  const graph = wiringGraph();
  graph.nodes[1].busAdapter = { nodeId: "source", pin: "a", commonPin: "in", taps: [
    { pin: "1", signalLabel: 'a<unsafe>"&[12:5]', rangeLabel: "[12:5]" },
    { pin: "2", signalLabel: "a[4:1]", rangeLabel: "[4:1]" },
    { pin: "3", signalLabel: "a[0]", rangeLabel: "[0]" }
  ] };
  graph.nodes[2].busAdapter = { nodeId: "target", pin: "y", commonPin: "out", taps: [
    { pin: "1" }, { pin: "2" }, { pin: "3" }
  ] };
  for (const provider of providers()) {
    const positioned = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.equal(positioned.validationMetrics.total, 0, provider.id);
    const split = positioned.nodes.find(node => node.id === "split");
    const join = positioned.nodes.find(node => node.id === "join");
    assert.ok(split.width < 60 && split.height < 90);
    assert.ok(join.width < 30 && join.height < 45);
    const glyph = createNetlistNodePrimitive(split);
    assert.ok(glyph.children.some(item => item.tag === "path" && item.attributes.class === "node-shape"));
    const taps = glyph.children.filter(item => Object.hasOwn(item.attributes || {}, "data-tap-pin"));
    assert.deepEqual(taps.map(item => item.attributes["data-tap-range"]), ["[12:5]", "[4:1]", "[0]"]);
    for (const tap of taps) {
      const contact = getConnectionPoint(split, tap.attributes["data-tap-pin"], "source");
      const lead = tap.children.find(item => item.tag === "line");
      const junction = tap.children.find(item => item.attributes?.class === "bus-adapter-junction");
      const round = value => Math.round(value * 10) / 10;
      assert.deepEqual([lead.attributes.x2, lead.attributes.y2], [round(contact.x), round(contact.y)]);
      assert.equal(junction.attributes.r, 3.6);
    }
    const svg = renderSchematicSvg(positioned);
    assert.match(svg, /<title>a&lt;unsafe&gt;"&amp;\[12:5\]<\/title>/);
    assert.match(createStandaloneSvg(svg), /class="bus-tap-label"/);
    const plan = createProgressiveSchematicRenderPlan(positioned);
    assert.equal(plan.renderNodes(1, 2).join(""), serializeSvgPrimitive(glyph));
  }
});

test("Buses joins a four-bit pin assembled entirely from scalar nets", async () => {
  const config = await readFile(new URL("../fixtures/multibit/p8_selector_cell_config.json", import.meta.url), "utf8");
  const cellConfig = parseCellConfig(config);
  const [module] = parseVerilog(`
    module top(input a,b,c,d,s0,s1,s2,s3,output y);
      DEMO_VECTOR_SELECTOR u(.D0(a),.D1(b),.D2(c),.D3(d),.SEL({s3,s2,s1,s0}),.Y(y));
    endmodule
  `).modules;
  for (const layoutProvider of providers()) {
    const { fullGraph, graph } = await buildModuleWorkspace({
      module, cellConfig, layoutProvider, presentationPolicy: { connectionMode: "bus", gateSymbolMode: "conventional" }
    });
    assert.ok(fullGraph.edges.every(edge => !edge.signalSpan));
    assert.equal(graph.validationMetrics.total, 0, layoutProvider.id);
    const selector = graph.nodes.find(node => node.id === "cell:u");
    const selectPorts = selector.ports.filter(port => port.role === "select");
    assert.deepEqual(selectPorts.map(port => [port.pin, port.busWidth, port.side]), [["SEL", 4, "top"]]);
    const join = graph.nodes.find(node => node.gateKind === "join" && node.busAdapter?.nodeId === selector.id);
    assert.ok(join);
    assert.deepEqual(join.busAdapter.taps.map(tap => tap.signalLabel), ["s3", "s2", "s1", "s0"]);
    for (const tap of join.busAdapter.taps) {
      assert.ok(graph.edges.some(edge => edge.target === join.id && edge.targetPin === tap.pin && edge.net === tap.signalLabel));
    }
    const trunk = graph.edges.find(edge => edge.source === join.id && edge.target === selector.id && edge.targetPin === "SEL");
    assert.equal(trunk.busWidth, 4);
    assert.deepEqual(trunk.points.at(-1), getConnectionPoint(selector, "SEL", "target"));
  }
  const scalar = simpleGraph(1, "a");
  assert.equal(projectNetlistBuses(scalar), scalar);
});

test("large whole buses remain one edge and two nodes at AL and ELK measurement/layout/Scene boundaries", async () => {
  for (const provider of providers()) {
    const graph = wiringGraph();
    graph.nodes = [graph.nodes[0], graph.nodes.at(-1)].map(node => ({ ...node, busWidth: 65536 }));
    graph.edges = [{ id: "huge", source: "source", target: "target", net: "huge", label: "huge[65535:0]", busWidth: 65536 }];
    const result = await provider.layoutMeasured(measureNetlistGraph(graph));
    assert.equal(result.validationMetrics.total, 0);
    assert.equal(result.nodes.length, 2);
    assert.equal(result.edges.length, 1);
    assert.equal(result.nodes[0].ports.length, 1);
    assert.equal(result.nodes[0].ports[0].busWidth, 65536);
    const scene = createNetlistScene(result);
    assert.ok(scene.edgeCount < 8);
    assert.match(renderSvgScene(scene), /65536-bit bus/);
  }
});

test("wire appearance follows logical membership into physical routes without changing hit paths or labels", () => {
  for (const physical of [false, true]) {
    const graph = simpleGraph();
    if (physical) graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
    const before = structuredClone(graph), scene = createNetlistScene(graph), group = scene.readEdges(0, 1)[0];
    assert.equal(group.attributes["data-edge-id"], "wire");
    assert.equal(group.attributes["data-edge-ids"], "wire");
    assert.equal(group.attributes["data-bus-width"], 8);
    const hit = group.children.find(child => child.attributes?.class === "wire-hit-area");
    assert.equal(hit.attributes.d, "M 102 44 L 310 44");
    assert.equal(hit.attributes["pointer-events"], "stroke");
    assert.match(renderSvgScene(scene), /a\[7:0\]<\/text>/);
    assert.deepEqual(graph, before);
    graph.edges[0].showLabel = false;
    if (physical) graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
    const hidden = renderSchematicSvg(graph);
    assert.match(hidden, /<title>a\[7:0\]; 8-bit bus<\/title>/);
    assert.doesNotMatch(hidden, /class="wire-label"/);
  }
});

test("shared source bus segments and exclusive destination branches expose exact hit identities", () => {
  const graph = simpleGraph();
  const sourceBusNet = "a,wide<&>[7:0]", sourceBusLabel = String.raw`\a,wide<&> [7:0]`;
  const branch = (id, net, y) => ({
    id, source: "source", target: id, sourceBusNet, net, connectionLabel: net, label: sourceBusLabel, busWidth: 8,
    routingNet: sourceBusNet, showLabel: true,
    points: [{ x: 102, y: 44 }, { x: 182, y: 44 }, { x: 182, y }, { x: 310, y }]
  });
  graph.edges = [branch("edge,one", "y[15:8]", 24), branch("edge:two", "y[7:0]", 64)];
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  assert.equal(graph.wireRoutes.length, 1);
  const before = structuredClone(graph);
  const scene = createNetlistScene(graph), groups = scene.readEdges(0, scene.edgeCount);
  const shared = groups.filter(group => group.attributes["data-net"] === sourceBusNet);
  assert.equal(shared.length, 1);
  assert.deepEqual(JSON.parse(shared[0].attributes["data-shared-edge-ids"]), ["edge,one", "edge:two"]);
  assert.equal(shared[0].attributes["aria-label"], `${sourceBusLabel}; 8-bit bus`);
  for (const edge of graph.edges) {
    const exclusive = groups.filter(group => group.attributes["data-net"] === edge.net);
    assert.ok(exclusive.length);
    assert.ok(exclusive.every(group => group.attributes["data-edge-id"] === edge.id));
    assert.ok(exclusive.every(group => !group.attributes["data-shared-edge-ids"]));
  }
  const svg = renderSvgScene(scene);
  assert.match(svg, /class="wire-label"[^>]*>\\a,wide&lt;&amp;&gt; \[7:0\]<\/text>/);
  assert.ok(groups.some(group => group.children.some(child => child.attributes["data-wire-hit-net"] === sourceBusNet &&
    child.attributes.class === "wire-label")));
  assert.match(svg, /data-shared-edge-ids="\[&quot;edge,one&quot;,&quot;edge:two&quot;\]"/);
  assert.deepEqual(graph, before);

  const legacy = createNetlistScene({ ...graph,
    wireRoutes: graph.wireRoutes.map(route => ({ ...route, segmentHitMembership: false })) });
  assert.ok(legacy.readEdges(0, legacy.edgeCount).every(group =>
    group.attributes["data-net"] === graph.wireRoutes[0].net && !group.attributes["data-shared-edge-ids"]));
});

test("generic renderer consumes neutral appearance without consulting Netlist fields", () => {
  const graph = simpleGraph();
  const plain = createSchematicScene(graph, { createNodePrimitive: createNetlistNodePrimitive });
  assert.equal(plain.readEdges(0, 1)[0].attributes.style, undefined);
  const neutral = createSchematicScene(graph, { createNodePrimitive: createNetlistNodePrimitive,
    createWireAppearance: () => ({ strokeWidth: 4, className: "custom-line", ariaLabel: "custom connection" }) });
  const edge = neutral.readEdges(0, 1)[0];
  assert.equal(edge.attributes.style, "--wire-width:4px");
  assert.equal(edge.attributes.class, "edge custom-line");
  assert.equal(edge.attributes["aria-label"], "custom connection");
  const error = new Error("appearance failed");
  assert.throws(() => createSchematicScene(graph, { createNodePrimitive: createNetlistNodePrimitive,
    createWireAppearance: () => { throw error; } }), actual => actual === error);
});

test("mixed or unresolved physical membership cannot certify a bus width", () => {
  for (const width of [1, null]) {
    const graph = simpleGraph();
    graph.edges.push({ ...graph.edges[0], id: "other", busWidth: width });
    graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
    const scene = createNetlistScene(graph);
    assert.ok(scene.readEdges(0, scene.edgeCount).every(group => group.attributes["data-bus-width"] === undefined));
  }
});

test("bus labels, accessibility, progressive plans and standalone SVG share escaped completed markup", async () => {
  const graph = simpleGraph(8, 'a<unsafe>"&[7:0]');
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  const synchronous = renderSchematicSvg(graph), plan = createProgressiveSchematicRenderPlan(graph);
  const planned = plan.openSvg + Array.from({ length: plan.edgeCount }, (_, index) => plan.renderEdges(index, index + 1).join("")).join("") +
    plan.betweenGroups + Array.from({ length: plan.nodeCount }, (_, index) => plan.renderNodes(index, index + 1).join("")).join("") + plan.closeSvg;
  assert.equal(planned, synchronous);
  assert.match(synchronous, /aria-label="a&lt;unsafe&gt;&quot;&amp;\[7:0\]; 8-bit bus"/);
  assert.doesNotMatch(synchronous, /<unsafe>/);
  const exported = createStandaloneSvg(synchronous);
  assert.match(exported, /--wire-width:3px/);
  assert.match(exported, /stroke-width: var\(--wire-width, 1\.6px\)/);
  assert.match(exported, /max\(2\.6px, var\(--wire-width, 1\.6px\)\)/);
  assert.match(exported, /max\(2\.2px, var\(--wire-width, 1\.6px\)\)/);
  const css = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  assert.match(css, /stroke-width: var\(--wire-width, 1\.6px\)/);
  const insertions = [];
  const mount = { innerHTML: "", querySelector: selector => ({ insertAdjacentHTML(position, html) { insertions.push({ selector, html }); } }) };
  const result = await renderSvgSceneIntoMount(mount, createNetlistScene(graph), { threshold: 1, batchSize: 1 });
  assert.equal(result.cancelled, false);
  assert.equal(insertions.filter(item => item.selector === ".edges").map(item => item.html).join(""), plan.renderEdges(0, plan.edgeCount).join(""));
});

test("bus marker metadata survives Adjust reflow and scalar appearance remains unchanged", async () => {
  const graph = wiringGraph();
  const automatic = await providers()[0].layoutMeasured(measureNetlistGraph(graph));
  const split = automatic.nodes.find(node => node.id === "split");
  const before = structuredClone(automatic);
  const adjusted = applyPositionedOverrides(automatic, { nodeSizes: new Map([["split", { width: split.width + 20, height: split.height + 36 }]]) });
  const resized = adjusted.nodes.find(node => node.id === "split");
  assert.deepEqual(resized.ports.map(port => port.busWidth), split.ports.map(port => port.busWidth));
  assert.deepEqual(automatic, before);
  assert.match(renderSchematicSvg(adjusted), /data-bus-width="13"/);
  const scalar = simpleGraph(1), netlist = renderSchematicSvg(scalar);
  const generic = renderSvgScene(createSchematicScene(scalar, { createNodePrimitive: createNetlistNodePrimitive,
    getNodePaintBounds: getNetlistNodePaintBounds, useWorldBounds: true }));
  assert.equal(netlist, generic);
  for (const bad of [0, -1, NaN, Infinity, "8"]) {
    const group = createNetlistScene(simpleGraph(bad)).readEdges(0, 1)[0];
    assert.equal(group.attributes.style, undefined);
  }
  const node = graph.nodes[1], measured = measureNode(node);
  assert.equal(buildNodePorts(node, measured).length, 4);
  assert.match(serializeSvgPrimitive(createNetlistNodePrimitive({ ...node, ...measured, x: 0, y: 0, ports: buildNodePorts(node, measured) })), /1 \[8\]/);
  const long = { ...node, portDescriptors: node.portDescriptors.map(port => ({ ...port, pin: port.pin + "x".repeat(80) })) };
  const size = measureNode(long);
  const primitive = createNetlistNodePrimitive({ ...long, ...size, x: 0, y: 0, ports: buildNodePorts(long, size) });
  const labels = primitive.children.filter(item => item.attributes?.class === "pin-label");
  assert.ok(labels.filter(item => item.children[0].value.endsWith("[8]") || item.children[0].value.endsWith("[13]")).every(item => item.attributes.textLength <= size.width / 2));
});
