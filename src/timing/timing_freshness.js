import { immutableSnapshot } from "../foundation/immutable_snapshot.js";

const units = new Set(["s", "ns", "ps", "fs"]);
const metadataFields = ["staRunId", "corner", "mode", "unit"];
const diagnosticCodes = new Set(["timing.stale-revision", "timing.design-mismatch", "timing.context-mismatch", "timing.invalid-metadata"]);
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 65536;
const validRevision = value => Number.isSafeInteger(value) && value > 0;
const validPath = value => Array.isArray(value) && value.length <= 64 && value.every(validId);
const clip = value => typeof value === "string" ? value.slice(0, 256) : undefined;

// Recompute on every source/STA context change. This function owns no mutable
// state, request lifetime or log sink; the caller reports diagnostics once.
export function evaluateTimingFreshness(current, overlay, expected = {}) {
  if (overlay === null || overlay === undefined) return Object.freeze({ status: "empty", usable: false, text: "", diagnostic: null });
  expected ||= {};
  const timing = overlay.providerBinding || overlay;
  const invalid = [];
  if (!validId(current?.designId)) invalid.push("current.designId");
  if (!validRevision(current?.sourceRevision)) invalid.push("current.sourceRevision");
  if (!validId(timing.designId)) invalid.push("timing.designId");
  if (!validRevision(timing.sourceRevision)) invalid.push("timing.sourceRevision");
  for (const field of metadataFields) if (!validId(timing[field]) || field === "unit" && !units.has(timing[field])) invalid.push("timing." + field);
  if (timing.moduleName !== undefined && !validId(timing.moduleName)) invalid.push("timing.moduleName");
  if (timing.rootModuleName !== undefined && !validId(timing.rootModuleName)) invalid.push("timing.rootModuleName");
  if (timing.occurrencePath !== undefined && !validPath(timing.occurrencePath)) invalid.push("timing.occurrencePath");
  if (invalid.length) return mismatch("timing.invalid-metadata", "Timing metadata is unavailable or invalid", invalid);
  if (timing.designId !== current.designId) return mismatch("timing.design-mismatch", "Timing belongs to a different design", ["designId"]);
  if (timing.sourceRevision !== current.sourceRevision) {
    const text = `Stale timing (rev ${timing.sourceRevision} ≠ current rev ${current.sourceRevision})`;
    return result("stale", text, "timing.stale-revision", ["sourceRevision"]);
  }
  const different = [];
  for (const field of [...metadataFields, "moduleName", "rootModuleName"]) if (expected[field] !== undefined && (!validId(expected[field]) || timing[field] !== expected[field])) different.push(field);
  if (expected.occurrencePath !== undefined && (!validPath(expected.occurrencePath) ||
      JSON.stringify(timing.occurrencePath) !== JSON.stringify(expected.occurrencePath))) different.push("occurrencePath");
  if (different.length) return mismatch("timing.context-mismatch", "Timing belongs to a different analysis context", different);
  return Object.freeze({ status: "fresh", usable: true, text: "", diagnostic: null });

  function mismatch(code, text, fields) { return result("mismatched", text, code, fields); }
  function result(status, text, code, fields) {
    const diagnostic = Object.freeze({ severity: "warning", operation: "timing.freshness", code, message: text,
      ...(validRevision(current?.sourceRevision) ? { documentRevision: current.sourceRevision } : {}),
      ...(validRevision(timing.sourceRevision) ? { timingRevision: timing.sourceRevision } : {}),
      ...(validId(current?.designId) ? { documentDesign: clip(current.designId) } : {}),
      ...(validId(timing.designId) ? { timingDesign: clip(timing.designId) } : {}),
      ...Object.fromEntries(metadataFields.filter(field => validId(timing[field])).map(field => [field, clip(timing[field])])),
      fields: Object.freeze([...fields]) });
    return Object.freeze({ status, usable: false, text, diagnostic });
  }
}

// Retain the immutable original data for inspection and fresh recovery. Only
// effective records/paths are consumed by existing annotation/Show Path code.
// Legacy file datasets have no Provider binding and keep their current behavior.
export function deriveTimingDataset(dataset, current, expected = {}) {
  if (!dataset) return null;
  const original = dataset.sourceTiming || dataset;
  if (!original.providerBinding) return dataset;
  const sourceTiming = immutableSnapshot(original);
  const freshness = evaluateTimingFreshness(current, sourceTiming.providerBinding, expected);
  const diagnostics = (sourceTiming.diagnostics || []).filter(item => !diagnosticCodes.has(item.code));
  if (freshness.diagnostic) diagnostics.push(freshness.diagnostic);
  return immutableSnapshot({ ...sourceTiming, sourceTiming, freshness, allowCriticalHighlight: freshness.usable, diagnostics,
    ...(!freshness.usable ? { records: [], paths: [], scopes: {}, recordCount: 0, pathCount: 0, instanceCount: 0, scopeCount: 0 } : {}) });
}
