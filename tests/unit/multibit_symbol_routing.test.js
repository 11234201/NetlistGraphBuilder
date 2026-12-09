import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { measureNetlistGraph } from "../../src/domains/netlist/measure_graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { getNetlistSymbolGeometryKey, resolveNetlistNodeSymbol } from "../../src/domains/netlist/netlist_symbol_strategy.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getConnectionPoint, measureNode } from "../../src/layout/nodeGeometry.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";

const modes = ["rectangle", "conventional"];
const fixture = file => readFile(new URL(`../fixtures/multibit/${file}`, import.meta.url), "utf8");
const configuredMux = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {
  OP_MUX: { gateKind: "MUX", pins: { A: "input", B: "input", SEL: "input", Y: "output" } }
} });
const node = (graph, id) => graph.nodes.find(entry => entry.id === id);
const policy = gateSymbolMode => ({ gateSymbolMode });
const round = value => Math.round(value * 10) / 10;

function graphFor(source, options = {}) {
  const { modules } = parseVerilog(source);
  return buildWorkspaceGraph(modules[0], { moduleLibrary: modules, ...options });
}

function display(graph, gateSymbolMode) {
  const scene = createNetlistScene(graph, { presentationPolicy: policy(gateSymbolMode) });
  return { scene, svg: renderSvgScene(scene), byNode: id =>
    scene.readNodes(0, scene.nodeCount).find(item => item.attributes["data-node-id"] === id) };
}

function assertPinContact(graph, presentation, nodeId, pin, side) {
  const target = node(graph, nodeId);
  const measured = target.ports.find(port => port.pin === pin);
  assert.equal(measured.side, side);
  const contact = getConnectionPoint(target, pin, "target");
  const edges = graph.edges.filter(edge => edge.target === nodeId && edge.targetPin === pin);
  assert.equal(edges.length, 1, `${nodeId}.${pin}`);
  const { points } = edges[0];
  const end = points.at(-1);
  // ELK can add the frame offset in a different order from getConnectionPoint.
  const sameCoordinate = (a, b) => Math.abs(a - b) < 1e-9;
  assert.ok(sameCoordinate(end.x, contact.x) && sameCoordinate(end.y, contact.y));
  const approach = points.findLast(point => !sameCoordinate(point.x, contact.x) || !sameCoordinate(point.y, contact.y));
  if (side === "top") {
    assert.ok(sameCoordinate(approach.x, contact.x));
    assert.ok(approach.y < contact.y);
  } else {
    assert.ok(sameCoordinate(approach.y, contact.y));
    assert.ok(approach.x < contact.x);
  }
  const marker = presentation.byNode(nodeId).children.find(item => item.attributes?.["data-pin"] === pin);
  assert.equal(marker.attributes["data-pin-side"], side);
  assert.deepEqual([marker.attributes.cx, marker.attributes.cy], [round(contact.x), round(contact.y)]);
  const routeId = graph.wireRoutes?.find(route => route.logicalEdgeIds.includes(edges[0].id))?.id;
  assert.ok(presentation.scene.readEdges(0, presentation.scene.edgeCount).some(group =>
    (group.attributes["data-edge-id"] === edges[0].id || routeId && group.attributes["data-wire-route-id"] === routeId) &&
    group.children.some(item => item.attributes?.class === "wire-hit-area" &&
      item.attributes.d.split(/[ML] /).slice(1).map(point => point.trim()).includes(`${round(contact.x)} ${round(contact.y)}`))));
}

function geometry(graph) {
  const byId = (a, b) => a.id.localeCompare(b.id);
  return {
    nodes: graph.nodes.map(({ id, x, y, width, height, ports }) => ({ id, x, y, width, height, ports })).sort(byId),
    edges: graph.edges.map(({ id, points }) => ({ id, points })).sort(byId)
  };
}

async function position(provider, graph, gateSymbolMode) {
  const measured = measureNetlistGraph(graph, { presentationPolicy: policy(gateSymbolMode) });
  const positioned = await provider.layoutMeasured(measured);
  assert.equal(positioned.layoutProvider, provider.id);
  assert.deepEqual(validateLayoutGraph(positioned, { checkBounds: true }), [], provider.id);
  assert.equal(positioned.layoutStatus, "routed");
  return positioned;
}

const providers = [new MeasuredAnchorLayoutProvider(), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })];
for (const provider of providers) {
  test(`${provider.id} draws verified scalar RTL bitwise expressions as conventional gates without moving terminals`, async () => {
    for (const [operator, family] of [["&", "AND"], ["|", "OR"], ["^", "XOR"]]) {
      const source = projectNetlistBuses(graphFor(`module m(input a,b,output y); assign y=a${operator}b; endmodule`));
      const expression = source.nodes.find(item => item.operatorInfo?.origin === "expression");
      assert.equal(resolveNetlistNodeSymbol({ ...expression, hasExplicitTitle: true }, "conventional").shape, "rectangle");
      assert.equal(resolveNetlistNodeSymbol({ ...expression, hasExplicitLabel: true }, "conventional").shape, "rectangle");
      const before = JSON.stringify(source);
      const rectangle = await position(provider, source, "rectangle");
      const conventional = await position(provider, source, "conventional");
      assert.deepEqual(geometry(conventional), geometry(rectangle));
      assert.equal(getNetlistSymbolGeometryKey(source, policy("rectangle")),
        getNetlistSymbolGeometryKey(source, policy("conventional")));
      const primitive = display(conventional, "conventional").byNode(expression.id);
      assert.equal(primitive.attributes["data-operator-family"], family);
      assert.equal(primitive.attributes["data-symbol-shape"], "gate");
      assert.match(primitive.attributes.class, /gate-conventional/);
      assert.ok(primitive.children.some(item => item.attributes?.class === "node-shape" && item.tag === "path") ||
        primitive.children.some(item => item.children?.some(child => child.attributes?.class === "node-shape" && child.tag === "path")));
      assert.equal(display(rectangle, "rectangle").byNode(expression.id).attributes["data-symbol-shape"], "rectangle");
      for (const pin of ["A", "B"]) assertPinContact(conventional, display(conventional, "conventional"), expression.id, pin, "left");
      assert.equal(JSON.stringify(source), before);
    }
  });

  test(`${provider.id} draws and routes known u3/u5 selectors to the top in both modes`, async () => {
    const config = parseCellConfig(await fixture("01_vector_mux_cell_config.json"));
    const source = graphFor(await fixture("01_vector_mux.v"), { cellConfig: config });
    const buses = projectNetlistBuses(source);
    const before = JSON.stringify(buses);
    const positions = [];
    for (const mode of modes) {
      const graph = await position(provider, buses, mode);
      positions.push(graph);
      const presentation = display(graph, mode);
      for (const id of ["cell:u3", "cell:u5"]) {
        assert.equal(presentation.byNode(id).attributes["data-symbol-shape"], "trapezoid");
        assertPinContact(graph, presentation, id, "S", "top");
      }
      assert.match(presentation.svg, />w12\[1:0\]<\/text>/);
      assert.match(createStandaloneSvg(presentation.svg), /data-pin="S" data-pin-side="top"/);
    }
    assert.deepEqual(geometry(positions[0]), geometry(positions[1]));
    assert.equal(getNetlistSymbolGeometryKey(buses, policy("rectangle")), getNetlistSymbolGeometryKey(buses, policy("conventional")));
    assert.equal(JSON.stringify(buses), before);
    assert.ok(source.edges.some(edge => edge.net === "w12[1]" && edge.target === "cell:u3" && edge.targetPin === "B{1}"));
    assert.ok(source.edges.some(edge => edge.net === "w12[0]" && edge.target === "cell:q2_reg" && edge.targetPin === "next_state"));
    assert.ok(source.edges.some(edge => edge.net === "sig" && edge.target === "cell:u3" && edge.targetPin === "B{0}"));
  });

  test(`${provider.id} remeasures ordinary and RTL MUX anchors and keeps them through Adjust`, async () => {
    const candidates = [
      [graphFor("module t(input a,b,s,output y); OP_MUX u(.A(a),.B(b),.SEL(s),.Y(y)); endmodule",
        { cellConfig: configuredMux }), "SEL"],
      [graphFor("module t(input a,b,s,output y); assign y=s?b:a; endmodule"), "S"]
    ];
    for (const [source, pin] of candidates) {
      const buses = projectNetlistBuses(source);
      const id = buses.nodes.find(node => node.operatorInfo?.family === "MUX").id;
      assert.notEqual(getNetlistSymbolGeometryKey(buses, policy("rectangle")), getNetlistSymbolGeometryKey(buses, policy("conventional")));
      for (const mode of modes) {
        const side = mode === "rectangle" ? "left" : "top";
        const shape = mode === "rectangle" ? "rectangle" : "trapezoid";
        const graph = await position(provider, buses, mode);
        const presentation = display(graph, mode);
        assert.equal(presentation.byNode(id).attributes["data-symbol-shape"], shape);
        assertPinContact(graph, presentation, id, pin, side);
        const permuted = { ...buses, nodes: buses.nodes.toReversed(), edges: buses.edges.toReversed() };
        assert.deepEqual(geometry(await position(provider, permuted, mode)), geometry(graph));
        const target = node(graph, id);
        const moved = applyPositionedOverrides(graph, {
          nodePositions: new Map([[id, { x: target.x + 45, y: target.y + 104 }]]),
          nodeSizes: new Map([[id, { width: target.width + 12, height: target.height + 8 }]])
        });
        assert.equal(moved.layoutStatus, "routed");
        assert.deepEqual(validateLayoutGraph(moved), []);
        assertPinContact(moved, display(moved, mode), id, pin, side);
        assertPinContact(graph, display(graph, mode === "rectangle" ? "conventional" : "rectangle"), id, pin, side);
      }
    }
  });

  test(`${provider.id} draws actual vector and independent select terminals`, async () => {
    const cellConfig = parseCellConfig(await fixture("p8_selector_cell_config.json"));
    const source = await fixture("p8_selectors.v");
    const buses = projectNetlistBuses(graphFor(source, { cellConfig }));
    const permuted = projectNetlistBuses(graphFor(source.replace(".S0(s0), .S1(s1)", ".S1(s1), .S0(s0)")
      .replace(".D0(a), .D1(b), .D2(c), .D3(d)", ".D2(c), .D0(a), .D3(d), .D1(b)"), { cellConfig }));
    for (const mode of modes) {
      const graph = await position(provider, buses, mode);
      const presentation = display(graph, mode);
      const reordered = measureNetlistGraph(permuted, { presentationPolicy: policy(mode) });
      for (const [id, encoding, selects] of [
        ["cell:vector_select", "one-hot", [["SEL", 4]]],
        ["cell:pin_select", "priority", [["S0", 1], ["S1", 1]]]
      ]) {
        assert.equal(presentation.byNode(id).attributes["data-symbol-shape"], "trapezoid");
        const symbol = node(graph, id);
        assert.equal(symbol.operatorInfo.properties.selectEncoding.value, encoding);
        assert.deepEqual(reordered.measurements.nodes.get(id).ports, symbol.ports);
        const terminals = symbol.ports.filter(port => port.side === "top");
        assert.deepEqual(terminals.map(port => [port.pin, port.busWidth ?? 1]), selects);
        for (const [pin] of selects) assertPinContact(graph, presentation, id, pin, "top");
      }
      assert.match(presentation.svg, />sel\[3:0\]<\/text>/);
    }
  });
}

test("arithmetic circles keep only their notation and route declared bus labels and widths", async () => {
  const cases = [
    ["assign y=a+b;", "+", "31:0", 32], ["assign y=a+b;", "+", "32:0", 33],
    ["assign y=a-b;", "−", "31:0", 32], ["assign y=a*b;", "×", "31:0", 32],
    ["assign y=a/b;", "/", "31:0", 32], ["assign y=a%b;", "%", "31:0", 32],
    ["assign y=a**b;", "**", "31:0", 32], ["assign y=a<=b;", "≤", null, 1],
    ["ADD_UNS_OP u(.A(a),.B(b),.Z(y));", "+", "31:0", 32]
  ];
  for (const [body, notation, resultRange, width] of cases) {
    const buses = projectNetlistBuses(graphFor(`module t(input [31:0] a,b,output ${resultRange ? `[${resultRange}]` : ""} y); ${body} endmodule`));
    const id = buses.nodes.find(node => node.operatorInfo?.family).id;
    for (const mode of modes) {
      const graph = await position(providers[0], buses, mode);
      const presentation = display(graph, mode);
      const glyph = presentation.byNode(id);
      assert.equal(glyph.attributes["data-symbol-shape"], "circle");
      assert.deepEqual(glyph.children.filter(item => item.tag === "text").map(item => item.children[0].value), [notation]);
      assert.ok(node(graph, id).width <= 48);
      const labels = new Map(graph.edges.map(edge => [edge.label, edge.busWidth ?? 1]));
      assert.equal(labels.get("a[31:0]"), 32);
      assert.equal(labels.get("b[31:0]"), 32);
      assert.equal(labels.get(resultRange ? `y[${resultRange}]` : "y"), width);
      for (const [label, bits] of labels) if (bits > 1) {
        assert.ok(presentation.scene.readEdges(0, presentation.scene.edgeCount).some(group =>
          group.attributes["data-bus-width"] === bits && group.children.some(item =>
            item.attributes?.class === "wire-label" && item.children[0].value === label)));
      }
    }
  }
});

test("modulo and power keep their rectangle fallback when width evidence is missing", () => {
  for (const [operator, family] of [["%", "MOD"], ["**", "POW"]]) {
    const graph = graphFor(`module t(input [7:0] a,b,output [7:0] y); assign y=a${operator}b; endmodule`);
    const expression = graph.nodes.find(node => node.operatorInfo?.family === family);
    assert.ok(expression);
    for (const mode of modes) {
      assert.equal(resolveNetlistNodeSymbol(expression, mode).shape, "circle");
      const uncertain = { ...expression, operatorInfo: { ...expression.operatorInfo, widthStatus: "unknown" } };
      assert.equal(resolveNetlistNodeSymbol(uncertain, mode).shape, "rectangle");
    }
  }
});

test("manual arithmetic title keeps legacy measured width and readable SVG in both symbol modes", async () => {
  const title = "CUSTOM_ARITHMETIC_STAGE";
  const verilog = "module t(input [31:0] a,b,output [31:0] y); ADD_UNS_OP u(.A(a),.B(b),.Z(y)); endmodule";
  const base = projectNetlistBuses(graphFor(verilog));
  const buses = projectNetlistBuses(graphFor(verilog, {
    graphOverrides: { nodeProperties: { "cell:u": { title } } }
  }));
  const before = JSON.stringify(buses);
  assert.equal(resolveNetlistNodeSymbol(node(base, "cell:u")).shape, "circle");
  assert.equal(node(buses, "cell:u").hasExplicitTitle, true);
  const legacyWidth = measureNode(node(buses, "cell:u")).width;
  assert.ok(legacyWidth > 180);

  for (const provider of providers) for (const mode of modes) {
    const graph = await position(provider, buses, mode);
    const target = node(graph, "cell:u");
    const presentation = display(graph, mode);
    const glyph = presentation.byNode(target.id);
    const caption = glyph.children.find(item => item.attributes?.class === "gate-kind");
    assert.equal(target.width, legacyWidth);
    assert.equal(glyph.attributes["data-symbol-shape"], "rectangle");
    assert.equal(caption.children[0].value, title);
    assert.equal(caption.attributes.textLength, undefined);
    assert.match(glyph.attributes["aria-label"], /CUSTOM_ARITHMETIC_STAGE/);
    assert.equal(glyph.children.filter(item => item.tag === "title").length, 1);
    assert.match(glyph.children.find(item => item.tag === "title").children[0].value, /ADD_UNS_OP.*CUSTOM_ARITHMETIC_STAGE/);
    assert.match(createStandaloneSvg(presentation.svg), /<title>[^<]*CUSTOM_ARITHMETIC_STAGE/);
    assert.equal(JSON.stringify(buses), before);
  }

  const longTitle = `${title} <ALU & BUS> ${"X".repeat(160)}`;
  const longBuses = projectNetlistBuses(graphFor(verilog, {
    graphOverrides: { nodeProperties: { "cell:u": { title: longTitle } } }
  }));
  const longGraph = await position(providers[0], longBuses, modes[0]);
  const longPresentation = display(longGraph, modes[0]);
  const longGlyph = longPresentation.byNode("cell:u");
  const longCaption = longGlyph.children.find(item => item.attributes?.class === "gate-kind");
  assert.ok(longCaption.children[0].value.endsWith("…"));
  assert.ok(longGlyph.attributes["aria-label"].includes(longTitle));
  assert.ok(longGlyph.children.some(item => item.tag === "title" && item.children[0].value.includes(longTitle)));
  assert.match(createStandaloneSvg(longPresentation.svg), /CUSTOM_ARITHMETIC_STAGE &lt;ALU &amp; BUS&gt;/);
});

test("manual arithmetic label remains visible after compact-symbol inference", async () => {
  const label = "CUSTOM_VECTOR_STAGE";
  const verilog = "module t(input [31:0] a,b,output [31:0] y); ADD_UNS_OP u(.A(a),.B(b),.Z(y)); endmodule";
  const buses = projectNetlistBuses(graphFor(verilog, {
    graphOverrides: { nodeProperties: { "cell:u": { label } } }
  }));
  assert.equal(node(buses, "cell:u").hasExplicitLabel, true);
  for (const mode of modes) {
    const graph = await position(providers[0], buses, mode);
    const glyph = display(graph, mode).byNode("cell:u");
    assert.equal(glyph.attributes["data-symbol-shape"], "rectangle");
    assert.deepEqual(glyph.children.filter(item => item.attributes?.class === "node-label")
      .map(item => item.children[0].value), [label]);
  }
});

test("manual arithmetic subtitle remains in the compact symbol tooltip and accessible name", async () => {
  const subtitle = "CUSTOM_SOURCE_TYPE";
  const verilog = "module t(input [31:0] a,b,output [31:0] y); ADD_UNS_OP u(.A(a),.B(b),.Z(y)); endmodule";
  const buses = projectNetlistBuses(graphFor(verilog, {
    graphOverrides: { nodeProperties: { "cell:u": { subtitle } } }
  }));
  const graph = await position(providers[0], buses, modes[0]);
  const glyph = display(graph, modes[0]).byNode("cell:u");
  assert.equal(glyph.attributes["data-symbol-shape"], "circle");
  assert.equal(glyph.children.filter(item => item.tag === "title").length, 1);
  assert.ok(glyph.children.find(item => item.tag === "title").children[0].value.includes(subtitle));
  assert.ok(glyph.attributes["aria-label"].includes(subtitle));
});

test("RTL shifts and vector bitwise circles retain measured data inputs and shift-amount contacts", async () => {
  const buses = projectNetlistBuses(graphFor(await fixture("03_shift_compare.v")));
  const families = new Map([["SHL", "<<"], ["SHR", ">>"], ["AND", "&"], ["XOR", "^"], ["OR", "|"]]);
  for (const provider of providers) {
    const positions = [];
    for (const mode of modes) {
      const graph = await position(provider, buses, mode);
      positions.push(graph);
      const presentation = display(graph, mode);
      for (const target of graph.nodes.filter(({ operatorInfo }) => families.has(operatorInfo?.family))) {
        const { family, provenance, ports } = target.operatorInfo;
        const glyph = presentation.byNode(target.id);
        assert.equal(provenance, "rtl");
        assert.equal(glyph.attributes["data-symbol-shape"], "circle");
        assert.deepEqual(glyph.children.filter(item => item.tag === "text").map(item => item.children[0].value), [families.get(family)]);
        assertPinContact(graph, presentation, target.id, "A", "left");
        assertPinContact(graph, presentation, target.id, "B", "left");
        assert.equal(ports.find(({ name }) => name === "A").evaluationWidth, 16);
        assert.equal(graph.edges.find(({ target: id, targetPin }) => id === target.id && targetPin === "A").busWidth, 16);
        if (family === "SHL" || family === "SHR") {
          assert.deepEqual(ports.filter(({ role }) => role === "shift").map(({ name, evaluationWidth }) => [name, evaluationWidth]), [["B", 4]]);
          assert.deepEqual(target.ports.filter(({ role }) => role === "shift").map(({ pin, busWidth }) => [pin, busWidth]), [["B", 4]]);
        }
      }
    }
    assert.deepEqual(geometry(positions[0]), geometry(positions[1]));
  }
});

test("compact rules include verified arithmetic shifts, vector XNOR/NOT and exact pre-mapping", () => {
  const rtl = graphFor(`module t(input signed [15:0] a,b,input [3:0] sh,input one,two,
    output [15:0] y0,y1,y2,y3,output bitwise);
    assign y0=a<<<sh; assign y1=a>>>sh; assign y2=a^~b; assign y3=~a; assign bitwise=one&two;
  endmodule`);
  const makePort = (name, role, direction = "input") => ({ name, role, direction });
  const cellConfig = parseCellConfig({ kind: "netlist-cell-config", version: 1, cells: {}, operatorProfiles: {
    definitions: {
      SYNTH_SHL: { id: "synth.shift", source: "exact upstream interface", provenance: "premapped", family: "SHL",
        ports: [makePort("A", "data"), makePort("B", "shift"), makePort("Y", "result", "output")] },
      SYNTH_XOR: { id: "synth.xor", source: "exact upstream interface", provenance: "premapped", family: "XOR",
        ports: [makePort("A", "data"), makePort("B", "data"), makePort("Y", "result", "output")] }
    }
  } });
  const upstream = graphFor(`module t(input [15:0] a,b,input [3:0] sh,input one,two,
    output [15:0] shift,bitwise,candidate,output scalar,ordinary);
    SYNTH_SHL us(.A(a),.B(sh),.Y(shift)); SYNTH_XOR ux(.A(a),.B(b),.Y(bitwise)); SYNTH_XOR ux1(.A(one),.B(two),.Y(scalar));
    OP_SHL candidate_u(.A(a),.B(sh),.Y(candidate)); OP_AND and_u(.A(one),.B(two),.Y(ordinary));
  endmodule`, { cellConfig });
  for (const mode of modes) {
    const symbols = rtl.nodes.filter(({ operatorInfo }) => operatorInfo).map(node => {
      const { shape, notation } = resolveNetlistNodeSymbol(node, mode);
      return [node.operatorInfo.family, shape, notation];
    });
    assert.deepEqual(symbols, [
      ["SSHL", "circle", "<<<"], ["SSHR", "circle", ">>>"], ["XNOR", "circle", "~^"],
      ["NOT", "circle", "~"], ["AND", mode === "conventional" ? "gate" : "rectangle", "&"]
    ]);
    assert.equal(resolveNetlistNodeSymbol(node(upstream, "cell:us"), mode).shape, "circle");
    assert.equal(resolveNetlistNodeSymbol(node(upstream, "cell:ux"), mode).shape, "circle");
    assert.equal(resolveNetlistNodeSymbol(node(upstream, "cell:ux1"), mode).shape, "rectangle");
    assert.equal(resolveNetlistNodeSymbol(node(upstream, "cell:candidate_u"), mode).shape, "rectangle");
    assert.equal(resolveNetlistNodeSymbol(node(upstream, "cell:and_u"), mode).shape, mode === "rectangle" ? "rectangle" : "gate");
  }
});
