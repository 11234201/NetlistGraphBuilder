import { mergeTimingDatasets, parseTimingJsonValue, parseTimingLog } from "../../timing/timingParser.js";
import { TIMING_SAMPLE_LIMIT, timingNameSample } from "../../timing/timing_diagnostics.js";
import { isAigerSource } from "../../contracts/aig_import_limits.js";

export function importTimingSource(text, options = {}) {
  if (typeof text !== "string") throw new Error("Timing source must be text");
  // Explicit Timing inputs and known extensions can skip content detection.
  // Check the actual text here, before any numeric rows are interpreted.
  if (isAigerSource(text, options.name)) throw Object.assign(
    new Error("AIGER is not supported. Export ABC AIG DOT or two-input BLIF and open that file."),
    { code: "aig.unsupported-aiger", diagnostic: { file: options.name, line: 1, column: 1 } });
  let parseError;
  const dataset = parseTimingLog(text, { onParseError(error) { parseError = error; } });
  return finishTimingImport(dataset, options.name, text.length, parseError);
}

export function importTimingJson(value, name, size) {
  return finishTimingImport(parseTimingJsonValue(value), name, size);
}

function finishTimingImport(dataset, name, size, parseError) {
  const fileName = String(name || "timing");
  const timing = mergeTimingDatasets([{ ...dataset, fileName }]);
  const summary = summarizeTimingDataset(timing);
  const unknownUnit = timing.diagnostics.find((item) => item.code === "unknown-unit");
  if (!(summary.recordCount || summary.pathCount) || unknownUnit) {
    const error = new Error(unknownUnit?.message || "no timing scope or instance record was recognized", { cause: parseError });
    error.diagnostic = summary;
    // Offline hosts retain the top-level location even when the summary
    // is too detailed to forward as part of an error.
    const location = unknownUnit || parseError || timing.diagnostics[0];
    if (Number.isInteger(location?.line)) error.line = location.line;
    if (Number.isInteger(location?.column)) error.column = location.column;
    throw error;
  }
  return Object.freeze({
    timing,
    source: Object.freeze({ name: fileName, kind: "text", size }),
    summary
  });
}

export function summarizeTimingDataset(timing) {
  const recordCount = timing?.recordCount || timing?.instanceCount || 0;
  return Object.freeze({
    recordCount,
    pathCount: timing?.pathCount || 0,
    scopeCount: timing?.scopeCount || 0,
    instanceCount: timing?.instanceCount || 0,
    format: timing?.format || "auto",
    stage: timing?.stage || "post_map",
    unit: timing?.unit || "ns",
    diagnosticCount: timing?.diagnostics?.length || 0,
    diagnosticExamples: (timing?.diagnostics || []).slice(0, TIMING_SAMPLE_LIMIT).map(
      ({ code, severity, line, column, field, point, module, fileName, pathIndex }) => ({
        code, severity, line, column, field, ...(pathIndex === undefined ? {} : { pathIndex }), point: timingNameSample(point) || undefined,
        scope: timingNameSample(module) || null, fileName: timingNameSample(fileName || timing.fileName) || undefined
      })
    )
  });
}

export function mergeImportedTiming(existingTiming, nextTiming) {
  if (!existingTiming) return nextTiming || null;
  if (!nextTiming) return existingTiming;
  return mergeTimingDatasets([existingTiming, nextTiming]);
}
