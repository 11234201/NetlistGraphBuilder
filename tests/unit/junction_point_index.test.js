import assert from "node:assert/strict";
import test from "node:test";
import {JunctionPointIndex} from "../../src/render/junction_point_index.js";

const ordered = points => points.toSorted((a, b) => a.x - b.x || a.y - b.y || a.owner.localeCompare(b.owner));
const query = (index, box, owner) => {
  const found = [];
  index.visit(box, owner, point => found.push(point));
  return ordered(found);
};

test("junction range queries preserve exact boundaries, ownership and immutable point identities", () => {
  const points = Object.freeze(Array.from({length:257}, (_, i) => Object.freeze({
    x:(i * 97) % 113, y:(i * 47) % 91, owner:["a", "b", "c"][i % 3]
  })));
  const boxes = [{left:-100, right:300, top:-100, bottom:300}, {left:0, right:0, top:0, bottom:0},
    {left:20, right:20, top:0, bottom:100}, {left:0, right:120, top:45, bottom:45},
    {left:13.5, right:68.3, top:17.1, bottom:32.9}, {left:1000, right:1001, top:0, bottom:100}];
  for (const source of [points, points.toReversed()]) {
    const index = new JunctionPointIndex(source);
    for (const owner of ["a", "b", "absent"]) for (const box of boxes) {
      const expected = ordered(points.filter(point => point.owner !== owner && point.x >= box.left && point.x <= box.right &&
        point.y >= box.top && point.y <= box.bottom));
      assert.deepEqual(query(index, box, owner), expected);
    }
  }
});

test("long empty queries and same-row short queries remain bounded as the graph grows", () => {
  for (const count of [256, 1024, 4096]) {
    const points = Array.from({length:count}, (_, i) => ({x:i * 64, y:0, owner:"a"}));
    const horizontal = new JunctionPointIndex(points);
    for (let i = 0; i < count; i++) {
      assert.deepEqual(query(horizontal, {left:-6, right:count * 64 + 6, top:994 + i * 32, bottom:1006 + i * 32}, "b"), []);
    }
    assert.equal(horizontal.metrics.visitedNodes, count);
    assert.equal(horizontal.metrics.examinedPoints, 0);
    const sameRow = new JunctionPointIndex(points);
    for (let i = 0; i < count; i++) {
      assert.deepEqual(query(sameRow, {left:i * 64 + 25, right:i * 64 + 39, top:-6, bottom:6}, "b"), []);
    }
    assert.ok(sameRow.metrics.examinedPoints <= 16 * count, JSON.stringify(sameRow.metrics));
    assert.ok(sameRow.metrics.visitedNodes <= count * (2 * Math.ceil(Math.log2(count)) + 3), JSON.stringify(sameRow.metrics));
    const vertical = new JunctionPointIndex(points.map(point => ({...point, x:point.y, y:point.x})));
    for (let i = 0; i < count; i++) {
      assert.deepEqual(query(vertical, {left:994 + i * 32, right:1006 + i * 32, top:-6, bottom:count * 64 + 6}, "b"), []);
    }
    assert.equal(vertical.metrics.visitedNodes, count);
    assert.equal(vertical.metrics.examinedPoints, 0);
  }
});

test("same-owner rows are skipped as runs and geometric matches can stop at the first ambiguity", () => {
  const points = Array.from({length:4096}, (_, i) => ({x:i, y:0, owner:"a"}));
  const index = new JunctionPointIndex([...points, {x:2048, y:1000, owner:"b"}]);
  for (let i = 0; i < 100; i++) assert.deepEqual(query(index, {left:-1, right:5000, top:-6, bottom:6}, "a"), []);
  assert.equal(index.metrics.examinedPoints, 100);
  let calls = 0;
  assert.equal(index.visit({left:-1, right:5000, top:-6, bottom:1001}, "a", () => { calls++; return false; }), false);
  assert.equal(calls, 1);
});
