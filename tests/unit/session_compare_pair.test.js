import test from "node:test";
import assert from "node:assert/strict";
import { createCompareState } from "../../src/app/appState.js";
import { createSessionComparePair } from "../../src/app/session_compare_pair.js";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { preparePairCandidate } from "../../src/app/compare_view_candidate.js";

const target = (moduleName, rootModuleName = moduleName, ...occurrencePath) =>
  ({ moduleName, rootModuleName, occurrencePath });

function fixture() {
  const model = { modules: [
    { name: "top", cells: ["u/x", "u2"].map(instance => ({ instance, type: "leaf" })) },
    { name: "leaf" }, { name: "peer" }
  ] };
  const state = {
    document: { domainId: "netlist", documentId: "doc", sourceRevision: 3, model },
    sourceIdentity: { fingerprint: "source" }, compare: createCompareState()
  };
  const logs = [], applied = [], status = [];
  const pair = createSessionComparePair({
    readDocument: () => state.document, readFingerprint: () => state.sourceIdentity.fingerprint,
    readCompare: () => state.compare, apply: options => applied.push(options),
    logProcess: (...entry) => logs.push(entry), setStatus: text => status.push(text)
  });
  const session = { version: 2, domainId: "netlist", documentId: "doc", sourceIdentity: { fingerprint: "source" },
    comparePair: { version: 1, fingerprint: "source", left: target("leaf", "top", "u/x"), right: target("peer") } };
  return { state, model, pair, session, logs, applied, status };
}

test("ordinary Compare persists only committed targets, including a mixed occurrence and definition", () => {
  const { pair, state, session } = fixture();
  const compare = state.compare;
  Object.assign(compare, { active: true, leftModuleName: "leaf", rightModuleName: "peer",
    occurrenceContexts: { left: { rootModuleName: "top", occurrencePath: ["u/x"] }, right: null },
    selectedName: "sensitive", outputName: "out" });
  compare.focusedRootNodeIds.left.push("secret");
  compare.transforms.right.scale = 9;
  assert.equal(pair.snapshot(), null, "preflight without a committed workspace");
  compare.workspaceIdentity = "installed";
  const comparePair = pair.snapshot();
  compare.occurrenceContexts.left.occurrencePath[0] = "edited";
  assert.deepEqual(comparePair, session.comparePair);
  assert.deepEqual(createSessionSnapshot(state, null, null, { comparePair }).comparePair, session.comparePair);
  assert.equal(createSessionSnapshot(state, { compare: {} }, null, { comparePair }).comparePair, undefined);
});

test("restoring is opt-in, strips unknown fields and submits fresh Compare state through the pair candidate", () => {
  const { pair, state, model, session, applied, logs } = fixture();
  Object.assign(session.comparePair, { debugEditing: true, selectedName: "x", transforms: { left: { scale: 9 } } });
  session.comparePair.right.selectedName = "x";
  pair.restore(session);
  const offer = pair.read();
  assert.deepEqual(offer, fixture().session.comparePair);
  assert.equal(pair.snapshot(), offer, "a second refresh in Single keeps the offer");
  assert.deepEqual(applied, []);
  assert.deepEqual(logs, []);
  assert.throws(() => offer.left.occurrencePath.push("unverified"), TypeError);
  pair.open(offer);
  assert.equal(applied[0].restoredPair, offer);
  const candidate = preparePairCandidate(state, model.modules[1], model.modules[2],
    { createCompareState, occurrencePair: offer });
  assert.deepEqual(candidate.compare.occurrenceContexts,
    { left: { rootModuleName: "top", occurrencePath: ["u/x"] }, right: null });
  assert.deepEqual(candidate.compare.focusedRootNodeIds, { left: [], right: [] });
  assert.equal(candidate.viewportData.left.viewportFrame, null);
  assert.equal(pair.read(), offer, "cancellation before commit does not consume the offer");
  applied[0].onCommitted();
  assert.equal(pair.read(), null);
});

test("two occurrences of one definition are distinct, stale offers cannot apply to a later document", () => {
  const { state, pair, session, applied, status } = fixture();
  session.comparePair.right = target("leaf", "top", "u2");
  pair.restore(session);
  const first = pair.read();
  assert.deepEqual(first, session.comparePair);
  pair.open(first);
  state.document = { ...state.document };
  assert.equal(pair.read(), null);
  pair.restore(session);
  const next = pair.read();
  applied[0].onCommitted();
  assert.equal(pair.read(), next);
  pair.open(first);
  assert.equal(applied.length, 1);
  assert.match(status[0], /no longer available/);
  state.sourceIdentity.fingerprint = "changed";
  assert.equal(pair.read(), null);
  state.sourceIdentity.fingerprint = "source";
  state.compare.leftModuleName = "top";
  assert.equal(pair.read(), null, "a new pair has already been applied");
});

test("Live, pinned snapshots, AIG and Show Path never offer ordinary pair recovery", () => {
  for (const configure of [
    ({ state }) => { state.document.model.provider = {}; },
    ({ state }) => { state.compare.sourceBindings = { left: {} }; },
    ({ state }) => { state.document.domainId = "aig"; },
    ({ state, session }) => { session.comparePathView = {}; state.compare.showPath.right = {}; }
  ]) {
    const data = fixture(), { pair, session, state, logs } = data;
    configure(data);
    pair.restore(session);
    assert.equal(pair.read(), null);
    Object.assign(state.compare, { active: true, workspaceIdentity: "installed", leftModuleName: "top", rightModuleName: "peer" });
    assert.equal(pair.snapshot(), null);
    assert.deepEqual(logs, []);
  }
});

test("bad document, version, fingerprint, duplicate target or unresolved path warns once and keeps Single", () => {
  for (const invalidate of [
    s => { s.version = 1; }, s => { s.domainId = "aig"; }, s => { s.documentId = "other"; },
    s => { s.sourceIdentity.fingerprint = "changed"; }, s => { s.comparePair.version = 2; },
    s => { s.comparePair.fingerprint = "changed"; }, s => { delete s.comparePair.left; },
    s => { s.comparePair.right = s.comparePair.left; }, s => { s.comparePair.left.moduleName = "peer"; },
    s => { s.comparePair.left.occurrencePath = ["u", "x"]; }, s => { s.comparePair.left.occurrencePath = "u/x"; },
    s => { s.comparePair.right = target("missing"); },
    (_, model) => { model.modules[0].cells.push({ instance: "u/x", type: "leaf" }); }
  ]) {
    const { pair, session, logs, applied, model } = fixture();
    invalidate(session, model);
    pair.restore(session);
    assert.equal(pair.read(), null);
    assert.equal(logs.length, 1);
    const [level, area, , details] = logs[0];
    assert.equal(level, "warning");
    assert.equal(area, "persistence");
    assert.equal(details.operation, "session.restore");
    assert.equal(details.code, "session.compare-pair-unavailable");
    assert.equal(details.recovery, "retained-single");
    assert.equal(details.documentId, "doc");
    assert.equal(details.documentRevision, 3);
    assert.ok(details.error instanceof Error && details.error.stack);
    assert.deepEqual(applied, []);
  }
});
