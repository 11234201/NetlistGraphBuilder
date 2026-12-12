import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";

function fixture() {
  const h = { hosts: [], errors: [], committed: { left: "old-left", right: "old-right" } };
  const document = { createElement: () => ({}) };
  const target = side => ({ side, childNodes: [], dataset: {}, isConnected: true, ownerDocument: document,
    replaceChildren(...children) { this.childNodes = children; }, contains(node) { return this.childNodes.includes(node); },
    get firstElementChild() { return this.childNodes[0]; } });
  h.targets = [target("left"), target("right")];
  h.presentation = createWorkspacePresentation({ readPreference: () => "canvas",
    readViewportData: target => ({ transform: { x: 25, y: -7, scale: 1.25 }, isDisplayed: true,
      context: { documentId: "doc", documentRevision: 1, unitId: "top", sessionId: "compare:" + target.side } }),
    createCanvasHost(options) {
      const host = { backend: "canvas", disposed: false, inspect: () => ({}), hitTest: () => null, lose: options.onContextLost,
        dispose() { this.disposed = true; } }; h.hosts.push(host); options.onPaintComplete(); return host;
    }, logProcess() {}, onBackendReplacement() {}
  });
  h.sides = () => h.targets.map(target => ({ target, workspace: { graph: { moduleName: "top", nodes: [], edges: [] },
    scene: { readDisplayScene: () => ({ kind: "display-scene.v1" }) } } }));
  return h;
}

test("Canvas context loss after detached paint still aborts the pair before replacement", async () => {
  const h = fixture(), old = h.sides();
  const initial = await h.presentation.stage(old, () => true);
  assert.equal(initial.install(), true);
  const elements = h.targets.map(target => target.firstElementChild);
  const failure = new Error("Context lost before commit");
  const candidate = await h.presentation.stage(h.sides(), () => true, (error, index) => h.errors.push({ error, index }));
  h.hosts[2].lose(failure);
  assert.throws(() => candidate.install(), error => error === failure);
  assert.deepEqual(h.errors, [{ error: failure, index: 0 }]);
  assert.deepEqual(h.hosts.map(host => host.disposed), [false, false, true, true]);
  assert.deepEqual(h.targets.map(target => target.firstElementChild), elements);
  for (const target of h.targets) h.presentation.release(target);
});

test("a failed second state commit rolls both panes back with their original hosts, DOM, metadata and graph identities", async () => {
  const h = fixture(), old = h.sides();
  const initial = await h.presentation.stage(old, () => true); assert.equal(initial.install(), true);
  const elements = h.targets.map(target => target.firstElementChild), inspectors = h.targets.map(target => target.__ngbViewportInspect);
  const original = new Error("Second state commit failed", { cause: new Error("original cause") });
  const candidate = await h.presentation.stage(h.sides(), () => true, (error, index) => h.errors.push({ error, index }), {
    commitState(side) {
      if (side.target.side === "right") throw original;
      const before = h.committed.left; h.committed.left = "new-left";
      return () => { h.committed.left = before; };
    }
  });
  assert.throws(() => candidate.install(), error => error === original);
  assert.deepEqual(h.committed, { left: "old-left", right: "old-right" });
  for (let index = 0; index < 2; index++) {
    const target = h.targets[index];
    assert.equal(target.firstElementChild, elements[index]); assert.equal(target.__ngbViewportInspect, inspectors[index]);
    assert.equal(h.presentation.backend(target), "canvas"); assert.equal(h.presentation.isMounted(target, old[index].workspace.graph), true);
    assert.equal(h.hosts[index].disposed, false); assert.equal(h.hosts[index + 2].disposed, true);
  }
  assert.equal(h.errors.length, 1); assert.equal(h.errors[0].error, original); assert.equal(h.errors[0].index, 1);
  for (const target of h.targets) h.presentation.release(target);
});

test("successful paired state commits publish once and release old retained hosts only after both commits", async () => {
  const h = fixture(); const initial = await h.presentation.stage(h.sides(), () => true); initial.install();
  const order = [];
  const candidate = await h.presentation.stage(h.sides(), () => true, undefined, { commitState(side) {
    assert.equal(h.hosts[0].disposed, false); assert.equal(h.hosts[1].disposed, false);
    const key = side.target.side, before = h.committed[key]; order.push(key); h.committed[key] = "new-" + key;
    return () => { h.committed[key] = before; };
  } });
  assert.equal(candidate.install(), true); assert.deepEqual(order, ["left", "right"]);
  assert.deepEqual(h.committed, { left: "new-left", right: "new-right" });
  assert.equal(h.hosts[0].disposed, true); assert.equal(h.hosts[1].disposed, true);
  assert.equal(h.hosts[2].disposed, false); assert.equal(h.hosts[3].disposed, false);
  for (const target of h.targets) h.presentation.release(target);
});

test("a superseded transaction discards candidates and leaves paired state and committed hosts unchanged", async () => {
  const h = fixture(); const initial = await h.presentation.stage(h.sides(), () => true); initial.install();
  let current = true, commits = 0;
  const candidate = await h.presentation.stage(h.sides(), () => current, undefined, { commitState() { commits++; } });
  current = false; assert.equal(candidate.install(), false); assert.equal(commits, 0);
  assert.deepEqual(h.committed, { left: "old-left", right: "old-right" });
  assert.equal(h.hosts[0].disposed, false); assert.equal(h.hosts[1].disposed, false);
  assert.equal(h.hosts[2].disposed, true); assert.equal(h.hosts[3].disposed, true);
  for (const target of h.targets) h.presentation.release(target);
});

test("an initial progressive SVG preference cannot bypass an explicit state transaction", async () => {
  const document = { createElement: () => ({ childNodes: ["search-first-placeholder"] }) };
  const target = { childNodes: [], dataset: {}, ownerDocument: document,
    replaceChildren(...children) { this.childNodes = children; }, get firstElementChild() { return this.childNodes[0]; } };
  let commits = 0;
  const presentation = createWorkspacePresentation({ readPreference: () => "svg",
    readViewportData: () => ({ transform: { x: 0, y: 0, scale: 1 }, context: {} }),
    createCanvasHost() { throw new Error("SVG does not construct a Canvas host"); }, logProcess() {}, onBackendReplacement() {} });
  const workspace = { graph: { nodes: [], edges: [], view: { mode: "search-first", totalNodes: 10 } } };
  const candidate = await presentation.stage([{ target, workspace }], () => true, undefined,
    { allowProgressiveSvg: true, commitState() { commits++; return () => { commits--; }; } });
  assert.equal(typeof candidate.install, "function"); assert.equal(candidate.install(), true);
  assert.equal(commits, 1); assert.deepEqual(target.childNodes, ["search-first-placeholder"]);
});
