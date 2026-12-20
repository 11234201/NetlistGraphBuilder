import test from "node:test";
import assert from "node:assert/strict";
import { createAigHighlightPainter, updateAigSelectionHighlights } from "../../src/ui/aig_selection_highlights.js";

test("high-fanout selection updates are bounded, supersedable and scoped to one mount", () => {
  const frames = new Set(), painted = new Map(), failures = [];
  const draw = createAigHighlightPainter(error => failures.push(error), {
    requestFrame(cb) { frames.add(cb); return cb; }, cancelFrame:cb => frames.delete(cb)
  });
  const flush = () => { for (const cb of [...frames]) { frames.delete(cb); cb(); } };
  const nodes = new Map(Array.from({length:960}, (_, id) => [id, {
    getAttribute(name) { return name === "data-neighbor-role" ? painted.get(id) : null; },
    setAttribute(name, value) { painted.set(id, value); }, removeAttribute() { painted.delete(id); },
    querySelectorAll() { return []; }
  }]));
  const all = new Map([...nodes.keys()].map(id => [id, "input"]));
  const final = new Map([[0,"output"], [901,"input"]]);
  const dims = [];
  draw.update(nodes, all, {}, () => dims.push("old"));
  flush();
  assert.ok(painted.size > 0 && painted.size < all.size);
  draw.update(nodes, final, {}, () => dims.push("final"));
  while (frames.size) flush();
  assert.deepEqual(painted, final);
  assert.deepEqual(dims, ["final"]);
  draw.update(nodes, all, {}, assert.fail);
  flush();
  assert.ok(painted.size > final.size);
  draw.reset();
  draw.reset(nodes);
  draw.update(nodes, final, {}, () => dims.push("restored"));
  while (frames.size) flush();
  assert.deepEqual(painted, final, "rollback reconciles roles painted before the failed handoff");
  draw.update(nodes, all, {}, assert.fail);
  draw.reset();
  flush();
  assert.deepEqual(painted, final);
  const failure = new Error("highlight");
  draw.update({ get() { throw failure; } }, all, {}, assert.fail);
  flush();
  assert.deepEqual(failures, [failure]);
});

test("neighbor updates change direction, clear old highlights and leave base shapes untouched", () => {
  const colors = { input: "blue", output: "green" };
  const element = (role, pathCount = 1) => {
    const attributes = new Map(role ? [["data-neighbor-role", role]] : []);
    const halos = Array.from({ length: pathCount }, () => {
      const style = new Map([["visibility", role ? "visible" : "hidden"], ["stroke", colors[role]]]);
      return { style, setAttribute: (name, value) => style.set(name, value) };
    });
    return { attributes, halos, setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name), querySelectorAll(selector) {
        assert.equal(selector, ".aig-neighbor-halo", "base shapes and selection halos must not be rewritten");
        return halos;
      } };
  };
  const input = element("input"), oldEdge = element("input", 2), output = element(null);
  const objects = new Map([["input", input], ["old-edge", oldEdge], ["output", output]]);
  const visits = [];
  // Deliberately expose indexed lookup only: a selection must not enumerate
  // every rendered object in a potentially large graph.
  const elements = { get(id) { visits.push(id); return objects.get(id); } };
  const before = new Map([["input", "input"], ["old-edge", "input"], ["shared", "input"]]);
  const after = new Map([["input", "output"], ["output", "output"], ["unrendered", "input"], ["shared", "input"]]);
  updateAigSelectionHighlights(elements, before, after, colors);
  assert.deepEqual(new Set(visits), new Set(["input", "old-edge", "output", "unrendered"]));
  assert.equal(input.attributes.get("data-neighbor-role"), "output");
  assert.equal(input.halos[0].style.get("stroke"), "green");
  assert.equal(oldEdge.attributes.has("data-neighbor-role"), false);
  assert.ok(oldEdge.halos.every((halo) => halo.style.get("visibility") === "hidden"));
  assert.equal(output.attributes.get("data-neighbor-role"), "output");
  assert.equal(output.halos[0].style.get("visibility"), "visible");
  updateAigSelectionHighlights(elements, after, new Map(), colors);
  for (const object of objects.values()) {
    assert.equal(object.attributes.has("data-neighbor-role"), false);
    assert.ok(object.halos.every((halo) => halo.style.get("visibility") === "hidden"));
  }
});
