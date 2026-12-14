import assert from "node:assert/strict";
import test from "node:test";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { createDisplayScene, getDisplayScene, getDisplaySceneIndexes } from "../../src/render/display_scene.js";
import { getSceneSpatialIndex } from "../../src/render/scene_spatial_index.js";
import { createSchematicScene } from "../../src/render/svgRenderer.js";
import { renderSvgScene, svgElement } from "../../src/render/svg_scene_renderer.js";

const geometry = () => ({ width: 640, height: 420, moduleDisplayName: "row & col", layoutProvider: "native-layered",
  nodes: [{ id: "cell:u", kind: "cell", gateKind: "module", referencedModuleName: "sub", label: "u", x: 30, y: 30, width: 80, height: 80,
    ports: [{ pin: "A", direction: "input", x: 0, y: 40 }] }],
  edges: [{ id: "e", net: "bus", busWidth: 4, points: [{ x: 5, y: 70 }, { x: 30, y: 70 }] }]
});

test("DisplayScene lazily shares SVG primitives and survives artifact snapshots", () => {
  const graph = geometry();
  const svg = createNetlistScene(graph);
  const originalMarkup = renderSvgScene(svg);
  const scene = getDisplayScene(immutableSnapshot(svg, { allowFunctions: true }));
  assert.equal(scene, svg.displayScene);
  assert.equal(scene.kind, "display-scene.v1");
  assert.equal(scene.domainId, "netlist");
  assert.equal(scene.layoutProvider, "native-layered");
  assert.equal(scene.wireCrossingStyle, "bridges");
  assert.equal(scene.nodes[0].targetModuleName, "sub");
  assert.equal(scene.nodes[0].ports[0].x, 30);
  assert.equal(scene.nodes[0].ports[0].y, 70);
  assert.deepEqual(scene.nodes[0].symbolSpec, svg.readNodes(0, 1)[0]);
  assert.deepEqual(scene.wireItems[0].paintSpec, svg.readEdges(0, 1)[0]);
  assert.equal(scene.wireItems[0].busWidth, 4);
  assert.equal(renderSvgScene(svg), originalMarkup);
  assert.equal(scene.indexes.nodeById.get("cell:u"), scene.nodes[0]);
  assert.deepEqual(scene.indexes.wireItemsByNet.get("bus"), scene.wireItems);
  assert.deepEqual(scene.indexes.wireItemsByEdgeId.get("e"), scene.wireItems);
  assert.equal(scene.indexes, scene.indexes);
  assert.throws(() => { scene.nodes[0].ports[0].x = 0; }, TypeError);
  assert.throws(() => { scene.wireItems[0].points[0].x = 0; }, TypeError);
  assert.throws(() => { scene.nodes.push({}); }, TypeError);
  assert.throws(() => { scene.indexes.nodeById.set("wrong", {}); }, TypeError);
  assert.throws(() => { scene.indexes.wireItemsByNet.get("bus").pop(); }, TypeError);
  assert.equal(graph.nodes[0].ports[0].x, 0);
});

test("live and detached scene indexes retain all separate segments owned by the same edge", () => {
  const { edges: [wire] } = geometry();
  const scene = createDisplayScene({ bounds: geometry(), nodes: [],
    wireItems: [["a"], ["b"], ["a", "b"], ["a"]].map((logicalEdgeIds, i) => ({ ...wire, id: "s" + i, logicalEdgeIds })) });
  assert.equal(getDisplaySceneIndexes(scene), scene.indexes);
  const detached = structuredClone(scene);
  assert.equal(Object.hasOwn(detached, "indexes"), false);
  for (const source of [scene, detached]) {
    const indexes = getDisplaySceneIndexes(source);
    assert.equal(getDisplaySceneIndexes(source), indexes);
    const selected = new Set();
    indexes.addEdgeWires(selected, ["a", "a"]);
    assert.deepEqual(new Set([...selected].map(item => item.id)), new Set(["s0", "s2", "s3"]));
    assert.deepEqual(indexes.wireItemsByEdgeId.get("a").map(item => item.id), ["s0", "s2", "s3"]);
  }
});

test("DisplayScene validation is lazy in SVG and preserves diagnostic codes", () => {
  const graph = geometry();
  let descriptorReads = 0, symbolReads = 0;
  const svg = createSchematicScene(graph, {
    createNodePrimitive: () => { symbolReads++; return svgElement("g"); },
    createDisplayNode: () => { descriptorReads++; return { id: "cell:u", x: 0, y: 0, width: 1, height: 1 }; }
  });
  renderSvgScene(svg);
  assert.equal(descriptorReads, 0);
  const scene = getDisplayScene(svg);
  assert.equal(descriptorReads, 1);
  assert.equal(symbolReads, 1);
  assert.equal(scene.nodes[0].symbolSpec, scene.nodes[0].symbolSpec);
  assert.equal(symbolReads, 2);

  const expected = { code: "render.display-scene-invalid" };
  assert.throws(() => createDisplayScene({ nodes: [], wireItems: [] }), expected);
  assert.throws(() => createDisplayScene({ bounds: { width: 5, height: 5 }, nodes: [],
    wireItems: [{ id: "e", points: [{ x: 1, y: 2 }, { x: Infinity, y: 1 }] }] }), expected);
  assert.throws(() => createDisplayScene({ bounds: { width: 5, height: 5 }, wireItems: [],
    nodes: [{ id: "n", x: NaN, y: 2, width: 2, height: 2 }] }), expected);
});

test("DisplayScene snapshots shared nested fields once per immutable scene", () => {
  const source = geometry();
  const signalSpan = { net: "bus", range: [3, 0] };
  const options = { bounds: source, nodes: [{ ...source.nodes[0], signalSpan,
    ports: [{ ...source.nodes[0].ports[0], signalSpan }] }],
    wireItems: [{ ...source.edges[0], signalSpan }] };
  const first = createDisplayScene(options);
  const span = first.nodes[0].signalSpan;
  assert.equal(first.nodes[0].ports[0].signalSpan, span);
  assert.equal(first.wireItems[0].signalSpan, span);
  assert.throws(() => { span.range[0] = 7; }, TypeError);
  signalSpan.range[0] = 7;
  assert.deepEqual(span.range, [3, 0]);
  assert.deepEqual(createDisplayScene(options).nodes[0].signalSpan.range, [7, 0]);
});

test("DisplayScene owns validated immutable numeric paint rectangles without sharing mutable metadata", () => {
  const nodeBounds = { x: -300, y: -200, width: 600, height: 400 };
  const wireBounds = Object.freeze({ x: -500, y: -400, width: 1000, height: 800 });
  const nodeMetadata = { range: [3, 0] };
  const scene = createDisplayScene({ bounds: { x: -1000, y: -1000, width: 2000, height: 2000 },
    nodes: [{ id: "n", x: -100, y: -100, width: 100, height: 80, paintBounds: nodeBounds, signalSpan: nodeMetadata }],
    wireItems: [{ id: "w", points: [{ x: -200, y: -100 }, { x: -100, y: -100 }], paintBounds: wireBounds }] });
  assert.notEqual(scene.nodes[0].paintBounds, nodeBounds);
  assert.notEqual(scene.wireItems[0].paintBounds, wireBounds, "external frozen objects are still copied");
  assert.deepEqual(scene.nodes[0].paintBounds, nodeBounds);
  assert.deepEqual(scene.wireItems[0].paintBounds, wireBounds);
  nodeBounds.x = 999; nodeMetadata.range[0] = 999;
  assert.equal(scene.nodes[0].paintBounds.x, -300);
  assert.equal(scene.nodes[0].signalSpan.range[0], 3);
  assert.throws(() => { scene.nodes[0].paintBounds.x = 999; }, TypeError);
  assert.throws(() => { scene.wireItems[0].paintBounds.width = 999; }, TypeError);
  for (const paintBounds of [{ x: null, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: -1, height: 1 },
    { x: 1e308, y: 0, width: 1e308, height: 1 }, { x: NaN, y: 0, width: 1, height: 1 }]) {
    assert.throws(() => createDisplayScene({ bounds: { width: 640, height: 420 }, wireItems: [],
      nodes: [{ id: "n", x: 0, y: 0, width: 100, height: 80, paintBounds }] }), { code: "render.display-scene-invalid" });
  }
});

test("bus adapter rail, common lead and branch taps retain separate SVG hits", () => {
  const graph = { ...geometry(), edges: [], nodes: [{ id: "join", kind: "wiring", gateKind: "join",
    label: "Join", x: 20, y: 20, width: 24, height: 20, busWidth: 4,
    ports: [{ pin: "high", x: 0, y: 3 }, { pin: "low", x: 0, y: 17 }, { pin: "out", x: 24, y: 10 }],
    busAdapter: { commonPin: "out", commonNet: "trunk", taps: [{ pin: "high", net: "hi" }, { pin: "low", net: "lo" }] } }] };
  const display = getDisplayScene(createNetlistScene(graph));
  assert.ok(display.nodes[0].ports.every(port => port.hitEnabled === false));
  const index = getSceneSpatialIndex(display);
  assert.deepEqual(index.hitTestPoint(37, 30), { kind: "node", nodeId: "join" });
  assert.equal(index.hitTestPoint(42, 30).kind, "wire");
  assert.equal(index.hitTestPoint(42, 30).netName, "trunk");
  assert.equal(index.hitTestPoint(25, 23).kind, "bus-tap");
  assert.equal(index.hitTestPoint(25, 23).netName, "hi");
});

test("Display pin targets match the actual SVG capability without inventing port or gate pins", () => {
  for (const extra of [
    { kind: "input", gateKind: "input", ref: { name: "data", direction: "input" } },
    { kind: "output", gateKind: "output", ref: { name: "data", direction: "output" } },
    { kind: "focus-input", gateKind: "input" },
    { kind: "focus-output", gateKind: "output" },
    { kind: "cell", gateKind: "and" },
    { kind: "cell", gateKind: "module", referencedModuleName: "child" },
    { kind: "cell", gateKind: "blackbox" }
  ]) {
    const node = { id: "n", label: "data", x: -1800, y: -1700, width: 120, height: 80,
      ports: [{ pin: "A", rawPin: "A", direction: "input", side: "left", x: 0, y: 40 }], ...extra };
    const graph = { width: 640, height: 420, nodes: [node], edges: [{ id: "wire", net: "data[3:0]",
      points: [{ x: node.x - 100, y: node.y + 40 }, { x: node.x, y: node.y + 40 }] }] };
    const scene = createNetlistScene(graph), display = getDisplayScene(scene);
    const actualSvg = scene.readNodes(0, 1)[0];
    const targets = [], highlightedPins = [];
    function visit(item) {
      if (item.attributes?.["data-pin-terminal"] === "A") highlightedPins.push(item);
      if (item.attributes?.["data-pin-name"]) targets.push(item);
      for (const child of item.children || []) visit(child);
    }
    visit(actualSvg);
    assert.equal(highlightedPins.length > 0, extra.kind === "cell", "Highlighting is independent of navigation hits");
    const hasPinTarget = targets.length > 0;
    assert.equal(display.nodes[0].ports[0].hitEnabled, hasPinTarget, JSON.stringify(extra));
    assert.equal(hasPinTarget, extra.kind === "cell" && ["module", "blackbox"].includes(extra.gateKind));
    if (hasPinTarget) {
      assert.equal(getSceneSpatialIndex(display).hitTestPoint(node.x, node.y + 40, 4).kind, "pin");
    } else {
      // The physical routing anchor is not an SVG pin target. A wire point
      // immediately outside the body must keep its wire semantic at any zoom.
      for (const distance of [4, 8]) for (const tolerance of [0, 4, 8]) {
        const hit = getSceneSpatialIndex(display).hitTestPoint(node.x - distance, node.y + 40, tolerance);
        assert.equal(hit.kind, "wire", JSON.stringify({ extra, distance, tolerance }));
        assert.equal(hit.netName, "data[3:0]");
      }
    }
  }
});
