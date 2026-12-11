import test from "node:test";
import assert from "node:assert/strict";
import { CELL_MAPPING_CHANGES } from "../../src/contracts/provider_snapshot.js";
import { renderCompareDiffHighlights } from "../../src/app/compare_selection_highlights.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { paintSvgCompare } from "../../src/ui/svg_viewport_selection.js";
import { createCanvasScenePainter } from "../../src/render/canvas/canvas_scene_painter.js";
import { createCanvasRenderer } from "../../src/render/canvas/canvas_renderer.js";
import { createCanvasThemeTokens } from "../../src/render/canvas/canvas_theme_tokens.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";

const palette = Object.fromEntries(CELL_MAPPING_CHANGES.map((kind, index) => [kind, "#" + (index + 1).toString().repeat(6)]));
function node(id) { return { id, kind: "cell", gateKind: "BUF", ref: { instance: id }, x: 10, y: 10, width: 20, height: 20,
  symbolSpec: svgElement("g", { class: "node" }, [svgElement("rect", { class: "node-shape", x: 10, y: 10, width: 20, height: 20 })]) }; }

test("shared Compare highlights publish independent side role maps with complete N:M member sets and preserve existing diff flags", () => {
  const leftMount = {}, rightMount = {}, published = { left: [], right: [] };
  registerViewportHost(leftMount, { setHighlights: value => published.left.push(value) });
  registerViewportHost(rightMount, { setHighlights: value => published.right.push(value) });
  const groups = CELL_MAPPING_CHANGES.map((change, index) => ({ id: change, change,
    leftNodeIds: change === "added" ? [] : ["left" + index], rightNodeIds: change === "removed" ? [] : ["right" + index] }));
  groups.at(-1).leftNodeIds.push("left-more"); groups.at(-1).rightNodeIds.push("right-more", "right-last");
  const mapping = Object.freeze({ groups }), compare = { graphs: { left: { nodes: groups.flatMap(group => group.leftNodeIds.map(node)) },
    right: { nodes: groups.flatMap(group => group.rightNodeIds.map(node)) } },
    analysis: { matchedPorts: [], unmatchedPorts: [], commonGateKinds: ["BUF"], commonNets: ["wire"], mapping } };
  const before = JSON.stringify(compare);
  renderCompareDiffHighlights({ compare, elements: { leftMount, rightMount } });
  for (const side of ["left", "right"]) {
    const value = published[side][0].compare;
    assert.equal(value.mappingKinds.size, side === "left" ? 5 : 6);
    assert.equal(value.mappingKinds.get(side + "-more"), "restructured");
    assert.ok(value.matchedNodeIds.has(side + "-more")); assert.ok(value.matchedNetNames.has("wire"));
    assert.throws(() => value.mappingKinds.set("bad", "added"), TypeError);
  }
  assert.equal(published.right[0].compare.mappingKinds.get("right-last"), "restructured");
  assert.equal(JSON.stringify(compare), before);
  compare.analysis = { ...compare.analysis, mapping: undefined }; renderCompareDiffHighlights({ compare, elements: { leftMount, rightMount } });
  assert.equal(published.left.at(-1).compare.mappingKinds.size, 0); assert.ok(published.left.at(-1).compare.matchedNodeIds.size);
  compare.analysis = null; renderCompareDiffHighlights({ compare, elements: { leftMount, rightMount } });
  assert.equal(published.left.at(-1).compare, null);
});

test("SVG fixed mapping classes/metadata coexist with matches and are cleared on source/view changes", () => {
  const make = id => { const classes = new Set(), attrs = new Map(); return { dataset: { nodeId: id }, classes, attrs,
    classList: { add: value => classes.add(value), remove: value => classes.delete(value) },
    setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key) }; };
  const nodes = CELL_MAPPING_CHANGES.map(make), mount = { querySelectorAll: selector => selector === ".node" ? nodes : [] };
  paintSvgCompare(mount, { matchedNodeIds: new Set(CELL_MAPPING_CHANGES), mappingKinds: new Map(CELL_MAPPING_CHANGES.map(kind => [kind, kind])) });
  nodes.forEach((node, index) => { assert.ok(node.classes.has("is-compare-match")); assert.ok(node.classes.has("is-mapping-" + CELL_MAPPING_CHANGES[index]));
    assert.equal(node.attrs.get("data-mapping-change"), CELL_MAPPING_CHANGES[index]); });
  paintSvgCompare(mount, { mappingKinds: new Map([["added", "constructor"]]) });
  for (const node of nodes) { assert.ok(![...node.classes].some(value => value.startsWith("is-mapping-"))); assert.equal(node.attrs.has("data-mapping-change"), false); }
  paintSvgCompare(mount, null); assert.ok(nodes.every(node => !node.classes.has("is-compare-match")));
});

test("Canvas renderer forwards mapping roles alongside unchanged matched/unmatched roles at both detail levels", () => {
  for (const scale of [0.1, 1]) {
    const frames = [], calls = [], scene = createDisplayScene({ bounds: { width: 100, height: 100 },
      nodes: [node("mapped"), node("legacy")], wireItems: [] });
    const renderer = createCanvasRenderer({ scene, painter: { drawNode: (...args) => calls.push(args.slice(2)) },
      context: { canvas: { width: 100, height: 100 }, setTransform() {}, clearRect() {} },
      requestFrame: callback => frames.push(callback), cancelFrame() {}, now: () => 0, onPaint() {}, onError: error => { throw error; } });
    renderer.paint({ width: 100, height: 100, dpr: 1, projection: { x: 0, y: 0, scale }, isCurrent: () => true,
      compare: { matchedNodeIds: new Set(["mapped"]), unmatchedNodeIds: new Set(["legacy"]), mappingKinds: new Map([["mapped", "replaced"]]) } });
    while (frames.length) frames.shift()();
    assert.deepEqual(calls, [[scale === 1 ? "full" : "overview", "matched", "replaced"], [scale === 1 ? "full" : "overview", "unmatched", undefined]]);
  }
});

class Path { rect() {} }
const paintStyle = { visible: true, fill: "white", stroke: "black", width: 1, opacity: 1, fillOpacity: 1, strokeOpacity: 1, dash: [] };
test("Canvas full symbols read the same fixed CSS classes while overview boxes use those theme colors", () => {
  const reads = [], warnings = [], theme = { clear() {}, readOverview: () => ({ mapping: palette, node: "base", matched: "match" }),
    read(tag, attributes, group) { reads.push(group); return paintStyle; } };
  const painter = createCanvasScenePainter(theme, { Path, onWarning: (...args) => warnings.push(args) });
  const context = { fillRect() {}, fill() {}, stroke() {}, setLineDash() {} }, cell = node("cell");
  for (const kind of CELL_MAPPING_CHANGES) {
    painter.drawNode(context, { ...cell, get symbolSpec() { assert.fail("Overview must remain lazy"); } }, "overview", "matched", kind);
    assert.equal(context.fillStyle, palette[kind]);
    painter.drawNode(context, cell, "full", "matched", kind); assert.ok(reads.at(-1).includes("is-compare-match is-mapping-" + kind));
  }
  painter.drawNode(context, cell, "overview", "matched", "__proto__"); assert.equal(context.fillStyle, "match");
  painter.drawNode(context, cell, "full", "matched"); assert.ok(!reads.at(-1).includes("is-mapping-")); assert.deepEqual(warnings, []);
});

test("mapping paint failures keep the original bounded primitive diagnostic once", () => {
  const original = new Error("mapping theme read failed", { cause: new Error("original style failure") }), warnings = [];
  const painter = createCanvasScenePainter({ clear() {}, readOverview: () => ({ node: "base" }), read() { throw original; } },
    { Path, onWarning: (...args) => warnings.push(args) });
  const cell = node("mapped"), context = { strokeRect() {}, setLineDash() {} };
  painter.drawNode(context, cell, "full", "matched", "restructured"); painter.drawNode(context, cell, "full", "matched", "restructured");
  assert.equal(warnings.length, 1); assert.equal(warnings[0][0], original); assert.deepEqual(warnings[0][1], { itemId: "mapped", primitiveType: "node" });
});

test("Canvas mapping overview colors are obtained from SVG group CSS rather than a second palette", () => {
  class Element {
    constructor(document) { this.ownerDocument = document; this.attrs = new Map(); this.children = []; this.style = { setProperty() {}, removeProperty() {} }; }
    setAttribute(key, value) { this.attrs.set(key, value); } removeAttribute(key) { this.attrs.delete(key); }
    append(child) { child.parent = this; this.children.push(child); } replaceChildren(child) { this.children = []; this.append(child); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  }
  const groups = [], document = { createElementNS() { return new Element(document); }, defaultView: {
    getComputedStyle(element) { const group = element.parent?.attrs.get("class") || ""; groups.push(group);
      const kind = /is-mapping-(\w+)/.exec(group)?.[1]; return { stroke: palette[kind] || "base", getPropertyValue: () => "" }; }
  } };
  const theme = createCanvasThemeTokens(new Element(document)); assert.deepEqual(theme.readOverview().mapping, palette);
  for (const kind of CELL_MAPPING_CHANGES) assert.ok(groups.includes("node is-mapping-" + kind));
});
