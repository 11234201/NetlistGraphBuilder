import assert from "node:assert/strict";
import test from "node:test";
import { createAigStructureCanvas } from "../../src/ui/aig_structure_canvas.js";

test("dimming leaves overlays in place, paired labels move together and partial failures are retried", () => {
  const attributes = new Map(), paints = [], edges = [], changed = [];
  const svg = {
    getAttribute: key => attributes.get(key),
    setAttribute(key, value) { attributes.set(key, value); changed.push(key); }
  };
  const canvas = createAigStructureCanvas({
    mount: { querySelector: () => svg }, schedule: assert.fail, serialize: String,
    readBaseEdgeStyle(id) { edges.push(id); return { stroke: "grey" }; }
  });
  const positions = new Map(["s", "u", "v", "m"].map(id => [id, { id }]));
  const elements = new Map([...positions.keys(), "e"].map(id => [id, {
    querySelector() {}, querySelectorAll() { return []; }, insertAdjacentHTML() {},
    setAttribute() {}, removeAttribute() {}
  }]));
  canvas.bind(elements, positions);
  const first = {
    active: true, dim: true, labelsVisible: true, labels: new Map(),
    nodeRoles: new Map([["s", "stem"], ["u", "path"], ["m", "merge"]]),
    edgeRoles: new Map([["e", "a"]]),
    nodeOverlay({ id }) { paints.push(id); return []; },
    edgeStyle() { return { stroke: "blue" }; }
  };
  canvas.update(first, assert.fail);
  assert.deepEqual(paints.splice(0), ["s", "u", "m"]);
  assert.deepEqual(edges.splice(0), ["e"]);
  changed.length = 0;
  canvas.update({ ...first, dim: false }, assert.fail);
  assert.deepEqual(changed, ["data-aig-analysis-dim"]);
  assert.deepEqual(paints, []);
  assert.deepEqual(edges, []);
  canvas.update({ ...first, labelsVisible: false }, assert.fail);
  assert.deepEqual(paints.splice(0), ["s", "m"]);
  const second = { ...first, labelsVisible: false,
    nodeRoles: new Map([["s", "stem"], ["u", "path"], ["v", "merge"]]),
    edgeRoles: new Map([["e", "b"]]) };
  canvas.update(second, assert.fail);
  assert.deepEqual(paints.splice(0), ["s", "v"]);
  assert.deepEqual(edges.splice(0), ["e"]);
  const failure = new Error("could not install a new endpoint");
  assert.throws(() => canvas.update({ ...first, nodeOverlay() { throw failure; } }, assert.fail), error => error === failure);
  canvas.update(second, assert.fail);
  assert.deepEqual(paints.sort(), ["s", "u", "v"]);
  assert.deepEqual(edges, ["e"]);
});
