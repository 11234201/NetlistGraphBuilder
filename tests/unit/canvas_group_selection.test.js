import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasSelectionOverlay } from "../../src/render/canvas/canvas_selection_overlay.js";
import { createCanvasScenePainter, getCanvasDetailLevel } from "../../src/render/canvas/canvas_scene_painter.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";

function fixture(gateKind) {
  const reads = [], strokes = [], warnings = [];
  const theme = {
    readOverview: () => ({ selected: "purple" }),
    read(tag, attrs, group, width = 0) {
      const selected = group.includes("is-selected");
      const stroke = attrs.class === "gate-extra-shape" ? "gray" : selected ? "purple" : "blue";
      return { visible: true, opacity: 1, strokeOpacity: 1, fill: "none", stroke,
        width: Math.max(selected ? 2.6 : 3.2, width), dash: group.includes("is-compare-unmatched") ? [5, 3] : [] };
    }
  };
  const painter = createCanvasScenePainter(theme, { Path: class { constructor(d) { this.d = d; } },
    onWarning: (error, details) => warnings.push({ error, details }) });
  const context = {
    canvas: { width: 100, height: 100 }, clearRect() { strokes.length = 0; }, setTransform() {},
    beginPath() { this.path = []; }, moveTo(x, y) { this.path.push([x, y]); }, lineTo(x, y) { this.path.push([x, y]); },
    setLineDash(dash) { this.dash = dash; }, strokeRect(...rect) { this.stroke(rect); },
    stroke(path = this.path) { strokes.push({ path, width: this.lineWidth, color: this.strokeStyle, dash: this.dash }); }
  };
  const node = { id: "n", x: 10, y: 10, width: 20, height: 20,
    symbolSpec: svgElement("g", { class: "node" }, ["node-shape", "node-selection-outline"].map(name =>
      svgElement("path", { class: name, d: "M10 10 H30 V30 H10 Z" }))) };
  if (gateKind) {
    Object.assign(node, { kind: "cell", label: "gate", gateKind, width: 160, height: 80, ports: [] });
    node.symbolSpec = createNetlistNodePrimitive(node, { gateSymbolMode: "conventional" });
  }
  const wireItems = ["trunk", "branch"].map((id, i) => ({
    id, net: "bus", strokeWidth: 6, logicalEdgeIds: i ? ["b"] : ["a", "b"],
    points: [{ x: 0, y: i }, { x: 50, y: i }],
    readPaintSpec() {
      reads.push(id);
      return svgElement("g", { class: "edge" }, [svgElement("path", { class: "wire", d: "M0 " + i + " H50" })]);
    }
  }));
  const scene = createDisplayScene({ bounds: { width: 100, height: 100 }, nodes: [node], wireItems });
  const indexes = Object.create(scene.indexes, {
    wireItemsByEdgeId: { get() { assert.fail("overlap must not expand the full edge index"); } }
  });
  const overlay = createCanvasSelectionOverlay({ ...scene, indexes }, painter, context);
  const draw = (scale, wireIndexes = [0], compare = null, expectedWarnings = [], nodeIndexes) => {
    overlay.draw({ width: 100, height: 100, dpr: 2, projection: { scale, x: 0, y: 0 }, wireIndexes, nodeIndexes, compare },
      getCanvasDetailLevel(scale));
    assert.deepEqual(warnings, expectedWarnings);
    return [...strokes];
  };
  return { overlay, draw, reads, context, warnings };
}

test("Canvas keeps a selected rim around the original group stroke on the same node and wide bus geometry", () => {
  const { overlay, draw, reads } = fixture();
  overlay.setHighlights({ groups: [{ groupClass: "recon-path-a", wireIds: ["trunk", "branch"], nodeIds: ["n"] }] });
  overlay.setSelection({ nodeIds: ["n"], edgeIds: ["a"] });
  for (const scale of [0.125, 0.5, 1, 3]) {
    const strokes = draw(scale);
    assert.deepEqual(strokes.map(s => s.color), ["purple", "blue", "purple", "blue"]);
    for (const [outer, inner] of [strokes.slice(0, 2), strokes.slice(2)]) {
      assert.deepEqual(outer.path, inner.path);
      assert.ok(inner.width * scale >= 2);
      assert.ok(Math.abs((outer.width - inner.width) * scale - 3) < 1e-6);
    }
    if (scale === 0.125) assert.deepEqual(reads, []);
    else assert.equal(strokes[1].width, 6);
  }
  assert.deepEqual(reads, ["trunk"], "offscreen branches must stay lazy");
  assert.deepEqual(draw(1, [1]).map(s => s.color), ["blue", "purple", "blue"]);
  assert.deepEqual(reads, ["trunk", "branch"]);
  assert.deepEqual(draw(1, [], null, [], []), [], "offscreen nodes and wires must stay culled");
  assert.deepEqual(draw(1, [], null, [], [0]).map(s => s.color), ["purple", "blue"]);
  overlay.setHighlights({ groups: [] });
  assert.deepEqual(draw(1).map(s => s.color), ["purple", "purple"]);
  assert.deepEqual(overlay.getSelection().edgeIds, ["a"]);
});

test("Canvas counterpart and path share the outline policy and keep unmatched dashes", () => {
  const { overlay, draw } = fixture();
  const compare = { unmatchedNodeIds: new Set(["n"]), matchedNetNames: new Set() };
  overlay.setHighlights({ groups: [{ groupClass: "domain-highlight", wireIds: ["trunk"], nodeIds: ["n"] }],
    counterpart: { nodeIds: ["n"] }, path: { edgeIds: ["a"] } });
  for (const scale of [0.125, 1]) {
    const strokes = draw(scale, [0], compare);
    assert.deepEqual(strokes.map(s => s.color), ["purple", "blue", "purple", "blue"]);
    for (const { dash } of strokes) assert.deepEqual(dash, [5, 3]);
  }
  overlay.setHighlights({ counterpart: null, path: null });
  assert.deepEqual(draw(1).map(s => s.color), ["blue", "blue"]);
  overlay.setSelection({ nodeIds: ["n"], edgeIds: ["a"] });
  overlay.setHighlights({ groups: [] });
  for (const scale of [0.125, 1]) {
    const strokes = draw(scale, [0], compare);
    assert.deepEqual(strokes.map(s => s.color), ["purple", "purple"]);
    for (const { dash } of strokes) assert.deepEqual(dash, [5, 3]);
  }
});

test("small Canvas highlights probe sorted offsets, larger groups reuse the view and preserve paint order", () => {
  const nodes = Array.from({ length: 10001 }, (_, i) => ({ id: String(i) }));
  const wires = nodes.map(({ id }) => ({ id }));
  const indexes = { nodeById: new Map(nodes.map(node => [node.id, node])), addEdgeWires(selected, ids) {
    for (const id of ids) selected.add(wires[Number(id)]);
  } };
  const painted = [];
  const painter = { drawNodeHighlight: (_, node) => painted.push(node.id), drawWireHighlight: (_, wire) => painted.push(wire.id) };
  const overlay = createCanvasSelectionOverlay({ nodes, wireItems: wires, indexes }, painter, fixture().context);
  let probes = 0;
  const sorted = new Proxy(Array.from({ length: 5001 }, (_, i) => i * 2), {
    get(target, key) {
      if (/^\d+$/.test(String(key))) probes++;
      return target[key];
    }
  });
  const view = offsets => ({ width: 100, height: 100, projection: { x: 0, y: 0, scale: 1 }, dpr: 1,
    nodeIndexes: offsets, wireIndexes: offsets });
  const ids = ["10000", "7", "0"];
  overlay.setSelection({ nodeIds: ids, edgeIds: ids });
  for (let i = 0; i < 3; i++) {
    probes = 0;
    assert.equal(overlay.draw(view(sorted), "full"), true);
    assert.deepEqual(painted.splice(0), ["10000", "0", "10000", "0"]);
    assert.ok(probes < 180);
  }
  assert.equal(overlay.draw(view([]), "full"), false);
  const group = nodes.slice(0, 2500).reverse().map(node => node.id);
  overlay.setSelection({ nodeIds: group });
  const current = view(sorted);
  overlay.draw(current, "full");
  const expected = group.filter(id => Number(id) % 2 === 0);
  assert.deepEqual(painted.splice(0), expected);
  probes = 0;
  overlay.draw(current, "full");
  assert.equal(probes, 0);
  assert.deepEqual(painted.splice(0), expected);
  overlay.draw(view([0, 3, 20]), "full");
  assert.deepEqual(painted, ["0", "3", "20"]);
});

test("Canvas selection preserves both conventional XOR and XNOR arcs under a group", () => {
  for (const gateKind of ["xor", "xnor"]) {
    const { overlay, draw } = fixture(gateKind);
    overlay.setSelection({ nodeIds: ["n"] });
    const outlines = draw(1).map(s => s.path.d);
    assert.equal(new Set(outlines).size, 2);
    overlay.setHighlights({ groups: [{ groupClass: "recon-path-a", nodeIds: ["n"] }] });
    const strokes = draw(1);
    assert.deepEqual(strokes.map(s => s.color), ["purple", "blue", "purple", "blue"]);
    assert.deepEqual(strokes.map(s => s.path.d), outlines.flatMap(d => [d, d]));
  }
});

test("a failed selection stroke reports the original wire error once and retains both colors on fallback", () => {
  const { overlay, draw, context, warnings } = fixture();
  overlay.setHighlights({ groups: [{ groupClass: "recon-path-a", wireIds: ["trunk"] }] });
  overlay.setSelection({ edgeIds: ["a"] });
  const error = new Error("stroke failed");
  const expected = [{ error, details: { primitiveType: "wire", itemId: "trunk" } }];
  const stroke = context.stroke;
  context.stroke = () => { throw error; };
  draw(1, [0], null, expected);
  assert.equal(warnings[0].error, error);
  context.stroke = stroke;
  assert.deepEqual(draw(1, [0], null, expected).map(s => s.color), ["purple", "blue"]);
});
