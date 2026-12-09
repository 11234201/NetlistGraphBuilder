import assert from "node:assert/strict";
import test from "node:test";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { conventionalGateOutline } from "../../src/domains/netlist/conventional_gate_shape.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { getNetlistSymbolGeometryKey, prepareNetlistSymbolGeometry } from "../../src/domains/netlist/netlist_symbol_strategy.js";
import { resolveOperatorProfile } from "../../src/infer/operator_profiles.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { MeasuredElkLayoutProvider } from "../../src/layout/measured_elk_layout.js";
import { buildNodePorts, getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const all = item => [item, ...(item.children || []).flatMap(child => child.tag ? all(child) : [])];
const base = gateKind => ({ id: "cell:gate", kind: "cell", gateKind, label: "original_instance", x: 40, y: 30, width: 160, height: 80,
  ports: [{ pin: "A", direction: "input", side: "left", x: 0, y: 30 }, { pin: "Y", direction: "output", side: "right", x: 160, y: 40 }] });

test("Conventional gate outlines quantize fractional bounds for inferred cells and RTL expressions", async () => {
  const module = parseVerilog("module m(input a,b,output y); assign y=a&b; endmodule").modules[0];
  const workspace = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
    presentationPolicy: { connectionMode: "bus", gateSymbolMode: "conventional" } });
  const rtl = workspace.graph.nodes.find(node => node.operatorInfo?.origin === "expression");
  for (const node of [base("and"), rtl]) {
    const fractional = { ...node, x: 1.23456789, y: 2.3456789,
      width: node.width + 0.98765432, height: node.height + 0.111111 };
    const outline = conventionalGateOutline(fractional, "and");
    assert.equal(outline.outerLeft, 1.2);
    assert.equal(outline.width, Math.round(fractional.width * 10) / 10);
    assert.equal(outline.mid, 2.3 + Math.round(fractional.height * 10) / 20);
    const primitive = createNetlistNodePrimitive(fractional, { gateSymbolMode: "conventional" });
    const shape = all(primitive).find(child => child.attributes?.class === "node-shape" && child.tag === "path");
    assert.ok(shape.attributes.d.startsWith(`M ${outline.left} ${outline.top} `));
    assert.ok(!shape.attributes.d.includes("1.23456789"));
  }
});

test("XOR/XNOR secondary arcs stay inside measured bounds and participate in selection outlines", () => {
  for (const gateKind of ["xor", "xnor"]) {
    const node = base(gateKind), before = JSON.stringify(node), primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const arc = all(primitive).find(child => child.attributes?.class === "gate-extra-shape");
    assert.ok(arc.attributes.d.startsWith(`M ${node.x} `));
    const coords = arc.attributes.d.match(/-?\d+(?:\.\d+)?/g).map(Number);
    assert.ok(coords.filter((_, index) => index % 2 === 0).every(x => x >= node.x && x <= node.x + node.width));
    assert.ok(all(primitive).some(child => child.attributes?.class === "node-selection-outline" && child.attributes.d === arc.attributes.d));
    const lead = all(primitive).find(child => child.attributes?.class === "gate-port-lead");
    assert.equal(lead.attributes.x1, node.x);
    assert.ok(lead.attributes.x2 > node.x && lead.attributes.x2 < node.x + node.width / 2);
    assert.equal(JSON.stringify(node), before);
  }
});

test("triangle captions fit left of the tip and Conventional timing/instance information is retained", () => {
  for (const gateKind of ["buf", "inv"]) {
    const node = { ...base(gateKind), hasExplicitTitle: true, title: "A very long custom gate title", timing: { worstSlack: -0.5 } };
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const caption = all(primitive).find(child => child.attributes?.class === "gate-kind");
    assert.equal(caption.attributes.x, node.x + node.width * 0.34);
    assert.ok(caption.attributes.textLength <= node.width * 0.48);
    assert.ok(all(primitive).some(child => child.attributes?.class?.startsWith("timing-badge")));
    assert.ok(all(primitive).some(child => child.tag === "title" && child.children[0].value.includes("original_instance")));
  }
});

test("stacked Conventional Timing remains inside small Adjust bounds in every badge corner", () => {
  for (const gateKind of ["buf", "inv", "xor"]) for (const height of [12, 24, 80]) {
    for (const badgePosition of ["bottom-left", "bottom-right", "top-left", "top-right"]) {
      const node = { ...base(gateKind), height, timing: { badgePosition,
        badges: ["A", "B", "Y", "Z"].map(pin => ({ pin, metric: "slack", value: -0.5 })) } };
      const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
      const badge = all(primitive).find(item => item.attributes?.class?.startsWith("timing-badge "));
      const fontSize = Number(/font-size: ([\d.]+)px/.exec(badge.attributes.style || "")?.[1] || 9);
      let baseline = badge.attributes.y;
      for (const line of badge.children) {
        baseline += Number(line.attributes.dy || 0);
        assert.ok(baseline - fontSize >= node.y, `${gateKind} ${height} ${badgePosition}: text top`);
        assert.ok(baseline + fontSize / 4 <= node.y + height, `${gateKind} ${height} ${badgePosition}: text bottom`);
      }
    }
  }
});

test("off-center outputs meet every Conventional silhouette without changing legacy bubble route offsets", () => {
  for (const gateKind of ["buf", "inv", "and", "nand", "or", "nor", "xor", "xnor"]) for (const y of [2, 18, 77]) {
    const node = { ...base(gateKind), outputBubble: ["inv", "nand", "nor", "xnor"].includes(gateKind) };
    node.ports = [node.ports[0], { ...node.ports[1], y }];
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const lead = all(primitive).find(item => item.attributes?.class === "gate-port-lead" && item.attributes.x1 === node.x + node.width && item.attributes.y1 === node.y + y);
    assert.ok(lead, `${gateKind} output row ${y}`);
    assert.ok(lead.attributes.x2 < lead.attributes.x1);
    assert.equal(lead.attributes.y2, node.y + y);
    assert.deepEqual(getConnectionPoint(node, "Y", "source"), { x: node.x + node.width + (node.outputBubble ? 10 : 0), y: node.y + y });
  }
});

function tribuf() {
  return resolveOperatorProfile({ cellType: "OP_TRIBUF", properties: { enablePolarity: { value: "active-low", source: "declared-interface" } },
    pins: [{ name: "A", actualWidth: 8, direction: "input" }, { name: "EN", actualWidth: 1, direction: "input" }, { name: "Y", actualWidth: 8, direction: "output" }] });
}

test("verified TRIBUF measurement switches EN to top/bottom with a versioned geometry key and safe stale rendering", () => {
  const operatorInfo = tribuf();
  for (const enabledSide of ["left", "bottom"]) {
    const node = { id: "cell:tri", kind: "cell", label: "u_tri", gateKind: "tribuf", cellClass: "operator", operatorInfo, x: 40, y: 30,
      portDescriptors: operatorInfo.ports.map(port => ({ pin: port.name, rawPin: port.name, direction: port.direction, role: port.role,
        busWidth: port.actualWidth, side: port.role === "enable" ? enabledSide : port.direction === "output" ? "right" : "left" })) };
    const before = JSON.stringify(node), graph = { nodes: [node] };
    assert.notEqual(getNetlistSymbolGeometryKey(graph, { gateSymbolMode: "conventional" }), getNetlistSymbolGeometryKey(graph, { gateSymbolMode: "rectangle" }));
    const geometry = prepareNetlistSymbolGeometry(node, "conventional"), positioned = { ...geometry.node, ...geometry.size, ports: buildNodePorts(geometry.node, geometry.size) };
    const enable = positioned.ports.find(port => port.role === "enable");
    assert.equal(enable.side, enabledSide === "bottom" ? "bottom" : "top");
    const primitive = createNetlistNodePrimitive(positioned, { gateSymbolMode: "conventional" });
    assert.equal(primitive.attributes["data-symbol-shape"], "triangle");
    assert.ok(all(primitive).some(item => item.attributes?.class === "node-meta operator-width-summary" && item.children[0].value === "8-bit"));
    assert.ok(!all(primitive).some(item => item.attributes?.class === "pin-label" && /^Y/.test(item.children[0].value)));
    assert.equal(createNetlistNodePrimitive(positioned, { gateSymbolMode: "rectangle" }).attributes["data-symbol-shape"], "triangle");
    const rectangle = prepareNetlistSymbolGeometry(node, "rectangle");
    assert.equal(rectangle.node.portDescriptors.find(port => port.role === "enable").side, "left");
    assert.equal(JSON.stringify(node), before);
  }
});

test("TRIBUF conventional control routes meet both real providers' measured anchors and hard rules", async t => {
  const module = parseVerilog("module tri(input [7:0] a,input en,output [7:0] y); OP_TRIBUF u(.A(a),.EN(en),.Y(y)); endmodule").modules[0];
  // A declared cell definition carries the same explicit enable polarity as the primitive test.
  const cellConfig = { cells: {}, operatorProfiles: { properties: {
    OP_TRIBUF: { enablePolarity: { value: "active-low", source: "declared-interface" } }
  } } };
  for (const layoutProvider of [getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID), new MeasuredElkLayoutProvider({ elkFactory: () => new Elk() })]) {
    await t.test(`selected provider: ${layoutProvider.id}`, async () => {
      const workspace = await buildModuleWorkspace({ module, layoutProvider, cellConfig, useFanoutHubs: false,
        presentationPolicy: { connectionMode: "bus", gateSymbolMode: "conventional" } });
      const node = workspace.graph.nodes.find(item => item.ref?.instance === "u");
      assert.equal(node.operatorInfo.interfaceStatus, "verified");
      const enable = node.ports.find(port => port.role === "enable");
      assert.equal(enable.side, "top");
      const edges = workspace.graph.edges.filter(edge => edge.target === node.id && edge.targetPin === enable.pin);
      assert.equal(edges.length, 1);
      assert.deepEqual(edges[0].points.at(-1), getConnectionPoint(node, enable.pin, "target"));
      assert.deepEqual(validateLayoutGraph(workspace.graph), []);
    });
  }
});
