import assert from "node:assert/strict";
import test from "node:test";
import { inspectNetAttributes } from "../../src/analysis/inspection_attributes.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { describeAttributeContent, renderAttributeBlock } from "../../src/ui/attributesPanel.js";

function render(inspection, page = 0) {
  const { blocks } = describeAttributeContent(inspection);
  return blocks.map(block => renderAttributeBlock(block, { pages: { "attributes:object": page } })).join("");
}

for (const kind of ["net", "wiring"]) {
  test(kind + " groups selected declarations first while retaining original targets, order and exact coverage", () => {
    const [module] = parseVerilog(`module t(input [0:7] a, output [7:0] y);
      // net: a[1:4], type = attr, tag=seen, tag=seen
      // net: a[6], type = attr, tag=outside
      // net: y, type = attr, tag=local
      assign y=a; endmodule`).modules;
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
    const data = inspectNetAttributes(graph, { signalId: "y", left: 4, right: 2 });
    assert.deepEqual(data.attributeOrigins, ["a", "a", "y"]);
    const html = render(immutableSnapshot({ kind, ...data }));
    assert.match(html, /Declaration[^]*local[^]*Folded alias[^]*seen/);
    assert.match(html, /y\[4:2\]/);
    assert.match(html, /a\[1:4\] · line 2/);
    assert.match(html, /a\[3:4\]/);
    assert.doesNotMatch(html, /outside|Multiple values/);
    assert.equal(html.match(/>seen<\/dd>/g)?.length, 2);
    assert.deepEqual(data.attributeOrigins, ["a", "a", "y"]);
    // A name-only annotation snapshot still has the structural range table.
    const old = { ...graph, attributeDeclarations: { a: { name: "a" }, y: { name: "y" } } };
    const restored = inspectNetAttributes(old, "y[4:2]");
    assert.deepEqual(restored.attributeCoverage, data.attributeCoverage);
    assert.equal(render({ kind, ...restored }), html);
  });
}

test("the singleton zero interval is a visible bit of a vector and a private slot of a scalar", () => {
  for (const [declaration, vector] of [["", false], ["[1:0]", true]]) {
    const [module] = parseVerilog(`module t(input ${declaration} a, output ${declaration} y);
      // net: y, type = attr, tag=local
      assign y=a; endmodule`).modules;
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false });
    const data = inspectNetAttributes({ ...graph, attributeDeclarations: { y: { name: "y" } } },
      { signalId: "y", left: 0, right: 0 });
    assert.equal(render({ kind: "net", ...data }).includes("Selected y[0]"), vector);
  }
});

test("selection intersections preserve sparse coverage and escape names independent of canonical conflict identities", () => {
  const name = "\\<raw>";
  const row = { category: "<kind>", key: "k", value: "<raw>", targetRange: { left: 9, right: 4 } };
  const inspection = { kind: "net", attributes: [row, { ...row, value: "different" }], attributeOrigins: [name, name],
    attributeCoverage: [
      { signalId: "left", name, primary: false, ranges: [{ left: 11, right: 8 }, { left: 6, right: 3 }], start: 0, count: 1 },
      { signalId: "right", name, primary: true, ranges: [{ left: 8, right: 3 }], start: 1, count: 1 }
    ] };
  const html = render(inspection);
  assert.match(html, /\\&lt;raw&gt; \[9:8\]/);
  assert.match(html, /\[6:4\]/);
  assert.doesNotMatch(html, /<raw>|<kind>|Multiple values/);
});

test("primary and aliases share one page budget without changing offsets or hiding conflicts on other pages", () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({ key: i % 203 ? "k" + i : "tag", value: i }));
  const inspection = immutableSnapshot({ kind: "wiring", attributes: rows,
    attributeOrigins: [...Array(204).fill("a"), "y"], attributeCoverage: [
      { signalId: "a", name: "a", primary: false, ranges: [{ left: 7, right: 0 }], start: 0, count: 204 },
      { signalId: "y", name: "y", primary: true, ranges: [{ left: 7, right: 0 }], start: 204, count: 1 }
    ] });
  const seen = [];
  for (const [page, length] of [[0, 100], [1, 100], [2, 5]]) {
    const html = render(inspection, page);
    const indices = [...html.matchAll(/data-attribute-index="(\d+)"/g)].map(match => Number(match[1]));
    assert.equal(indices.length, length);
    assert.equal(html.includes("Multiple values"), page !== 1);
    seen.push(...indices);
  }
  assert.deepEqual(seen, [204, ...Array.from({ length: 204 }, (_, i) => i)]);
});

test("wiring with no source evidence, a queried empty result, and a partial query stay distinct", () => {
  assert.equal(describeAttributeContent({ kind: "wiring" }).state, "inapplicable");
  assert.match(render({ kind: "wiring", attributes: [] }), /No attributes/);
  assert.match(render({ kind: "wiring", attributeState: "not-queried" }), /not queried/);
  assert.match(render({ kind: "wiring", attributeState: "partial" }), /Some attributes/);
  assert.match(render({ kind: "wiring", attributeState: "unavailable" }), /Attributes unavailable/);
  assert.match(render({ kind: "net", attributes: [{ key: "key", value: "kept" }],
    attributeCoverage: null, attributeOrigins: null }), />kept<\/dd>/);
});

test("sparse targets retain the original direction and report an exact count past the visible prefix", () => {
  const ranges = Array.from({ length: 64 }, (_, i) => ({ left: i * 2, right: i * 2 }));
  for (const spans of [ranges, ranges.toReversed()]) {
    const html = render({ kind: "wiring", attributes: [{ key: "k", value: "v", targetRange: { left: 98, right: 0 } }],
      attributeCoverage: [{ signalId: "a", name: "a", primary: true, start: 0, count: 1, ranges: spans }] });
    assert.match(html, /Selected a\[98\], \[96\][^]*\[60\], \+30 more ranges/);
    assert.doesNotMatch(html, /\[58\]|\[100\]/);
  }
});
