import test from "node:test";
import assert from "node:assert/strict";
import { createSearchControls } from "../../src/ui/searchControls.js";
import { buildDesignSearchIndex } from "../../src/search/designSearch.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

test("closing the live popup aborts its read and prevents a delayed Enter activation", async () => {
  const elements = { searchInput: { value: "reg" }, searchClearButton: {}, searchResults: { innerHTML: "", hidden: true } };
  let signal, finish, activations = 0;
  const controls = createSearchControls({ elements, getIndex: () => ({}), onChange() {}, onActivate() { activations++; },
    search(_index, _query, options) { signal = options.signal; return new Promise(resolve => { finish = resolve; }); } });
  controls.handleSearchInput();
  controls.closeSearch();
  assert.ok(signal.aborted);
  finish({ items: [{ label: "reg", kind: "cell" }], nextCursor: null });
  await Promise.resolve();
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
  assert.equal(activations, 0);
  assert.equal(elements.searchResults.hidden, true);
  assert.equal(elements.searchInput.value, "reg");
});

test("live paging keeps the original query scope and cannot disclose a cursor to a replacement provider", async () => {
  const elements = { searchInput: { value: "reg" }, searchClearButton: {},
    searchResults: { innerHTML: "", hidden: true, insertAdjacentHTML(_, text) { this.innerHTML += text; } } };
  const calls = [];
  let rows;
  let active = "first";
  const controls = createSearchControls({ elements, getIndex: () => active, onChange(state) { rows = state.searchResults; },
    async search(index, query, { cursor }) {
      calls.push([index, query, cursor]);
      if (index !== active) throw new DOMException("Source replaced", "AbortError");
      return { items: [{ label: "reg", kind: "cell" }], nextCursor: "private-page" };
    } });
  controls.handleSearchInput();
  await Promise.resolve();
  active = "second";
  rows.show(0, 1);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["first", "reg", null], ["first", "reg", "private-page"]]);
  assert.equal(elements.searchResults.hidden, true);
});

test("closing live results retires old targets while a failed continuation preserves the same query", async () => {
  const elements = { searchInput: { value: "reg" }, searchClearButton: {},
    searchResults: { innerHTML: "", hidden: true, querySelector() {}, insertAdjacentHTML(_, text) { this.innerHTML += text; } } };
  let published, activations = 0;
  const controls = createSearchControls({ elements, getIndex: () => ({}), onChange(state) { published = state.searchResults; },
    onActivate() { activations++; }, async search(_index, _query, { cursor }) {
      if (cursor) throw new Error("offline");
      return { items: [{ label: "reg", kind: "cell", providerObjectRef: {} }], nextCursor: "next" };
    } });
  controls.handleSearchInput();
  await Promise.resolve();
  assert.equal(published.length, 1);
  controls.closeSearch();
  for (const key of ["ArrowDown", "Enter"]) controls.handleSearchKeydown({ key, preventDefault() {} });
  assert.equal(activations, 0);
  assert.equal(published.length, 0);
  assert.equal(elements.searchInput.value, "reg");
  controls.handleSearchInput();
  await Promise.resolve();
  published.show(0, 1);
  assert.equal(published.length, 1);
  await new Promise(setImmediate);
  assert.match(elements.searchResults.innerHTML, /unavailable/);
  assert.equal(published.length, 1);
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
  assert.equal(activations, 1);
});

test("search controls dispatch Enter and explicit Add and clear persisted query", () => {
  const index = buildDesignSearchIndex(parseVerilog("module top(a,y); input a; output y; BUF unique_cell (.A(a),.Z(y)); endmodule"));
  const elements = {
    searchInput: { value: "unique_cell" },
    searchResults: { innerHTML: "", hidden: true, querySelector: () => null },
    searchClearButton: {}
  };
  const actions = [];
  let query;
  const controls = createSearchControls({ elements, getIndex: () => index,
    onActivate: (result) => actions.push(["activate", result.label]),
    onAdd: (result) => actions.push(["add", result.label]),
    onChange: (state) => { query = state.searchQuery; }
  });
  controls.handleSearchInput({ openResults: false });
  assert.equal(elements.searchResults.hidden, true);
  assert.equal(query, "unique_cell");
  controls.handleSearchInput();
  assert.equal(elements.searchResults.hidden, false);
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
  controls.handleSearchInput();
  controls.handleSearchResultClick({ target: { closest: () => ({ dataset: { searchAddIndex: "0" } }) } });
  assert.deepEqual(actions, [["activate", "unique_cell"], ["add", "unique_cell"]]);
  controls.clearSearch();
  assert.equal(query, "");
  assert.equal(elements.searchResults.hidden, true);
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
  assert.equal(actions.length, 2);
});

test("keyboard button clicks outside the current window cannot activate a retained row", () => {
  const elements = { searchInput: { value: "node" }, searchResults: new EventTarget(), searchClearButton: {} };
  const calls = [];
  const controls = createSearchControls({ elements, getIndex: () => [], search: () => [{ label: "node", kind: "pi" }],
    onActivate: () => calls.push("activate"), onAdd: () => calls.push("add"), onChange() {} });
  controls.handleSearchInput();
  const row = { dataset: { listIndex: "1" } };
  const target = { closest: selector => selector === ".search-result" ? row :
    selector === "[data-search-add-index]" ? { dataset: { searchAddIndex: "0" } } : null };
  controls.handleSearchResultClick({ detail: 0, target });
  assert.deepEqual(calls, []);
  row.dataset.listIndex = "0";
  controls.handleSearchResultClick({ detail: 0, target });
  assert.deepEqual(calls, ["add"]);
});

test("a Tab reveal cannot inspect a replacement popup after focus moved", async () => {
  const handlers = {}, reads = [];
  const target = { matches: () => true, closest: () => ({ dataset: { listIndex: "1" } }) };
  const host = { ownerDocument: { activeElement: target }, addEventListener(name, handler) { handlers[name] = handler; } };
  const input = { value: "old" };
  const controls = createSearchControls({ elements: { searchInput: input, searchResults: host, searchClearButton: {} },
    getIndex() {
      const query = input.value;
      return { current() { reads.push(query); return true; } };
    },
    search: () => [{ kind: "cell", label: "first" }, { kind: "cell", label: "second" }], onChange() {} });
  controls.handleSearchInput();
  handlers.focusin({ target });
  input.value = "new";
  controls.handleSearchInput();
  await Promise.resolve();
  assert.deepEqual(reads, ["old"]);
  handlers.focusin({ target });
  host.ownerDocument.activeElement = input;
  await Promise.resolve();
  assert.deepEqual(reads, ["old", "new"]);
});

test("search results expose Add to Focused only for focus-capable cell and net objects", () => {
  const index = buildDesignSearchIndex(parseVerilog("module top(a,y); input a; output y; BUF unique_cell (.A(a),.Z(y)); endmodule"));
  const elements = {
    searchInput: { value: "a" },
    searchResults: { innerHTML: "", hidden: true, querySelector: () => null },
    searchClearButton: {}
  };
  const controls = createSearchControls({
    elements,
    getIndex: () => index,
    onActivate: () => {},
    onAdd: () => {},
    onChange: () => {}
  });

  elements.searchInput.value = "unique";
  controls.handleSearchInput();
  const cellResult = index.find((result) => result.target?.kind === "cell");
  assert.ok(cellResult);
  assert.match(elements.searchResults.innerHTML, />Add to Focused<\/button>/);

  elements.searchInput.value = "a";
  controls.handleSearchInput();
  const netResult = index.find((result) => result.kind === "net");
  assert.ok(netResult);
  assert.equal(netResult.kind, "net");
});

test("Escape consumes only the visible search layer before shell drawers", () => {
  const elements = { searchInput: { value: "x" }, searchResults: { hidden: false }, searchClearButton: {} };
  const controls = createSearchControls({ elements, getIndex: () => [], onActivate() {}, onAdd() {}, onChange() {} });
  let prevented = 0;
  const event = { key: "Escape", preventDefault() { prevented += 1; } };
  controls.handleSearchKeydown(event);
  assert.equal(elements.searchResults.hidden, true);
  assert.equal(prevented, 1);
  controls.handleSearchKeydown(event);
  assert.equal(prevented, 1, "An already closed search leaves Escape to the shell");
});

test("Escape returns focus without refreshing a local or Live search and releases the current reader", () => {
  for (const live of [true, false]) {
    const input = Object.assign(new EventTarget(), { value: "keep", focus() { this.dispatchEvent(new Event("focus")); } });
    const host = Object.assign(new EventTarget(), { hidden: true });
    let reads = 0, releases = 0, signal;
    const controls = createSearchControls({
      elements: { searchInput: input, searchResults: host, searchClearButton: {} },
      getIndex: () => ({ observe: () => () => { releases++; } }),
      onChange() {}, onActivate: assert.fail,
      search(_, query, options) {
        reads++;
        signal = options.signal;
        return live ? new Promise(() => {}) : [{ label: query, kind: "cell" }];
      }
    });
    input.focus();
    controls.handleSearchKeydown({ key: "Escape", preventDefault() {} });
    assert.ok(host.hidden && signal.aborted);
    assert.equal(input.value, "keep");
    assert.equal(reads, 1);
    assert.equal(releases, 1);
    input.focus();
    assert.equal(reads, 2);
    host.dispatchEvent(new Event("workbench-close-search"));
    assert.ok(host.hidden && signal.aborted);
    assert.equal(reads, 2);
    assert.equal(releases, 2);
  }
});

test("search result activation closes its popup and arrow navigation can reopen it", () => {
  const elements = { searchInput: { value: "node" }, searchResults: { hidden: true, innerHTML: "", querySelector: () => null }, searchClearButton: {} };
  const result = { id: "node", kind: "pi", label: "node" };
  const actions = [];
  const controls = createSearchControls({ elements, getIndex: () => [], search: () => [result],
    onActivate: (value) => actions.push(value), onAdd() {}, onChange() {} });
  controls.handleSearchInput();
  controls.handleSearchKeydown({ key: "Enter", preventDefault() {} });
  assert.equal(elements.searchResults.hidden, true);
  assert.equal(elements.searchInput.value, "node");
  controls.handleSearchKeydown({ key: "ArrowDown", preventDefault() {} });
  assert.equal(elements.searchResults.hidden, false);
  controls.handleSearchResultClick({ target: { closest: (selector) => selector === "[data-search-index]" ? { dataset: { searchIndex: "0" } } : null } });
  assert.equal(elements.searchResults.hidden, true);
  assert.deepEqual(actions, [result, result]);
});

test("IME composition keeps search keys in the input instead of activating results", () => {
  const elements = { searchInput: { value: "node" }, searchResults: { hidden: true, innerHTML: "", querySelector: () => null }, searchClearButton: {} };
  let activated = false, prevented = false;
  const controls = createSearchControls({ elements, getIndex: () => [], search: () => [{ id: "node", kind: "pi", label: "node" }],
    onActivate: () => { activated = true; }, onAdd() {}, onChange() {} });
  controls.handleSearchInput();
  for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) controls.handleSearchKeydown({ key, isComposing: true,
    preventDefault() { prevented = true; } });
  assert.equal(activated, false);
  assert.equal(prevented, false);
  assert.equal(elements.searchResults.hidden, false);
});
