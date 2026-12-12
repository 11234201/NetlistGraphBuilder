import test from "node:test";
import assert from "node:assert/strict";
import { createProviderSnapshotPanel } from "../../src/ui/provider_snapshot_panel.js";
import { deferred, eventOf, makePickerDocument, settle } from "../helpers/server_picker_dom.js";

const page = (designId, revisions, nextCursor = null) => ({
  revisions: revisions.map(sourceRevision => ({ info: { designId, sourceRevision } })),
  truncated: Boolean(nextCursor), nextCursor
});

function harness(compareResult = { status: "cancelled" }) {
  const { document, control } = makePickerDocument(), parent = document.createElement("section");
  parent.ownerDocument = document;
  const catalogues = [], requests = [], comparisons = [], errors = [], selections = new Map();
  let cancelled = 0;
  const panel = createProviderSnapshotPanel({ parent, selections,
    onList(cursor) { requests.push(cursor); return catalogues.shift(); },
    onCompare(input) { comparisons.push(input); return compareResult; },
    onFailure: (error, details) => errors.push({ error, details }), onCancel: () => { cancelled++; }
  });
  const dialog = document.body.children.at(-1), [left, right] = dialog.querySelectorAll("select");
  const get = name => control("snapshot-" + name);
  const click = async element => { if (!element.disabled) element.dispatchEvent(eventOf("click")); await settle(); };
  const choose = (select, value) => { select.value = String(value); select.dispatchEvent(eventOf("change")); };
  const source = designId => panel.setSource({ designId, scope: { moduleName: "top", rootModuleName: "top", occurrencePath: ["u/0"] } });
  const open = async result => { catalogues.push(result); await click(parent.children[0]); };
  const reload = async result => { catalogues.push(result); await click(get("reload")); };
  source("chip");
  return { dialog, get, source, open, reload, click, choose, left, right, requests, catalogues, comparisons, errors, cancelled: () => cancelled };
}

test("snapshot direction survives refresh, reopen and design changes without interpreting slashes", async () => {
  const h = harness();
  await h.open(page("chip", [2, 1]));
  assert.deepEqual([h.left.value, h.right.value], ["1", "2"]);
  h.choose(h.left, 2); h.choose(h.right, 1);
  await h.reload(page("chip", [1, 2, 3]));
  await h.click(h.get("compare"));
  const { from, to } = h.comparisons[0];
  assert.deepEqual([from.sourceRevision, to.sourceRevision, from.occurrencePath], [2, 1, ["u/0"]]);
  h.dialog.close(); h.source("other"); await h.open(page("other", [8, 9]));
  assert.deepEqual([h.left.value, h.right.value], ["8", "9"]);
  h.dialog.close(); h.source("chip"); await h.open(page("chip", [3, 2, 1]));
  assert.deepEqual([h.left.value, h.right.value], ["2", "1"]);
  assert.equal(h.get("cancel").disabled, true);
  assert.deepEqual(h.errors, []);
});

test("empty, incomplete and expired catalogues never silently replace a chosen revision", async () => {
  const h = harness();
  await h.open(page("chip", [])); assert.equal(h.get("compare").disabled, true);
  await h.reload(page("chip", [1, 2])); await h.reload(page("chip", [2, 3], "older"));
  assert.equal(h.left.value, ""); assert.equal(h.right.value, "2"); assert.equal(h.get("compare").disabled, true);
  assert.match(h.get("status").textContent, /A.*not listed/);
  h.catalogues.push(page("chip", [1])); await h.click(h.get("more"));
  assert.equal(h.requests.at(-1), "older"); assert.equal(h.left.value, "1");
  await h.reload(page("chip", [2, 3]));
  assert.match(h.get("status").textContent, /A.*unavailable/);
  assert.equal(h.left.getAttribute("aria-invalid"), "true");
  assert.equal(h.get("compare").disabled, true);
  h.choose(h.left, 3); await h.click(h.get("compare"));
  assert.equal(h.comparisons[0].from.sourceRevision, 3);
  await h.reload(page("chip", [])); assert.equal(h.get("compare").disabled, true);
});

test("a late response after cancellation or source replacement cannot alter a newer catalogue or report an error", async () => {
  const h = harness(), first = deferred(), second = deferred();
  await h.open(first.promise); await h.click(h.get("cancel"));
  assert.equal(h.cancelled(), 1);
  await h.reload(second.promise); h.source("other"); await h.open(page("other", [7, 9]));
  first.resolve(page("chip", [1, 2])); second.reject(new Error("superseded")); await settle();
  assert.deepEqual([h.left.value, h.right.value], ["7", "9"]);
  assert.deepEqual(h.errors, []);
});

test("a revision lost between listing and Compare invalidates the affected side without a duplicate failure log", async () => {
  const h = harness({ status: "failed", reported: true, unavailableRevision: 2 });
  await h.open(page("chip", [1, 2, 3]));
  await h.click(h.get("compare"));
  assert.equal(h.left.value, ""); assert.equal(h.right.value, "3");
  assert.match(h.get("status").textContent, /A rev 2 unavailable/);
  assert.equal(h.get("compare").disabled, true); assert.deepEqual(h.errors, []);
});

test("reload errors preserve choices for retry and invalid JSON retains the draft and reports one scoped failure", async () => {
  const h = harness(), failure = new Error("unavailable");
  await h.open(page("chip", [1, 2])); await h.reload(Promise.reject(failure));
  assert.equal(h.get("compare").disabled, true); assert.equal(h.errors[0].error, failure);
  assert.equal(h.errors[0].details.operation, "compare.snapshot.list");
  await h.reload(page("chip", [1, 2, 3]));
  const input = h.get("occurrence");
  input.value = '["bad"'; input.dispatchEvent(eventOf("input"));
  await h.click(h.get("compare"));
  assert.equal(h.comparisons.length, 0); assert.equal(h.errors.length, 2);
  assert.equal(h.errors[1].details.code, "compare.snapshot-scope-invalid");
  assert.equal(h.errors[1].details.designId, "chip");
  assert.equal(h.errors[1].details.toRevision, 2);
  assert.equal(input.value, '["bad"'); assert.equal(h.dialog.open, true);
  input.value = '["u","0"]'; input.dispatchEvent(eventOf("input")); await h.click(h.get("compare"));
  assert.deepEqual(h.comparisons[0].from.occurrencePath, ["u", "0"]);
});
