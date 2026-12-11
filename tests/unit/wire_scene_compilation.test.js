import assert from "node:assert/strict";
import test from "node:test";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { getDisplayScene } from "../../src/render/display_scene.js";
import { createSchematicScene } from "../../src/render/svgRenderer.js";
import { renderSvgScene, svgElement } from "../../src/render/svg_scene_renderer.js";

const point = (x, y) => ({ x, y });
const segment = id => ({ id: `segment:${id}`, start: point(-100 + id * 20, -200),
  end: point(-80 + id * 20, -200), logicalEdgeIds: [String(id)] });
const route = (id, segments) => ({ id, net: id, netGroupKey: id,
  logicalEdgeIds: segments.filter(Boolean).flatMap(item => item.logicalEdgeIds), segments, junctions: [] });
const createScene = (graph, options = {}) => createSchematicScene(graph, {
  useWorldBounds: true, wireBridges: false,
  createNodePrimitive: () => svgElement("g"), createDisplayNode: node => node, ...options
});

function freeze(value) {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

test("physical wire compilation preserves selected membership, labels, elbows and junctions across signed translations", () => {
  for (const [dx, dy] of [[0, 0], [-1e6, 1e6]]) {
    const p = (x, y) => point(x + dx, y + dy);
    const graph = { nodes: [], edges: [], wireRoutes: [{ id: "route", net: "bus", netGroupKey: "physical-bus",
      segmentHitMembership: true, logicalEdgeIds: ["A", "B"], label: "route label", junctions: [p(100.25, 0.5), p(100.25, 80.5)],
      segments: [
        { id: "s0", start: p(0.25, 0.5), end: p(100.25, 0.5), logicalEdgeIds: ["A"] },
        { id: "s1", start: p(100.25, 0.5), end: p(100.25, 80.5), logicalEdgeIds: ["A", "B"] },
        { id: "s2", start: p(100.25, 80.5), end: p(180.25, 80.5), logicalEdgeIds: ["B"] }
      ] }] };
    const before = structuredClone(graph), reads = [];
    freeze(graph);
    const scene = createScene(graph, {
      wireCrossingStyle: "junctions",
      createWireAppearance: () => ({ strokeWidth: 3, className: "bus-wire", attributes: { "data-bus-width": 4 } }),
      createWireRoutePresentation: current => {
        const labeled = new Set();
        return { net: "route-net", readSegment(ids, index) {
          reads.push([current.id, index, [...ids]]);
          const first = !labeled.has(ids[0]); labeled.add(ids[0]);
          return { displayNet: "display-net", net: "selection-net", routeSelectionNet: "route-net",
            signalSpan: { width: 4, range: [3, 0] }, label: "选<&>", labelPoint: p(40.25 + index * 40, -10.5),
            labelAnchor: "end", showLabel: first, labelHit: { net: "label-net", edgeId: ids[0] },
            ...(index === 1 && { appearance: { strokeWidth: 4, className: "selected-bus", attributes: { "data-bus-width": 8 } } }) };
        } };
      }
    });
    const display = getDisplayScene(scene), wires = display.wireItems;
    assert.deepEqual(reads, [["route", 0, ["A"]], ["route", 1, ["A", "B"]], ["route", 2, ["B"]]]);
    assert.deepEqual(wires.map(wire => wire.id), ["s0", "s1", "s2"]);
    assert.deepEqual(wires.map(wire => wire.logicalEdgeIds), [["A"], ["A", "B"], ["B"]]);
    assert.deepEqual(wires.map(wire => wire.sharedEdgeIds), [[], ["A", "B"], []]);
    assert.deepEqual(wires.map(wire => wire.primaryEdgeId), ["A", "A", "B"]);
    assert.deepEqual(wires.map(wire => wire.showLabel), [true, false, true]);
    assert.deepEqual(wires.map(wire => wire.strokeWidth), [3, 4, 3]);
    assert.deepEqual(wires.map(wire => wire.busWidth), [4, 8, 4]);
    for (const [index, wire] of wires.entries()) {
      assert.equal(wire.net, "display-net");
      assert.equal(wire.selectionNet, "selection-net");
      assert.equal(wire.routeSelectionNet, "route-net");
      assert.equal(wire.labelAnchor, "end");
      assert.deepEqual(wire.labelPoint, p(40.25 + index * 40, -10.5));
      assert.deepEqual(wire.signalSpan, { width: 4, range: [3, 0] });
    }
    assert.deepEqual(wires.map(wire => wire.junctionPoints), [graph.wireRoutes[0].junctions, [], []]);
    assert.deepEqual(wires[0].paintPoints, [p(0.25, 0.5), p(100.25, 0.5), p(100.25, 3.5)]);
    assert.deepEqual(wires[2].paintPoints, [p(100.25, 77.5), p(100.25, 80.5), p(180.25, 80.5)]);
    assert.deepEqual(display.indexes.wireItemsByEdgeId.get("A"), [wires[0], wires[1]]);
    assert.deepEqual(display.indexes.wireItemsByEdgeId.get("B"), [wires[1], wires[2]]);
    const primitives = scene.readEdges(0, scene.edgeCount);
    assert.equal(primitives[0].attributes["data-route-edge-ids"], "A,B");
    assert.equal(primitives[1].attributes["data-shared-edge-ids"], '["A","B"]');
    assert.equal(primitives[0].children.find(child => child.tag === "text").attributes["data-wire-hit-net"], "label-net");
    assert.match(renderSvgScene(scene), /选&lt;&amp;&gt;/);
    assert.equal(reads.length, 3, "lazy reads never rerun the stateful route presentation");
    assert.deepEqual(graph, before);
  }
});

test("legacy edges retain arrows and immutable plain public metadata with or without an appearance callback", () => {
  for (const withAppearance of [false, true]) {
    const graph = { nodes: [], edges: [{ id: "raw", net: "raw-net", logicalEdgeIds: ["A", "B"], label: "legacy label",
      labelPoint: point(-80.25, -210.5), labelAnchor: "end", points: [point(-200.25, -200.5), point(-20.25, -200.5)],
      arrowPoints: [point(-220.5, -200.5), point(-212.5, -204.5)] }] };
    const before = structuredClone(graph), appearances = [];
    freeze(graph);
    const scene = createScene(graph, {
      ...(withAppearance && { createWireAppearance: edge => { appearances.push(edge); return { strokeWidth: 3, className: "bus-wire" }; } }),
      createWireRoutePresentation: () => assert.fail("raw edges do not call the physical route presentation")
    });
    const display = getDisplayScene(scene), wire = display.wireItems[0];
    assert.deepEqual(appearances, withAppearance ? [graph.edges[0]] : []);
    assert.equal(scene.edgeCount, 1);
    assert.equal(wire.id, "raw"); assert.equal(wire.net, "raw-net");
    assert.deepEqual(wire.logicalEdgeIds, ["A", "B"]);
    assert.deepEqual(wire.arrowPoints, graph.edges[0].arrowPoints);
    assert.deepEqual(wire.points, graph.edges[0].points);
    assert.notEqual(wire.points, graph.edges[0].points);
    assert.equal(Object.getPrototypeOf(wire), Object.prototype);
    assert.equal(Object.getPrototypeOf(wire.paintSpec), Object.prototype);
    assert.throws(() => { wire.points[0].x = 0; }, TypeError);
    assert.throws(() => { wire.logicalEdgeIds.push("C"); }, TypeError);
    assert.equal(getDisplayScene(scene), display);
    const second = getDisplayScene(createScene(graph));
    assert.notEqual(second, display); assert.notEqual(second.wireItems[0], wire);
    assert.doesNotThrow(() => immutableSnapshot(scene, { allowFunctions: true }));
    assert.doesNotThrow(() => immutableSnapshot(display));
    assert.deepEqual(graph, before);
  }
});

test("wire compilation snapshots array lengths, visits filled holes and skips deleted or appended items", () => {
  const segments = new Array(4); segments[0] = segment(0); segments[2] = segment(2);
  const routes = new Array(4); routes[0] = route("first", segments); routes[2] = route("deleted", [segment(20)]); routes[3] = route("last", [segment(30)]);
  const events = [];
  const scene = createScene({ nodes: [], edges: [], wireRoutes: routes }, {
    createWireAppearance: current => {
      events.push(["appearance", current.id]);
      if (current.id === "first") {
        segments.push(segment(4)); routes[1] = route("filled", [segment(10)]);
        delete routes[2]; routes.push(route("beyond-snapshot", [segment(40)]));
      }
      return { strokeWidth: 1.6 };
    },
    createWireRoutePresentation: current => {
      events.push(["presentation", current.id]);
      return { readSegment(ids, index) {
        events.push(["segment", current.id, index, [...ids]]);
        if (current.id === "first" && index === 0) {
          segments[1] = segment(1); delete segments[2]; segments.push(segment(5));
        }
        return { net: current.id, showLabel: false };
      } };
    }
  });
  // This route has no segmentHitMembership capability, so every segment
  // retains the original route-wide membership despite callback mutations.
  assert.deepEqual(events, [
    ["appearance", "first"], ["presentation", "first"], ["segment", "first", 0, ["0", "2"]],
    ["segment", "first", 1, ["0", "2"]], ["segment", "first", 4, ["0", "2"]],
    ["appearance", "filled"], ["presentation", "filled"], ["segment", "filled", 0, ["10"]],
    ["appearance", "last"], ["presentation", "last"], ["segment", "last", 0, ["30"]]
  ]);
  assert.deepEqual(getDisplayScene(scene).wireItems.map(wire => wire.id), ["segment:0", "segment:1", "segment:4", "segment:10", "segment:30"]);
  assert.deepEqual(getDisplayScene(scene).wireItems.slice(0, 3).map(wire => wire.logicalEdgeIds), [["0", "2"], ["0", "2"], ["0", "2"]]);
  assert.equal(scene.edgeCount, 5);
  scene.readEdges(0, scene.edgeCount); getDisplayScene(scene);
  assert.equal(events.length, 11, "public readers reuse the compiled route selection");
});

test("wire array traversal retains inherited numeric entries", () => {
  const segments = [segment(0), , segment(2)];
  const prototype = Object.create(Array.prototype);
  Object.defineProperty(prototype, "1", { value: segment(1), configurable: true });
  Object.setPrototypeOf(segments, prototype);
  const scene = createScene({ nodes: [], edges: [], wireRoutes: [route("route", segments)] });
  assert.deepEqual(getDisplayScene(scene).wireItems.map(wire => wire.id), ["segment:0", "segment:1", "segment:2"]);
  assert.equal(Object.hasOwn(segments, 1), false, "compilation does not fill the source hole");
});

test("wire appearance, route presentation and segment failures propagate the original Error and cause", () => {
  for (const stage of ["appearance", "presentation", "segment"]) {
    const cause = new TypeError("wire producer cause"), original = new Error("wire producer failure", { cause });
    const graph = { nodes: [], edges: [], wireRoutes: [route("route", [segment(0)])] }, before = structuredClone(graph);
    freeze(graph);
    assert.throws(() => createScene(graph, {
      createWireAppearance: () => { if (stage === "appearance") throw original; return { strokeWidth: 1.6 }; },
      createWireRoutePresentation: () => {
        if (stage === "presentation") throw original;
        return { readSegment() { throw original; } };
      }
    }), error => error === original && error.cause === cause && Boolean(error.stack));
    assert.deepEqual(graph, before);
  }
});

test("truthy malformed physical segment containers cannot become a successful empty wire scene", () => {
  for (const segments of [{}, { 0: segment(0), length: 1 }, "segments", true]) {
    assert.throws(() => createScene({ nodes: [], edges: [], wireRoutes: [{ id: "route", segments }] }), TypeError);
  }
});

test("legacy falsy physical segment defaults remain empty", () => {
  for (const segments of [undefined, null, false, 0, NaN, ""]) {
    const scene = createScene({ nodes: [], edges: [], wireRoutes: [{ id: "route", segments }] });
    assert.equal(scene.edgeCount, 0);
    assert.deepEqual(scene.readEdges(0, 1), []);
    assert.deepEqual(getDisplayScene(scene).wireItems, []);
  }
});

test("wire own properties bypass inherited accessors and public snapshots remain plain records", () => {
  const descriptors = Object.getOwnPropertyDescriptors(Object.prototype);
  const keys = ["id", "net", "physicalOwner"];
  const originals = keys.map(key => Object.getOwnPropertyDescriptor(Object.prototype, key));
  let setterCalls = 0;
  try {
    for (const key of keys) Object.defineProperty(Object.prototype, key, {
      configurable: true, get() { throw new Error("inherited wire getter must not run"); },
      set() { setterCalls++; throw new Error("inherited wire setter must not run"); }
    });
    const graph = { nodes: [], edges: [], wireRoutes: [{ id: "route", net: "bus", netGroupKey: "physical-bus",
      logicalEdgeIds: ["A"], junctions: [], segments: [{ id: "segment", logicalEdgeIds: ["A"],
        start: point(-100, -200), end: point(-20, -200) }] }] };
    const scene = createScene(graph, { wireCrossingStyle: "junctions" });
    const display = getDisplayScene(scene), primitives = scene.readEdges(0, scene.edgeCount);
    assert.equal(display.wireItems[0].primaryEdgeId, "A");
    assert.equal(Object.getPrototypeOf(scene), Object.prototype);
    assert.equal(Object.getPrototypeOf(display.wireItems[0]), Object.prototype);
    assert.equal(Object.getPrototypeOf(primitives[0]), Object.prototype);
    assert.match(renderSvgScene(scene), /data-edge-id="A"/);
    assert.doesNotThrow(() => immutableSnapshot(scene, { allowFunctions: true }));
    assert.doesNotThrow(() => immutableSnapshot(display));
    assert.doesNotThrow(() => immutableSnapshot(primitives));
    assert.equal(setterCalls, 0);
  } finally {
    keys.forEach((key, index) => {
      if (originals[index]) Object.defineProperty(Object.prototype, key, originals[index]);
      else delete Object.prototype[key];
    });
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), descriptors);
});
