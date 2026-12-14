import test from "node:test";
import assert from "node:assert/strict";
import { focusReconvergenceResult, renderNetlistReconvergence } from "../../src/ui/netlist_reconvergence_panel.js";

function fixture() {
  const writes = [];
  const ownerDocument = {
    createElement() {
      return { ownerDocument, dataset: {}, contains(element) { return element.region === this; },
        set innerHTML(html) { this.html = html; writes.push(this.dataset.reconRegion); } };
    }
  };
  function host() {
    return { ownerDocument, dataset: {}, childNodes: [],
      replaceChildren(...nodes) { this.childNodes = nodes; },
      get(name) { return this.childNodes.find(node => node.dataset.reconRegion === name); } };
  }
  const panel = host(), detail = host();
  const edges = Array.from({ length: 14 }, (_, i) => "e" + i);
  const paths = [{ depth: 13, edgeIds: edges.slice(0, 13) }, { depth: 1, edgeIds: edges.slice(13) }];
  const results = Array.from({ length: 13 }, (_, i) => ({ id: "pair" + i, stemId: "s", mergeId: "m" + i, paths }));
  const state = { status: "complete", detailStatus: "running", data: { reconvergence: { results } } };
  const record = {
    manager: { read: () => state }, context: { graph: {}, unitId: "top" }, analysisScopeId: "single:1",
    scope: { displayNodes: new Map(), visibleCount: 16, unrouted: new Set(),
      displayEdges: new Map(edges.map(label => [label, { label }])) },
    selected: results[0].id, selectedPage: 0, pageIndex: 0, pathPage: [0, 0], detailPage: 0,
    nodeId: "s", related: new Map([["s", results]]), relatedPage: 0
  };
  function paint(inspecting = true) {
    writes.length = 0;
    renderNetlistReconvergence({ panel, detail }, record, false, "single", { inspecting, object: record });
    return [...writes];
  }
  paint();
  return { panel, detail, record, state, edges, paint, ownerDocument };
}

test("only the changed witness or asynchronous union is replaced and list paging never rescans edges", () => {
  const { panel, detail, record, state, edges, paint } = fixture();
  const list = panel.get("list"), heading = detail.get("result");
  assert.deepEqual(paint(), []);
  record.pathPage[0] = 1;
  assert.deepEqual(paint(), ["path0"]);
  Object.assign(state, { detailStatus: "complete", detail: { edgeIds: edges } });
  assert.deepEqual(paint(), ["union"]);
  assert.equal(panel.get("list"), list);
  assert.equal(detail.get("result"), heading);
  assert.match(detail.get("path0").html, /data-current-page="2"/);
  record.scope.displayEdges.has = () => assert.fail("unchanged paths and union should not be scanned");
  record.pageIndex = 1;
  assert.deepEqual(paint(), ["actions", "list"]);
  assert.match(panel.get("actions").html, /Show current result/);
});

test("Related paging keeps the object title and an empty inspector restores the selection hint", () => {
  const { detail, record, paint } = fixture();
  paint(false);
  const heading = detail.get("object");
  assert.equal(detail.dataset.resultKey, undefined);
  record.relatedPage++;
  assert.deepEqual(paint(false), ["related"]);
  assert.equal(detail.get("object"), heading);
  record.nodeId = null;
  paint(false);
  assert.equal(detail.childNodes.length, 0);
});

test("a failed union and its retry preserve the witnesses and their current pages", () => {
  const { detail, record, state, paint } = fixture();
  record.pathPage[0] = 1;
  paint();
  Object.assign(state, { detailStatus: "error", detailError: "Worker stopped" });
  assert.deepEqual(paint(), ["union"]);
  assert.match(detail.get("union").html, /retry-detail/);
  Object.assign(state, { detailStatus: "running", detailError: null });
  assert.deepEqual(paint(), ["union"]);
  assert.match(detail.get("path0").html, /data-current-page="2"/);
  assert.doesNotMatch(detail.get("union").html, /Worker stopped|retry-detail/);
});

test("expanding the union restores its toggle and the last page focuses the enabled peer", () => {
  const { detail, record, state, edges, paint, ownerDocument } = fixture();
  Object.assign(state, { detailStatus: "complete", detail: { edgeIds: edges } });
  paint();
  const region = detail.get("union");
  const control = (action, disabled = false) => ({ region, disabled, dataset: { reconAction: action },
    closest: () => null, focus() { ownerDocument.activeElement = this; } });
  const toggle = control("toggle-union");
  region.querySelector = selector => selector.includes("toggle-union") ? toggle : null;
  control("toggle-union").focus();
  record.expanded = true;
  assert.deepEqual(paint(), ["union"]);
  assert.equal(ownerDocument.activeElement, toggle);
  const next = control("detail+"), previous = control("detail-");
  next.closest = () => ({ querySelectorAll: () => [control("detail-", true), next] });
  region.querySelectorAll = () => [previous, control("detail+", true)];
  next.focus();
  record.detailPage = 1;
  assert.deepEqual(paint(), ["union"]);
  assert.equal(ownerDocument.activeElement, previous);
});

test("reveal focuses and scrolls the pressed result row into view", () => {
  const calls = [];
  const row = { focus() { calls.push("focus"); }, scrollIntoView() { calls.push("scroll"); } };
  focusReconvergenceResult({ querySelector: selector =>
    selector === '[data-recon-result][aria-pressed="true"]' ? row : null });
  assert.deepEqual(calls, ["focus", "scroll"]);
});
