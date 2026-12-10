import assert from "node:assert/strict";
import test from "node:test";
import { prepareWorkspaceCandidate } from "../../src/app/workspace_candidate_render.js";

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
