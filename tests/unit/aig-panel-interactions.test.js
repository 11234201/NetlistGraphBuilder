import test from "node:test";
import assert from "node:assert/strict";
import { createAigPanelInteractions } from "../../src/ui/aig_panel_interactions.js";
import { createAigPanelDisplay } from "../../src/ui/aig_panel_display.js";

function fixture() {
  const document = { activeElement: null };
  function createHost() {
    const handlers = new Map();
    let controls = [];
    const host = {
      scrollTop: 0,
      addEventListener(type, handler) { handlers.set(type, handler); },
      emit(type, event) { handlers.get(type)?.(event); },
      contains(element) { return controls.includes(element); },
      replaceChildren() { controls = []; },
      querySelectorAll(selector) {
        if (selector === "[data-aig-filter]") return controls.filter((control) => control.dataset.aigFilter);
        if (selector === '[role="tab"]') return controls.filter((control) => control.role === "tab");
        return controls;
      },
      querySelector() { return controls.find((control) => control.role === "tab" && control.selected); },
      set innerHTML(specs) {
        controls = specs.map((spec) => ({
          ...spec, dataset: { ...spec.dataset }, parentElement: host,
          focus() { document.activeElement = this; },
          setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
          closest(selector) { return selector === '[role="tab"]' && this.role !== "tab" ? null : this; },
          click() { host.emit("click", { target: this }); }
        }));
      }
    };
    return host;
  }
  const navigatorHost = createHost(), inspectorHost = createHost(), actions = [], filters = [];
  const navigatorPanel = { scrollTop: 0 };
  const controller = createAigPanelInteractions({ document, navigatorHost, navigatorPanel, inspectorHost,
    onAction(data) { actions.push({ ...data }); }, onFilter(field, value) { filters.push([field, value]); } });
  return { document, navigatorHost, navigatorPanel, inspectorHost, actions, filters, controller };
}

const tab = (id, selected = false) => ({ role: "tab", selected, dataset: { aigNavTab: id } });

test("panel redraw preserves activated tabs, selected objects and filter carets", () => {
  const f = fixture();
  const navigator = [tab("design"), tab("objects", true), { dataset: { aigSelect: "node:1" } },
    { type: "search", value: "input", selectionStart: 2, selectionEnd: 4, dataset: { aigFilter: "query" } }];
  for (const index of [1, 2, 3]) {
    f.controller.render({ navigator, inspector: [] });
    const old = f.navigatorHost.querySelectorAll("controls")[index];
    old.focus();
    f.controller.render({ navigator, inspector: [] });
    assert.notEqual(f.document.activeElement, old);
    assert.deepEqual(f.document.activeElement.dataset, old.dataset);
    if (index === 3) assert.deepEqual([f.document.activeElement.selectionStart, f.document.activeElement.selectionEnd], [2, 4]);
  }
});

test("panel pager focus follows the same direction and moves to the enabled button at a boundary", () => {
  const f = fixture();
  const pager = (page, last = false) => [
    { disabled: page === 0, dataset: { aigPage: String(page - 1), aigPageTarget: "navigator" } },
    { disabled: last, dataset: { aigPage: String(page + 1), aigPageTarget: "navigator" } }
  ];
  f.controller.render({ navigator: pager(0), inspector: [] });
  f.navigatorHost.querySelectorAll("controls")[1].focus();
  f.controller.render({ navigator: pager(1), inspector: [] });
  assert.equal(f.document.activeElement.dataset.aigPage, "2");
  f.controller.render({ navigator: pager(2, true), inspector: [] });
  assert.equal(f.document.activeElement.dataset.aigPage, "1");
  assert.equal(f.document.activeElement.disabled, false);
});

test("show-selection focus follows its revealed object and removed inspector controls fall back to its active tab", () => {
  const f = fixture();
  f.controller.render({ navigator: [{ dataset: { aigShowSelection: "node:1" } }], inspector: [] });
  f.navigatorHost.querySelectorAll("controls")[0].focus();
  f.controller.render({ navigator: [{ dataset: { aigSelect: "node:1" } }], inspector: [] });
  assert.equal(f.document.activeElement.dataset.aigSelect, "node:1");
  f.controller.render({ navigator: [], inspector: [{ dataset: { aigSelect: "old" } }] });
  f.inspectorHost.querySelectorAll("controls")[0].focus();
  f.controller.render({ navigator: [], inspector: [{ role: "tab", selected: true, dataset: { aigInspectorTab: "connections" } }] });
  assert.equal(f.document.activeElement.dataset.aigInspectorTab, "connections");
});

test("composition keeps its input alive until completion and applies the final filter once", () => {
  const f = fixture();
  f.controller.render({ navigator: [{ type: "search", value: "", dataset: { aigFilter: "query" } }], inspector: [] });
  const input = f.navigatorHost.querySelectorAll("controls")[0];
  input.focus();
  f.navigatorHost.emit("compositionstart", { target: input });
  input.value = "雪";
  f.navigatorHost.emit("input", { target: input, isComposing: true });
  f.navigatorHost.emit("input", { target: input, isComposing: false });
  f.controller.render({ navigator: [{ type: "search", value: "", dataset: { aigFilter: "query" } }], inspector: [] });
  assert.equal(f.navigatorHost.contains(input), true, "async analysis must not replace an active composition");
  assert.deepEqual(f.filters, []);
  assert.equal(f.document.activeElement, input);
  f.navigatorHost.emit("compositionend", { target: input });
  f.navigatorHost.emit("input", { target: input });
  f.navigatorHost.emit("change", { target: input });
  assert.deepEqual(f.filters, [["query", "雪"]]);
});

test("document replacement discards deferred panels and ignores the previous composition's late events", () => {
  const f = fixture();
  const filter = (value) => ({ type: "search", value, dataset: { aigFilter: "query" } });
  f.controller.render({ navigator: [filter("old")], inspector: [] });
  const old = f.navigatorHost.querySelectorAll("controls")[0];
  f.navigatorHost.emit("compositionstart", { target: old });
  f.controller.render({ navigator: [filter("deferred")], inspector: [] });
  f.controller.reset();
  f.controller.render({ navigator: [filter("new")], inspector: [] });
  const current = f.navigatorHost.querySelectorAll("controls")[0];
  f.navigatorHost.emit("compositionstart", { target: current });
  f.navigatorHost.emit("compositionend", { target: old });
  f.navigatorHost.emit("input", { target: old });
  assert.equal(current.value, "new");
  assert.deepEqual(f.filters, []);
  current.value = "新";
  f.navigatorHost.emit("compositionend", { target: current });
  assert.deepEqual(f.filters, [["query", "新"]]);
});

test("panel arrow, Home and End keys retain their tab navigation behavior", () => {
  const f = fixture();
  f.controller.render({ navigator: [tab("design", true), tab("objects")], inspector: [] });
  for (const [key, current, expected] of [["ArrowRight", 0, "objects"], ["ArrowLeft", 0, "objects"], ["Home", 1, "design"], ["End", 0, "objects"]]) {
    let prevented = false;
    f.navigatorHost.emit("keydown", { target: f.navigatorHost.querySelectorAll("controls")[current], key, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(f.actions.at(-1).aigNavTab, expected);
    assert.equal(f.document.activeElement.dataset.aigNavTab, expected);
  }
});

test("following an Inspector analysis link keeps keyboard focus in the replacement details", () => {
  const f = fixture();
  f.controller.render({ navigator: [], inspector: [{ dataset: { aigAnalysisSelect: "next-result" } }] });
  const old = f.inspectorHost.querySelectorAll("controls")[0]; old.focus();
  f.controller.render({ navigator: [], inspector: [{ dataset: { aigAnalysisAction: "locate" } }, { dataset: { aigAnalysisAction: "clear" } }] });
  assert.equal(f.inspectorHost.contains(f.document.activeElement), true);
  assert.equal(f.document.activeElement.dataset.aigAnalysisAction, "locate");
});

test("list changes keep the Inspector mounted and settling a detail preserves the active list, focus and scroll", () => {
  const f = fixture(), project = createAigPanelDisplay(f.controller.render);
  const workspace = { analysisScopeId: "whole" };
  const panels = { navigator: { tab: "analysis" }, inspector: { tab: "analysis" } };
  const structure = { query: {}, status: "complete", selectedId: "pair", category: "reconvergence", detailStatus: "running" };
  const options = { selectedId: "pi", structure };
  const builds = [];
  const presenter = {
    navigator() { builds.push("nav"); return [tab("analysis", true)]; },
    inspector() { builds.push("inspect"); return [{ dataset: { aigAnalysisAction: "locate" } }]; }
  };
  const update = () => project(workspace, panels, options, presenter);
  update();
  assert.deepEqual(builds.splice(0), ["nav", "inspect"]);
  const locate = f.inspectorHost.querySelectorAll("controls")[0];
  locate.focus();
  f.inspectorHost.scrollTop = 320;
  f.navigatorPanel.scrollTop = 430;
  structure.page = 1;
  update();
  assert.deepEqual(builds.splice(0), [], "projecting a scroll position does not invalidate either list");
  structure.type = "xor";
  update();
  assert.deepEqual(builds.splice(0), ["nav"]);
  assert.equal(f.inspectorHost.contains(locate), true);
  assert.equal(f.navigatorPanel.scrollTop, 430);
  const activeTab = f.navigatorHost.querySelectorAll("controls")[0];
  structure.detailStatus = "complete";
  structure.detail = { id: "pair" };
  update();
  update();
  assert.deepEqual(builds.splice(0), ["inspect"]);
  assert.equal(f.navigatorHost.contains(activeTab), true);
  assert.equal(f.inspectorHost.contains(f.document.activeElement), true);
  assert.equal(f.document.activeElement.dataset.aigAnalysisAction, "locate");
  assert.equal(f.inspectorHost.scrollTop, 320);
  structure.selectedId = "pair:next";
  update();
  assert.equal(f.inspectorHost.scrollTop, 0, "another result starts at its title");
  assert.equal(f.navigatorPanel.scrollTop, 430, "selecting within the same list keeps its position");
  structure.category = "block";
  update();
  assert.equal(f.navigatorPanel.scrollTop, 0);
  f.navigatorPanel.scrollTop = 250;
  panels.navigator.tab = "objects";
  update();
  assert.equal(f.navigatorPanel.scrollTop, 0);
});

test("returning to an object restores its position, while changing its tab, identity or scope resets it", () => {
  const f = fixture(), target = { scope: "whole", objectId: "a", inspectorTab: "analysis" };
  const update = changes => f.controller.render({ inspector: [], target: { ...target, ...changes } });
  update();
  f.inspectorHost.scrollTop = 370;
  update({ resultId: "block" });
  assert.equal(f.inspectorHost.scrollTop, 0);
  f.inspectorHost.scrollTop = 140;
  update({ resultId: "pair" });
  assert.equal(f.inspectorHost.scrollTop, 0);
  update();
  assert.equal(f.inspectorHost.scrollTop, 370);
  for (const change of [{ inspectorTab: "source" }, { objectId: "b" }, { scope: "focused" }]) {
    update();
    f.inspectorHost.scrollTop = 555;
    update(change);
    assert.equal(f.inspectorHost.scrollTop, 0);
  }
});

test("a failed panel commit propagates the original error and the same projection is available for retry", () => {
  const failure = new Error("panel unavailable"), updates = [];
  const display = createAigPanelDisplay(update => {
    updates.push(update);
    if (updates.length === 1) throw failure;
  });
  const workspace = { analysisScopeId: "whole" };
  const panels = { navigator: { tab: "analysis" }, inspector: { tab: "analysis" } };
  const options = { structure: { status: "running" } };
  const presenter = { navigator: () => "list", inspector: () => "object" };
  const update = () => display(workspace, panels, options, presenter);
  assert.throws(update, error => error === failure);
  update();
  assert.deepEqual(updates[1], updates[0]);
  options.structure.status = "complete";
  update();
  assert.equal(updates[2].navigator, undefined, "equal markup does not replace the list");
  assert.equal(updates[2].inspector, undefined);
});

test("IME composition defers only the latest Navigator and never replays an obsolete Inspector", () => {
  const f = fixture();
  const filter = value => ({ type: "search", value, dataset: { aigFilter: "query" } });
  const result = id => ({ dataset: { aigAnalysisSelect: id } });
  f.controller.render({ navigator: [filter("")], inspector: [result("first")] });
  const input = f.navigatorHost.querySelectorAll("controls")[0];
  input.focus();
  f.navigatorHost.emit("compositionstart", { target: input });
  f.controller.render({ navigator: [filter("pending")], inspector: [result("second")] });
  f.controller.render({ navigator: [filter("latest")] });
  f.controller.render({ inspector: [result("third")] });
  const newest = f.inspectorHost.querySelectorAll("controls")[0];
  assert.equal(newest.dataset.aigAnalysisSelect, "third");
  assert.equal(f.document.activeElement, input);
  assert.ok(f.navigatorHost.contains(input));
  f.navigatorHost.emit("compositionend", { target: input });
  assert.equal(f.navigatorHost.querySelectorAll("controls")[0].value, "latest");
  assert.equal(f.inspectorHost.contains(newest), true);
});
