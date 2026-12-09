import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasScenePainter, getCanvasDetailLevel } from "../../src/render/canvas/canvas_scene_painter.js";
import { svgElement, svgText } from "../../src/render/svg_scene_renderer.js";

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
