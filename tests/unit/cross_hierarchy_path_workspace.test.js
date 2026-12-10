import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createCrossHierarchyEndpointPicker, readCrossHierarchyPathQuery } from "../../src/app/cross_hierarchy_path_workspace.js";
import { createHierarchyGroupOverlay } from "../../src/render/hierarchy_group_overlay.js";
import { serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";

test("hierarchy picker retains canonical occurrences, pins, and selected lane order", () => {
  const design = parseVerilog(`
module leaf(input [0:3] a, output z);
  BUF_X1 gate0(.A(a[2]), .Z(z));
endmodule
module top(input [0:3] a, output x, output y);
  leaf u0(.a(a), .z(x));
  leaf u1(.a(a), .z(y));
endmodule`);
  const picker = createCrossHierarchyEndpointPicker(design, "d", "top");
  const start = picker.resolve("top/u1/a[1:3]");
  const pin = picker.resolve("top/u1/gate0/Z");
  const end = picker.resolve("top/y");
  assert.equal(picker.label(start), "top/u1/a[1:3]");
  assert.equal(picker.label(pin), "top/u1/gate0/Z");
  assert.notEqual(pin, picker.resolve("top/u0/gate0/Z"));
  assert.equal(picker.resolve("top/u1/missing"), null);
  const query = readCrossHierarchyPathQuery(null, { starts: [start], through: [pin], ends: [end] },
    { documentId: "d", unitId: "top" });
  assert.deepEqual(query.starts[0].signalSpan, { signalId: "a", left: 1, right: 3 });
  assert.deepEqual(query.through[0].ref, { documentId: "d", unitId: "leaf", occurrencePath: ["u1"],
    kind: "cell", localId: "gate0", terminalId: "Z" });
  assert.throws(() => picker.resolve('["hierarchy-endpoint",invalid]'), { code: "show-path.invalid-endpoint" });
});

test("path overlays group only nearby connected objects in the same occurrence and escape export labels", () => {
  const node = (id, x, hierarchyPath) => ({ id, x, y: 40, width: 40, height: 24, hierarchyPath });
  const occurrence = ["u<&"];
  const nodes = [node("a", 30, occurrence), node("b", 100, occurrence), node("c", 900, occurrence),
    node("d", 100, ["other"])];
  const edges = [{ source: "a", target: "b" }, { source: "b", target: "c" }, { source: "b", target: "d" }];
  const items = createHierarchyGroupOverlay(nodes, edges, "top");
  assert.equal(items.length, 3);
  const markup = items.map(serializeSvgPrimitive).join("");
  assert.match(markup, /top\/u&lt;&amp;/);
  assert.match(markup, /stroke-dasharray="5 4"/);
  assert.match(markup, /pointer-events="none"/);
  assert.deepEqual(createHierarchyGroupOverlay([...nodes].reverse(), [...edges].reverse(), "top"), items);
});
