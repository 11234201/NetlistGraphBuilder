import assert from "node:assert/strict";
import test from "node:test";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import { getNodeOverrideGeometry } from "../../src/layout/positionedRouting.js";
import { createSchematicScene } from "../../src/render/svgRenderer.js";
import { createNetlistScene, renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import {
  createSvgScene,
  createProgressiveSvgSceneRenderPlan,
  renderSvgScene,
  serializeSvgPrimitive,
  svgElement,
  svgText
} from "../../src/render/svg_scene_renderer.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";

test("Netlist selection outlines reserve the same shape without changing source geometry or hit areas", () => {
  for (const kind of ["cell", "input", "output", "constant", "hub"]) {
    const node = { id: `${kind}:u`, label: "u", kind, gateKind: "and", x: 40, y: 30, width: 160, height: 80, pins: [] };
    const before = JSON.stringify(node);
    for (const gateKind of ["and", "buf", "xor", "xnor"]) for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const input = { ...node, gateKind };
      const primitive = createNetlistNodePrimitive(input, { gateSymbolMode });
      const descendants = (entry) => [entry, ...(entry.children || []).flatMap(descendants)];
      const children = descendants(primitive);
      const shape = children.find((child) => child.attributes?.class === "node-shape");
      const outline = children.find((child) => child.attributes?.class === "node-selection-outline");
      assert.ok(shape && outline, `${kind} ${gateKind} ${gateSymbolMode}`);
      const shapeCount = children.filter((child) => ["node-shape", "gate-extra-shape"].includes(child.attributes?.class)).length;
      assert.equal(children.filter((child) => child.attributes?.class === "node-selection-outline").length, shapeCount);
      assert.equal(outline.tag, shape.tag);
      for (const name of ["d", "points", "x", "y", "cx", "cy", "r", "width", "height"]) {
        assert.equal(outline.attributes[name], shape.attributes[name], `${kind} ${name}`);
      }
      assert.equal(outline.attributes.visibility, "hidden");
      assert.equal(outline.attributes["pointer-events"], "none");
      assert.equal(outline.attributes["stroke-width"], 2.6);
      assert.equal(JSON.stringify(node), before);
      assert.deepEqual(input, { ...node, gateKind });
    }
  }
});

const graph = {
  moduleDisplayName: "scene & module",
  width: 320,
  height: 180,
  nodes: [{ id: "input:a", kind: "input", label: "a", x: 10, y: 20, width: 92, height: 28 }],
  edges: []
};

test("schematic scene is lazy and shares the generic SVG scene renderer", () => {
  const scene = createNetlistScene(graph);
  const plan = createProgressiveSvgSceneRenderPlan(scene);

  assert.equal(scene.nodeCount, 1);
  assert.equal(plan.renderNodes(0, 1).length, 1);
  assert.equal(renderSvgScene(scene), renderSchematicSvg(graph));
  assert.match(plan.openSvg, /aria-label="scene &amp; module schematic"/);
});

test("generic SVG scene renderer rejects graph-shaped input", () => {
  assert.throws(() => renderSvgScene(graph), /Expected an SVG scene/);
  assert.throws(() => createSchematicScene(graph), /node presentation/);
  assert.throws(() => createSvgScene({
    kind: "svg-scene.v1", bounds: { width: 10, height: 10 }, edgeCount: -1, nodeCount: 0,
    readEdges() { return []; }, readNodes() { return []; }
  }), /edgeCount/);
});

test("structured SVG primitives escape attributes and text centrally", () => {
  const primitive = svgElement("text", { class: "label", "data-name": 'a"&b' }, [svgText("<unsafe>")]);

  assert.equal(
    serializeSvgPrimitive(primitive),
    '<text class="label" data-name="a&quot;&amp;b">&lt;unsafe&gt;</text>'
  );
});

test("scene metadata is escaped at the generic renderer boundary", () => {
  const scene = createSvgScene({
    kind: "svg-scene.v1",
    bounds: { width: 10, height: 10 },
    ariaLabel: 'unsafe" onload="alert(1)',
    edgeCount: 0,
    nodeCount: 0,
    readEdges: () => [],
    readNodes: () => []
  });
  const svg = renderSvgScene(scene);
  assert.match(svg, /aria-label="unsafe&quot; onload=&quot;alert\(1\)"/);
  assert.doesNotMatch(svg, /"\s+onload=/);
  assert.throws(() => serializeSvgPrimitive(svgElement("g", { onload: "alert(1)" })), /Invalid SVG attribute/);
});

test("generic renderer rejects raw SVG fragments", () => {
  assert.throws(() => serializeSvgPrimitive('<script id="unsafe"></script>'), /Unknown SVG scene primitive/);
  assert.throws(() => serializeSvgPrimitive({ type: "fragment", markup: "<path></path>" }), /Unknown SVG scene primitive/);
});

test("Netlist presentation injection preserves legacy node geometry and markup", () => {
  const legacy = renderSvgScene(createNetlistScene(graph));
  const injected = renderSvgScene(createSchematicScene(graph, { createNodePrimitive: createNetlistNodePrimitive,
    getNodePaintBounds: getNetlistNodePaintBounds, useWorldBounds: true }));

  assert.equal(injected, legacy);
});

test("conventional gate symbols preserve the positioned bounds while changing only the primitive", () => {
  const cellGraph = {
    moduleDisplayName: "gates",
    width: 240,
    height: 160,
    nodes: [{
      id: "cell:u0",
      kind: "cell",
      gateKind: "xor",
      label: "u0",
      title: "XOR",
      subtitle: "XOR2",
      x: 40,
      y: 30,
      width: 160,
      height: 80,
      ports: [
        { pin: "A", direction: "input", side: "left", x: 0, y: 30 },
        { pin: "B", direction: "input", side: "left", x: 0, y: 50 },
        { pin: "Y", direction: "output", side: "right", x: 160, y: 40 }
      ]
    }],
    edges: []
  };
  const rectangle = renderSvgScene(createNetlistScene(cellGraph, {
    presentationPolicy: { gateSymbolMode: "rectangle" }
  }));
  const conventional = renderSvgScene(createNetlistScene(cellGraph, {
    presentationPolicy: { gateSymbolMode: "conventional" }
  }));

  assert.match(rectangle, /class="node xor cell"/);
  assert.match(rectangle, /<rect class="node-shape" x="40" y="30" width="160" height="80"><\/rect>/);
  assert.doesNotMatch(rectangle, /gate-extra-shape/);
  assert.match(conventional, /class="node xor cell gate-conventional"/);
  assert.match(conventional, /<path class="node-shape" d="M 47 42/);
  assert.match(conventional, /class="gate-extra-shape"/);
  const firstLead = conventional.match(/class="gate-port-lead" x1="40" y1="60" x2="([\d.]+)" y2="60"/);
  const outerArcContact = 40 + 2 * (160 - 7) * 0.18 * (18 / 56) * (38 / 56);
  assert.ok(firstLead && Math.abs(Number(firstLead[1]) - outerArcContact) < 0.001);
  assert.doesNotMatch(conventional, /<rect class="node-shape"/);
  assert.match(conventional, />XOR<\/text>/);
  assert.doesNotMatch(conventional, />u0<\/text>|>XOR2<\/text>|class="pin-label"/);
});

test("straight conventional input faces meet the existing left pins without a lead through the body", () => {
  const port = { pin: "A", direction: "input", side: "left", x: 0, y: 40 };
  for (const gateKind of ["and", "nand", "buf", "inv"]) {
    const node = { id: "cell:u", label: "u", kind: "cell", gateKind, x: 40, y: 30, width: 128, height: 80, ports: [port] };
    const rendered = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    assert.ok(!rendered.children.some(child => child.attributes.class === "gate-port-lead"), gateKind);
    const pin = rendered.children.find(child => child.attributes.class === "pin-dot");
    assert.deepEqual([pin.attributes.cx, pin.attributes.cy], [40, 70]);
  }
});

test("wide OR-family leads reach the concave silhouette and retain the positioned pin", () => {
  const port = { pin: "A", direction: "input", side: "left", x: 0, y: 50 };
  const output = { pin: "Y", direction: "output", side: "right", x: 400, y: 50 };
  for (const gateKind of ["or", "nor", "xor", "xnor"]) {
    const node = { id: "cell:u", label: "u", kind: "cell", gateKind, x: 40, y: 30, width: 400, height: 100,
      outputBubble: gateKind === "nor" || gateKind === "xnor", ports: [port, output] };
    const rectangle = createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
    const conventional = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const leads = conventional.children.filter(child => child.attributes.class === "gate-port-lead");
    assert.equal(leads.length, 1, gateKind);
    const contact = gateKind === "xor" || gateKind === "xnor" ? 40 + (400 - 7) * 0.09 : 76;
    assert.deepEqual(leads[0].attributes, { class: "gate-port-lead", x1: 40, y1: 80, x2: contact, y2: 80 }, gateKind);
    const markers = entry => entry.children.filter(child => child.tag === "circle").map(child => child.attributes);
    assert.deepEqual(markers(conventional), markers(rectangle), gateKind);
  }
});

test("compressing a conventional gate keeps the outer input pins on its silhouette", () => {
  const gate = { id: "cell:u", label: "u", kind: "cell", x: 40, y: 30,
    portDescriptors: Array.from({ length: 5 }, (_, index) => ({ pin: `A${index}`, direction: "input" })) };
  for (const gateKind of ["and", "xor"]) {
    const node = getNodeOverrideGeometry({ ...gate, gateKind }, null, { width: 128, height: 24 }, 36);
    const before = structuredClone(node);
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const svg = serializeSvgPrimitive(primitive);
    // At the outer anchor rows, the left contour must touch the actual pins.
    assert.match(svg, gateKind === "xor" ? /class="node-shape" d="M 47 34 / : /class="node-shape" d="M 40 34 /);
    assert.match(svg, gateKind === "xor" ? / 47 50(?: | Z)/ : / 40 50(?: | Z)/);
    assert.match(svg, /class="pin-dot" cx="40" cy="34"/);
    assert.match(svg, /class="pin-dot" cx="40" cy="50"/);
    const leads = primitive.children.filter(item => item.attributes.class === "gate-port-lead");
    assert.deepEqual(leads.map(({ attributes }) => attributes.y1), gateKind === "xor" ? [38, 42, 46] : []);
    assert.deepEqual(node, before);
  }
});

test("overridden conventional input sides meet the first outline point along their pin axis", () => {
  const cases = [
    { gateKind: "buf", side: "top", pin: [200, 0], from: [240, 30], to: [240, 61] },
    { gateKind: "and", side: "bottom", pin: [160, 100], from: [200, 130], to: [200, 118] },
    { gateKind: "or", side: "top", pin: [184, 0], from: [224, 30], to: [224, 51.5] },
    { gateKind: "xor", side: "right", pin: [400, 21.5], from: [440, 51.5], to: [227.78, 51.5] }
  ];
  for (const { gateKind, side, pin, from, to } of cases) {
    const node = { id: "cell:u", label: "u", kind: "cell", gateKind, x: 40, y: 30, width: 400, height: 100,
      ports: [{ pin: "A", direction: "input", side, x: pin[0], y: pin[1] }] };
    const rendered = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
    const lead = rendered.children.find(child => child.attributes.class === "gate-port-lead");
    assert.ok(lead, `${gateKind} ${side}`);
    const { x1, y1, x2, y2 } = lead.attributes;
    assert.deepEqual([x1, y1], from);
    assert.ok(Math.abs(x2 - to[0]) < 1e-8 && Math.abs(y2 - to[1]) < 1e-8, `${gateKind} ${side}: ${x2}, ${y2}`);
  }
});
