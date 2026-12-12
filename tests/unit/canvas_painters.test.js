import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasScenePainter, getCanvasDetailLevel } from "../../src/render/canvas/canvas_scene_painter.js";
import { createCanvasPrimitivePainter } from "../../src/render/canvas/canvas_primitive_painter.js";
import { svgElement, svgText } from "../../src/render/svg_scene_renderer.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";

const style = Object.freeze({ visible: true, fill: "#ffffff", stroke: "#334155", width: 1.4,
  fillOpacity: 1, strokeOpacity: 1, opacity: 1, cap: "round", join: "round", dash: [],
  font: "700 9px Arial", align: "center", strokeFirst: true });

class TestPath {
  constructor(text) { this.text = text; }
  rect() {}
  roundRect() {}
  arc() {}
  moveTo() {}
  lineTo() {}
  closePath() {}
}

function fixture() {
  const painted = [];
  const calls = [];
  const warnings = [];
  const theme = {
    read(tag, attributes, group) { calls.push([tag, attributes.class, group]); return style; },
    readOverview: () => ({ wire: "#475569", node: "#334155", critical: "#b91c1c", selected: "#c2410c" }),
    clear() {}
  };
  const ctx = { fill(path) { painted.push(["fill", path]); }, stroke(path) { painted.push(["stroke", path]); },
    strokeText(...args) { painted.push(["halo", ...args]); }, fillText(...args) { painted.push(["text", ...args]); },
    strokeRect(...args) { painted.push(["fallback", ...args]); }, fillRect(...args) { painted.push(["box", ...args]); },
    setLineDash() {} };
  const painter = createCanvasScenePainter(theme, { Path: TestPath, onWarning: (...args) => warnings.push(args) });
  return { ctx, painter, painted, calls, warnings };
}

test("Canvas opaque highlight classes use the shared theme for full symbols and overview outlines", () => {
  const { ctx, painter, calls, painted } = fixture();
  const node = { id: "cell", x: 0, y: 0, width: 20, height: 20, symbolSpec: svgElement("g", { class: "node" }, [
    svgElement("rect", { class: "node-shape", x: 0, y: 0, width: 20, height: 20 })]) };
  const wire = { id: "wire", points: [{ x: 0, y: 0 }, { x: 20, y: 20 }], paintSpec: svgElement("g", { class: "edge" }, [
    svgElement("path", { class: "wire", d: "M 0 0 L 20 20" })]) };
  Object.assign(ctx, { beginPath() {}, moveTo() {}, lineTo() {} });
  for (const detail of ["full", "overview"]) {
    painter.drawNodeHighlight(ctx, node, detail, { groupClass: "domain-branch-a" });
    painter.drawWireHighlight(ctx, wire, detail, 1, "selected", "domain-branch-a");
    assert.ok(calls.slice(-2).every(call => call[2].endsWith("domain-branch-a")));
    assert.equal(ctx.strokeStyle, style.stroke);
  }
  assert.ok(painted.some(([kind]) => kind === "stroke"));
  assert.ok(painted.some(([kind]) => kind === "fallback"));
});

test("Canvas draws SVG gate, pin, operator caption and timing badge primitives at their existing geometry", () => {
  const { ctx, painter, painted, calls } = fixture();
  const symbolSpec = svgElement("g", { class: "node timing-critical" }, [
    svgElement("path", { class: "node-shape", d: "M 0 0 L 10 0 Q 20 10 10 20 Z" }),
    svgElement("circle", { class: "pin-bubble", cx: 20, cy: 10, r: 2, "data-pin-name": "Z", "data-pin-terminal": "terminal.z" }),
    svgElement("text", { class: "gate-kind operator-notation", x: 10, y: 12 }, [svgText("×")]),
    svgElement("text", { class: "timing-badge", x: 12, y: 18 }, [
      svgElement("tspan", { x: 12, dy: 0 }, [svgText("slack -0.5")]),
      svgElement("tspan", { x: 12, dy: 5 }, [svgText("delay 1.2")])
    ])
  ]);
  const node = { id: "cell", x: 0, y: 0, width: 20, height: 20, timingClass: "timing-critical", symbolSpec };
  painter.drawNode(ctx, node, getCanvasDetailLevel(0.15));
  assert.deepEqual(painted.splice(0), [["box", 0, 0, 20, 20]]);
  assert.equal(ctx.fillStyle, "#b91c1c");
  painter.drawNode(ctx, node, getCanvasDetailLevel(0.45));
  assert.deepEqual(painted.splice(0).filter(([kind]) => kind === "text"), [["text", "×", 10, 12]]);
  painter.drawNode(ctx, node, getCanvasDetailLevel(1));
  assert.deepEqual(painted.splice(0).slice(-4), [
    ["halo", "slack -0.5", 12, 18], ["text", "slack -0.5", 12, 18],
    ["halo", "delay 1.2", 12, 23], ["text", "delay 1.2", 12, 23]
  ]);
  painter.drawNodeHighlight(ctx, node, "full", { pins: new Set(["terminal.z"]), outline: false });
  assert.deepEqual(calls.at(-1), ["circle", "pin-bubble is-selected", "node timing-critical is-selected"]);
});

test("malformed Canvas shape degrades to a local outline and reports its original failure once", () => {
  const { ctx, painter, painted, warnings } = fixture();
  const node = { id: "bad", x: 5, y: 8, width: 9, height: 10,
    symbolSpec: svgElement("path", { class: "node-shape", d: "M NaN 12 Z" }) };
  painter.drawNode(ctx, node, "full");
  painter.drawNode(ctx, node, "full");
  assert.deepEqual(painted, [["fallback", 5, 8, 9, 10], ["fallback", 5, 8, 9, 10]]);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0][0] instanceof TypeError);
  assert.deepEqual(warnings[0][1], { primitiveType: "node", itemId: "bad" });
});

test("Canvas overview preserves every primary port label while cells keep lazy symbols and secondary text stays hidden", () => {
  const { ctx, painter, painted, warnings } = fixture();
  let cellReads = 0, portReads = 0;
  const cell = { id: "cell", kind: "cell", x: -40, y: -30, width: 100, height: 80,
    get symbolSpec() { cellReads++; throw new Error("Cell overview must not read SVG symbols"); } };
  painter.drawNode(ctx, cell, "overview");
  assert.equal(cellReads, 0);
  assert.deepEqual(painted.splice(0), [["box", -40, -30, 100, 80]]);
  for (const kind of ["input", "output", "focus-input", "focus-output"]) {
    const source = { id: kind, kind, label: "primary " + kind, x: -400, y: -300, width: 120, height: 28,
      timing: { badge: { label: "hidden timing" } } };
    const primitive = createNetlistNodePrimitive(source);
    const label = primitive.children.find(item => item.tag === "text" && isPortLabelClass(item.attributes.class));
    const node = { ...source, get symbolSpec() { portReads++; return primitive; } };
    for (const scale of [0.1, 0.45]) {
      painter.drawNode(ctx, node, getCanvasDetailLevel(scale));
      assert.deepEqual(painted.splice(0).filter(([kind]) => kind === "text"),
        [["text", source.label, label.attributes.x, label.attributes.y + 6]], "hidden badge must recenter the port's primary text");
    }
  }
  assert.equal(portReads, 8);
  assert.deepEqual(warnings, []);
});

test("Canvas middle detail hides cell instance names while retaining the gate caption", () => {
  const { ctx, painter, painted } = fixture();
  const node = { id: "cell", kind: "cell", x: 0, y: 0, width: 120, height: 80,
    symbolSpec: svgElement("g", { class: "node" }, [
      svgElement("text", { class: "gate-kind", x: 60, y: 22 }, [svgText("AND")]),
      svgElement("text", { class: "node-label", x: 60, y: 42 }, [svgText("hidden instance")]),
      svgElement("text", { class: "node-meta", x: 60, y: 72 }, [svgText("hidden metadata")])
    ]) };
  painter.drawNode(ctx, node, "middle");
  assert.deepEqual(painted.filter(([kind]) => kind === "text"), [["text", "AND", 60, 22]]);
});

test("an overview port symbol failure keeps its original exception and degrades once", () => {
  const { ctx, painter, painted, warnings } = fixture();
  const cause = new Error("port presentation unavailable");
  const failure = Object.assign(new Error("port symbol failed", { cause }), { code: "test.port-symbol-failed" });
  let reads = 0;
  const node = { id: "port", kind: "input", x: -40, y: -30, width: 100, height: 28,
    get symbolSpec() { reads++; throw failure; } };
  painter.drawNode(ctx, node, "overview");
  painter.drawNode(ctx, node, "overview");
  assert.equal(reads, 1);
  assert.deepEqual(painted, [["fallback", -40, -30, 100, 28], ["fallback", -40, -30, 100, 28]]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], failure);
  assert.equal(warnings[0][0].cause, cause);
  assert.deepEqual(warnings[0][1], { primitiveType: "node", itemId: "port" });
});

test("Canvas textLength scales glyphs and halos about every anchor without leaking its transform", () => {
  for (const align of ["left", "center", "right"]) for (const target of [20, 120]) for (const strokeFirst of [true, false]) {
    const ctx = textContext({ a: 2, d: 3, e: 17, f: -13 });
    const originalTransform = { ...ctx.transform };
    const painter = createCanvasPrimitivePainter({ read: () => ({ ...style, align, strokeFirst }) });
    const text = svgElement("text", { x: -40, y: -30, textLength: target, lengthAdjust: "spacingAndGlyphs" }, [svgText("WWWWW")]);
    painter.paint(ctx, text);
    assert.deepEqual(ctx.transform, originalTransform);
    assert.equal(ctx.saved.length, 0);
    assert.equal(ctx.measurements, 1);
    assert.equal(ctx.globalAlpha, 1);
    assert.deepEqual(ctx.painted.map(item => item.kind), strokeFirst ? ["stroke", "fill"] : ["fill", "stroke"]);
    const anchorFraction = align === "left" ? 0 : align === "center" ? 0.5 : 1;
    for (const item of ctx.painted) {
      assert.equal(item.align, align);
      assert.equal(item.left, 17 + 2 * (-40 - target * anchorFraction));
      assert.equal(item.right - item.left, 2 * target);
      assert.equal(item.baseline, -13 + 3 * -30);
      if (item.kind === "stroke") assert.equal(item.lineWidth, style.width);
    }
    painter.paint(ctx, svgElement("text", { x: 4, y: 8 }, [svgText("unfitted")]));
    assert.equal(ctx.measurements, 1, "unfitted text keeps the measurement-free path");
    assert.deepEqual(ctx.painted.at(-1).transform, originalTransform);
  }
});

test("Canvas fitted text preserves span baselines and restores state when fill or stroke fails", () => {
  const ctx = textContext();
  const painter = createCanvasPrimitivePainter({ read: () => style });
  painter.paint(ctx, svgElement("text", { x: -40, y: -30 }, [
    svgElement("tspan", { x: -20, dy: 5, textLength: 30, lengthAdjust: "spacingAndGlyphs" }, [svgText("WWWWW")]),
    svgElement("tspan", { x: -10, dy: 7 }, [svgText("plain")])
  ]));
  assert.deepEqual(ctx.painted.filter(item => item.kind === "fill").map(item => [item.baseline, item.right - item.left]), [[-25, 30], [-18, 60]]);
  for (const kind of ["fillText", "strokeText"]) {
    const failed = textContext({ a: 2, d: 3, e: 17, f: -13 });
    const originalTransform = { ...failed.transform };
    const error = new Error("text paint failed");
    failed[kind] = () => { throw error; };
    assert.throws(() => painter.paint(failed,
      svgElement("text", { x: -40, y: -30, textLength: 20, lengthAdjust: "spacingAndGlyphs" }, [svgText("WWWWW")])), value => value === error);
    assert.deepEqual(failed.transform, originalTransform);
    assert.equal(failed.saved.length, 0);
    assert.equal(failed.globalAlpha, 1);
  }
});

test("invalid Canvas text fitting reports the original bounded primitive failure only once", () => {
  const invalid = [
    { attributes: { textLength: -1 } }, { attributes: { textLength: Infinity } },
    { attributes: { textLength: "" } }, { attributes: { textLength: true } },
    { attributes: { textLength: 20, lengthAdjust: "spacing" } },
    { attributes: { textLength: 20, lengthAdjust: undefined } },
    { measured: NaN }, { measured: Infinity }, { measured: -1 }, { measured: 0 },
    { measured: Number.MIN_VALUE, attributes: { textLength: Number.MAX_VALUE } }
  ];
  for (const entry of invalid) {
    const { painter, warnings } = fixture();
    const ctx = textContext();
    ctx.strokeRect = () => {};
    if (Object.hasOwn(entry, "measured")) ctx.measureText = () => ({ width: entry.measured });
    const node = { id: "bad-fit", x: -100, y: -100, width: 120, height: 80,
      symbolSpec: svgElement("text", { x: -40, y: -30, textLength: 20, lengthAdjust: "spacingAndGlyphs", ...entry.attributes }, [svgText("WWWWW")]) };
    painter.drawNode(ctx, node, "full");
    painter.drawNode(ctx, node, "full");
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0][0] instanceof Error);
    assert.match(warnings[0][0].stack, /canvas_primitive_painter\.js/);
    assert.deepEqual(warnings[0][1], { primitiveType: "node", itemId: "bad-fit" });
    assert.equal(ctx.painted.length, 0);
    assert.equal(ctx.saved.length, 0);
    assert.deepEqual(ctx.transform, { a: 1, d: 1, e: 0, f: 0 });
  }
  const zero = textContext();
  createCanvasPrimitivePainter({ read: () => style }).paint(zero,
    svgElement("text", { x: -40, y: -30, textLength: 0, lengthAdjust: "spacingAndGlyphs" }, [svgText("WWWWW")]));
  assert.ok(zero.painted.every(item => Number.isFinite(item.left) && item.left === item.right));
});

test("actual Canvas long cell captions fit the same signed paint envelope as SVG", () => {
  for (const title of ["W".repeat(100), "界".repeat(100)]) for (const gateSymbolMode of ["rectangle", "conventional"]) {
    const node = { id: "wide", kind: "cell", gateKind: "and", label: "u", title, hasExplicitTitle: true,
      x: -1000, y: -700, width: 128, height: 80, ports: [] };
    const primitive = createNetlistNodePrimitive(node, { gateSymbolMode });
    const caption = primitive.children.find(item => item.tag === "text" && item.attributes.class === "gate-kind");
    const bounds = getNetlistNodePaintBounds(node);
    const ctx = textContext();
    createCanvasPrimitivePainter({ read: () => style }).paint(ctx, caption);
    assert.ok(caption.attributes.textLength < title.length * 12, "fixture must need real glyph compression");
    for (const item of ctx.painted) {
      assert.ok(Math.abs(item.right - item.left - caption.attributes.textLength) < 1e-8);
      assert.ok(item.left >= bounds.x && item.right <= bounds.x + bounds.width);
      assert.ok(item.baseline - 12 * 1.3 >= bounds.y && item.baseline + 12 * 0.4 <= bounds.y + bounds.height);
    }
  }
});

test("ordinary Canvas instance labels consume the shared SVG fitting primitive", () => {
  for (const label of ["W".repeat(100), "界".repeat(100), "short"]) {
    const node = { id: "long-instance", kind: "cell", gateKind: "and", label, title: "AND",
      x: -1000, y: -700, width: 220, height: 80, ports: [] };
    const before = structuredClone(node), primitive = createNetlistNodePrimitive(node, { gateSymbolMode: "rectangle" });
    const text = primitive.children.find(item => item.tag === "text" && item.attributes.class === "node-label");
    const ctx = textContext(); createCanvasPrimitivePainter({ read: () => style }).paint(ctx, text);
    if (label === "short") {
      assert.equal(text.attributes.textLength, undefined); assert.equal(ctx.measurements, 0);
    } else for (const item of ctx.painted) {
      assert.equal(text.attributes.textLength, 202);
      assert.ok(Math.abs(item.right - item.left - 202) < 1e-8);
      assert.ok(item.left >= node.x + 9 && item.right <= node.x + node.width - 9);
    }
    assert.deepEqual(node, before);
  }
});

function textContext(transform = { a: 1, d: 1, e: 0, f: 0 }) {
  const context = { transform: { ...transform }, saved: [], painted: [], measurements: 0, globalAlpha: 1,
    save() { this.saved.push({ transform: { ...this.transform }, globalAlpha: this.globalAlpha, lineWidth: this.lineWidth }); },
    restore() { Object.assign(this, this.saved.pop()); },
    translate(x, y) { this.transform.e += this.transform.a * x; this.transform.f += this.transform.d * y; },
    scale(x, y) { this.transform.a *= x; this.transform.d *= y; },
    measureText(label) { this.measurements++; return { width: label.length * 12 }; },
    fillText(label, x, y) { record("fill", label, x, y); },
    strokeText(label, x, y) { record("stroke", label, x, y); },
    setLineDash() {}
  };
  function record(kind, label, x, y) {
    const transform = context.transform;
    const width = label.length * 12;
    const fraction = context.textAlign === "center" ? 0.5 : context.textAlign === "right" ? 1 : 0;
    const left = transform.e + transform.a * (x - width * fraction);
    context.painted.push({ kind, label, align: context.textAlign, transform: { ...transform }, lineWidth: context.lineWidth,
      left, right: left + transform.a * width, baseline: transform.f + transform.d * y });
  }
  return context;
}

function isPortLabelClass(value) { return /(?:^|\s)port-label(?:\s|$)/.test(value); }
