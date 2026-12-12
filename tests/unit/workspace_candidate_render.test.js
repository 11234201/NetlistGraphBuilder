import assert from "node:assert/strict";
import test from "node:test";
import { prepareWorkspaceCandidate } from "../../src/app/workspace_candidate_render.js";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";
import { createWorkspaceSvgDom } from "../helpers/workspace_svg_dom.js";

function detachedPanes(t) {
  const callbacks = new Map(), dom = createWorkspaceSvgDom(), progress = [], errors = [];
  let nextId = 0;
  const previous = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = callback => { callbacks.set(++nextId, callback); return nextId; };
  globalThis.cancelAnimationFrame = id => callbacks.delete(id);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  const sides = ["left", "right"].map(side => {
    const target = dom.createMount();
    target.replaceChildren({ side });
    const scene = { kind: "svg-scene.v1", bounds: dom.rect, edgeCount: 0, nodeCount: 400,
      readEdges: () => [], readNodes: () => [] };
    return { target, workspace: { graph: { nodes: [], edges: [] }, scene } };
  });
  const presentation = createWorkspacePresentation({ readPreference: () => "svg",
    readViewportData: () => ({ context: {} }) });
  return { sides, callbacks, progress, errors, start: options =>
    presentation.stage(sides, () => true, (error, index) => errors.push({ error, index }),
      { onProgress(value) { progress.push(value); throw new Error("Broken progress listener"); }, ...options }),
    flush() {
      for (const [id, callback] of [...callbacks]) {
        callbacks.delete(id);
        callback();
      }
    } };
}

for (const key of ["signal", "renderSignal"]) test(`paired detached SVG reports progress and wakes both pending frames on ${key}`, async t => {
  const h = detachedPanes(t), controller = new AbortController();
  const pending = h.start({ [key]: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.callbacks.size, 2);
  h.flush();
  assert.deepEqual(h.progress.map(p => [p.side, p.phase, p.completed, p.total]),
    [["left", "render.svg", 0, 400], ["right", "render.svg", 0, 400],
      ["left", "render.svg", 120, 400], ["right", "render.svg", 120, 400]]);
  controller.abort();
  assert.equal(h.callbacks.size, 0);
  assert.equal(await pending, null);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.sides.map(s => s.target.firstElementChild.side), ["left", "right"]);
});

test("failure in a detached SVG cancels a paused sibling and preserves the failing side and exception", async t => {
  const h = detachedPanes(t);
  const failure = new Error("Invalid symbol", { cause: new Error("Missing geometry") });
  h.sides[1].workspace.scene.readNodes = () => { throw failure; };
  const pending = h.start({});
  await new Promise(resolve => setImmediate(resolve));
  h.flush();
  await assert.rejects(pending, error => error === failure);
  assert.equal(h.callbacks.size, 0);
  assert.deepEqual(h.errors, [{ error: failure, index: 1 }]);
  assert.deepEqual(h.sides.map(s => s.target.firstElementChild.side), ["left", "right"]);
});

function fixture({ failureAt = null } = {}) {
  const events = [], errors = [], cameras = ["old-left", "old-right"];
  const sides = [0, 1].map(index => ({ index, target: { childNodes: [`old-${index}`],
    replaceChildren(...children) { this.childNodes = children; } } }));
  const error = new Error("Second pane failed", { cause: new Error("Underlying host failure") });
  const prepare = async side => {
    const index = side.index;
    const run = name => {
      events.push(`${name}:${index}`);
      if (failureAt === `${name}:${index}`) throw error;
    };
    return { nodes: [`new-${index}`], preflight() { run("preflight"); }, activate() { run("activate"); },
      commit() { cameras[index] = `new-${index}`; run("commit"); },
      rollback() { cameras[index] = index ? "old-right" : "old-left"; run("rollback"); },
      finalize() { run("finalize"); }, discard() { run("discard"); } };
  };
  return { sides, events, errors, cameras, error, prepare,
    create: current => prepareWorkspaceCandidate(sides, current || (() => true), (...args) => errors.push(args), { prepare }) };
}

test("all panes preflight and activate before cameras publish, then finalize retained backends", async () => {
  const f = fixture(), candidate = await f.create();
  assert.equal(candidate.install(), true);
  assert.deepEqual(f.events, ["preflight:0", "preflight:1", "activate:0", "activate:1",
    "commit:0", "commit:1", "finalize:0", "finalize:1"]);
  assert.deepEqual(f.cameras, ["new-0", "new-1"]);
  assert.deepEqual(f.sides.map(side => side.target.childNodes), [["new-0"], ["new-1"]]);
  assert.deepEqual(f.errors, []);
});

for (const failureAt of ["preflight:1", "activate:1", "commit:1", "commit:0"]) {
  test(`second-pane ${failureAt} failure restores both cameras and DOM with the original exception`, async () => {
    const f = fixture({ failureAt }), candidate = await f.create();
    assert.throws(() => candidate.install(), error => error === f.error);
    assert.deepEqual(f.cameras, ["old-left", "old-right"]);
    assert.deepEqual(f.sides.map(side => side.target.childNodes), [["old-0"], ["old-1"]]);
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0][0], f.error);
    assert.equal(f.errors[0][0].cause.message, "Underlying host failure");
    assert.equal(f.errors[0][1], Number(failureAt.split(":")[1]));
    assert.equal(f.events.some(event => event.startsWith("finalize")), false);
  });
}

test("superseded candidates discard without publishing geometry or a camera", async () => {
  let current = true;
  const f = fixture(), candidate = await f.create(() => current);
  current = false;
  assert.equal(candidate.install(), false);
  assert.deepEqual(f.events, ["discard:0", "discard:1"]);
  assert.deepEqual(f.cameras, ["old-left", "old-right"]);
  assert.deepEqual(f.errors, []);
});
