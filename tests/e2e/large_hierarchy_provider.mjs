import assert from "node:assert/strict";
import { openLargeCorpusIndex } from "../../tools/large_corpus_provider.mjs";
import { createMockEdaProvider } from "../../tools/mock_eda_provider.mjs";
import { readHierarchyTargets } from "../../tools/large_hierarchy_targets.mjs";

const samePath = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only the values are synthetic. Module, cell and pin identities come from
// connected physical gates in this exact revision of the verified index.
export function timingSubjects(targets) {
  return [targets, targets.deep].flatMap(({ left, right, cell, pin }, i) => [
    { ...left, cell, pin, slack: i ? -0.375 : -0.25 },
    { ...right, cell, pin, slack: i ? 0.125 : 0.5 }
  ]);
}

export function instanceOverlay(entry, subjects, params) {
  const { designId, revision, moduleName, occurrencePath, rootModuleName, scope, corner, mode } = params;
  assert.equal(designId, entry.name);
  assert.equal(revision, 1);
  assert.equal(scope, occurrencePath.length ? "occurrence" : "module");
  const subject = subjects.find(item => samePath(item.occurrencePath, occurrencePath));
  const records = [];
  if (subject) {
    assert.equal(rootModuleName, entry.topModule);
    assert.equal(moduleName, subject.moduleName);
    const { cell, pin, slack } = subject;
    records.push({ objectRef: { kind: "pin", canonicalId: cell, displayName: cell, escaped: false,
      terminalId: pin, signalSpan: null, moduleName, occurrencePath }, arrival: 1, required: 1 + slack, slack });
  }
  return { designId, sourceRevision: revision, moduleName, occurrencePath, rootModuleName,
    corner, mode, unit: "ns", staRunId: "synthetic-1m", records, paths: [] };
}

export async function createHierarchyProvider({ token, entry, indexPath }) {
  const targets = readHierarchyTargets(indexPath, entry);
  const subjects = timingSubjects(targets);
  const original = await openLargeCorpusIndex({ entry, indexPath });
  const overrides = new Map();
  let active = original, busy = false, rebuiltReads = 0;
  const adapter = { ...original, async dispatch(method, params, signal) {
    if (method === "timing.getOverlay") {
      if (busy) {
        busy = false;
        throw Object.assign(new Error("STA refresh busy"), { code: "PROVIDER_BUSY" });
      }
      return instanceOverlay(entry, subjects.map(item => overrides.get(item) || item), params);
    }
    const result = await active.dispatch(method, params, signal);
    if (method === "provider.getCapabilities") return { ...result, capabilities: [...result.capabilities, "timing"] };
    if (active !== original && method === "design.getModuleGraph") rebuiltReads++;
    return result;
  } };
  let provider;
  try { provider = createMockEdaProvider({ token, adapter }); }
  catch (error) { original.close(); throw error; }
  return { ...provider, targets, subjects, sampleTarget: original.sampleTarget,
    setSlack(subject, slack) {
      assert.ok(subjects.includes(subject));
      overrides.set(subject, { ...subject, slack });
    },
    rejectNextRefresh() { busy = true; },
    rebuiltReads: () => rebuiltReads,
    async useRebuiltIndex(result) {
      // The input and revision must stay identical across the handoff.
      assert.equal(active, original);
      assert.equal(result.sha256, entry.sha256);
      assert.equal(result.topModule, entry.topModule);
      assert.equal(result.reachableModules, targets.moduleCount);
      assert.equal(result.expandedCells, targets.expandedCells);
      assert.deepEqual(readHierarchyTargets(result.indexPath, entry), targets);
      active = await openLargeCorpusIndex({ indexPath: result.indexPath, entry });
    },
    async close() {
      try { await provider.close(); }
      finally {
        if (active !== original) active.close();
        original.close();
      }
    }
  };
}
