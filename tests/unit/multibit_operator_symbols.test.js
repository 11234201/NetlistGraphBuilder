import assert from "node:assert/strict";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { createOperatorSymbolPrimitives, OPERATOR_SYMBOL_LIMITS } from "../../src/domains/netlist/operator_symbol_primitives.js";
import { resolveOperatorProfile, SUPPORTED_OPERATOR_FAMILIES } from "../../src/infer/operator_profiles.js";
import { MeasuredAnchorLayoutProvider } from "../../src/layout/measured_anchor_layout.js";
import { measureNode, buildNodePorts } from "../../src/layout/nodeGeometry.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { serializeSvgPrimitive, svgElement } from "../../src/render/svg_scene_renderer.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { createNetlistScene, createProgressiveSchematicRenderPlan, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";

const evidence = value => ({ value, source: "declared-interface" });
function makeInfo(family, widths = { A: 8, B: 8, Y: 8 }, { outputs = ["Y"], properties = {} } = {}) {
  return resolveOperatorProfile({ cellType: "OP_" + family, properties,
    pins: Object.entries(widths).map(([name, actualWidth]) => ({ name, actualWidth, direction: outputs.includes(name) ? "output" : "input" })) });
}
function makeNode(info, extra = {}) {
  const node = { id: "cell:u", kind: "cell", cellClass: "operator", gateKind: "blackbox", label: "scope/u", x: 30, y: 40,
    portDescriptors: info.ports.map(port => ({ pin: port.name, rawPin: port.name, role: port.role, direction: port.direction,
      busWidth: port.formalWidth ?? port.actualWidth, side: port.role === "select" ? "bottom" : port.direction === "output" ? "right" : "left" })), ...extra };
  const size = measureNode(node);
  return { ...node, ...size, ports: buildNodePorts(node, size) };
}
function markup(result) { return serializeSvgPrimitive(svgElement("g", { "aria-label": result.accessibleLabel }, [result.body, ...result.captions, ...result.labels])); }
function create(info, gateSymbolMode = "conventional", extra = {}) {
  const node = makeNode(info, extra);
  return { node, result: createOperatorSymbolPrimitives({ node, operatorInfo: info, gateSymbolMode }) };
}

test("every declared operator family has neutral rectangle and conventional primitives without changing geometry", () => {
  for (const family of SUPPORTED_OPERATOR_FAMILIES) {
    const info = makeInfo("ADD");
    info.family = family; info.symbol = null;
    const node = makeNode(info), before = structuredClone({ node, info });
    Object.setPrototypeOf(before.info.properties, Object.getPrototypeOf(info.properties));
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const result = createOperatorSymbolPrimitives({ node, operatorInfo: info, gateSymbolMode });
      assert.equal(result.family, family);
      assert.equal(result.conventional, gateSymbolMode === "conventional");
      assert.ok(result.symbol);
      assert.match(markup(result), /class="node-shape"/);
      if (gateSymbolMode === "rectangle") assert.equal(result.body.tag, "rect");
      assert.deepEqual({ node, info }, before);
    }
  }
});

test("MUX trapezoid extends its measured top select terminal to the sloped body", () => {
  const info = makeInfo("MUX", { A: 2, B: 2, S: 1, Y: 2 });
  const { node, result } = create(info, "conventional", {
    portDescriptors: info.ports.map(port => ({ pin: port.name, rawPin: port.name, role: port.role, direction: port.direction,
      busWidth: port.actualWidth, side: port.role === "select" ? "top" : port.direction === "output" ? "right" : "left" }))
  });
  const before = structuredClone(node);
  assert.equal(result.status, "verified");
  assert.equal(result.symbol, "MUX");
  assert.equal(result.body.children[0].tag, "polygon");
  const select = node.ports.find(port => port.pin === "S");
  const lead = result.body.children.find(child => child.tag === "line");
  assert.equal(lead.attributes.x1, node.x + select.x);
  assert.equal(lead.attributes.y1, node.y + select.y);
  assert.ok(lead.attributes.y2 > lead.attributes.y1);
  assert.match(result.accessibleLabel, /S select \[1\]/);
  assert.match(result.widthLabel, /A actual 2/);
  assert.doesNotMatch(result.widthLabel, /S/);
  assert.deepEqual(node, before);
  const pmux = create(makeInfo("PMUX")).result;
  assert.equal(pmux.body.tag, "rect");
  assert.equal(pmux.symbol, "PMUX");
  assert.equal(pmux.status, "unknown");
  assert.match(markup(pmux), /PMUX · unverified/);
  assert.doesNotMatch(markup(pmux), /\?:/);
});

test("Conventional MUX width summary clears the sloped edge and select annotation", () => {
  const info = makeInfo("MUX", { A: 2, B: 2, S: 1, Y: 2 });
  for (const selectSide of ["left", "top"]) {
    const { node, result } = create(info, "conventional", {
      portDescriptors: info.ports.map(port => ({ pin: port.name, rawPin: port.name, role: port.role, direction: port.direction,
        busWidth: port.actualWidth, side: port.role === "select" ? selectSide : port.direction === "output" ? "right" : "left" }))
    });
    const widthSummary = result.labels.find(label => label.children[0].value === result.widthLabel);
    const timed = createNetlistNodePrimitive({ ...node, operatorInfo: info,
      timing: { badges: [{ pin: "Y", metric: "slack", value: -0.5 }] }
    }, { gateSymbolMode: "conventional" });
    const timedSummary = timed.children.find(label => label.children?.[0]?.value === result.widthLabel);
    const badge = timed.children.find(item => item.attributes?.class === "timing-badge timing-badge-bottom-right");
    if (selectSide === "top") {
      const rightEdgeBottom = Number(result.body.children[0].attributes.points.split(" ")[2].split(",")[1]);
      const selectLabel = timed.children.find(item => item.attributes?.class === "pin-label" && item.children[0].value === "S");
      assert.ok(widthSummary.attributes.y + 6 <= rightEdgeBottom);
      assert.ok(selectLabel.attributes.y + 11 <= widthSummary.attributes.y);
      assert.equal(timedSummary.attributes.y, widthSummary.attributes.y);
    } else {
      assert.equal(result.body.tag, "rect");
      assert.equal(widthSummary.attributes.y, node.y + node.height - 6);
      assert.ok(timedSummary.attributes.y < badge.attributes.y);
    }
    assert.equal(badge.attributes.y, node.y + node.height - 8);
  }
});

test("logical, bitwise and reduction captions remain distinct and reduction has its own conventional body", () => {
  const bitwise = create(makeInfo("AND")).result;
  const logical = create(makeInfo("LOGIC_AND", { A: 8, B: 8, Y: 1 })).result;
  const reduce = create(makeInfo("REDUCE_AND", { A: 8, Y: 1 })).result;
  assert.equal(bitwise.symbol, "&");
  assert.equal(logical.symbol, "&&");
  assert.equal(reduce.symbol, "reduce &");
  assert.equal(reduce.body.children[0].tag, "polygon");
  assert.match(markup(reduce), /reduce &amp;/);
  assert.notEqual(reduce.captions[0].attributes.x, logical.captions[0].attributes.x);
  assert.equal(create(makeInfo("EQX", { A: 8, B: 4, Y: 1 })).result.symbol, "===");
  assert.equal(create(makeInfo("NEX", { A: 8, B: 4, Y: 1 })).result.symbol, "!==");
});

test("arithmetic shift notation fits narrow and shallow Adjust bounds in both symbol modes", () => {
  const operatorInfo = { ...makeInfo("SSHR", { A: 32, B: 5, Y: 32 }), provenance: "premapped" };
  const node = makeNode(operatorInfo);
  for (const gateSymbolMode of ["rectangle", "conventional"]) {
    const caption = (width, height) => createOperatorSymbolPrimitives({
      node: { ...node, width, height, ports: buildNodePorts(node, { width, height }) }, operatorInfo, gateSymbolMode
    }).captions[0];
    const normal = caption(48, 48);
    assert.equal(normal.children[0].value, ">>>");
    assert.equal(normal.attributes.style, undefined);
    assert.equal(normal.attributes.textLength, undefined);
    assert.equal(caption(32, 48).attributes.textLength, 24);
    const shallow = caption(48, 12);
    assert.equal(shallow.attributes.style, "font-size: 6px");
    assert.equal(shallow.attributes.textLength, 4);
  }
});

test("sequential symbols show only evidenced clock/reset properties and retain vector data width", () => {
  const widths = { clocked_on: 1, next_state: 16, clear: 1, Q: 16 };
  const uncertain = create(makeInfo("ADFFR_PN", widths, { outputs: ["Q"] })).result;
  assert.equal(uncertain.family, "DFF");
  assert.equal(uncertain.status, "unknown");
  assert.match(uncertain.accessibleLabel, /clock \?/);
  assert.doesNotMatch(uncertain.accessibleLabel, /↑|↓|async|low|=0/);
  const properties = { clockEdge: evidence("falling"), resetKind: evidence("async"), resetPolarity: evidence("active-low"), resetValue: evidence("0") };
  const known = create(makeInfo("ADFFR_PN", widths, { outputs: ["Q"], properties })).result;
  assert.equal(known.status, "verified");
  assert.match(known.accessibleLabel, /clock ↓ \[1\]/);
  assert.match(known.accessibleLabel, /async reset low =0 \[1\]/);
  assert.match(known.widthLabel, /next_state actual 16/);
  assert.doesNotMatch(known.widthLabel, /clocked_on|clear/);
  assert.equal(known.body.children[1].attributes.class, "gate-extra-shape");
  const latch = create(makeInfo("LATCH", { D: 8, EN: 1, Q: 8 }, { outputs: ["Q"], properties: { enablePolarity: evidence("active-high") } })).result;
  assert.match(latch.accessibleLabel, /enable high \[1\]/);
  assert.doesNotMatch(latch.accessibleLabel, /↑|↓/);
});

test("DFF with known pin roles shows one caption per pin and keeps raw marker identities", () => {
  const widths = { clocked_on: 1, next_state: 16, clear: 1, Q: 16 };
  const operatorInfo = makeInfo("ADFFR_PN", widths, { outputs: ["Q"] });
  const node = { ...makeNode(operatorInfo), operatorInfo };
  for (const gateSymbolMode of ["rectangle", "conventional"]) {
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode });
    assert.equal(primitive.attributes["data-operator-status"], "unknown");
    assert.match(primitive.attributes["aria-label"], /unverified.*OP_ADFFR_PN.*clock \?/);
    const itemText = className => primitive.children.filter(item => item.attributes?.class === className)
      .map(item => item.children[0].value);
    assert.deepEqual(itemText("gate-kind"), ["DFF"]);
    assert.deepEqual(itemText("node-label"), ["u"]);
    assert.deepEqual(itemText("pin-label").sort(), ["CLK", "D [16]", "Q [16]", "RST"]);
    assert.deepEqual(itemText("node-meta"), []);
    for (const port of node.ports) {
      const marker = primitive.children.find(item => item.attributes?.["data-pin"] === port.pin);
      assert.equal(marker.attributes.class, "pin-dot");
      assert.equal(marker.attributes.cx, node.x + port.x);
      assert.equal(marker.attributes.cy, node.y + port.y);
      assert.match(marker.children[0].children[0].value, new RegExp(`^${port.pin}`));
    }
  }
  const unresolved = { ...operatorInfo, ports: operatorInfo.ports.filter(({ role }) => role !== "clock") };
  assert.match(markup(createOperatorSymbolPrimitives({ node, operatorInfo: unresolved })), /OP_ADFFR_PN · unverified/);

  const withEscapedName = item => item.role === "data"
    ? { ...item, name: "D{0}", rawPin: "D{0}", pin: String.raw`\D{0}` } : item;
  const literalBrace = createNetlistNodePrimitive({ ...node, ports: node.ports.map(withEscapedName),
    operatorInfo: { ...operatorInfo, ports: operatorInfo.ports.map(withEscapedName) } });
  const dataLabel = literalBrace.children.find(child => child.attributes?.class === "pin-label" &&
    /^D/.test(child.children[0].value));
  assert.equal(dataLabel.children[0].value, "D [16]");
});

test("DFF instance caption clears stacked bottom timing badges", () => {
  const widths = { clocked_on: 1, next_state: 1, Q: 1, QN: 1 };
  const operatorInfo = makeInfo("DFF", widths, { outputs: ["Q", "QN"] });
  const node = { ...makeNode(operatorInfo), operatorInfo };
  const badges = Object.keys(widths).map((pin, index) => ({ pin, metric: "slack", value: index * 0.25 }));
  for (const gateSymbolMode of ["rectangle", "conventional"]) {
    const presentation = { gateSymbolMode };
    const bottom = createNetlistNodePrimitive({ ...node, timing: { badges } }, presentation);
    const top = createNetlistNodePrimitive({ ...node, timing: { badges, badgePosition: "top-right" } }, presentation);
    const get = (primitive, className) => primitive.children.find(item => item.attributes?.class === className);
    const bottomCaption = get(bottom, "node-label");
    const badge = get(bottom, "timing-badge timing-badge-bottom-right");
    assert.equal(badge.children.length, 4);
    assert.ok(bottomCaption.attributes.y + 12 <= badge.attributes.y);
    assert.ok(bottomCaption.attributes.y >= get(bottom, "gate-kind").attributes.y + 14);
    const topBadge = get(top, "timing-badge timing-badge-top-right");
    const topBadgeBottom = topBadge.attributes.y + topBadge.children.reduce((sum, child) => sum + Number(child.attributes.dy || 0), 0);
    assert.ok(get(top, "gate-kind").attributes.y > topBadgeBottom);
    assert.ok(get(top, "node-label").attributes.y > get(top, "gate-kind").attributes.y);
  }
});

test("escaped DFF pins keep raw identities, whole-vector width and individual slot labels", async () => {
  const design = parseVerilog(String.raw`
    module top(input clk, rst, input [1:0] d, output [1:0] q);
      OP_ADFFR_PN_GATE u(.\clocked_on (clk), .\next_state (d), .\clear (rst), .\Q (q));
    endmodule`);
  for (const [connectionMode, expected] of [
    ["bus", ["CLK", "D [2]", "Q [2]", "RST"]],
    ["bits", ["CLK", "D{0}", "D{1}", "Q{0}", "Q{1}", "RST"]]
  ]) {
    const presentationPolicy = { connectionMode, gateSymbolMode: "conventional" };
    const { graph } = await buildModuleWorkspace({ module: design.modules[0],
      layoutProvider: new MeasuredAnchorLayoutProvider(), presentationPolicy });
    const node = graph.nodes.find(({ id }) => id === "cell:u");
    const { children } = createNetlistNodePrimitive(node, presentationPolicy);
    const labels = children.filter(child => child.attributes?.class === "pin-label").map(child => child.children[0].value);
    assert.deepEqual(labels.sort(), expected);
    assert.deepEqual(children.filter(child => child.attributes?.["data-pin"]).map(child => child.attributes["data-pin"]),
      node.ports.map(port => port.pin));
    assert.ok(node.ports.some(port => port.pin.startsWith("\\")));
  }
});

test("multi-output sum/carry roles are visible without invented carry topology", () => {
  const { node, result } = create(makeInfo("FA", { A: 1, B: 1, CI: 1, S: 1, CO: 1 }, { outputs: ["S", "CO"] }));
  assert.equal(result.status, "verified");
  assert.match(result.accessibleLabel, /CO carry \[1\]/);
  assert.match(result.accessibleLabel, /S sum \[1\]/);
  assert.equal(result.body.children.length, 2);
  const carry = node.ports.find(port => port.pin === "CO");
  const label = result.labels.find(label => label.children[0].value === "carry [1]");
  assert.equal(label.attributes.x, node.x + carry.x - 6);
  assert.equal(label.attributes.y, node.y + carry.y + 14);
  const tadd = create(makeInfo("TADD")).result;
  assert.equal(tadd.status, "unknown");
  assert.doesNotMatch(tadd.accessibleLabel, /carry|sum|CI|CO/);
});

test("unknown and mismatched interfaces keep clear badges and known widths without becoming black boxes", () => {
  for (const status of ["unknown", "mismatch"]) {
    const info = makeInfo("ADD", { A: 8, B: 4, Y: 8 });
    info.interfaceStatus = status;
    const result = create(info).result;
    assert.equal(result.family, "ADD");
    assert.equal(result.status, status);
    assert.match(result.captions[0].children[0].value, status === "mismatch" ? /interface mismatch/ : /unverified/);
    assert.match(result.widthLabel, /B actual 4/);
  }
  const conflict = makeInfo("ADD"); conflict.widthStatus = "conflict";
  assert.equal(create(conflict).result.status, "mismatch");
});

test("formal/actual arrows follow port directions while expression self/evaluation/connection remain separate", () => {
  const info = makeInfo("ADD", { A: 4, B: 8, Y: 4 });
  for (const port of info.ports) port.formalWidth = 8;
  const instance = create(info).result;
  assert.match(instance.widthLabel, /A:4→8/);
  assert.match(instance.widthLabel, /Y:8→4/);
  const expression = { ...info, origin: "expression", selfWidth: 8, evaluationWidth: 16, connectionWidth: 16 };
  assert.equal(create(expression).result.widthLabel, "self 8 · eval 16 · out 16");
  expression.evaluationWidth = null;
  assert.equal(create(expression).result.widthLabel, "self 8 · eval ? · out 16");
  assert.equal(create(makeInfo("MUL", { A: 8, B: 8, Y: 8 })).result.widthLabel.includes("16"), false);
});

test("ordinary scalar gate glyphs and authoritative module/config/library/builtin classifications keep priority", () => {
  const info = makeInfo("AND", { A: 1, B: 1, Y: 1 });
  const node = makeNode(info, { gateKind: "and", cellClass: undefined });
  assert.equal(createOperatorSymbolPrimitives({ node, operatorInfo: info }), null);
  assert.ok(createOperatorSymbolPrimitives({ node: { ...node, cellClass: "operator" }, operatorInfo: info }));
  assert.ok(createOperatorSymbolPrimitives({ node, operatorInfo: { ...info, origin: "expression", provenance: "rtl" } }));
  for (const inferenceSource of ["module-definition", "user-config", "library", "builtin"]) {
    assert.equal(createOperatorSymbolPrimitives({ node: { ...node, cellClass: "operator", inferenceSource }, operatorInfo: info }), null);
    assert.equal(createOperatorSymbolPrimitives({ node: { ...node, cellClass: "operator", inferenceSource }, operatorInfo: { ...info, semanticSource: "rule" } }), null);
  }
  assert.equal(createOperatorSymbolPrimitives({ node, operatorInfo: { family: "XYZ" } }), null);
  assert.equal(createOperatorSymbolPrimitives({ node, operatorInfo: { ...info, recognized: false } }), null);
});

test("presentation escapes source strings, stays bounded for huge buses, and rejects invalid geometry with context", () => {
  const info = makeInfo("ADD", { A: 65536, B: null, Y: 65536 });
  const { node, result } = create(info, "rectangle", { label: 'scope/u<unsafe>"&', ref: { span: { line: 7, column: 3 } } });
  assert.ok(result.labels.length < 8);
  assert.match(markup(result), /65536/);
  assert.match(markup(result), /&lt;unsafe&gt;&quot;&amp;/);
  assert.doesNotMatch(markup(result), /<unsafe>/);
  const before = structuredClone({ node, info });
  Object.setPrototypeOf(before.info.properties, Object.getPrototypeOf(info.properties));
  Object.freeze(node.ports); Object.freeze(node); Object.freeze(info);
  assert.doesNotThrow(() => createOperatorSymbolPrimitives({ node, operatorInfo: info }));
  assert.deepEqual({ node, info }, before);
  assert.throws(() => createOperatorSymbolPrimitives({ node: { ...node, width: NaN }, operatorInfo: info }), error =>
    error.code === "operator-symbol-invalid-geometry" && error.diagnostic.nodeId === node.id && error.diagnostic.span.line === 7);
  const budget = { ...info, ports: Array.from({ length: OPERATOR_SYMBOL_LIMITS.ports + 1 }, (_, index) => ({ name: "p" + index, direction: "input", actualWidth: 1 })), interfaceStatus: "verified" };
  const limited = create(budget).result;
  assert.equal(limited.status, "unknown");
  assert.ok(limited.widthLabel.length < OPERATOR_SYMBOL_LIMITS.text);
  assert.ok(limited.captions.every(primitive => primitive.children[0].value.length <= OPERATOR_SYMBOL_LIMITS.text));
});

test("Netlist Scene consumes instance and expression symbols with unchanged ports, focus, selection outlines and Timing", () => {
  for (const expression of [false, true]) {
    const operatorInfo = makeInfo("ADD", { A: 8, B: 4, Y: 8 });
    if (expression) Object.assign(operatorInfo, { origin: "expression", selfWidth: 8, evaluationWidth: 16, connectionWidth: 16 });
    const node = { ...makeNode(operatorInfo), operatorInfo, isFocusedRoot: true, isActiveFocusedRoot: true,
      timing: { worstSlack: -0.5, badges: [{ pin: "Y", metric: "slack", value: -0.5 }],
        pins: { A: { slack: -0.4, at: 1, rt: 0.6 } } } };
    const before = structuredClone(node);
    Object.setPrototypeOf(before.operatorInfo.properties, Object.getPrototypeOf(node.operatorInfo.properties));
    const graph = { nodes: [node], edges: [], width: 300, height: 220, layoutProvider: "native-layered" };
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const primitive = createNetlistNodePrimitive(node, { gateSymbolMode });
      assert.equal(primitive.attributes["data-node-id"], node.id);
      assert.equal(primitive.attributes["data-operator-family"], "ADD");
      assert.equal(primitive.attributes["data-operator-status"], "verified");
      assert.match(primitive.attributes.class, /timing-critical focused-root focused-root-active/);
      assert.doesNotMatch(primitive.attributes.class, /blackbox/);
      const markup = serializeSvgPrimitive(primitive);
      assert.match(markup, /node-selection-outline/);
      assert.match(markup, /class="pin-dot pin-critical"/);
      assert.match(markup, /class="timing-badge timing-badge-bottom-right"/);
      assert.match(markup, expression ? /self 8 · eval 16 · out 16/ : /B actual 4/);
      for (const port of node.ports) assert.match(markup, new RegExp(`cx="${node.x + port.x}" cy="${node.y + port.y}"`));
      const widthLabel = primitive.children.find(item => item.children?.[0]?.value === createOperatorSymbolPrimitives({ node, operatorInfo }).widthLabel);
      const badge = primitive.children.find(item => String(item.attributes?.class).startsWith("timing-badge"));
      if (expression) assert.equal(widthLabel, undefined, "expression widths belong on wires and in Inspector");
      else assert.ok(widthLabel.attributes.y < badge.attributes.y);
      const options = { presentationPolicy: { gateSymbolMode } }, svg = renderSchematicSvg(graph, options);
      const plan = createProgressiveSchematicRenderPlan(graph, options);
      assert.equal(plan.renderNodes(0, 1)[0], serializeSvgPrimitive(createNetlistScene(graph, options).readNodes(0, 1)[0]));
      assert.match(svg, /data-operator-family="ADD"/);
      assert.match(createStandaloneSvg(svg), /data-operator-status="verified"/);
    }
    assert.deepEqual(node, before);
  }
});

test("Netlist Scene retains explicit unverified badges and ordinary scalar/unknown cell presentations", () => {
  for (const [family, expected] of [["PMUX", "unknown"], ["MUX", "mismatch"]]) {
    const operatorInfo = family === "MUX" ? makeInfo("MUX", { A: 8, B: 4, S: 1, Y: 8 }) : makeInfo("PMUX");
    const node = { ...makeNode(operatorInfo), operatorInfo };
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    assert.equal(primitive.attributes["data-operator-status"], expected);
    assert.match(serializeSvgPrimitive(primitive), expected === "mismatch" ? /interface mismatch/ : /unverified/);
  }
  const info = makeInfo("AND", { A: 1, B: 1, Y: 1 });
  const node = makeNode(info, { gateKind: "and", cellClass: undefined, inferenceSource: "builtin" });
  const legacy = createNetlistNodePrimitive({ ...node, operatorInfo: info }, { gateSymbolMode: "conventional" });
  assert.equal(legacy.attributes["data-operator-family"], undefined);
  assert.match(legacy.attributes.class, /gate-conventional/);
  const unknown = createNetlistNodePrimitive({ ...node, inferenceSource: "unknown", gateKind: "blackbox", operatorInfo: { family: null, recognized: false } });
  assert.equal(unknown.attributes["data-operator-family"], undefined);
  assert.match(unknown.attributes.class, /blackbox/);
});
