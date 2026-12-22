import { errorMessage } from "../foundation/log_details.js";
import { importTimingText } from "../domains/netlist/parse_runtime.js";
import { prepareCompareTimingImport } from "./compare_side_timing.js";
import { parseInput } from "./import_candidate.js";
import { writeTimingLog } from "./timing_match_log.js";
import { assertCurrentImport } from "./netlist_workspace_policy.js";
import { importTimingSource } from "../domains/netlist/timing_import.js";
import { isBuiltInSample } from "./design_source_identity.js";
import { sampleTiming } from "./sampleTiming.js";

const sampleName = "built-in sample timing";

export function resolveSampleTiming(files, timing, disabled) {
  if (!isBuiltInSample(files[0])) return timing;
  const standalone = files.length === 1;
  if (!timing && (!standalone || disabled)) return null;
  // Older snapshots can carry an unmarked dataset. A matching filename
  // alone does not identify the synthetic measurements.
  if (timing && (timing.fileName !== sampleName || timing.paths?.length)) return timing;
  const demo = importTimingSource(sampleTiming, { name: sampleName }).timing;
  if (timing && (timing.unit !== demo.unit || timing.stage !== demo.stage ||
      timing.records?.length !== demo.records.length || !demo.records.every((record, i) =>
        Object.keys(record).every(key => timing.records[i]?.[key] === record[key])))) return timing;
  return standalone ? { ...demo, builtInSample: true } : null;
}

function formatCount({ instanceCount, pathCount }) {
  return `${instanceCount} instance(s)${pathCount ? ` · ${pathCount} critical path(s)` : ""}`;
}

export function createTimingInput({ state, services, compareSideActions, activity }) {
  return function loadTimingText(text, label, { signal, append = false, compareSide = null, preparedAttachment } = {}) {
    const task = activity?.forSignal(signal);
    const context = { operation: "timing.import", fileName: label, compareSide, append,
      documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision };
    const side = compareSide === "left" || compareSide === "right";
    const shared = state.timing?.builtInSample ? null : state.timing;
    const existingTiming = append && (side ? state.compare.sideTiming?.[compareSide] : shared);
    writeTimingLog(services.logProcess, "info", `Parsing timing ${label}`, { ...context, code: "timing.parse-started" });
    return parseInput(() => importTimingText(text, {
      name: label, signal, existingTiming, preparedAttachment, onProgress: task?.update
    }),
      ready, error => {
        if (error?.name === "AbortError" || signal?.aborted) throw error;
        writeTimingLog(services.logProcess, "error", `Timing parse failed: ${errorMessage(error)}`,
          { ...context, code: error?.code === "aig.unsupported-aiger" ? error.code : "timing.parse-failed",
            error, phase: "parse", activityId: task?.activityId,
            recovery: "retained-previous-view" });
        throw error;
      });

    function ready({ timing, summary }) {
      assertCurrentImport(signal);
      const { recordCount, scopeCount, diagnosticCount, pathCount } = summary;
      writeTimingLog(services.logProcess, diagnosticCount ? "warning" : "info",
        `Parsed ${recordCount} timing record(s) in ${scopeCount} scope(s) from ${label}${pathCount ? ` · ${pathCount} critical path(s)` : ""}`,
        { ...context, code: diagnosticCount ? "timing.parsed-with-warnings" : "timing.parsed", ...summary });
      const compare = state.compare.active;
      const message = `Loaded ${side ? compareSide === "left" ? "A " : "B " : ""}timing ${label}: ${formatCount(timing)}`;
      let viewCandidate;
      if (side) {
        const previous = existingTiming && state.compare.sideTimingLabels?.[compareSide];
        ({ viewCandidate } = prepareCompareTimingImport(state.compare, compareSideActions, compareSide,
          timing, previous ? previous + " + " + label : label, false));
      } else {
        const patch = { timing, timingBadgeChoices: {}, timingBadgePositions: {} };
        const commit = () => {
          Object.assign(state, patch);
          compareSideActions?.updateCompareSideTimingControls?.();
        };
        if (activity && (compare || state.currentModule)) viewCandidate = { [compare ? "compare" : "single"]: patch, commit };
        else commit();
      }
      if (!compare && (side || !state.currentModule)) {
        services.setStatus(message);
        return Promise.resolve(null);
      }
      return new Promise((resolve, reject) => {
        const options = { signal, viewCandidate, onFailed: reject,
          onCancelled: () => reject(Object.assign(new Error("Timing render was cancelled"), { name: "AbortError" })),
          [compare ? "onCommitted" : "onRendered"](graph) {
            services.renderStats();
            if (compare) compareSideActions?.refreshCompareSelection?.();
            services.setStatus(message);
            resolve(graph);
          }
        };
        if (compare) services.renderCompareGraphs(options);
        else services.rerenderPreservingView(state.selectedNodeId, options);
      });
    }
  };
}
