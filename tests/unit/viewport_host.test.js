import assert from "node:assert/strict";
import test from "node:test";
import { createViewportProjection, clientPointToViewBox } from "../../src/foundation/viewport.js";
import { startCanvasPan } from "../../src/ui/canvas_pan_controller.js";
import { createSvgViewportHost } from "../../src/ui/svg_viewport_host.js";
import { getViewportHost, hasCanvasViewport, hasCompositedViewport, registerViewportHost,
  setViewportGesturePreview } from "../../src/ui/viewport_host.js";

test("viewport projection preserves letterboxing, non-zero origin and user translation", () => {
  const bounds = { x: -40, y: 30, width: 500, height: 100 };
  const rect = { left: 100, top: 200, width: 1000, height: 800 };
  const transform = { x: 70, y: 110, scale: 2 };
  const projection = createViewportProjection(rect, bounds, transform);
  assert.equal(projection.fitScale, 2);
  assert.equal(projection.scale, 4);
  const screen = projection.sceneToScreen(-25, 50);
  assert.deepEqual(screen, { x: 220, y: 860 });
  assert.deepEqual(projection.screenToScene(screen.x, screen.y), { x: -25, y: 50 });
  assert.deepEqual(projection.screenToViewport(screen.x, screen.y), clientPointToViewBox(screen, rect, bounds));
});

test("mount registration survives a stale release and restores the current SVG", () => {
  const mount = { querySelector: () => null };
  const initialSvg = getViewportHost(mount);
  const old = { backend: "canvas" }, next = { backend: "canvas" };
  const releaseOld = registerViewportHost(mount, old);
  const releaseNext = registerViewportHost(mount, next);
  releaseOld();
  assert.equal(getViewportHost(mount), next);
  releaseNext();
  assert.equal(getViewportHost(mount), initialSvg);
});

test("gestures inspect the Single and Compare shells without traversing schematic DOM", () => {
  const element = (className, children = []) => ({ children, classList: { contains: name => name === className } });
  const svg = element("schematic-mount"), left = element("schematic-mount"), right = element("schematic-mount");
  let comparing = false;
  svg.closest = () => comparing ? {} : null;
  left.closest = right.closest = () => comparing ? null : {};
  for (const mount of [svg, left, right]) {
    Object.defineProperty(mount, "children", { get() { assert.fail("opened schematic descendants"); } });
  }
  const canvas = element("canvas", [svg, element("compare-mount", [element("compare-side", [left]), element("compare-side", [right])])]);
  canvas.querySelectorAll = canvas.querySelector = () => assert.fail("scanned schematic descendants");
  const previews = [];
  registerViewportHost(svg, { backend: "svg", isCompositedViewport: () => true,
    setGesturePreview: (...args) => previews.push(["single", ...args]) });
  registerViewportHost(left, { backend: "canvas", setGesturePreview: (...args) => previews.push(["left", ...args]) });
  registerViewportHost(right, { backend: "svg", setGesturePreview: (...args) => previews.push(["right", ...args]) });

  assert.equal(hasCanvasViewport(canvas), false);
  assert.equal(hasCompositedViewport(canvas), true);
  comparing = true;
  assert.equal(hasCanvasViewport(canvas), true);
  assert.equal(hasCompositedViewport(canvas), false);
  setViewportGesturePreview(canvas, "wheel", true);
  assert.deepEqual(previews, [["single", "wheel", true], ["left", "wheel", true], ["right", "wheel", true]]);
});

test("SVG host maps semantic hits and ignores input after disposal", () => {
  const attributes = new Map();
  const content = {
    getAttribute: name => attributes.get(name) || null,
    setAttribute: (name, value) => attributes.set(name, value)
  };
  const svg = {
    viewBox: { baseVal: { x: 0, y: 0, width: 200, height: 100 } },
    getBoundingClientRect: () => ({ left: 10, top: 30, width: 400, height: 200 }),
    querySelector: selector => selector === ".schematic-content" ? content : null
  };
  const mount = { querySelector: selector => selector === "svg" ? svg : null };
  const host = createSvgViewportHost(mount);
  const node = { dataset: { nodeId: "cell:hinst" } };
  const pin = { dataset: { pinName: "D[2]", pinTerminal: "terminal:D[2]" } };
  const side = { dataset: { compareSide: "left" } };
  const ancestors = {
    "[data-node-id]": node, "[data-pin-name]": pin, "[data-compare-side]": side
  };
  const target = { closest: name => ancestors[name] || null };
  assert.deepEqual(host.hitTest(32, 54, target), {
    kind: "pin", nodeId: "cell:hinst", side: "left", pinName: "D[2]", terminalId: "terminal:D[2]"
  });
  ancestors["[data-bus-tap-net]"] = { dataset: { busTapNet: "bus[2]" } };
  assert.deepEqual(host.hitTest(32, 54, target), {
    kind: "bus-tap", nodeId: "cell:hinst", side: "left", netName: "bus[2]"
  });
  host.setTransform({ x: 10, y: -6, scale: 2 });
  assert.deepEqual(host.getTransform(), { x: 10, y: -6, scale: 2 });
  assert.deepEqual(host.screenToScene(38, 42), { x: 2, y: 6 });
  host.dispose();
  assert.equal(host.hitTest(32, 54, target), null);
  assert.equal(host.screenToScene(38, 42), null);
  host.setTransform({ x: 0, y: 0, scale: 1 });
  assert.equal(attributes.get("transform"), "scale(2) translate(5 -3)");
});

test("the SVG host follows the current direct drawing without a descendant selector", () => {
  const draw = (width) => ({ localName: "svg", viewBox: { baseVal: { width, height: 100 } },
    firstElementChild: { classList: { contains: name => name === "schematic-content" } },
    querySelector() { assert.fail("searched SVG children"); } });
  const first = draw(200), next = draw(400);
  const mount = { firstElementChild: first, querySelector() { assert.fail("searched mount descendants"); } };
  const host = createSvgViewportHost(mount);
  assert.equal(host.getPresentationElement(), first.firstElementChild);
  assert.equal(host.getContentBounds().width, 200);
  mount.firstElementChild = next;
  assert.equal(host.getPresentationElement(), next.firstElementChild);
  assert.equal(host.getContentBounds().width, 400);
});

test("a late pan frame cannot publish against a disposed SVG", () => {
  const listeners = new Map(), commits = [], endings = [];
  const target = {
    classList: { add() {}, remove() {} },
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); }
  };
  const host = createSvgViewportHost({}, { readSvg: () => ({
    viewBox: { baseVal: { width: 200, height: 100 } },
    getBoundingClientRect: () => ({ width: 200, height: 100 })
  }) });
  assert.ok(startCanvasPan({
    event: { pointerId: 1, clientX: 20, clientY: 20 },
    target, host, readTransform: host.getTransform,
    commit: result => commits.push(result),
    onEnd: result => endings.push(result)
  }));
  listeners.get("pointermove")({ pointerId: 1, clientX: 50, clientY: 50 });
  host.dispose();
  listeners.get("pointerup")({ pointerId: 1, type: "pointerup" });
  assert.deepEqual(commits, []);
  assert.deepEqual(endings, [{ didPan: true, cancelled: true }]);
});

test("SVG counterpart, diff and selection remain independent across progressive wire publication", () => {
  function element(dataset, kinds) {
    const classes = new Set(kinds);
    return { dataset, classes, setAttribute(name, value) { if (name === "data-mapping-change") dataset.mappingChange = value; },
      removeAttribute(name) { if (name === "data-mapping-change") delete dataset.mappingChange; }, classList: {
      contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name)
    } };
  }
  const node = element({ nodeId: "cell:hinst" }, ["node"]);
  const edges = [element({ net: "trunk", edgeId: "trunk", sharedEdgeIds: '["trunk","edge,one"]' }, ["edge"])];
  let wireQueries = 0;
  const group = {
    children: edges,
    get childElementCount() { return edges.length; },
    get lastElementChild() { return edges.at(-1); },
    querySelectorAll(selector) {
      wireQueries++;
      assert.match(selector, /data-edge-id/);
      assert.match(selector, /data-shared-edge-ids/);
      return edges;
    }
  };
  const mount = {
    querySelector(selector) {
      if (selector === ".edges") return group;
      return selector.startsWith("[data-node-id=") ? node : null;
    },
    querySelectorAll(selector) {
      if (selector === ".node") return [node];
      if (selector === ".edge") return edges;
      const activeClass = selector.includes("is-compare-counterpart") ? "is-compare-counterpart" : "is-selected";
      return [node, ...edges].filter(item => item.classes.has(activeClass));
    }
  };
  const host = createSvgViewportHost(mount);
  host.setHighlights({ compare: {
    unmatchedNodeIds: new Set(["cell:hinst"]), matchedNetNames: new Set(["trunk"])
  } });
  host.setHighlights({ counterpart: { nodeIds: ["cell:hinst"] } });
  host.setSelection({ edgeIds: ["edge,one"] });
  assert.ok(node.classes.has("is-compare-unmatched") && node.classes.has("is-compare-counterpart"));
  assert.ok(edges[0].classes.has("is-compare-match") && edges[0].classes.has("is-selected"));
  host.setSelection();
  host.setSelection({ edgeIds: ["edge,one"] });
  assert.equal(wireQueries, 1);
  edges.push(element({ net: "second", edgeId: "edge,one" }, ["edge"]));
  host.setSelection({ edgeIds: ["edge,one"] });
  assert.equal(wireQueries, 2);
  assert.ok(edges.every(edge => edge.classes.has("is-selected")));
  host.setHighlights({ counterpart: null });
  assert.ok(node.classes.has("is-compare-unmatched") && !node.classes.has("is-compare-counterpart"));
});

test("SVG selection only touches elements changed inside the current drawing", () => {
  const writes = [];
  function node(id) {
    return { classList: {
      add: name => writes.push(["add", id, name]), remove: name => writes.push(["remove", id, name])
    } };
  }
  const first = node("first"), pin = node("pin"), other = node("other");
  first.querySelectorAll = () => [pin];
  const drawing = (nodes) => ({
    localName: "svg",
    querySelector(selector) { return selector === ".nodes" ? nodes : null; },
    querySelectorAll() { assert.fail("scanned for selected descendants"); }
  });
  const mount = { firstElementChild: drawing({ querySelector: () => first }) };
  const host = createSvgViewportHost(mount);
  host.setSelection();
  host.setSelection({ nodeIds: ["n"], pinIds: ["D"] });
  host.setSelection({ nodeIds: ["n"], pinIds: ["D"] });
  host.setSelection({ nodeIds: ["n"] });
  mount.firstElementChild = drawing({ querySelector: () => other });
  host.setSelection();
  host.setSelection({ nodeIds: ["n"] });
  host.setSelection();
  assert.deepEqual(writes, [
    ["add", "first", "is-selected"], ["add", "pin", "is-selected"], ["remove", "pin", "is-selected"],
    ["add", "other", "is-selected"], ["remove", "other", "is-selected"]
  ]);
});

test("SVG selection scans a high-fanout edge group once for a repeated query", () => {
  const edgeIds = Array.from({ length: 32 }, (_, index) => `edge:${index}`);
  const aliases = [...edgeIds, "unrelated"].map((id, index) => {
    const classes = new Set();
    return {
      classes, dataset: { edgeId: `alias:${index}`, sharedEdgeIds: JSON.stringify([id]) },
      classList: { add: name => classes.add(name), remove: name => classes.delete(name) }
    };
  });
  let scans = 0;
  const group = {
    childElementCount: aliases.length,
    lastElementChild: aliases.at(-1),
    get children() { scans++; return aliases; },
    querySelectorAll() { assert.fail("created a selector per logical wire on a high-fanout net"); }
  };
  const svg = { localName: "svg", querySelector: name => name === ".edges" ? group : null };
  const host = createSvgViewportHost({ firstElementChild: svg });
  host.setSelection({ edgeIds });
  host.setSelection();
  host.setSelection({ edgeIds: edgeIds.slice() });
  assert.equal(scans, 1);
  assert.ok(aliases.slice(0, -1).every(alias => alias.classes.has("is-selected")));
  assert.ok(!aliases.at(-1).classes.has("is-selected"));
});
