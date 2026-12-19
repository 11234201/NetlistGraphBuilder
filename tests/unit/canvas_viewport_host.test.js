import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasViewportHost } from "../../src/render/canvas/canvas_viewport_host.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";

function displayScene(count = 1) {
  const width = Math.max(640, count * 30);
  const nodes = Array.from({ length: count }, (_, index) => {
    const x = 20 + index * 30;
    return { id: `u${index}`, x, y: 30, width: 15, height: 20,
      symbolSpec: svgElement("g", { class: "node" }, [
        svgElement("rect", { class: "node-shape", x, y: 30, width: 15, height: 20 })]) };
  });
  return createDisplayScene({ bounds: { width, height: 420 }, ariaLabel: "Workspace schematic", nodes, wireItems: [] });
}

test("signed Canvas bounds preserve projection and hits at each DPR without allocating the empty world area", () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    const env = browser({ width: 1000, height: 500, dpr });
    const scene = createDisplayScene({ bounds: { x: -1200, y: -800, width: 1000, height: 500 },
      nodes: [{ id: "negative", x: -1100, y: -700, width: 200, height: 200, symbolSpec: svgElement("g") }], wireItems: [] });
    const host = createCanvasViewportHost({ ...env, displayScene: scene });
    env.flush();
    assert.deepEqual(host.getContentBounds(), scene.bounds);
    assert.equal(host.inspect().visibleNodeCount, 1);
    for (let index = 0; index < 50; index++) {
      const world = { x: -1090 + (index % 10) * 18, y: -690 + Math.floor(index / 10) * 35 };
      const screen = host.sceneToScreen(world.x, world.y);
      const restored = host.screenToScene(screen.x, screen.y);
      assert.ok(Math.abs(restored.x - world.x) < 1e-8 && Math.abs(restored.y - world.y) < 1e-8);
      assert.deepEqual(host.hitTest(screen.x, screen.y), { kind: "node", nodeId: "negative" });
    }
    for (const canvas of env.canvases) assert.deepEqual([canvas.width, canvas.height], [1000 * dpr, 500 * dpr]);
    // This viewport contains the old zero-origin extent, but no signed content.
    // Its culling fast path must compare the scene's actual four sides.
    host.setTransform({ x: -1200, y: -800, scale: 1 });
    env.flush();
    assert.equal(host.inspect().visibleNodeCount, 0);
    host.dispose();
  }
});

function browser({ width = 640, height = 420, dpr = 1, missingContext = false } = {}) {
  const frames = new Map(), canvases = [];
  let time = 0, handle = 0, resize, media;
  const window = {
    devicePixelRatio: dpr,
    performance: { now() { time += 11; return time; } },
    Path2D: class { rect() {} },
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} disconnect() {} },
    matchMedia() { return media = new EventTarget(); },
    getComputedStyle() { return { fill: "#ffffff", stroke: "#334155", getPropertyValue: () => "" }; },
    requestAnimationFrame(callback) { frames.set(++handle, callback); return handle; },
    cancelAnimationFrame(id) { frames.delete(id); }
  };
  const document = { defaultView: window, createElement: create, createElementNS: (_, tag) => create(tag) };

  function create(tag) {
    const attrs = new Map();
    const element = Object.assign(new EventTarget(), { ownerDocument: document, parent: null, children: [],
      style: { setProperty() {}, removeProperty() {} }, classList: { add() {} }, dataset: {},
      setAttribute(key, value) { attrs.set(key, String(value)); }, removeAttribute(key) { attrs.delete(key); },
      getAttribute(key) { return attrs.get(key); },
      append(...children) { for (const child of children) { child.remove(); this.children.push(child); child.parent = this; } },
      replaceChildren(...children) { for (const child of this.children.slice()) child.remove(); this.append(...children); },
      remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; },
      getBoundingClientRect() { return { left: 40, top: 60, width, height }; }
    });
    if (tag === "canvas") {
      const operations = [];
      const context = { canvas: element, operations, getImageData: () => ({}) };
      for (const name of ["clearRect", "setTransform", "drawImage", "setLineDash", "fill", "stroke", "strokeRect",
        "fillRect", "putImageData", "translate", "moveTo", "lineTo", "beginPath"]) {
        context[name] = (...args) => operations.push([name, ...args]);
      }
      element.getContext = () => missingContext ? null : context;
      canvases.push(element);
    }
    return element;
  }

  function flushOne() {
    const [id, callback] = frames.entries().next().value || [];
    if (!callback) return false;
    frames.delete(id);
    callback();
    return true;
  }
  function flush() {
    for (let index = 0; index < 200; index++) if (!flushOne()) return;
    assert.fail("Canvas frame queue did not drain");
  }
  return { mountElement: create("section"), viewportElement: create("main"), canvases, flush, flushOne,
    resize(nextWidth, nextHeight) { width = nextWidth; height = nextHeight; resize?.(); },
    setDpr(value) { window.devicePixelRatio = value; media?.dispatchEvent(new Event("change")); } };
}

test("Canvas keeps a complete selection while matching highlight primitives to the current viewport", () => {
  const env = browser();
  const reads = [];
  const wireItems = [10, 2010].map((x, i) => ({
    id: "s" + i, net: "shared", logicalEdgeIds: ["a", "b"],
    points: [{ x, y: 30 }, { x: x + 20, y: 30 }],
    readPaintSpec() {
      reads.push(i);
      return svgElement("g", { class: "edge" }, [svgElement("path", { class: "wire", d: `M ${x} 30 L ${x + 20} 30` })]);
    }
  }));
  const scene = createDisplayScene({ bounds: { width: 2560, height: 420 }, nodes: [], wireItems });
  const errors = [];
  const host = createCanvasViewportHost({ ...env, displayScene: scene, initialTransform: { x: 0, y: 0, scale: 4 },
    onError: error => errors.push(error), onWarning: error => errors.push(error) });
  env.flush();
  assert.deepEqual(reads, [0]);
  host.setSelection({ netName: "shared", edgeIds: ["a", "b"] });
  env.flush();
  const strokes = () => env.canvases[1].getContext("2d").operations.filter(([op]) => op === "stroke").length;
  assert.deepEqual(reads, [0], "the first highlight must not compile the offscreen segment");
  assert.equal(strokes(), 1);
  host.setTransform({ x: -8000, y: 0, scale: 4 });
  env.flush();
  assert.deepEqual(reads, [0, 1]);
  assert.equal(strokes(), 2, "panning brings the other selected segment into view");
  assert.deepEqual(host.getSelection().edgeIds, ["a", "b"]);
  assert.deepEqual(errors, []);
  host.dispose();
});

test("Canvas drag preview reads connected stubs without expanding every edge in the scene", () => {
  const env = browser();
  const display = createDisplayScene({ bounds: { width: 640, height: 420 }, nodes: displayScene().nodes,
    wireItems: ["a", "b"].map((id, i) => ({ id, points: [{ x: 35, y: 35 + i }, { x: 85, y: 35 + i }],
      logicalEdgeIds: [id], paintSpec: svgElement("g") })) });
  const indexes = Object.create(display.indexes, {
    wireItemsByEdgeId: { get() { assert.fail("drag expanded the complete segment index"); } }
  });
  const host = createCanvasViewportHost({ ...env, displayScene: { ...display, indexes }, onError: assert.fail });
  env.flush();
  host.beginNodeDragPreview("u0", ["b"]);
  const moves = env.canvases[2].getContext("2d").operations.filter(([op]) => op === "moveTo");
  assert.deepEqual(moves, [["moveTo", 85, 36]]);
  host.dispose();
});

test("Canvas Compare snapshots mapping roles and rejects unknown paint classes without changing caller data", () => {
  const env = browser(), palette = { added: "#15803d", removed: "#b91c1c" };
  env.mountElement.ownerDocument.defaultView.getComputedStyle = element => {
    const group = element.parent?.getAttribute("class") || "", kind = /is-mapping-(\w+)/.exec(group)?.[1];
    return { fill: "#fff", stroke: palette[kind] || "#334155", getPropertyValue: () => "" };
  };
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene() }); env.flush();
  const mappingKinds = new Map([["u0", "added"]]);
  host.setHighlights({ compare: { matchedNodeIds: new Set(["u0"]), mappingKinds } });
  mappingKinds.set("u0", "removed"); env.flush();
  const exported=host.getMappingHighlights();assert.deepEqual(exported,new Map([["u0","added"]]));
  exported.set("u0","restructured");exported.set("foreign","removed");
  assert.deepEqual(host.getMappingHighlights(),new Map([["u0","added"]]),"Read-only export snapshots never expose mutable internal state");
  const buffer = env.canvases.at(-1).getContext("2d");
  assert.equal(buffer.strokeStyle, palette.added, "A caller's later map changes cannot alter a staged Canvas paint");
  assert.equal(mappingKinds.get("u0"), "removed");
  host.setHighlights({ compare: { mappingKinds: new Map([["u0", "constructor"]]) } }); env.flush();
  assert.equal(buffer.strokeStyle, "#334155");assert.deepEqual(host.getMappingHighlights(),new Map());host.dispose();
  assert.deepEqual(host.getMappingHighlights(),new Map());
});

test("Canvas export keeps the committed Compare diff and counterpart after a highlight change", () => {
  const env = browser();
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(2) });
  env.flush();
  assert.equal(host.getCompareHighlights(), null);
  const matchedNodeIds = new Set(["u0"]), nodeIds = ["u1"];
  host.setHighlights({ compare: { matchedNodeIds, unmatchedNodeIds: ["u1"], matchedNetNames: ["net"] },
    counterpart: { nodeIds, edgeIds: ["e0"] } });
  const compare = host.getCompareHighlights(), counterpart = host.getCounterpart();
  matchedNodeIds.clear();
  nodeIds.pop();
  host.setHighlights({ compare: null, counterpart: null });
  env.flush();
  assert.equal(host.getCompareHighlights(), null);
  assert.equal(host.getCounterpart().nodeIds.length, 0);
  assert.deepEqual(counterpart.nodeIds, ["u1"]);
  assert.throws(() => counterpart.edgeIds.push("e1"), TypeError);
  assert.equal(compare.matchesNode("u0"), true);
  assert.equal(compare.isUnmatchedNode("u1"), true);
  assert.equal(compare.matchesNet("net"), true);
  assert.equal(compare.matchesNet("other"), false);
  host.setHighlights({ compare: {}, counterpart: { netName: "other" } });
  host.dispose();
  assert.equal(host.getCompareHighlights(), null);
  assert.equal(host.getCounterpart(), null);
});

test("Canvas uses SVG coordinates, three DPR-scaled layers, and restores a dragged node's base pixels", () => {
  const env = browser({ dpr: 1.25 });
  const painted = [];
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(), onPaintComplete: view => painted.push(view) });
  assert.equal(host.inspect().painting, true);
  env.flush();
  assert.equal(host.inspect().painting, false);
  assert.equal(host.inspect().visibleNodeCount, 1);
  assert.equal(env.mountElement.children.length, 4);
  assert.equal(env.mountElement.children[3].getAttribute("role"), "img");
  for (const canvas of env.canvases) assert.deepEqual([canvas.width, canvas.height], [800, 525]);
  assert.deepEqual(host.getContentBounds(), { x: 0, y: 0, width: 640, height: 420 });
  const position = host.sceneToScreen(24, 35);
  assert.deepEqual(position, { x: 64, y: 95 });
  assert.equal(host.hitTest(position.x, position.y).nodeId, "u0");
  host.setSelection({ nodeIds: ["u0"] });
  assert.deepEqual(host.getSelection().nodeIds, ["u0"]);
  host.beginNodeDragPreview("u0", []);
  const base = env.canvases[0].getContext("2d").operations;
  const before = base.length;
  host.updateNodeDragPreview(9, 6);
  host.updateNodeDragPreview(15, 8);
  env.flush();
  assert.equal(base.length, before, "drag updates must paint only the gesture layer");
  assert.deepEqual(env.canvases[2].getContext("2d").operations.findLast(([name]) => name === "translate"), ["translate", 15, 8]);
  host.endNodeDragPreview();
  assert.equal(base.at(-1)[0], "putImageData");
  env.setDpr(1.5);
  env.flush();
  for (const canvas of env.canvases) assert.deepEqual([canvas.width, canvas.height], [960, 630]);
  assert.deepEqual(painted.map(view => view.initial), [true, false]);
  host.dispose();
  assert.equal(env.mountElement.children.length, 0);
  assert.ok(env.canvases.every(canvas => canvas.width === 0 && canvas.height === 0));
});

test("only initial Canvas paint reports visible-item progress, even with a faulty subscriber", () => {
  const env = browser(), progress = [], failures = [];
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(7000),
    onProgress(value) { progress.push(value); throw new Error("Broken subscriber"); },
    onError: error => failures.push(error) });
  env.flushOne();
  assert.deepEqual(progress[0], { phase: "render.canvas", detail: "Rendering Canvas", completed: 0, total: 7000 });
  assert.ok(progress.at(-1).completed > 0 && progress.at(-1).completed < 7000);
  env.flush();
  assert.equal(progress.at(-1).completed, 7000);
  assert.ok(progress.every((item, index) => !index || item.completed > progress[index - 1].completed));
  const count = progress.length;
  host.setTransform({ x: -5, y: 0, scale: 1 });
  env.flush();
  assert.equal(progress.length, count);
  assert.deepEqual(failures, []);
  host.dispose();
});

test("a stale first Canvas paint settles without scheduling more frames", () => {
  const env = browser(), progress = [];
  let current = true, cancelled = 0, complete = 0;
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(7000),
    isCurrent: () => current, onProgress: item => progress.push(item),
    onPaintCancelled() { cancelled++; }, onPaintComplete() { complete++; } });
  env.flushOne();
  current = false;
  const count = progress.length;
  env.flush();
  assert.equal(progress.length, count);
  assert.equal(cancelled, 1);
  assert.equal(complete, 0);
  host.dispose();
});

test("large Canvas paints cancel obsolete slices and retain the prior bitmap during a gesture", () => {
  const env = browser();
  const complete = [];
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(7000), onPaintComplete: info => complete.push(info) });
  env.flushOne();
  assert.equal(complete.length, 0);
  host.setTransform({ x: -2, y: 0, scale: 1 });
  env.flush();
  assert.equal(complete.length, 1);
  assert.equal(complete[0].detail, "overview");
  host.setGesturePreview("pan", true);
  host.setTransform({ x: -4, y: 0, scale: 1 });
  assert.match(env.canvases[0].style.transform, /^translate\(/);
  assert.equal(env.flushOne(), false);
  host.setGesturePreview("pan", false);
  env.flush();
  assert.equal(complete.length, 2);
  assert.equal(env.canvases[0].style.transform, "");
  host.dispose();
});

test("oversized viewports respect the Canvas backing limit without changing scene coordinates", () => {
  const env = browser({ width: 20000, height: 10000, dpr: 2 });
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene() });
  env.flush();
  for (const canvas of env.canvases) assert.deepEqual([canvas.width, canvas.height], [16384, 8192]);
  const point = host.sceneToScreen(24, 35);
  assert.equal(host.hitTest(point.x, point.y).nodeId, "u0");
  host.dispose();
});

test("idle Canvas layers stay hidden and join the current preview only when painted", () => {
  const env = browser();
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(2000), onError: assert.fail });
  const [base, overlay, gesture] = env.canvases;
  assert.deepEqual([base, overlay, gesture].map(canvas => canvas.style.display), ["block", "none", "none"]);
  env.flush();
  host.setGesturePreview("wheel", true);
  host.setTransform({ x: 10, y: 0, scale: 2 });
  assert.ok(base.style.transform);
  assert.equal(base.style.imageRendering, "pixelated");
  for (const layer of [overlay, gesture]) {
    assert.ok(!layer.style.transform && !layer.style.willChange);
    assert.equal(layer.getContext().operations.length, 0);
  }
  for (const key of ["selection", "counterpart", "path", "groups"]) {
    const set = value => {
      if (key === "selection") return host.setSelection(value);
      host.setHighlights({ [key]: key === "groups" && value ? [{ ...value, groupClass: "group" }] : value });
    };
    set({ nodeIds: ["u0"] });
    env.flush();
    assert.equal(overlay.style.display, "block");
    assert.equal(overlay.style.transform, base.style.transform);
    assert.equal(overlay.style.imageRendering, "pixelated");
    assert.equal(overlay.style.willChange, "transform");
    set(null);
    env.flush();
    assert.equal(overlay.style.display, "none");
    assert.equal(overlay.style.imageRendering, "");
    assert.equal(overlay.getContext().operations.at(-1)[0], "clearRect");
  }
  host.beginNodeDragPreview("u0", []);
  assert.equal(gesture.style.display, "block");
  assert.equal(gesture.style.transform, base.style.transform);
  assert.equal(gesture.style.imageRendering, "pixelated");
  host.endNodeDragPreview();
  assert.equal(gesture.getContext().operations.at(-1)[0], "clearRect");
  assert.equal(gesture.style.display, "none");
  host.setSelection({ nodeIds: ["u1999"] });
  env.flush();
  assert.equal(overlay.style.display, "block");
  host.setGesturePreview("wheel", false);
  env.flush();
  assert.equal(overlay.style.display, "none");
  assert.deepEqual(host.getSelection().nodeIds, ["u1999"]);
  assert.equal(base.style.imageRendering, "");
  host.dispose();
});

test("only an overview scale preview can change bitmap sampling", () => {
  const env = browser();
  const scene = displayScene(2000);
  // Overlap the nodes to keep all 2000 visible at readable magnification.
  const dense = createDisplayScene({ bounds: { width: 640, height: 420 }, ariaLabel: "Dense",
    nodes: scene.nodes.map(node => ({ ...node, x: 10 })), wireItems: [] });
  const host = createCanvasViewportHost({ ...env, displayScene: dense, onError: assert.fail });
  env.flush();
  const [base] = env.canvases;
  assert.equal(host.inspect().detail, "full");
  host.setGesturePreview("wheel", true);
  host.setTransform({ x: 0, y: 0, scale: 1.5 });
  assert.ok(base.style.transform);
  assert.ok(!base.style.imageRendering);
  host.setGesturePreview("wheel", false);
  env.flush();
  host.dispose();
});

test("Canvas cancels only projection recovery and skips exact return trips", () => {
  const env = browser(), completed = [];
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(7000),
    onPaintComplete: view => completed.push(view), onError: assert.fail });
  host.setGesturePreview("pan", true);
  env.flush();
  assert.equal(completed.length, 1);
  host.setTransform({ x: -120, y: 0, scale: 1.1 });
  host.setGesturePreview("pan", false);
  env.flushOne();
  host.setGesturePreview("wheel", true);
  assert.equal(host.inspect().painting, false);
  assert.equal(env.flushOne(), false);
  host.setTransform({ x: 0, y: 0, scale: 1 });
  assert.equal(env.canvases[0].style.imageRendering, "", "back at the original zoom");
  host.setGesturePreview("wheel", false);
  assert.equal(env.canvases[0].style.transform, "");
  assert.equal(env.flushOne(), false);
  for (const invalidate of [() => env.resize(660, 430), () => env.setDpr(2),
    () => host.refreshTheme(), () => host.setHighlights({ compare: {} })]) {
    const before = completed.length;
    invalidate();
    host.setGesturePreview("pan", true);
    host.setTransform({ x: -100, y: 0, scale: 1 });
    env.flush();
    assert.equal(completed.length, before + 1);
    assert.ok(env.canvases[0].style.transform);
    host.setTransform({ x: 0, y: 0, scale: 1 });
    host.setGesturePreview("pan", false);
    assert.equal(env.flushOne(), false);
  }
  host.setGesturePreview("wheel", true);
  host.setTransform({ x: -50, y: 0, scale: 1 });
  host.setGesturePreview("wheel", false);
  host.setGesturePreview("pan", true);
  host.setGesturePreview("pan", false);
  env.flush();
  assert.equal(completed.length, 6);
  assert.equal(env.canvases[0].style.transform, "");
  host.dispose();
});

test("Canvas abandons stale staged work and reports context loss once", () => {
  const env = browser();
  let current = true, mounts = 0;
  const failures = [];
  const host = createCanvasViewportHost({ ...env, displayScene: displayScene(), isCurrent: () => current,
    onPaintComplete() { mounts++; }, onContextLost: error => failures.push(error) });
  current = false;
  env.canvases[0].dispatchEvent(new Event("contextlost"));
  env.flush();
  assert.equal(mounts, 0);
  assert.deepEqual(failures, []);
  host.dispose();

  const available = browser();
  const resumed = createCanvasViewportHost({ ...available, displayScene: displayScene(), onContextLost: error => failures.push(error) });
  available.canvases[0].dispatchEvent(new Event("contextlost"));
  available.canvases[1].dispatchEvent(new Event("contextlost"));
  available.flush();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, "render.canvas-context-lost");
  resumed.dispose();
  const missing = browser({ missingContext: true });
  assert.throws(() => createCanvasViewportHost({ ...missing, displayScene: displayScene() }), { code: "render.canvas-context-lost" });
  assert.equal(missing.mountElement.children.length, 0);
});
