import assert from "node:assert/strict";
import test from "node:test";
import { createPaintEnvelope, getWirePaintBounds } from "../../src/render/scene_bounds.js";
import { getNetlistNodePaintBounds } from "../../src/domains/netlist/netlist_paint_bounds.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";

test("paint envelope combines signed rectangles, point radii and text anchors without moving its content", () => {
  const envelope = createPaintEnvelope();
  assert.deepEqual(envelope.bounds(), { x: 0, y: 0, width: 0, height: 0 });
  envelope.include({ x: -40, y: -30, width: 20, height: 10 });
  envelope.point(-60, -50, 5);
  envelope.text("界界", -100, -90, 10, "end");
  envelope.includeRect(-20, -40, 0, 0);
  assert.deepEqual(envelope.bounds(), { x: -122, y: -105, width: 102, height: 85 });
  assert.deepEqual(envelope.bounds(16), { x: -138, y: -121, width: 134, height: 117 });
  const result = envelope.bounds();
  result.x = 999;
  assert.equal(envelope.bounds().x, -122, "result records cannot mutate the accumulator");
  const legacy = createPaintEnvelope();
  legacy.include({ width: 10, height: 20 });
  assert.deepEqual(legacy.bounds(), { x: 0, y: 0, width: 10, height: 20 });
});

test("invalid paint inputs retain canonical bounded diagnostics and cannot partially change an envelope", () => {
  for (const fail of [
    envelope => envelope.include(null),
    envelope => envelope.include([]),
    envelope => envelope.include({ x: null, y: 0, width: 1, height: 1 }),
    envelope => envelope.include({ x: "-10", y: 0, width: 1, height: 1 }),
    envelope => envelope.includeRect(0, 0, -1, 2),
    envelope => envelope.includeRect(Symbol("x"), 0, 1, 1),
    envelope => envelope.includeRect(1e308, 0, 1e308, 1),
    envelope => envelope.point(NaN, 0),
    envelope => envelope.point("0", 0),
    envelope => envelope.point(0, null),
    envelope => envelope.point(0, 0, -1),
    envelope => envelope.point(0, 0, Infinity),
    envelope => envelope.text("label", 0, 0, Infinity),
    envelope => envelope.text("label", Infinity, 0, 11),
    envelope => envelope.text("label", 0, 0, -1)
  ]) {
    const envelope = createPaintEnvelope();
    envelope.includeRect(-30, -40, 10, 20);
    const before = envelope.bounds();
    assert.throws(() => fail(envelope), error => {
      assert.equal(error.code, "render.scene-bounds-invalid");
      assert.equal(error.name, "RangeError");
      assert.equal(error.diagnostic.reason, "invalid-rectangle");
      assert.ok(error.stack);
      assert.ok(JSON.stringify(error.diagnostic).length < 300);
      return true;
    });
    assert.deepEqual(envelope.bounds(), before);
  }
});

test("wire paint bounds retain every endpoint, elbow, junction and the widest glyph label", () => {
  const wire = { points: [{ x: -100, y: -100 }, { x: -20, y: -100 }],
    paintPoints: [{ x: -110, y: -100 }, { x: -20, y: -100 }],
    junctions: [{ x: -100, y: -130 }], label: "界".repeat(10),
    labelAnchor: "end", labelPoint: { x: -30, y: -100 }, appearance: { strokeWidth: 3 } };
  assert.deepEqual(getWirePaintBounds(wire), { x: -143, y: -136, width: 129, height: 42 });
});

test("one longest timing badge reserves the same envelope as all badge rows", () => {
  const base = { id: "cell", kind: "cell", label: "cell", gateKind: "and", x: -400, y: -300,
    width: 120, height: 80, ports: [] };
  const badges = [{ pin: "A", metric: "slack", value: -1 }, { pin: "B", metric: "at", value: 12345 },
    { pin: "宽引脚名称".repeat(10), metric: "slack", value: -0.003 }];
  const largest = "宽引脚名称".repeat(10) + " slack -0.003";
  for (const badgePosition of ["top-left", "top-right", "bottom-left", "bottom-right"]) {
    const multiple = getNetlistNodePaintBounds({ ...base, timing: { badges, badgePosition } });
    const single = getNetlistNodePaintBounds({ ...base, timing: { badge: { label: largest }, badgePosition } });
    assert.deepEqual(multiple, single);
  }
});

test("shallow port envelopes cover the actual raised primary label when timing badges are present", () => {
  for (const kind of ["input", "output", "focus-input", "focus-output"]) {
    const node = { id: kind, kind, label: "宽端口名称".repeat(30), x: -100, y: -200, width: 24, height: 12,
      timing: { badge: { label: "slack -0.003" } } };
    const label = createNetlistNodePrimitive(node).children.find(item =>
      item.tag === "text" && item.attributes.class?.split(" ").includes("port-label"));
    assert.ok(label);
    assert.equal(label.attributes.y, node.y + node.height / 2 - 2);
    const expected = { x: label.attributes.x - label.children[0].value.length * 11 / 2 - 2,
      y: label.attributes.y - 11 * 1.3 - 2, width: label.children[0].value.length * 11 + 4, height: 11 * 1.7 + 4 };
    const bounds = getNetlistNodePaintBounds(node);
    assert.ok(bounds.x <= expected.x && bounds.y <= expected.y);
    assert.ok(bounds.x + bounds.width >= expected.x + expected.width);
    assert.ok(bounds.y + bounds.height >= expected.y + expected.height);
  }
});
