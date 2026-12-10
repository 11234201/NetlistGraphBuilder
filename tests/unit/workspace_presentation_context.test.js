import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspacePresentation } from "../../src/app/workspace_presentation.js";

for (const changed of ["documentRevision", "unitId", "sessionId"]) {
  test(`a late Canvas failure cannot leak into a new ${changed} with the same document id`, async () => {
    let callbacks, disposed = 0;
    const logs = [];
    const context = { documentId: "document:primary", documentRevision: 1, unitId: "top", sessionId: "single:primary" };
    const target = { childNodes: [], dataset: {}, isConnected: true,
      ownerDocument: { createElement: () => ({}) },
      replaceChildren(...children) { this.childNodes = children; },
      contains(node) { return this.childNodes.includes(node); },
      get firstElementChild() { return this.childNodes[0]; } };
    const presentation = createWorkspacePresentation({ readPreference: () => "canvas",
      readViewportData: () => ({ transform: { x: 0, y: 0, scale: 1 }, isDisplayed: true, context: { ...context } }),
      createCanvasHost(options) {
        callbacks = options;
        options.onPaintComplete();
        return { backend: "canvas", inspect: () => ({}), hitTest: () => null, dispose() { disposed++; } };
      },
      logProcess: (...args) => logs.push(args), onBackendReplacement() { throw new Error("Stale fallback must not install"); } });
    const workspace = { graph: { nodes: [], edges: [] }, scene: { readDisplayScene: () => ({ kind: "display-scene.v1" }) } };
    const candidate = await presentation.stage([{ target, workspace }], () => true);
    assert.equal(candidate.install(), true);
    context[changed] = changed === "documentRevision" ? 2 : "replacement";
    callbacks.onContextLost(new Error("Old graphics context failed", { cause: new Error("Original cause") }));
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(logs, []);
    assert.equal(presentation.backend(target), "canvas");
    presentation.release(target);
    assert.equal(disposed, 1);
  });
}
