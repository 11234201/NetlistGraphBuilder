import test from "node:test";
import assert from "node:assert/strict";
import { createPathDraftSession, pathConditions } from "../../src/application/path_draft_session.js";

test("late resolutions cannot write across edits, cancellations, reports or sides", async () => {
  for (const change of ["edit", "cancel", "abort", "replace", "side", "graph", "failure"]) {
    const owner = { scope:"A", side:"left", graph:{}, path:{} };
    let current = owner, finish, signal, commits = 0;
    const session = createPathDraftSession(() => current);
    session.sync(owner);
    session.edit({ starts:["one"], ends:[] });
    const outer = new AbortController();
    const first = session.resolve(owner, outer.signal, options => {
      signal = options.signal;
      return new Promise((resolve, reject) => { finish = () => change === "failure" ? reject(Error("late")) : resolve(["late"]); });
    }, () => commits++);
    assert.equal(session.cancel("B"), false);
    if (change === "edit" || change === "failure") session.edit({ starts:[], ends:[] });
    if (change === "cancel") assert.equal(session.cancel("A"), true);
    if (change === "abort") outer.abort();
    if (change === "replace") await session.resolve(owner, null, () => ["next"], keys => session.edit({ starts:keys, ends:[] }));
    if (change === "side") session.sync(current = { ...owner, scope:"B", side:"right" });
    if (change === "graph") current = { ...owner, graph:{} };
    if (change !== "graph") assert.equal(signal.aborted, true);
    finish();
    await assert.rejects(first, {name:"AbortError"});
    assert.equal(commits, 0);
    assert.equal(session.resolving, false);
    if (change === "side") {
      assert.deepEqual(session.value.starts, []);
      session.sync(owner);
      assert.deepEqual(session.value.starts, ["one"]);
    }
    if (change === "replace") assert.deepEqual(session.value.starts, ["next"]);
  }
});

test("scope receipts distinguish the effective root from the explicit STA root and copy ordered through-points", () => {
  const owner = { rootModuleName:"active", diagnostic:{moduleName:"inside"} };
  const draft = { acrossHierarchy:true, rootModuleName:"sta", through:["y","x","y"] };
  const result = pathConditions(owner, draft);
  assert.equal(result.rootModuleName, "sta");
  assert.equal(result.scope, "cross-hierarchy");
  assert.deepEqual(result.through, draft.through);
  assert.notEqual(result.through, draft.through);
  assert.equal(pathConditions(owner, { acrossHierarchy:true }).rootModuleName, "active");
  assert.equal(pathConditions(owner, {}).rootModuleName, "inside");
});
