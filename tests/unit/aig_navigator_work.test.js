import assert from "node:assert/strict";
import test from "node:test";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery, buildAigSearchIndex, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { readAigNavigatorPage, revealAigNavigatorSelection } from "../../src/ui/aig_navigator_rows.js";
import { renderAigNavigator } from "../../src/ui/aig_panels.js";

function workspace(count = 400) {
  const names = Array.from({ length: count }, (_, i) => "data_" + i.toString().padStart(4, "0"));
  const text = [...names.map((id, i) => "# " + id + " top/path/data[" + i + "]"),
    "# neg top/inverse", "# neg conflict", "# n10000 unknown/net", ".model lists", ".inputs " + names.join(" "),
    ".outputs out", ".names data_0000 neg", "0 1", ".names neg data_0001 out", "11 1", ".end"].join("\n");
  const document = importAigSource(text, { name: "many.blif" });
  const searchIndex = buildAigSearchIndex(document.model);
  return { document, searchIndex, query: createAigQuery(document.model, document.analysis),
    search: (query, limit) => searchAigIndex(searchIndex, query, limit) };
}

function reader(w, tab, query, options = {}) {
  const lists = [];
  renderAigNavigator(w, { lists, tab, query, nameQuery: query, ...options });
  return lists[0];
}

test("Objects filters references, preserving alias sort and materializing only mounted and requested rows", () => {
  const w = workspace();
  const first = reader(w, "objects", "");
  assert.equal(first.work.materialized, 0);
  const all = reader(w, "objects", "data");
  assert.equal(all.work.scanned, 401);
  assert.equal(all.work.materialized, 0);
  assert.equal(all.count, 400);
  const expected = w.search("data", 1000).sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  for (let i = 0; i < all.count; i++) {
    assert.equal(all.keyAt(i), expected[i].id);
    assert.equal(all.findNumber(all.rowNumber(i)), i);
  }
  assert.equal(all.work.materialized, 0);
  for (let i = 0; i < 17; i++) all.renderRow(i);
  assert.equal(all.work.materialized, 17);
  const last = readAigNavigatorPage(w, { tab: "objects", page: 3, query: "data" });
  assert.deepEqual(last.entries, expected.slice(300));
  assert.equal(all.work.materialized, 117);
  const narrow = reader(w, "objects", "data_03");
  assert.equal(narrow.count, 100);
  assert.equal(reader(w, "objects", "data_039").work.scanned, 100);
  assert.equal(reader(w, "objects", "data_").count, 400);
  assert.equal(reader(w, "objects", "missing").count, 0);
});

test("Objects keeps the sorted base order for highlights and releases only excluding filters", () => {
  const w = workspace();
  const view = reader(w, "objects", "data[3");
  const missing = reader(w, "objects", "nonsense");
  assert.equal(missing.count, 0);
  assert.equal(missing.work.sorted, 0);
  assert.equal(view.findKey(view.keyAt(1)), 1);
  const id = view.keyAt(0);
  const options = { tab: "objects", query: "data[3", type: "and" };
  assert.deepEqual(revealAigNavigatorSelection(w, options, id), { ...options, type: "all", page: 0 });
  const selected = reader(w, "objects", "data[3", { type: "all", selectedId: id });
  assert.equal(selected.selectedIndex, 0);
  assert.equal(selected.work.materialized, 0);
});

test("Names normalizes once per document, narrows candidates and preserves source row numbers", () => {
  const w = workspace();
  const first = reader(w, "names", "DATA[3");
  assert.ok(first.work.normalized > 400);
  const next = reader(w, "names", "data[3 TOP");
  assert.equal(next.work.scanned, first.count);
  assert.equal(next.work.normalized, 0);
  assert.ok(next.work.characters > first.count);
  assert.equal(next.findNumber(next.rowNumber(0)), 0);
  assert.equal(reader(w, "names", "daTa").count, 400);
  assert.match(reader(w, "names", "unknown").renderRow(0), /Undeclared/);
  const conflict = reader(w, "names", "neg");
  assert.equal(conflict.count, 2);
  assert.match(conflict.renderRow(1), /conflicting names/);
  const newer = workspace(2);
  assert.equal(reader(newer, "names", "data[3").count, 0);
});

test("Objects keeps original row numbers and ID lookup when switching sort with a narrow query", () => {
  const w = workspace();
  const orders = ["name", "depth", "fanout"];
  const base = new Map();
  for (const sort of orders) {
    const list = reader(w, "objects", "", { sort, type: "all" });
    base.set(sort, Array.from({ length: list.count }, (_, i) => list.keyAt(i)));
  }
  for (const sort of orders) {
    const view = reader(w, "objects", "data_039", { sort, type: "all" });
    assert.equal(view.work.sorted, 0);
    assert.equal(view.count, 10);
    for (let i = 0; i < view.count; i++) {
      assert.equal(base.get(sort)[view.rowNumber(i) - 1], view.keyAt(i));
      assert.equal(view.findKey(view.keyAt(i)), i);
      assert.equal(view.findNumber(view.rowNumber(i)), i);
    }
    assert.equal(view.findKey("missing"), -1);
  }
});

test("Design counts fanout thresholds from one histogram without rereading every node", () => {
  const w = workspace();
  let reads = 0;
  const { analysis } = w.document;
  const fanout = new Proxy(analysis.fanout, {
    get(target, key) { reads++; return target[key]; }
  });
  w.document = { ...w.document, analysis: { ...analysis, fanout } };
  for (let threshold = 1; threshold <= 12; threshold++) {
    const html = renderAigNavigator(w, { fanoutThreshold: threshold });
    const count = Object.values(analysis.fanout).filter(n => n >= threshold).length;
    assert.ok(html.includes(`Fanout ≥ ${threshold}</dt><dd><code>${count}</code></dd>`));
  }
  assert.equal(reads, w.document.model.nodes.length);
});
