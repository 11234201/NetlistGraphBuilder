import test from "node:test";
import assert from "node:assert/strict";
import { describeAttributeContent } from "../../src/ui/attributesPanel.js";
import { renderObjectDetails, mountObjectDetails, openInspectionPage } from "../../src/ui/objectDetailsPanel.js";
import { updateInspectionPanel, clampInspectionPage, focusInspectionPage } from "../../src/ui/inspection_paging.js";

test("page before grouping, retain cross-page conflicts, original offsets and escaped origins", () => {
  const entries = Array.from({ length: 205 }, (_, i) => Object.freeze({
    category: i % 2 ? "ordinary" : "<custom>", key: i % 204 ? "k" + i : "tag", value: i
  }));
  const [{ render }] = describeAttributeContent({ kind: "net", attributes: Object.freeze(entries),
    attributeOrigins: Array(205).fill("<root>") }).blocks;
  for (const [page, length] of [[0, 100], [1, 100], [2, 5]]) {
    const html = render({ "attributes:object": page });
    assert.equal(html.match(/<dt /g).length, length);
    assert.equal(html.match(/<h4>/g).length, 2);
    assert.ok(html.includes('data-attribute-index="' + page * 100 + '"'));
    assert.equal(html.includes("Multiple values"), page !== 1);
    assert.doesNotMatch(html, /<root>|<custom>/);
  }
  assert.equal(clampInspectionPage(101, 2), 1);
  assert.equal(clampInspectionPage(0, 2), 0);
});

test("live Inspector defers inactive long tables and closed inference details while preserving source data", () => {
  const inspection = { kind: "cell", summary: [], attributes: Array(205).fill({ key: "comment", value: "annotation" }),
    pinSignals: Array(103).fill({ pin: "D", name: "unmounted", width: 8 }),
    definitionPresentation: { overview: [["Operator", "MUL"]], details: [["Profile", "evidence"]] } };
  const lazy = renderObjectDetails(inspection, { deferLists: true });
  assert.doesNotMatch(lazy, /annotation|unmounted|evidence/);
  assert.match(lazy, /MUL/);
  const html = renderObjectDetails(inspection);
  for (const text of ["annotation", "unmounted", "evidence"]) assert.ok(html.includes(text));
  assert.equal(inspection.attributes.length, 205);
});

test("refresh clamps pin pages, never resurrects an invalid page and keeps panels independent", () => {
  const state = {};
  function mount(count, view) {
    const panel = { querySelectorAll: () => [list], querySelector: () => null, addEventListener() {} };
    const list = { dataset: { inspectionList: "pin-signals" }, innerHTML: "",
      hasChildNodes() { return Boolean(this.innerHTML); }, replaceChildren() { this.innerHTML = ""; },
      closest: selector => selector === "details" ? null : panel };
    const pinSignals = Array.from({ length: count }, (_, i) => ({ pin: "P" + i, direction: "input", width: 8 }));
    mountObjectDetails({ querySelector: s => s === "[data-object-attributes]" ? panel : null }, { summary: [], pinSignals });
    updateInspectionPanel(panel, view);
    return list;
  }
  const first = mount(205, state);
  openInspectionPage(first, 3);
  assert.match(first.innerHTML, /P204/);
  assert.match(mount(205, state).innerHTML, /P204/);
  assert.match(mount(103, state).innerHTML, /P102/);
  assert.doesNotMatch(mount(205, state).innerHTML, /P204/);
  assert.match(mount(205, {}).innerHTML, /P0</);
});

test("a native disclosure header remains keyboard reachable after page focus", () => {
  const title = { dataset: {}, tabIndex: 0, matches: () => true,
    focus(options) { assert.equal(options.preventScroll, true); }, scrollIntoView() {} };
  focusInspectionPage({}, { previousElementSibling: title, getBoundingClientRect() {} });
  assert.equal(title.tabIndex, 0);
});
