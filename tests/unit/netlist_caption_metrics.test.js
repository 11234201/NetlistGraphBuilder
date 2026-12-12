import assert from "node:assert/strict";
import test from "node:test";
import { getNetlistCellCaptions } from "../../src/domains/netlist/netlist_caption.js";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";

const cell = () => ({ id: "cell", kind: "cell", gateKind: "and", title: "Library title", label: "hierarchy/u",
  x: -1000000.25, y: 1000000.5, width: 128, height: 72,
  ports: [{ pin: "A", direction: "input", side: "left", x: 0, y: 36 }] });
const captionOf = primitive => primitive.children.find(item => item.tag === "text" && item.attributes.class === "gate-kind");

test("ordinary rectangle instance labels fit only long leaf names and preserve full source identity", () => {
  for (const leaf of ["long_name_".repeat(10), String.raw`\escaped[3:0]_${"W".repeat(50)}`,
    '<svg onload="bad">&' + 'W'.repeat(50), "short"]) {
    const node = { ...cell(), width: 220, label: "root/" + leaf, subtitle: "BUF", ref: { instance: "canonical/" + leaf } };
    const before = structuredClone(node), primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
    const label = primitive.children.find(item => item.tag === "text" && item.attributes.class === "node-label");
    assert.equal(label.children[0].value, leaf);
    if (leaf === "short") {
      assert.equal(label.attributes.textLength, undefined); assert.equal(label.attributes.lengthAdjust, undefined);
    } else {
      assert.equal(label.attributes.textLength, 202); assert.equal(label.attributes.lengthAdjust, "spacingAndGlyphs");
    }
    const tooltip = primitive.children.find(item => item.tag === "title");
    assert.ok(tooltip.children[0].value.includes(node.label));
    const markup = serializeSvgPrimitive(primitive);
    assert.ok(!markup.includes('<svg onload="bad">'));
    if (leaf.startsWith('<')) assert.ok(markup.includes('&lt;svg onload="bad"&gt;&amp;'));
    assert.deepEqual(node, before);
  }
});

test("fitted and hidden rectangle names do not inflate the viewport or paint bounds", () => {
  const policy = { gateSymbolMode: "rectangle" };
  for (const height of [72, 32, 16]) {
    const node = { ...cell(), width: 220, height, ports: [], label: "root/" + "W".repeat(300) };
    const short = { ...node, label: "root/u" };
    const bounds = value => createNetlistScene({ nodes: [value], edges: [] }, { presentationPolicy: policy }).bounds;
    assert.deepEqual(bounds(node), bounds(short));
    assert.deepEqual(getNetlistNodePaintBounds(node, policy), getNetlistNodePaintBounds(short, policy));
    assert.ok(getNetlistNodePaintBounds(node, policy).height < height + 10);
  }
});

test("caption choice remains shared with actual rectangle and conventional SVG", () => {
  const cases = [
    [{}, { rectangle: "Library title", conventional: "AND" }, true],
    [{ hasExplicitTitle: true, title: "EXPLICIT", namingInference: { status: "candidate", core: "ignored" } },
      { rectangle: "EXPLICIT", conventional: "EXPLICIT" }, true],
    [{ namingInference: { status: "candidate", core: "界W" } }, { rectangle: "界W", conventional: "界W" }, true],
    [{ hasExplicitTitle: true, title: "" }, { rectangle: "AND", conventional: "AND" }, true],
    [{ gateKind: "module", namingInference: { status: "candidate", core: "ignored" } },
      { rectangle: "Library title", conventional: "MODULE" }, false],
    [{ gateKind: "OddGate" }, { rectangle: "Library title", conventional: "ODDGATE" }, false]
  ];
  for (const [change, expected, gate] of cases) {
    const node = { ...cell(), ...change }, original = structuredClone(node);
    assert.deepEqual(getNetlistCellCaptions(node), expected);
    for (const gateSymbolMode of ["rectangle", "conventional"]) {
      const actual = captionOf(createNetlistNodePrimitive(node, { gateSymbolMode }));
      assert.equal(actual.children[0].value, gateSymbolMode === "conventional" && gate ? expected.conventional : expected.rectangle);
    }
    assert.deepEqual(node, original);
  }
});

test("ordinary caption proofs agree with complete metrics and contain actual fitted or wide-glyph text", () => {
  const changes = [{}, { gateKind: "buf" }, { width: 24, height: 12, ports: [] },
    { hasExplicitTitle: true, title: "W界".repeat(30) },
    { gateKind: "buf", width: 300, namingInference: { status: "candidate", core: "界".repeat(18) }, ports: [] },
    { ports: [{ pin: "A", direction: "input", side: "top", x: -40, y: -20 }] }, { outputBubble: true }];
  for (const change of changes) for (const gateSymbolMode of [undefined, "rectangle", "conventional"]) {
    const node = { ...cell(), metadataText: "W".repeat(100), ...change }, original = structuredClone(node);
    const policy = { gateSymbolMode }, direct = getNetlistNodePaintBounds(node, policy);
    // Empty timing emits no badge but forces the full metrics path.
    const complete = getNetlistNodePaintBounds({ ...node, timing: {} }, policy);
    for (const field of ["x", "y", "width", "height"]) assert.ok(Math.abs(direct[field] - complete[field]) <= 1e-8, field);
    const caption = captionOf(createNetlistNodePrimitive(node, policy)), a = caption.attributes;
    const font = Number(a.style?.match(/font-size:\s*([\d.]+)px/)?.[1] ?? 12);
    const width = a.textLength ?? caption.children[0].value.length * font;
    assert.ok(direct.x <= a.x - width / 2 + 1e-8);
    assert.ok(direct.x + direct.width >= a.x + width / 2 - 1e-8);
    assert.ok(direct.y <= a.y - font * 1.3 + 1e-8);
    assert.ok(direct.y + direct.height >= a.y + font * 0.4 - 1e-8);
    assert.deepEqual(node, original);
  }
});

test("caption conversion failures preserve the original error and cause", () => {
  const cause = new TypeError("caption cause"), original = new Error("caption conversion failed", { cause });
  const inputs = [
    { ...cell(), hasExplicitTitle: true, get title() { throw original; } },
    { ...cell(), gateKind: { toString() { throw original; } } }
  ];
  for (const node of inputs) for (const read of [() => getNetlistCellCaptions(node),
    () => getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" })]) {
    assert.throws(read, error => error === original && error.cause === cause && error.stack.includes("caption conversion failed"));
  }
  const descriptor = Object.getOwnPropertyDescriptor(String.prototype, "toUpperCase");
  try {
    Object.defineProperty(String.prototype, "toUpperCase", { ...descriptor, value: function () {
      if (String(this) === "custom") throw original;
      return descriptor.value.call(this);
    } });
    assert.throws(() => getNetlistCellCaptions({ ...cell(), gateKind: "custom" }), error => error === original && error.cause === cause);
  } finally { Object.defineProperty(String.prototype, "toUpperCase", descriptor); }
});

test("invalid node or pin geometry keeps bounded diagnostics without changing the source", () => {
  for (const change of [{ x: null }, { width: Infinity },
    { ports: [{ pin: "A", direction: "input", side: "left", x: 0, y: NaN }] }]) {
    const node = { ...cell(), ...change }, original = structuredClone(node);
    assert.throws(() => getNetlistNodePaintBounds(node, { gateSymbolMode: "conventional" }), error => {
      assert.equal(error.code, "render.scene-bounds-invalid");
      assert.equal(error.name, "RangeError");
      assert.equal(error.diagnostic.reason, "invalid-rectangle");
      assert.ok(error.stack);
      assert.ok(JSON.stringify(error.diagnostic).length < 300);
      return true;
    });
    assert.deepEqual(node, original);
  }
});
