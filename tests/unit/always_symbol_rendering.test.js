import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { createOperatorSymbolPrimitives } from "../../src/domains/netlist/operator_symbol_primitives.js";
import { resolveOperatorProfile } from "../../src/infer/operator_profiles.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { buildNodePorts, getConnectionPoint, measureNode } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";

const evidence = value => ({ value, source: "declared-interface" });
const children = primitive => [primitive, ...(primitive.children || []).flatMap(child => child.tag ? children(child) : [])];
const named = (primitive, className) => children(primitive).filter(item => item.attributes?.class === className);
const textValue = item => item.children?.[0]?.value;
function info(extra = {}) {
  const properties = { clockEdge: evidence("falling"), resetKind: evidence("async"), resetPolarity: evidence("active-low"),
    resetValue: evidence("8'hA5"), enablePolarity: evidence("active-low"), ...extra };
  return resolveOperatorProfile({ cellType: "OP_DFF", properties,
    pins: [{ name: "D", actualWidth: 8, direction: "input" }, { name: "CLK", actualWidth: 1, direction: "input" },
      { name: "RST", actualWidth: 1, direction: "input" }, { name: "EN", actualWidth: 1, direction: "input" },
      { name: "Q", actualWidth: 8, direction: "output" }, { name: "QN", actualWidth: 8, direction: "output" }] });
}
function position(operatorInfo, extra = {}) {
  const node = { id: "cell:storage", kind: "cell", cellClass: "operator", gateKind: "dff", label: "storage", operatorInfo,
    x: 40, y: 30, portDescriptors: operatorInfo.ports.map(port => ({ pin: port.name, rawPin: port.name, direction: port.direction,
      role: port.role, busWidth: port.formalWidth ?? port.actualWidth, side: port.direction === "output" ? "right" : "left" })), ...extra };
  const size = extra.size || measureNode(node);
  return { ...node, ...size, ports: buildNodePorts(node, size) };
}

test("real RTL DFFs draw evidenced clock/reset/enable symbols in both modes without moving routing anchors", async () => {
  for (const [reset, expected] of [["posedge clk or negedge rst_n", "ARST"], ["posedge clk", "SRST"]]) {
    const module = parseVerilog(`module real_storage(input clk,rst_n,en,input [7:0] d,output logic [7:0] q);
      always_ff @(${reset}) if (!rst_n) q <= 8'hA5; else if (en) q <= d;
    endmodule`).modules[0];
    const workspace = await buildModuleWorkspace({ module, layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
      useFanoutHubs: false, presentationPolicy: { connectionMode: "bus" } });
    const node = workspace.graph.nodes.find(item => item.operatorInfo?.family === "DFF"), before = JSON.stringify(node);
    const anchors = node.ports.map(port => getConnectionPoint(node, port.pin, port.direction === "output" ? "source" : "target"));
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const primitive = createNetlistNodePrimitive(node, { gateSymbolMode });
      assert.equal(named(primitive, "pin-clock-triangle").length, 1);
      assert.ok(named(primitive, "pin-label").some(item => textValue(item) === expected));
      assert.ok(named(primitive, "node-meta operator-reset-summary").some(item => textValue(item).startsWith(`${expected}=8'hA5`)));
      const resetMarker = children(primitive).find(item => item.attributes?.["data-pin"] === expected);
      assert.match(resetMarker.attributes.class, /^pin-bubble/);
      const actualAnchors = node.ports.map(port => getConnectionPoint(node, port.pin, port.direction === "output" ? "source" : "target"));
      assert.deepEqual(actualAnchors, anchors);
      assert.equal(JSON.stringify(node), before);
      assert.match(createStandaloneSvg(`<svg>${serializeSvgPrimitive(primitive)}</svg>`), /\.pin-clock-triangle \{ fill: none;/);
    }
  }
});

test("only evidenced individual ports get inversion markers and ambiguous control roles stay undecorated", () => {
  const operatorInfo = info(), node = position(operatorInfo), primitive = createNetlistNodePrimitive(node);
  const markers = children(primitive).filter(item => item.attributes?.["data-pin"]);
  for (const pin of ["CLK", "RST", "EN", "QN"]) assert.match(markers.find(item => item.attributes["data-pin"] === pin).attributes.class, /^pin-bubble/);
  for (const pin of ["D", "Q"]) assert.equal(markers.find(item => item.attributes["data-pin"] === pin).attributes.class, "pin-dot");
  const unknown = info({ clockEdge: { value: "falling" }, resetPolarity: { value: "active-low" }, enablePolarity: { value: "active-low" } });
  const noEvidence = createNetlistNodePrimitive(position(unknown));
  assert.equal(named(noEvidence, "pin-clock-triangle").length, 0);
  assert.ok(children(noEvidence).filter(item => item.attributes?.["data-pin"] && ["CLK", "RST", "EN"].includes(item.attributes["data-pin"]))
    .every(item => item.attributes.class === "pin-dot"));
  const duplicate = { ...operatorInfo, ports: [...operatorInfo.ports, { ...operatorInfo.ports.find(port => port.role === "clock"), name: "OTHER_CLK" }] };
  assert.equal(named(createNetlistNodePrimitive(position(duplicate)), "pin-clock-triangle").length, 0);
  const mismatch = { ...operatorInfo, interfaceStatus: "mismatch" };
  assert.equal(named(createNetlistNodePrimitive(position(mismatch)), "pin-bubble").length, 0);
  const latch = { ...operatorInfo, family: "LATCH" };
  assert.equal(named(createNetlistNodePrimitive(position(latch)), "pin-clock-triangle").length, 0);
});

test("DFF reset labels fall back to RST without kind evidence and preserve reset conversion context", () => {
  const unknown = position(info({ resetKind: { value: "async" } }));
  assert.ok(named(createNetlistNodePrimitive(unknown), "pin-label").some(item => textValue(item) === "RST"));
  const converted = info();
  converted.properties.resetValueContext = evidence({ connectionWidth: 4, conversions: [
    { stage: "connection", kind: "truncate", fromWidth: 8, toWidth: 4 }
  ] });
  const summary = named(createNetlistNodePrimitive(position(converted)), "node-meta operator-reset-summary")[0];
  assert.match(textValue(summary), /ARST=8'hA5 → 4-bit \(truncate\)/);
});

test("clock triangles and low-active bubbles keep all four inward directions clear of their labels", () => {
  const operatorInfo = info();
  for (const side of ["left", "right", "top", "bottom"]) {
    const node = position(operatorInfo, { portDescriptors: operatorInfo.ports.map(port => ({ pin: port.name, rawPin: port.name,
      direction: port.direction, role: port.role, side: port.role === "clock" ? side : port.direction === "output" ? "right" : "left" })) });
    const primitive = createNetlistNodePrimitive(node), triangle = named(primitive, "pin-clock-triangle")[0];
    const clock = node.ports.find(port => port.pin === "CLK");
    const points = triangle.attributes.points.split(" ").map(pair => pair.split(",").map(Number));
    const label = named(primitive, "pin-label").find(item => textValue(item) === "CLK");
    const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
    assert.ok(xs.every(x => x >= node.x && x <= node.x + node.width));
    assert.ok(ys.every(y => y >= node.y && y <= node.y + node.height));
    if (side === "left") assert.ok(label.attributes.x > Math.max(...xs));
    if (side === "right") assert.ok(label.attributes.x < Math.min(...xs));
    if (side === "top") assert.ok(label.attributes.y - 9 > Math.max(...ys));
    if (side === "bottom") assert.ok(label.attributes.y < Math.min(...ys));
    assert.deepEqual(getConnectionPoint(node, "CLK", "target"), { x: node.x + clock.x, y: node.y + clock.y });
  }
});

test("explicit titles, reset summaries and stacked Timing badges get distinct bounded rows", () => {
  for (const height of [12, 60, 180]) for (const badgePosition of ["bottom-right", "bottom-left", "top-left", "top-right"]) {
    const node = position(info(), { hasExplicitTitle: true, title: "My storage", size: { width: 160, height },
      timing: { badgePosition, badges: ["D", "CLK", "Q", "QN"].map((pin, index) => ({ pin, metric: "slack", value: -index })) } });
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const title = named(primitive, "gate-kind")[0], instance = named(primitive, "node-label")[0], reset = named(primitive, "node-meta operator-reset-summary")[0];
    assert.equal(textValue(title), "My storage");
    assert.ok(title.attributes.y < instance.attributes.y && instance.attributes.y < reset.attributes.y);
    for (const label of [title, instance, reset]) assert.ok(Number.isFinite(label.attributes.y) && label.attributes.y >= node.y && label.attributes.y <= node.y + height);
    const badge = children(primitive).find(item => String(item.attributes?.class).startsWith("timing-badge "));
    if (badgePosition.startsWith("bottom")) assert.ok(reset.attributes.y < badge.attributes.y);
    else assert.ok(title.attributes.y > badge.attributes.y + badge.children.reduce((total, child) => total + Number(child.attributes.dy), 0));
  }
  const invalid = position(info(), { x: NaN });
  assert.throws(() => createOperatorSymbolPrimitives({ node: invalid }), error => error.code === "operator-symbol-invalid-geometry" && error.diagnostic.nodeId === invalid.id);
  assert.match(readFileSync(new URL("../../styles.css", import.meta.url), "utf8"), /\.pin-clock-triangle\s*\{/);
});

test("shallow Adjust keeps controls at the first and last pin rows inside the committed box", () => {
  const operatorInfo = info();
  const clock = operatorInfo.ports.find(port => port.role === "clock");
  const ordered = [clock, ...operatorInfo.ports.filter(port => port !== clock)];
  for (const side of ["left", "right", "top", "bottom"]) {
    const node = position(operatorInfo, { size: { width: 128, height: 12 },
      portDescriptors: ordered.map(port => ({ pin: port.name, rawPin: port.name, direction: port.direction, role: port.role,
        side: port.direction === "input" ? side : "right" })) });
    const before = JSON.stringify(node), primitive = createNetlistNodePrimitive(node);
    for (const triangle of named(primitive, "pin-clock-triangle")) for (const pair of triangle.attributes.points.split(" ")) {
      const [x, y] = pair.split(",").map(Number);
      assert.ok(x >= node.x && x <= node.x + node.width, `${side} triangle x`);
      assert.ok(y >= node.y && y <= node.y + node.height, `${side} triangle y`);
    }
    for (const bubble of named(primitive, "pin-bubble")) {
      const { cx, cy, r } = bubble.attributes;
      assert.ok(cx - r >= node.x && cx + r <= node.x + node.width, `${side} bubble x`);
      assert.ok(cy - r >= node.y && cy + r <= node.y + node.height, `${side} bubble y`);
    }
    assert.equal(JSON.stringify(node), before);
  }
});

test("small Adjust rectangles keep captions inside bounds and expose crowded pins through markers", () => {
  for (const height of [12, 24]) for (const [kind, gateKind] of [["cell", "and"], ["wiring", "split"]]) {
    const node = { id: `${kind}:${height}`, kind, gateKind, label: "u_compact", title: "Compact gate", metadataText: "source details",
      x: 40, y: 30, width: 128, height,
      portDescriptors: ["A", "B", "C", "D", "E"].map(pin => ({ pin, rawPin: pin, direction: "input", side: "left" })) };
    node.ports = buildNodePorts(node, node);
    const before = JSON.stringify(node), primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
    const captions = [...named(primitive, "gate-kind"), ...named(primitive, "node-label")];
    assert.equal(captions.length, kind === "cell" && height === 24 ? 2 : 1);
    const extents = [];
    for (const label of captions) {
      const fontSize = Number(/font-size: ([\d.]+)px/.exec(label.attributes.style || "")?.[1] ||
        (label.attributes.class === "gate-kind" ? 12 : 11));
      assert.ok(label.attributes.y - fontSize >= node.y, `${kind} ${height}: caption top`);
      assert.ok(label.attributes.y + fontSize / 4 <= node.y + height, `${kind} ${height}: caption bottom`);
      extents.push([label.attributes.y - fontSize, label.attributes.y + fontSize / 4]);
    }
    if (extents.length === 2) assert.ok(extents[0][1] <= extents[1][0], `${kind} ${height}: captions overlap`);
    assert.equal(named(primitive, "pin-label").length, 0);
    const markers = named(primitive, "pin-dot");
    assert.equal(markers.length, node.ports.length);
    for (const [index, marker] of markers.entries()) {
      assert.equal(marker.attributes["aria-label"], node.ports[index].pin);
      assert.equal(marker.children.find(item => item.tag === "title")?.children[0].value, node.ports[index].pin);
      assert.equal(marker.attributes.cy, node.y + node.ports[index].y);
      assert.ok(marker.attributes.cy - marker.attributes.r >= node.y);
      assert.ok(marker.attributes.cy + marker.attributes.r <= node.y + height);
    }
    assert.ok(children(primitive).some(item => item.tag === "title" && item.children?.[0]?.value.includes("u_compact")));
    if (kind === "cell") assert.match(primitive.attributes["aria-label"], /Compact gate; u_compact; source details/);
    assert.equal(JSON.stringify(node), before);
  }
  const pair = (sides) => {
    const node = { id: "pair", kind: "cell", gateKind: "and", label: "pair", x: 0, y: 0, width: 128, height: 12,
      portDescriptors: sides.map((side, index) => ({ pin: `P${index}`, direction: "input", side })) };
    node.ports = buildNodePorts(node, node);
    return createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
  };
  assert.equal(named(pair(["left", "right"]), "pin-label").length, 2);
  assert.equal(named(pair(["left", "left"]), "pin-label").length, 0);
});
