import assert from "node:assert/strict";
import test from "node:test";
import { createPathReportView } from "../../src/ui/show_path_report_view.js";
import { PATH_REPORT_ROW_HEIGHT } from "../../src/ui/show_path_report.js";

function element() {
  const listeners = new Map(), attributes = new Map();
  let html = "";
  return {
    style: { paddingTop: "", paddingBottom: "" }, value: "", textContent: "", scrollTop: 0, clientHeight: 144,
    writes: 0, failNextWrite: null, focused: false,
    set innerHTML(value) {
      if (this.failNextWrite) { const error = this.failNextWrite; this.failNextWrite = null; throw error; }
      html = value; this.writes++;
    },
    get innerHTML() { return html; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    dispatch(type, extra = {}) { return listeners.get(type)?.({ target: this, preventDefault() {}, stopPropagation() {}, ...extra }); },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    removeAttribute(name) { attributes.delete(name); },
    focus() { this.focused = true; }
  };
}

function makeRows(length = 100) {
  return Array.from({ length }, (_, i) => ({ id: `u${i}`, key: `cell:u${i}`, label: `u${i}`, displayId: `cell:u${i}`,
    reachable: true, min: i, max: i, toTarget: { min: length - i, max: length - i }, distanceLabel: "To selected end" }));
}

function fixture(rows = makeRows(), options = {}) {
  const frames = new Map(), cancelled = [], errors = [], locations = [];
  let frameId = 0, markup = "", nodes = new Map(), visibleFailure;
  const win = {
    requestAnimationFrame(callback) { const id = ++frameId; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { cancelled.push(id); frames.delete(id); },
    ResizeObserver: class { constructor(callback) { this.callback = callback; } observe() {} disconnect() {} }
  };
  const host = { ownerDocument: { defaultView: win }, writes: 0,
    querySelector(selector) { return nodes.get(selector) || null; },
    set innerHTML(value) {
      markup = value; this.writes++;
      nodes = new Map([".path-report-list", ".path-report-items", ".path-report-detail", "[data-path-count]",
        "[data-path-filter]", "[data-path-sort]", ".path-report-column-head"].map((selector) => [selector, element()]));
      nodes.get("[data-path-filter]").value = value.match(/data-path-filter[^>]*value="([^"]*)"/)?.[1] || "";
      nodes.get("[data-path-sort]").value = value.match(/<option value="([^"]*)" selected>/)?.[1] || "";
    },
    get innerHTML() { return markup; }
  };
  const report = element();
  const path = { status: "complete", reasons: [], nodeIds: new Set(rows.map((row) => row.displayId)), edgeIds: new Set(),
    starts: rows, ends: rows, levels: new Map(rows.map((row) => [row.id, row])), startCount: rows.length, endCount: rows.length,
    automaticStarts: true, automaticEnds: false, endpointsTruncated: false };
  const owner = { scope: "doc:1:left", diagnostic: { documentId: "doc:1", side: "left" }, path, graph: {},
    boundaries: [], query: { enabled: true, starts: [], ends: [] }, index: () => ({ endpoints: new Map() }),
    visible() { if (visibleFailure) { const error = visibleFailure; visibleFailure = null; throw error; } return true; } };
  const view = createPathReportView({ host, report,
    button: (label, action, index) => `<button data-path-action="${action}" data-index="${index}">${label}</button>`,
    onFailure: (error, operation, failedOwner) => errors.push({ error, operation, owner: failedOwner }),
    onLocate: options.onLocate || ((row, current) => { locations.push({ row, owner: current }); }) });
  const state = { current: owner, section: "levels", sourceLevels: null };
  view.update(state);
  return { view, host, report, state, owner, rows, errors, locations, frames, cancelled,
    node: (selector) => host.querySelector(selector),
    flush() { const queued = [...frames.values()]; frames.clear(); for (const callback of queued) callback(); },
    failVisibility(error) { visibleFailure = error; },
    filter(value) { const input = host.querySelector("[data-path-filter]"); input.value = value; return input.dispatch("input"); },
    sort(value) { const input = host.querySelector("[data-path-sort]"); input.value = value; return input.dispatch("change"); }
  };
}

function snapshot(f) {
  return { rows: f.view.rows, items: f.node(".path-report-items").innerHTML,
    padding: { ...f.node(".path-report-items").style }, detail: f.node(".path-report-detail").innerHTML,
    count: f.node("[data-path-count]").textContent, filter: f.node("[data-path-filter]").value,
    sort: f.node("[data-path-sort]").value, scrollTop: f.node(".path-report-list").scrollTop,
    active: f.node(".path-report-items").getAttribute("aria-activedescendant") };
}

test("report labels use hierarchy first and share a lazy local index only within the current render", () => {
  const f = fixture(makeRows(3));
  const query = { enabled: true, acrossHierarchy: true, rootModuleName: "root",
    starts: ["a"], through: ["u"], ends: ["z"] };
  const labels = new Map([["a", "root/a"], ["u", "root/u<0>"], ["z", "root/z"]]);
  let reads = 0;
  const current = { ...f.owner, graph: {}, query,
    hierarchy: { label(key, root) { assert.equal(root, "root"); return labels.get(key); } },
    index() {
      reads++;
      return { endpoints: new Map([["a", { label: "wrong" }], ["u", { label: "root/u<0>" }], ["z", { label: "root/z" }]]) };
    }
  };
  const next = { ...f.state, current, section: "starts" };
  f.view.update(next);
  assert.equal(reads, 0);
  const html = f.host.innerHTML, copy = f.view.copy();
  assert.match(html, /root\/a → root\/u&lt;0&gt; → root\/z/);
  labels.delete("u"); labels.delete("z");
  f.view.update({ ...next, current: { ...current, graph: {} } });
  assert.equal(reads, 1);
  assert.equal(f.host.innerHTML, html);
  assert.equal(f.view.copy(), copy);
  f.view.update({ ...next, current: { ...current, scope: "doc:2:right",
    index: () => ({ endpoints: new Map([["u", { label: "replacement" }]]) }) } });
  assert.match(f.host.innerHTML, /root\/a → replacement → z/);
});

test("the view filters the complete report and scrolls a bounded window without rebuilding the shell", () => {
  const f = fixture();
  assert.ok((f.node(".path-report-items").innerHTML.match(/role="option"/g) || []).length <= 16);
  f.filter("u65");
  assert.deepEqual(f.view.rows.map((row) => row.id), ["u65"]);
  assert.match(f.node("[data-path-count]").textContent, /1 matching \/ 100 reported/);
  f.filter("");
  const writes = f.host.writes;
  f.node(".path-report-list").scrollTop = 90 * PATH_REPORT_ROW_HEIGHT;
  f.node(".path-report-list").dispatch("scroll");
  f.flush();
  const html = f.node(".path-report-items").innerHTML;
  assert.match(html, /data-index="90"/);
  assert.doesNotMatch(html, /data-index="0"/);
  assert.ok((html.match(/role="option"/g) || []).length <= 16);
  assert.equal(f.host.writes, writes);
  assert.deepEqual(f.errors, []);
});

test("expanded explanations share scrolling without displacing virtual rows or keyboard targets", async () => {
  const f = fixture(), list = f.node(".path-report-list"), items = f.node(".path-report-items");
  items.offsetTop = 500;
  f.node(".path-report-column-head").offsetHeight = 30;
  list.scrollTop = items.offsetTop + 40 * PATH_REPORT_ROW_HEIGHT;
  list.dispatch("scroll"); f.flush();
  assert.match(items.innerHTML, /data-index="40"/);
  assert.doesNotMatch(items.innerHTML, /data-index="60"/);
  await items.dispatch("keydown", { key: "End" });
  assert.match(items.innerHTML, /data-index="99"[^>]*data-path-section/);
  assert.equal(items.getAttribute("aria-activedescendant"), "path-report-row-99");
  assert.equal(list.scrollTop + list.clientHeight, items.offsetTop + 100 * PATH_REPORT_ROW_HEIGHT);
  await items.dispatch("keydown", { key: "Home" });
  assert.equal(list.scrollTop, items.offsetTop - 30, "The sticky header must not cover the first selected row");
  assert.equal(items.getAttribute("aria-activedescendant"), "path-report-row-0");
  assert.deepEqual(f.errors, []);
});

test("filter and sort detail failures restore action rows, controls, geometry and original error ownership", async () => {
  for (const change of ["filter", "sort"]) {
    const f = fixture();
    f.view.showIndex(40);
    const before = snapshot(f);
    const error = new Error(`injected ${change} detail`, { cause: new Error("detail sink unavailable") });
    f.node(".path-report-detail").failNextWrite = error;
    if (change === "filter") f.filter("u7");
    else f.sort("name-desc");
    assert.deepEqual(snapshot(f), before, `${change} failure must keep the previous report revision`);
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0].error, error);
    assert.equal(f.errors[0].error.cause.message, "detail sink unavailable");
    assert.equal(f.errors[0].operation, `show-path.report-${change}`);
    assert.equal(f.errors[0].owner, f.owner);
    await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
    assert.equal(f.locations[0].row.id, "u40", "The surviving detail still acts on the same row");
  }
});

test("a row-formatting failure preserves the previous projection before any action can use new indices", () => {
  const f = fixture();
  const before = snapshot(f), error = new Error("injected row visibility");
  f.failVisibility(error);
  f.sort("longest-desc");
  assert.deepEqual(snapshot(f), before);
  assert.equal(f.errors[0].error, error);
  assert.equal(f.errors[0].operation, "show-path.report-sort");
});

test("failed keyboard selection restores the row, details, scroll and ARIA before Enter can locate", async () => {
  for (const selector of [".path-report-items", ".path-report-detail"]) {
    const f = fixture();
    f.view.showIndex(40);
    const before = snapshot(f);
    const error = new Error("injected selection render", { cause: new Error(selector + " unavailable") });
    f.node(selector).failNextWrite = error;
    await f.node(".path-report-items").dispatch("keydown", { key: "ArrowDown" });
    assert.deepEqual(snapshot(f), before, "A failed selection must not leave new active indices with old details");
    assert.equal(f.errors.length, 1);
    assert.equal(f.errors[0].error, error);
    assert.equal(f.errors[0].error.cause.message, selector + " unavailable");
    assert.equal(f.errors[0].operation, "show-path.report-keyboard");
    assert.equal(f.errors[0].owner, f.owner);
    await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
    assert.equal(f.locations[0].row.id, "u40");
    assert.equal(f.locations[0].owner, f.owner);
    assert.match(f.node(".path-report-detail").innerHTML, /class="path-detail-name"[^>]*>u40</);
  }
});

test("failed pointer selection throws the original error with its previous action state intact", async () => {
  const f = fixture();
  f.view.select(2);
  const before = snapshot(f), error = new Error("injected pointer selection detail");
  f.node(".path-report-detail").failNextWrite = error;
  assert.throws(() => f.view.select(3), (actual) => actual === error);
  assert.deepEqual(snapshot(f), before);
  assert.deepEqual(f.errors, [], "The owning controller records the thrown pointer error once");
  await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
  assert.equal(f.locations[0].row.id, "u2");
});

test("scroll work coalesces per frame and old callbacks cannot render a replacement scope", () => {
  const f = fixture();
  const list = f.node(".path-report-list");
  list.scrollTop = 20 * PATH_REPORT_ROW_HEIGHT;
  list.dispatch("scroll"); list.dispatch("scroll"); list.dispatch("scroll");
  assert.equal(f.frames.size, 1);
  const oldCallback = [...f.frames.values()][0];
  const next = { ...f.state, current: { ...f.owner, scope: "doc:2:right", graph: {},
    diagnostic: { documentId: "doc:2", side: "right" } } };
  f.view.update(next);
  const before = snapshot(f);
  oldCallback();
  assert.deepEqual(snapshot(f), before);
  assert.ok(f.cancelled.length >= 1);
  assert.deepEqual(f.errors, []);
});

test("clear cancels pending scroll and a failed scroll reports once to its original owner", () => {
  const f = fixture();
  f.node(".path-report-list").scrollTop = 20 * PATH_REPORT_ROW_HEIGHT;
  f.node(".path-report-list").dispatch("scroll");
  const error = new Error("injected window render");
  f.failVisibility(error); f.flush();
  assert.equal(f.errors.length, 1);
  assert.equal(f.errors[0].operation, "show-path.report-scroll");
  assert.equal(f.errors[0].error, error);
  assert.equal(f.errors[0].owner, f.owner);
  f.node(".path-report-list").dispatch("scroll");
  assert.equal(f.frames.size, 0, "A broken scroll revision should not flood the log");
  f.filter("");
  f.node(".path-report-list").scrollTop = 30 * PATH_REPORT_ROW_HEIGHT;
  f.node(".path-report-list").dispatch("scroll");
  const oldCallback = [...f.frames.values()][0];
  f.view.clear();
  oldCallback();
  assert.deepEqual(f.view.rows, []);
  assert.equal(f.errors.length, 1);
});

test("a successful explicit selection recovers scrolling after one transient render failure", () => {
  const f = fixture(), list = f.node(".path-report-list");
  const error = new Error("transient scroll formatting", { cause: new Error("temporary visibility failure") });
  list.scrollTop = 20 * PATH_REPORT_ROW_HEIGHT;
  list.dispatch("scroll");
  f.failVisibility(error); f.flush();
  assert.equal(f.errors.length, 1);
  assert.equal(f.errors[0].error, error);
  assert.equal(f.errors[0].owner, f.owner);
  assert.equal(f.errors[0].operation, "show-path.report-scroll");
  list.dispatch("scroll"); list.dispatch("scroll");
  assert.equal(f.frames.size, 0, "A continuously failing window does not retry or flood the log");

  f.view.select(20);
  assert.match(f.node(".path-report-detail").innerHTML, /class="path-detail-name"[^>]*>u20</);
  list.scrollTop = 70 * PATH_REPORT_ROW_HEIGHT;
  list.dispatch("scroll"); list.dispatch("scroll");
  assert.equal(f.frames.size, 1, "The successful redraw restores coalesced scrolling");
  f.flush();
  assert.match(f.node(".path-report-items").innerHTML, /data-index="70"/);
  assert.equal(f.node(".path-report-items").style.paddingTop, `${66 * PATH_REPORT_ROW_HEIGHT}px`);
  assert.equal(f.errors.length, 1);

  const nextError = new Error("new scroll failure after recovery");
  list.scrollTop = 80 * PATH_REPORT_ROW_HEIGHT;
  list.dispatch("scroll"); f.failVisibility(nextError); f.flush();
  list.dispatch("scroll"); list.dispatch("scroll");
  assert.equal(f.frames.size, 0);
  assert.equal(f.errors.length, 2, "A new failed episode is recorded once after recovery");
  assert.equal(f.errors[1].error, nextError);
  assert.equal(f.errors[1].owner, f.owner);
});

test("selection remains on the same expanded output when shared endpoint keys are reordered", async () => {
  const rows = [
    { ...makeRows(2)[0], key: "cell:both", id: "pin:a", label: "a", name: "both" },
    { ...makeRows(2)[1], key: "cell:both", id: "pin:b", label: "b", name: "both" }
  ];
  const f = fixture(rows);
  f.view.select(1);
  f.sort("longest-desc");
  const html = f.node(".path-report-items").innerHTML;
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
  assert.match(html, /id="path-report-row-0"[^>]*aria-selected="true"/);
  await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
  assert.equal(f.locations[0].row.id, "pin:b");
});

test("refreshing the same result preserves input focus, projection, selection and scroll", async () => {
  const f = fixture();
  f.filter("u"); f.sort("longest-desc"); f.view.showIndex(50);
  const input = f.node("[data-path-filter]"); input.focus();
  const before = snapshot(f), writes = f.host.writes;
  f.view.update({ ...f.state, current: { ...f.owner, selectedKey: "cell:u4" } });
  assert.deepEqual(snapshot(f), before);
  assert.equal(f.host.writes, writes);
  assert.equal(f.node("[data-path-filter]"), input);
  assert.equal(input.focused, true);
  await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
  assert.equal(f.locations[0].row.id, "u49");
});

test("scope changes reset report controls and distance selection supplied by the controller", () => {
  const f = fixture();
  const sourceLevels = { label: "special source", values: new Map([["u20", { min: 0, max: 1 }]]) };
  f.view.update({ ...f.state, section: "ends", sourceLevels });
  assert.equal(f.view.rows[0].id, "u20");
  f.filter("u20"); f.sort("name-desc");
  f.view.update({ ...f.state, current: { ...f.owner, scope: "doc:2:right" }, section: "starts", sourceLevels: null });
  assert.equal(f.node("[data-path-filter]").value, "");
  assert.equal(f.node("[data-path-sort]").value, "longest-desc");
  assert.equal(f.view.rows.length, f.rows.length);
  assert.doesNotMatch(f.host.innerHTML, /special source/);
});

test("a delayed keyboard locate error retains the owner after a scope switch", async () => {
  let reject;
  const f = fixture(makeRows(4), { onLocate: () => new Promise((resolve, rejectPromise) => { reject = rejectPromise; }) });
  const pending = f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
  f.view.update({ ...f.state, current: { ...f.owner, scope: "doc:2:right" } });
  const error = new Error("late locate failed"); reject(error); await pending;
  assert.equal(f.errors.length, 1);
  assert.equal(f.errors[0].error, error);
  assert.equal(f.errors[0].owner, f.owner);
  assert.equal(f.errors[0].operation, "show-path.report-keyboard");
});

test("a failed replacement report retires stale action rows and can be retried", async () => {
  const f = fixture(makeRows(4));
  f.view.select(2);
  f.node(".path-report-list").dispatch("scroll");
  const lateFrame = [...f.frames.values()][0];
  const error = new Error("new report inspection failed", { cause: new Error("index unavailable") });
  let first = true;
  const rows = makeRows(3).map((row) => ({ ...row, id: "next:" + row.id, label: "next:" + row.label }));
  const current = { ...f.owner, scope: "doc:2:right", graph: {},
    query: { enabled: true, starts: [rows[0].key], ends: [] },
    path: { ...f.owner.path, levels: new Map(rows.map((row) => [row.id, row])), starts: rows, ends: rows },
    index() { if (first) { first = false; throw error; } return { endpoints: new Map() }; } };
  const next = { ...f.state, current };
  assert.throws(() => f.view.update(next), (actual) => actual === error);
  assert.equal(f.report.hidden, true);
  assert.deepEqual(f.view.rows, []);
  assert.equal(f.view.owner, undefined);
  lateFrame();
  assert.equal(f.locations.length, 0);
  assert.deepEqual(f.errors, [], "The owning controller must log the thrown update error only once");
  // The controller unhides a report before attempting its next update.
  f.report.hidden = false;
  assert.deepEqual(f.view.update(next), rows);
  assert.equal(f.view.owner, current);
  assert.equal(f.report.hidden, false);
  assert.match(f.node(".path-report-items").innerHTML, /next:u0/);
  await f.node(".path-report-items").dispatch("keydown", { key: "Enter" });
  assert.equal(f.locations[0].row.id, "next:u0");
  assert.equal(f.locations[0].owner, current);
});
