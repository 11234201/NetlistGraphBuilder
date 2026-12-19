import assert from "node:assert/strict";
import test from "node:test";
import { createCanvasRenderer } from "../../src/render/canvas/canvas_renderer.js";
import { createCanvasScenePainter } from "../../src/render/canvas/canvas_scene_painter.js";
import { svgElement } from "../../src/render/svg_scene_renderer.js";

function renderQueue(scene, painter, now, context = {}, postTask) {
  const frames = [], completed = [], errors = [];
  const renderer = createCanvasRenderer({
    scene, painter, now, postTask, context: Object.assign(context, { canvas: {}, setTransform() {}, clearRect() {} }),
    requestFrame: callback => frames.push(callback), cancelFrame: () => frames.splice(0),
    onPaint: view => completed.push(view), onError: error => errors.push(error)
  });
  return {
    frames, completed, errors, cancel: renderer.cancel,
    paint: options => renderer.paint({ width: 100, height: 100, dpr: 1, initial: true,
      projection: { x: 0, y: 0, scale: 1 }, isCurrent: () => true, ...options })
  };
}

test("Canvas charges the clipped query and background to the first frame without duplicating progress", () => {
  for (const queryTime of [6, 8]) {
    let time = 0;
    const progress = [], calls = [];
    const scene = { bounds: { x: 0, y: 0, width: 500, height: 100 }, background: queryTime < 8 ? [{}] : [], wireItems: [],
      nodes: [0, 400].map(x => ({ get x() { time = queryTime; return x; }, y: 0, width: 5, height: 5, ports: [], busTaps: [] })) };
    const queue = renderQueue(scene, {
      drawBackground() { calls.push("background"); time += 2; },
      drawNode() { calls.push("node"); }
    }, () => time);
    queue.paint({ onProgress: item => progress.push(item.completed) });
    queue.frames.shift()();
    assert.deepEqual(calls.splice(0), queryTime < 8 ? ["background"] : []);
    assert.deepEqual(progress, [0]);
    assert.equal(queue.completed.length, 0);
    queue.frames.shift()();
    assert.deepEqual(calls, ["node"]);
    assert.deepEqual(progress, [0, 1]);
    assert.deepEqual(queue.completed[0].nodeIndexes, [0]);
    assert.deepEqual(queue.errors, []);
    assert.equal(queue.frames.length, 0);
  }
});

test("Canvas spends only the remaining budget on chunks before a cancellable continuation", () => {
  let time = 0, current = true, cancelled = 0, nodes = 0;
  const scene = { bounds: { x: 0, y: 0, width: 100, height: 100 }, background: [{}], wireItems: [{}], nodes: [{}] };
  const failure = new Error("paint failed", { cause: new Error("context lost") });
  const queue = renderQueue(scene, {
    drawBackground() { time += 7; },
    drawWire() { time++; },
    drawNode() { nodes++; throw failure; }
  }, () => time);
  queue.paint({ isCurrent: () => current, onPaintCancelled: () => cancelled++ });
  queue.frames.shift()();
  assert.equal(nodes, 0);
  current = false;
  queue.frames.shift()();
  assert.equal(cancelled, 1);
  assert.deepEqual(queue.errors, []);
  queue.paint();
  queue.frames.shift()();
  queue.frames.shift()();
  assert.equal(queue.errors.length, 1);
  assert.equal(queue.errors[0], failure);
  assert.equal(queue.completed.length, 0);
  assert.equal(queue.frames.length, 0);
});

const large = { bounds: { x: 0, y: 0, width: 100, height: 100 }, wireItems: [], nodes: Array(6400).fill({}) };
const recovery = { initial: false, recovery: true };

test("large recovery yields to input between drawing and atomic commit, including the final batch", () => {
  let time = 0, drawn = 0;
  const tasks = [];
  const queue = renderQueue(large, { drawNode() { if (++drawn === 24) time += 8; } }, () => time, {},
    async callback => { tasks.push(callback); });
  queue.paint(recovery);
  assert.equal(tasks.length, 0, "first slice still belongs to the next animation frame");
  queue.frames.shift()();
  assert.equal(drawn, 24);
  assert.equal(queue.frames.length, 0);
  tasks.shift()();
  assert.equal(drawn, large.nodes.length);
  assert.equal(queue.completed.length, 0);
  queue.cancel();
  tasks.shift()();
  assert.equal(queue.completed.length, 0, "a new gesture invalidates even a fully drawn buffer");
  queue.paint(recovery);
  queue.frames.shift()();
  tasks.shift()();
  assert.equal(queue.completed.length, 1);
  assert.deepEqual(queue.errors, []);
});

test("first paint, non-gesture redraws and browsers without task scheduling keep frame continuations", () => {
  for (const options of [{}, { initial: false }, recovery]) {
    let time = 0, drawn = 0;
    const queue = renderQueue(large, { drawNode() { if (++drawn === 24) time += 8; } }, () => time,
      {}, options.recovery ? undefined : () => assert.fail("unexpected task"));
    queue.paint(options);
    queue.frames.shift()();
    assert.equal(drawn, 24);
    queue.frames.shift()();
    assert.equal(queue.completed.length, 1);
    assert.deepEqual(queue.errors, []);
  }
});

test("recovery task failures keep the original exception, with late failures isolated from the next paint", async () => {
  for (const mode of ["reject", "supersede", "throw"]) {
    const error = new Error("scheduler unavailable", { cause: new TypeError("underlying scheduler") });
    const queue = renderQueue(large, { drawNode() {} }, () => 0, {}, () => {
      if (mode === "throw") throw error;
      return Promise.reject(error);
    });
    queue.paint(recovery);
    queue.frames.shift()();
    if (mode === "supersede") queue.paint({});
    await Promise.resolve();
    assert.equal(queue.errors.length, mode === "supersede" ? 0 : 1);
    if (mode !== "supersede") assert.equal(queue.errors[0], error);
    assert.equal(queue.completed.length, 0);
  }
});

test("Canvas overview reuses node roles across frames but resets fill after ports and theme changes", () => {
  let reads = 0, color = "red";
  const fills = [], writes = [];
  const painter = createCanvasScenePainter({
    readOverview: () => ({ register: color, matched: "matched", mapping: { added: "added" } }), clear() {},
    read: () => ({ visible: true, fill: "port", fillOpacity: 1, opacity: 1 })
  }, { Path: class { rect() {} }, onWarning: assert.fail });
  const nodes = Array.from({ length: 6 }, (_, x) => ({ id: String(x), x, y: 0, width: 1, height: 1,
    get gateKind() { reads++; return "DFF"; } }));
  nodes[2].kind = "input";
  nodes[2].symbolSpec = svgElement("rect", { x: 2, y: 0, width: 1, height: 1 });
  const scene = { bounds: { x: 0, y: 0, width: 100, height: 100 }, wireItems: [], nodes };
  const context = { set fillStyle(value) { writes.push(value); }, fill() {}, fillRect(x) { fills.push([x, writes.at(-1)]); } };
  const queue = renderQueue(scene, painter, () => 0, context);
  const view = { projection: { x: 0, y: 0, scale: 0.1 }, compare: { unmatchedNodeIds: new Set(),
    matchedNodeIds: new Set(["4", "5"]), mappingKinds: new Map([["5", "added"]]) } };
  for (color of ["red", "blue"]) {
    painter.refreshTheme();
    queue.paint(view);
    queue.frames.shift()();
    assert.deepEqual(queue.errors, []);
    assert.deepEqual(writes.splice(0), [color, "port", color, "matched", "added"]);
    assert.deepEqual(fills.splice(0), [[0, color], [1, color], [3, color], [4, "matched"], [5, "added"]]);
  }
  assert.equal(reads, 3);
});

test("Canvas Compare overview keeps visible wire order within each group and clears old batch counts", () => {
  const painter = createCanvasScenePainter({ readOverview: () => ({ matched: "yes", unmatched: "no" }) });
  const wires = [0, 1, 2, 3, 4].map(x => ({ net: String(x), points: [{ x, y: 0 }, { x, y: 10 }] }));
  wires[3].selectionNet = "tap";
  const paths = [];
  const context = { setLineDash() {}, beginPath() { paths.push([this.strokeStyle]); },
    moveTo(x) { paths.at(-1).push(x); }, lineTo() {}, stroke() {} };
  const matches = new Set(["2", "tap"]);
  painter.drawOverviewWires(context, wires, 0, 4, 0.1, [0, 2, 3, 4], matches);
  painter.drawOverviewWires(context, wires, 1, 2, 0.1, null, matches);
  assert.deepEqual(paths, [["yes", 2, 3], ["no", 0, 4], ["no", 1]]);
});
