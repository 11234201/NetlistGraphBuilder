import assert from "node:assert/strict";
import test from "node:test";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { getNetlistCellCaptions } from "../../src/domains/netlist/netlist_caption.js";
import { getWirePaintBounds } from "../../src/render/scene_bounds.js";
import { createProgressiveSchematicRenderPlan } from "../../src/domains/netlist/netlist_scene.js";
import { buildNodePorts } from "../../src/layout/nodeGeometry.js";

const tolerance = 1e-8;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
function closeBounds(actual, expected) {
  for (const key of ["x", "y", "width", "height"]) close(actual[key], expected[key]);
}
function contains(outer, inner) {
  assert.ok(outer.x <= inner.x + tolerance && outer.y <= inner.y + tolerance,
    `missing leading paint: ${JSON.stringify({ outer, inner })}`);
  assert.ok(outer.x + outer.width + tolerance >= inner.x + inner.width && outer.y + outer.height + tolerance >= inner.y + inner.height,
    `missing trailing paint: ${JSON.stringify({ outer, inner })}`);
}
function cell(dx = 0, dy = 0) {
  return { id: "cell", kind: "cell", gateKind: "and", label: "u0", title: "AND", metadataText: "short",
    x: -400 + dx, y: -300 + dy, width: 128, height: 108,
    ports: [{ pin: "A", side: "left", direction: "input", x: 0, y: 36 },
      { pin: "B", side: "left", direction: "input", x: 0, y: 72 },
      { pin: "Y", side: "right", direction: "output", x: 128, y: 54 }] };
}

// Test-only traversal measures the emitted primitives independently of the
// runtime descriptor helpers. No production bounds path reads SVG primitives.
function containsPrimitivePaint(bounds, primitive) {
  const a = primitive.attributes || {};
  const point = (x, y, radius = 0.7) => contains(bounds, { x: x - radius, y: y - radius, width: radius * 2, height: radius * 2 });
  if (primitive.tag === "text") {
    const nominal = String(a.class).includes("operator-notation") ? 19 : String(a.class).includes("gate-kind") ? 12
      : String(a.class).includes("node-label") ? 11 : String(a.class).includes("pin-label") ||
        String(a.class).includes("timing-badge") || String(a.class).includes("bus-tap-label") ? 9 : 8;
    const font = Number(a.style?.match(/font-size:\s*([\d.]+)px/)?.[1] ?? a["font-size"] ?? nominal);
    const text = (value, x, y, textLength = a.textLength) => {
      const width = textLength ?? String(value).length * font;
      const left = a["text-anchor"] === "end" ? x - width : a["text-anchor"] === "middle" ? x - width / 2 : x;
      const central = a["dominant-baseline"] === "central";
      contains(bounds, { x: left - 1.5, y: y - font * (central ? 0.85 : 1.3) - 1.5,
        width: width + 3, height: font * 1.7 + 3 });
    };
    let baseline = Number(a.y);
    for (const child of primitive.children) {
      if (child.tag === "tspan") {
        baseline += Number(child.attributes.dy || 0);
        text(child.children.map(item => item.value || "").join(""), Number(child.attributes.x ?? a.x), baseline, child.attributes.textLength);
      } else if (child.type === "text") text(child.value, Number(a.x), baseline);
    }
    return;
  }
  if (primitive.tag === "circle") point(Number(a.cx), Number(a.cy), Number(a.r) + 0.65);
  if (primitive.tag === "line") { point(Number(a.x1), Number(a.y1)); point(Number(a.x2), Number(a.y2)); }
  if (primitive.tag === "polyline" || primitive.tag === "polygon") {
    for (const vertex of String(a.points).split(/\s+/)) {
      const [x, y] = vertex.split(",").map(Number); point(x, y);
    }
  }
  if (primitive.tag === "rect" && a.fill !== "transparent") {
    contains(bounds, { x: Number(a.x) - 1.3, y: Number(a.y) - 1.3,
      width: Number(a.width) + 2.6, height: Number(a.height) + 2.6 });
  }
  if (primitive.tag !== "title") for (const child of primitive.children || []) containsPrimitivePaint(bounds, child);
}

const evidence = value => ({ value, source: "declared-interface" });
function operatorInfo(family, ports, extra = {}) {
  return { family, symbol: family, originalType: `OP_${family}`, interfaceStatus: "verified", widthStatus: "verified",
    provenance: "premapped", ports: ports.map(([name, role, direction, side = direction === "output" ? "right" : "left"]) =>
      ({ name, role, direction, side, roleSource: "declared-interface", actualWidth: 1, formalWidth: 1 })), ...extra };
}
function operatorNode(info, extra = {}) {
  const node = { ...cell(), gateKind: "blackbox", cellClass: "operator", operatorInfo: info,
    label: "界".repeat(30), width: 48, height: 12, ...extra };
  node.portDescriptors = info.ports.map(port => ({ pin: port.name, rawPin: port.name, role: port.role,
    side: port.side, direction: port.direction, busWidth: port.actualWidth }));
  node.ports = buildNodePorts(node, node);
  return node;
}

test("contained ordinary cells equal complete metrics across quadrants and port permutations", () => {
  for (const [dx, dy] of [[0, 0], [1000, 1000], [-1000, -1000], [1e6, -1e6], [-1e6, 1e6]]) {
    const node = cell(dx, dy), original = structuredClone(node);
    const direct = getNetlistNodePaintBounds(node);
    // An empty timing record contributes no badge or text geometry, while
    // requiring the complete path used by timing-capable nodes.
    const complete = getNetlistNodePaintBounds({ ...node, timing: {} });
    closeBounds(direct, complete);
    closeBounds(direct, { x: node.x - 3.1, y: node.y - 3.1, width: node.width + 6.2, height: node.height + 6.2 });
    closeBounds(getNetlistNodePaintBounds({ ...node, ports: node.ports.toReversed() }), direct);
    assert.deepEqual(node, original);
  }
});

test("real inferred captions and SVG fitting govern wide CJK and W paint in both symbol modes", () => {
  for (const entry of [{ gateKind: "and", width: 300, core: "界".repeat(26) },
    { gateKind: "and", width: 250, core: "W".repeat(23) },
    { gateKind: "buf", width: 300, core: "界".repeat(18) }]) {
    const node = { ...cell(), ...entry, label: "u", title: "short", height: 80, ports: [],
      namingInference: { status: "candidate", core: entry.core } };
    const bounds = getNetlistNodePaintBounds(node);
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const primitive = createNetlistNodePrimitive(node, { gateSymbolMode });
      const caption = primitive.children.find(item => item.tag === "text" && item.attributes.class === "gate-kind");
      assert.equal(caption.children[0].value, entry.core);
      const width = caption.attributes.textLength ?? entry.core.length * 12;
      const painted = { x: caption.attributes.x - width / 2, y: caption.attributes.y - 12 * 1.3,
        width, height: 12 * 1.7 };
      contains(bounds, painted);
      contains(getNetlistNodePaintBounds(node, { gateSymbolMode }), painted);
    }
  }
  const explicit = { ...cell(), hasExplicitTitle: true, title: "CUSTOM", namingInference: { status: "candidate", core: "ignored" } };
  assert.deepEqual(getNetlistCellCaptions(explicit), { rectangle: "CUSTOM", conventional: "CUSTOM" });
});

test("Scene metrics consume the actual symbol policy and omit only text absent from its SVG", () => {
  const node = { ...cell(), label: "界".repeat(150), metadataText: "W".repeat(300) };
  const conventional = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
  assert.equal(conventional.children.some(item => item.tag === "text" && ["node-label", "node-meta"].includes(item.attributes.class)), false);
  closeBounds(getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" }),
    { x: node.x - 3.1, y: node.y - 3.1, width: node.width + 6.2, height: node.height + 6.2 });
  const rectangle = createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
  assert.equal(rectangle.children.some(item => item.attributes?.class === "node-label"), true);
  assert.ok(getNetlistNodePaintBounds(node, { gateSymbolMode: "rectangle" }).width > node.width + 6.2);
});

test("legacy progressive plans retain rectangle text bounds when their symbol callback uses compatibility mode", () => {
  const node = { ...cell(), label: "界".repeat(150), metadataText: "W".repeat(300) };
  const graph = { nodes: [node], edges: [], width: 640, height: 420 };
  const plan = createProgressiveSchematicRenderPlan(graph);
  assert.match(plan.renderNodes(0, 1)[0], /class="node-label"/);
  contains(plan.bounds, getNetlistNodePaintBounds(node, { gateSymbolMode: "rectangle" }));
});

test("unknown and suppressed operator metadata uses the actual ordinary cell fallback in both modes", () => {
  const base = { ...cell(), width: 300, label: "界".repeat(150), metadataText: "W".repeat(300),
    hasExplicitTitle: true, title: "界".repeat(26) };
  for (const patch of [{ operatorInfo: { family: "UNKNOWN" } },
    { hasExplicitGateKind: true, operatorInfo: { family: "ADD" } },
    { operatorInfo: { family: "ADD", recognized: false } },
    { operatorInfo: { family: "ADD", semanticSource: "library" } }]) {
    const node = { ...base, ...patch }, original = structuredClone(node);
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const actual = createNetlistNodePrimitive(node, { gateSymbolMode });
      assert.equal(actual.attributes["data-operator-family"], undefined);
      containsPrimitivePaint(getNetlistNodePaintBounds(node, { gateSymbolMode }), actual);
      containsPrimitivePaint(getNetlistNodePaintBounds(node), actual);
    }
    assert.deepEqual(node, original);
  }
});

test("operator envelopes cover emitted compact notation, timing reflow, shortened pin labels and decorations", () => {
  const dff = operatorInfo("DFF", [["A", "data", "input"], ["B", "clock", "input", "top"],
    ["C", "reset", "input", "bottom"], ["Y", "result", "output"], ["Z", "inverted-result", "output"]],
  { properties: { clockEdge: evidence("falling"), resetKind: evidence("async"), resetPolarity: evidence("active-low"),
    resetValue: evidence("界".repeat(80)) } });
  const tri = operatorInfo("TRIBUF", [["A", "data", "input"], ["E", "enable", "input", "top"], ["Y", "result", "output"]],
    { properties: { enablePolarity: evidence("active-low") } });
  const mux = operatorInfo("MUX", [["A", "data", "input"], ["S", "select", "input", "top"], ["Y", "result", "output"]]);
  const compact = operatorInfo("SSHR", [["A", "data", "input"], ["B", "shift", "input"], ["Y", "result", "output"]]);
  const reduction = operatorInfo("REDUCE_AND", [["A", "data", "input"], ["Y", "result", "output"]]);
  const badges = [{ pin: "A", metric: "slack", value: -0.003 }, { pin: "Y", metric: "at", value: 12345 }];
  let actualDecorations = 0, actualCompactNotation = 0;
  for (const info of [dff, tri, mux, compact, reduction]) {
    for (const height of [12, 48, 96]) {
      for (const badgePosition of ["top-left", "top-right", "bottom-left", "bottom-right"]) {
        const node = operatorNode(info, { height, x: -400.25, y: -300.75, timing: { badges, badgePosition } });
        const original = structuredClone(node);
        for (const gateSymbolMode of ["rectangle", "conventional"]) {
          const actual = createNetlistNodePrimitive(node, { gateSymbolMode });
          assert.ok(actual.attributes["data-operator-family"]);
          containsPrimitivePaint(getNetlistNodePaintBounds(node, { gateSymbolMode }), actual);
          for (const item of actual.children) {
            if (item.attributes?.class?.includes("pin-clock-triangle")) actualDecorations++;
            if (item.attributes?.class?.includes("operator-notation")) actualCompactNotation++;
          }
        }
        assert.deepEqual(node, original);
      }
    }
  }
  assert.ok(actualDecorations > 0);
  assert.ok(actualCompactNotation > 0);
  const source = operatorNode(dff, { height: 12, timing: { badges, badgePosition: "top-right" } });
  const original = getNetlistNodePaintBounds(source, { gateSymbolMode: "conventional" });
  for (const [dx, dy] of [[1e6, -1e6], [-1e6, 1e6]]) {
    const node = { ...source, x: source.x + dx, y: source.y + dy };
    const shifted = getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" });
    closeBounds(shifted, { ...original, x: original.x + dx, y: original.y + dy });
    containsPrimitivePaint(shifted, createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" }));
  }
});

test("operator metrics preserve the SVG geometry failure code and bounded source context", () => {
  const info = operatorInfo("ADD", [["A", "data", "input"], ["Y", "result", "output"]]);
  const node = operatorNode(info, { width: NaN, ref: { span: { line: 7, column: 3 } } });
  const originalSpan = structuredClone(node.ref.span);
  for (const action of [() => getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" }),
    () => createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" })]) {
    assert.throws(action, error => {
      assert.equal(error.code, "operator-symbol-invalid-geometry");
      assert.equal(error.name, "TypeError");
      assert.equal(error.diagnostic.nodeId, node.id);
      assert.deepEqual(error.diagnostic.span, originalSpan);
      assert.ok(error.stack);
      assert.ok(JSON.stringify(error.diagnostic).length < 300);
      return true;
    });
  }
  assert.deepEqual(node.ref.span, originalSpan);
});

test("port, bus-adapter, hierarchy labels and small hubs retain their emitted paint", () => {
  const common = { pin: "BUS", x: 0, y: 6, direction: "input" };
  const tap = { pin: "Y", x: 6, y: -20, direction: "output" };
  const nodes = [
    ...["input", "output", "focus-input", "focus-output"].map(kind => ({ ...cell(), kind, width: 24, height: 12,
      label: "界".repeat(30), timing: { badge: { label: "slack -0.003" } } })),
    { ...cell(), kind: "wiring", gateKind: "split", width: 6, height: 12, busWidth: 16,
      ports: [common, tap], busAdapter: { commonPin: "BUS", taps: [{ pin: "Y", rangeLabel: "界界界界" }] } },
    { ...cell(), gateKind: "module", label: "界".repeat(40), title: "W".repeat(30), referencedModuleName: "child" },
    { ...cell(), kind: "hub", width: 2, height: 2 }
  ];
  for (const node of nodes) for (const gateSymbolMode of ["rectangle", "conventional"]) {
    containsPrimitivePaint(getNetlistNodePaintBounds(node, { gateSymbolMode }), createNetlistNodePrimitive(node, { gateSymbolMode }));
  }
});

test("full metrics retain small boxes, long labels, nonstandard pins, bubbles and timing exceptions", () => {
  const label = { ...cell(), label: "界".repeat(150) };
  closeBounds(getNetlistNodePaintBounds(label), getNetlistNodePaintBounds(cell()));
  const port = { ...label, kind: "input", ports: [] };
  assert.ok(getNetlistNodePaintBounds(port).width > port.width + 6.2);
  const outside = { ...cell(), ports: [{ pin: "A", x: -80, y: -40, side: "top", direction: "input" }] };
  contains(getNetlistNodePaintBounds(outside), { x: outside.x - 83.1, y: outside.y - 43.1, width: 6.2, height: 6.2 });
  const bubble = { ...cell(), outputBubble: true };
  contains(getNetlistNodePaintBounds(bubble), { x: bubble.x + bubble.width - 0.7, y: bubble.y + 54 - 5.7, width: 11.4, height: 11.4 });
  for (const height of [12, 24]) {
    const shallow = { ...cell(), height, ports: [] };
    contains(getNetlistNodePaintBounds(shallow), { x: shallow.x, y: shallow.y, width: shallow.width, height });
  }
  for (const patch of [{ x: null }, { width: Infinity }, { ports: [{ pin: "A", x: 0, y: NaN }] }]) {
    assert.throws(() => getNetlistNodePaintBounds({ ...cell(), ...patch }), { code: "render.scene-bounds-invalid" });
  }
});

test("two-point wire metrics equal the full point accumulator at signed and distant positions", () => {
  for (const [dx, dy] of [[0, 0], [1000, -1000], [-1000, 1000], [1e6, 1e6], [-1e6, -1e6]]) {
    const a = Object.freeze({ x: -100.25 + dx, y: -200.5 + dy });
    const b = Object.freeze({ x: -10.75 + dx, y: -200.5 + dy });
    const wire = { points: Object.freeze([a, b]), showLabel: false };
    const direct = getWirePaintBounds(wire);
    closeBounds(direct, getWirePaintBounds({ ...wire, points: [a, a, b] }));
    closeBounds(direct, getWirePaintBounds({ ...wire, junctions: [a] }));
    closeBounds(direct, getWirePaintBounds({ ...wire, points: [b, a] }));
    closeBounds(direct, { x: a.x - 6, y: a.y - 6, width: b.x - a.x + 12, height: 12 });
  }
});

test("wire arrows and other exceptions remain inside the complete paint envelope", () => {
  const wire = { points: [{ x: -100, y: -100 }, { x: -20, y: -100 }],
    arrowPoints: [{ x: -900, y: -800 }, { x: -880, y: -780 }] };
  contains(getWirePaintBounds(wire), { x: -906, y: -806, width: 12, height: 12 });
  const label = { ...wire, arrowPoints: [], label: "界".repeat(60), labelPoint: { x: -1000, y: -600 }, labelAnchor: "end" };
  assert.ok(getWirePaintBounds(label).x <= -1000 - 60 * 11 - 3);
  for (const patch of [{ points: [{ x: Infinity, y: 0 }, { x: 0, y: 0 }] },
    { arrowPoints: [{ x: NaN, y: 0 }] }, { appearance: { strokeWidth: Infinity } }]) {
    assert.throws(() => getWirePaintBounds({ ...wire, ...patch }), { code: "render.scene-bounds-invalid" });
  }
});
