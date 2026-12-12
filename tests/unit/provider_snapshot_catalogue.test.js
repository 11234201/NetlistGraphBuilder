import test from "node:test";
import assert from "node:assert/strict";
import { resolveSnapshotCatalogue } from "../../src/application/provider_snapshot_catalogue.js";
import { createProviderSnapshotCommands } from "../../src/app/provider_snapshot_commands.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { makePickerDocument } from "../helpers/server_picker_dom.js";

const scope = sourceRevision => ({ designId: "chip", sourceRevision, moduleName: "top", rootModuleName: "top", occurrencePath: [] });
const options = { designId: "chip", from: scope(2), to: scope(1), isCurrent: () => true };
const page = (ids, nextCursor = null, currentRevision = 3) => ({
  revisions: ids.map(id => ({ info: { designId: "chip", sourceRevision: id } })),
  truncated: nextCursor !== null, nextCursor, currentRevision
});

test("history lookup stops at both matching revisions and deduplicates overlapping pages", async () => {
  const cursors = [];
  const result = await resolveSnapshotCatalogue({ ...options, readPage(cursor) {
    cursors.push(cursor);
    return cursor === null ? page([3, 1], "opaque/next") : page([1, 2], "unused");
  } });
  assert.deepEqual(cursors, [null, "opaque/next"]);
  assert.deepEqual(result.revisions.map(row => row.info.sourceRevision), [1, 2]);
  const same = await resolveSnapshotCatalogue({ ...options, to: scope(2), readPage: () => page([2], "unused") });
  assert.equal(same.revisions.length, 1);
  await assert.rejects(resolveSnapshotCatalogue({ ...options, to: { ...scope(1), designId: "other" },
    readPage: () => assert.fail("must not query another design") }), { code: "history.snapshot-unavailable" });
});

test("missing revisions, cursor cycles, changed generations and unbounded fresh cursors fail distinctly", async () => {
  const reject = (readPage, code) => assert.rejects(resolveSnapshotCatalogue({ ...options, readPage }), { code });
  await reject(() => page([2]), "history.snapshot-unavailable");
  await reject(cursor => page([2], cursor === "a" ? "b" : "a"), "history.snapshot-catalogue-cycle");
  await reject(cursor => cursor ? page([1], null, 4) : page([2], "a"), "history.snapshot-catalogue-changed");
  let count = 0;
  await reject(() => page([2], String(++count)), "history.snapshot-catalogue-limit");
  assert.equal(count, 128);
});

function historyFixture(request) {
  const { document } = makePickerDocument();
  const parent = document.createElement("div");
  parent.ownerDocument = document;
  const state = { document: { documentId: "doc", sourceRevision: 3 }, compare: { active: false } };
  const status = [], log = createProcessLog();
  const commands = createProviderSnapshotCommands({ state, getElements: () => ({ comparePanel: parent }),
    actions: { setStatus: value => status.push(value) },
    workspace: { identity: { single: () => "single" } },
    services: { logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }) } });
  commands.attach({ parent, info: scope(3), capabilities: { capabilities: ["revisionSnapshots"] }, readView: () => scope(3),
    createClient: () => ({ request, close() {} }) });
  const entry = { compare: { snapshotScopes: { left: scope(2), right: scope(1) } } };
  return { state, log, status, restore: signal => commands.restoreHistory(entry, {}, { signal }) };
}

test("a second page failure keeps the old workspace and records the original error once without cursor data", async () => {
  const error = new Error("Catalogue transport failed", { cause: new Error("Lost connection") });
  const h = historyFixture((method, params) => {
    assert.equal(method, "design.listRevisions");
    assert.equal(params.limit, 128);
    if (params.cursor) throw error;
    return { snapshots: page([3, 2]).revisions, currentRevision: 3, truncated: true, nextCursor: "private-token" };
  });
  const original = h.state.compare;
  const result = await h.restore();
  assert.equal(result.status, "failed");
  assert.equal(result.error, error);
  assert.equal(h.state.compare, original);
  assert.match(h.status[0], /previous view retained/);
  const rows = h.log.entries();
  assert.equal(rows.length, 1);
  const details = rows[0].details;
  assert.equal(details.operation, "history.restore");
  assert.equal(details.documentId, "doc");
  assert.equal(details.designId, "chip");
  assert.deepEqual([details.fromRevision, details.toRevision], [2, 1]);
  assert.match(h.log.toJsonLines(), /Lost connection/);
  assert.doesNotMatch(h.log.toJsonLines(), /private-token/);
});

test("aborted and superseded history lookups do not advance or report late failures", async () => {
  for (const replace of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    const h = historyFixture((method, params, { signal }) => {
      calls++;
      if (!params.cursor) return { snapshots: page([3]).revisions, currentRevision: 3, truncated: true, nextCursor: "next" };
      if (replace) h.state.document = { documentId: "replacement" };
      else controller.abort();
      assert.equal(signal.aborted, !replace);
      throw new Error("Late rejection");
    });
    assert.deepEqual(await h.restore(controller.signal), { status: "cancelled" });
    assert.equal(calls, 2);
    assert.deepEqual(h.log.entries(), []);
    assert.deepEqual(h.status, []);
  }
});
