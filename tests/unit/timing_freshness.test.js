import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTimingFreshness, deriveTimingDataset } from "../../src/timing/timing_freshness.js";
import { createProcessLog } from "../../src/app/processLog.js";

const current = (sourceRevision = 10) => ({ designId: "chip", sourceRevision });
const metadata = () => ({ designId: "chip", sourceRevision: 10, staRunId: "sta-10", corner: "slow", mode: "functional",
  unit: "ps", moduleName: "child", occurrencePath: ["u[0]"] });
const dataset = () => ({ kind: "timing-dataset", unit: "ns", records: [{ point: "a", slack: -0.1 }],
  paths: [{ id: "p1", slack: -0.1 }], scopes: { child: [{ point: "a", slack: -0.1 }] },
  recordCount: 1, pathCount: 1, instanceCount: 1, scopeCount: 1, diagnostics: [], providerBinding: metadata() });

test("absent timing is a normal empty state without error or warning", () => {
  for (const overlay of [null, undefined]) assert.deepEqual(evaluateTimingFreshness(null, overlay),
    { status: "empty", usable: false, text: "", diagnostic: null });
  assert.equal(deriveTimingDataset(null, current()), null);
});

test("matching design/revision and optional STA/view context remain fresh without changing inputs", () => {
  const design = current(), overlay = metadata(), before = JSON.stringify([design, overlay]);
  const fresh = evaluateTimingFreshness(design, overlay, { staRunId: "sta-10", corner: "slow", mode: "functional", unit: "ps",
    moduleName: "child", occurrencePath: ["u[0]"] });
  assert.deepEqual(fresh, { status: "fresh", usable: true, text: "", diagnostic: null });
  assert.ok(Object.isFrozen(fresh));
  assert.equal(JSON.stringify([design, overlay]), before);
  assert.equal(Object.isFrozen(overlay), false);
});

test("a source revision change immediately makes the old overlay stale with complete bounded diagnostic context", () => {
  const stale = evaluateTimingFreshness(current(11), metadata());
  assert.equal(stale.status, "stale"); assert.equal(stale.usable, false);
  assert.equal(stale.text, "Stale timing (rev 10 ≠ current rev 11)");
  assert.deepEqual(stale.diagnostic, { severity: "warning", operation: "timing.freshness", code: "timing.stale-revision",
    message: stale.text, documentRevision: 11, timingRevision: 10, documentDesign: "chip", timingDesign: "chip",
    staRunId: "sta-10", corner: "slow", mode: "functional", unit: "ps", fields: ["sourceRevision"] });
  assert.ok(Object.isFrozen(stale.diagnostic.fields));
  assert.equal(evaluateTimingFreshness(current(9), metadata()).status, "stale", "future overlays also cannot annotate the current revision");
});

test("different designs are rejected as mismatched before considering similarly numbered revisions", () => {
  const result = evaluateTimingFreshness({ designId: "other", sourceRevision: 10 }, metadata());
  assert.equal(result.status, "mismatched"); assert.equal(result.usable, false);
  assert.equal(result.diagnostic.code, "timing.design-mismatch");
  assert.deepEqual(result.diagnostic.fields, ["designId"]);
});

test("STA run, corner, mode, source unit and exact module occurrence cannot silently cross scopes", () => {
  for (const expected of [{ staRunId: "sta-11" }, { corner: "fast" }, { mode: "scan" }, { unit: "ns" },
    { moduleName: "other" }, { occurrencePath: ["u[1]"] }]) {
    const result = evaluateTimingFreshness(current(), metadata(), expected);
    assert.equal(result.status, "mismatched"); assert.equal(result.usable, false);
    assert.equal(result.diagnostic.code, "timing.context-mismatch");
    assert.deepEqual(result.diagnostic.fields, Object.keys(expected));
  }
});

test("an explicit hierarchy root isolates the same module occurrence in different roots", () => {
  const overlay = { ...metadata(), rootModuleName: "first" };
  assert.equal(evaluateTimingFreshness(current(), overlay, { rootModuleName: "first" }).status, "fresh");
  const mismatch = evaluateTimingFreshness(current(), overlay, { rootModuleName: "second" });
  assert.equal(mismatch.status, "mismatched");
  assert.deepEqual(mismatch.diagnostic.fields, ["rootModuleName"]);
  assert.equal(evaluateTimingFreshness(current(), metadata()).status, "fresh", "legacy callers may omit a root expectation");
  assert.equal(evaluateTimingFreshness(current(), metadata(), { rootModuleName: "first" }).status, "mismatched",
    "an unbound old overlay cannot claim an explicitly selected root");
  assert.equal(evaluateTimingFreshness(current(), { ...overlay, rootModuleName: "" }).diagnostic.code, "timing.invalid-metadata");
});

test("invalid or missing metadata produces a structured unusable state without coercing revisions", () => {
  for (const overlay of [{ ...metadata(), sourceRevision: 0 }, { ...metadata(), sourceRevision: "10" },
    { ...metadata(), staRunId: "" }, { ...metadata(), unit: "minutes" }, {}]) {
    const result = evaluateTimingFreshness(current(), overlay);
    assert.equal(result.status, "mismatched"); assert.equal(result.usable, false);
    assert.equal(result.diagnostic.code, "timing.invalid-metadata");
    assert.ok(result.diagnostic.fields.length > 0);
  }
  assert.equal(evaluateTimingFreshness({ designId: "chip", sourceRevision: 10.1 }, metadata()).usable, false);
});

test("stale/mismatched derived datasets disable both critical metrics and Show Path while retaining the original immutable data", () => {
  const source = dataset(), before = JSON.stringify(source);
  for (const design of [current(11), { designId: "other", sourceRevision: 10 }]) {
    const derived = deriveTimingDataset(source, design);
    assert.equal(derived.allowCriticalHighlight, false);
    assert.equal(derived.recordCount, 0); assert.equal(derived.pathCount, 0);
    assert.equal(derived.instanceCount, 0); assert.equal(derived.scopeCount, 0);
    assert.deepEqual(derived.records, []); assert.deepEqual(derived.paths, []); assert.deepEqual(derived.scopes, {});
    assert.equal(derived.sourceTiming.records[0].slack, -0.1);
    assert.equal(derived.sourceTiming.paths[0].id, "p1");
    assert.ok(Object.isFrozen(derived.sourceTiming.records));
    assert.throws(() => { derived.records.push({}); }, TypeError);
  }
  assert.equal(JSON.stringify(source), before); assert.equal(Object.isFrozen(source), false);
  const detached = deriveTimingDataset(source, current(11));
  source.records[0].slack = 999;
  assert.equal(detached.sourceTiming.records[0].slack, -0.1);
});

test("fresh recovery restores effective records/paths from the retained data and repeated checks do not duplicate stale diagnostics", () => {
  const first = deriveTimingDataset(dataset(), current(11));
  const again = deriveTimingDataset(first, current(12));
  assert.equal(again.diagnostics.length, 1);
  assert.equal(again.freshness.text, "Stale timing (rev 10 ≠ current rev 12)");
  assert.equal(again.sourceTiming, first.sourceTiming);
  const fresh = deriveTimingDataset(again, current());
  assert.equal(fresh.freshness.status, "fresh"); assert.equal(fresh.allowCriticalHighlight, true);
  assert.equal(fresh.recordCount, 1); assert.equal(fresh.pathCount, 1);
  assert.equal(fresh.records[0].slack, -0.1); assert.equal(fresh.diagnostics.length, 0);
  assert.equal(evaluateTimingFreshness(current(11), { ...metadata(), sourceRevision: 11 }).status, "fresh");
});

test("legacy file timing keeps its existing behavior and does not gain Provider metadata requirements", () => {
  const file = { kind: "timing-dataset", unit: "ns", records: [{ point: "a", slack: 1 }] };
  assert.equal(deriveTimingDataset(file, current(999)), file);
});

test("stale warning details survive Process Log JSONL with bounded STA context and no source snapshots", () => {
  const large = { ...metadata(), staRunId: "s".repeat(2000), corner: "c".repeat(2000) };
  const result = evaluateTimingFreshness(current(11), large), log = createProcessLog();
  log.append({ level: "warning", phase: "timing", message: result.text, details: result.diagnostic });
  const exported = JSON.parse(log.toJsonLines());
  assert.equal(exported.details.operation, "timing.freshness");
  assert.equal(exported.details.code, "timing.stale-revision");
  assert.equal(exported.details.documentRevision, 11); assert.equal(exported.details.timingRevision, 10);
  assert.equal(exported.details.staRunId.length, 256); assert.equal(exported.details.corner.length, 256);
});
