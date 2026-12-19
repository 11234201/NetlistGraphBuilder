import test from "node:test";
import assert from "node:assert/strict";
import { categoryRows, listMatches, listWindow, matchedPosition, rowHeights } from "../../src/ui/list_window.js";
import { registerListProvider, panelLists } from "../../src/ui/list_registry.js";
import { createListScan, scanListInSlices } from "../../src/ui/list_filter.js";

test("variable heights update both directions at exact row boundaries", () => {
  const heights = rowHeights(1001, 25);
  let y = 0;
  for (let i = 0; i < 1001; i++) {
    const size = i % 7 === 0 ? 105 : i % 3 === 0 ? 12.5 : 25;
    heights.measure(i, size);
    assert.equal(heights.offset(i), y);
    assert.equal(heights.index(y), i);
    y += size;
    assert.equal(heights.index(y - 0.01), i);
  }
  assert.equal(heights.index(y), 1001);
  heights.measure(0, 40);
  assert.equal(heights.offset(1001), y - 65);
  assert.equal(heights.measure(0, 0), false);
});

test("old page boundaries have no effect on a bounded viewport", () => {
  for (const n of [0,1,10,11,12,13,19,20,21,49,50,51,99,100,101,200,201,1000,10000,100000,1000000]) {
    const heights = rowHeights(n, 40);
    for (const i of [0, 12, 20, 50, 100, 200, n - 1].filter(i => i >= 0 && i < n)) {
      const w = listWindow(heights, n, 0, 400, i);
      assert.equal(w.start, i);
      assert.ok(w.first <= i && w.last > i);
      assert.ok(w.last - w.first <= 20);
      assert.equal(Math.round(w.before + (w.last - w.first) * 40 + w.after), Math.min(8000000, n * 40));
      assert.ok(w.before <= w.y && w.y <= 8000000);
    }
    const w = listWindow(heights, n, 0, 400);
    assert.equal(w.end, Math.min(10, n));
  }
});

test("small scrolls consume existing buffers without exceeding the mounted row budget", () => {
  for (const size of [42, 56, 70]) {
    const heights = rowHeights(206, size);
    let changes = 0, last;
    for (let frame = 0; frame < 150; frame++) {
      const y = heights.offset(206) - 475 - 48 * frame;
      const w = listWindow(heights, 206, y, 475, null, last);
      if (last?.first !== w.first || last.last !== w.last) changes++;
      assert.ok(w.first <= w.start && w.last >= w.end);
      assert.equal(w.start, Math.floor(y / size));
      assert.ok(w.last - w.first <= w.end - w.start + 11);
      assert.equal(w.before + size * (w.last - w.first) + w.after, 206 * size);
      last = w;
    }
    assert.ok(changes < 50);
    const small = listWindow(heights, 206, last.y, 100, null, last);
    assert.ok(small.last - small.first <= small.end - small.start + 11);
  }
});

test("filter matches the full series and preserves original positions", () => {
  const data = ["a", "U0/\\IN[1] ", "U1/\\in[11]", "U0/\\in[1] next"];
  const matches = listMatches(data.length, i => data[i], "  [1]  u0/\\in");
  assert.deepEqual(matches, [1, 3]);
  assert.equal(matchedPosition(matches, 3), 1);
  assert.equal(matchedPosition(matches, 2), -1);
  assert.equal(matchedPosition(null, 3), 3);
  assert.equal(listMatches(1, () => assert.fail(), " "), null);
});

test("direction defines the base sequence, while original terminal indexes stay addressable", () => {
  const directions = ["input", "output", "input", "input", "output"];
  const config = { values: [["output", "Outputs"]], valueAt: i => directions[i] };
  const base = categoryRows(config, "output", directions.length);
  assert.deepEqual(base, [1, 4]);
  assert.equal(matchedPosition(base, 4), 1);
  assert.equal(categoryRows(config, "stale", directions.length), null);
});

test("refinements retain the committed category and original order, backspace widens the scan", () => {
  const data = ["P0 bus", "P0 wire", "P1 BUS", "P11 bus", "VDD", "P2 bus"];
  const reads = [];
  const options = { count: data.length, textAt: i => { reads.push(i); return data[i]; },
    categories: { values: [["out", "Outputs"]], valueAt: i => i === 1 ? "in" : "out" } };
  const first = createListScan({ ...options, changeCategory: true, category: "out", query: "p1" });
  first.advance();
  assert.deepEqual(first.base, [0, 2, 3, 4, 5]);
  assert.deepEqual(first.matches, [2, 3]);
  const previous = { ...options, order: first.matches, base: first.base, previousQuery: "p1" };
  for (const [query, expected, indexes] of [
    [" P11  bus", [3], [2, 3]], ["P", [0, 2, 3, 5], first.base], ["v", [4], first.base], [" ", first.base, []]
  ]) {
    reads.length = 0;
    const scan = createListScan({ ...previous, query });
    scan.advance();
    assert.deepEqual(scan.matches, expected);
    assert.deepEqual(reads, indexes);
  }
  const reset = createListScan({ ...previous, query: "p0", changeCategory: true, category: "" });
  reset.advance();
  assert.deepEqual(reset.matches, [0, 1]);
});

test("large list scans yield before reading and abandon superseded candidates between slices", async () => {
  let reads = 0, ticks = 0, active = true;
  const scan = createListScan({ count: 100000, query: "p", textAt: () => { reads++; return "P"; } });
  assert.ok(scan.deferred);
  const checkpoints = [];
  await scanListInSlices(scan, () => active, () => {
    checkpoints.push(reads);
    if (checkpoints.length === 2) active = false;
  }, () => ++ticks);
  assert.equal(checkpoints[0], 0);
  assert.ok(reads > 0 && reads < 100000);
  assert.equal(checkpoints[1], reads);
  assert.equal(scan.matches.length, reads);
});

test("list slice failure reports the original row, keeps the prior order and can retry", async () => {
  const error = new Error("Missing field", { cause: new Error("Stale result") });
  const order = Array.from({ length: 5000 }, (_, i) => 2 * i);
  const start = textAt => createListScan({ count: 10000, previousQuery: "a", order, query: "ab", textAt });
  const first = start(i => { if (i === 6402) throw error; return "ab"; });
  await assert.rejects(scanListInSlices(first, () => true, () => {}), value => value === error);
  assert.equal(first.index, 6402);
  assert.equal(order.length, 5000);
  const retry = start(i => i === 6402 ? "ab" : "a");
  await scanListInSlices(retry, () => true, () => {});
  assert.deepEqual(retry.matches, [6402]);
});

test("distant sections retain their extent without mounting trailing buffers", () => {
  for (const y of [-500, 3001]) {
    const w = listWindow(rowHeights(100, 30), 100, y, 300);
    assert.equal(w.last, w.first);
    assert.equal(w.before + w.after, 3000);
  }
});

test("registration follows the active host and older teardown cannot remove a new owner", () => {
  let hidden = false;
  const host = { setAttribute() {}, removeAttribute() {}, closest: () => hidden };
  const doc = { querySelectorAll: () => [host] };
  const off = registerListProvider(host, () => [{ ref: "old" }]);
  const release = registerListProvider(host, () => [{ ref: "new" }]);
  off();
  assert.deepEqual([...panelLists(doc)], [{ ref: "new" }]);
  hidden = true;
  assert.deepEqual([...panelLists(doc)], []);
  hidden = false;
  release();
  assert.deepEqual([...panelLists(doc)], []);
});
