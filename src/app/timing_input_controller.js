import { errorMessage } from "../foundation/log_details.js";
import { importTimingText } from "../domains/netlist/parse_runtime.js";
import { prepareCompareTimingImport } from "./compare_side_timing.js";
import { parseInput } from "./import_candidate.js";
import { writeTimingLog } from "./timing_match_log.js";
import { assertCurrentImport } from "./netlist_workspace_policy.js";

function formatCount({ instanceCount, pathCount }) {
  return `${instanceCount} instance(s)${pathCount ? ` · ${pathCount} critical path(s)` : ""}`;
}

export function createTimingInput({ state, services, compareSideActions, activity }) {
  return function loadTimingText(text, label, { signal, append = false, compareSide = null } = {}) {
    const task = activity?.forSignal(signal);
    const context = { operation: "timing.import", fileName: label, compareSide, append,
      documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision };
    const side = compareSide === "left" || compareSide === "right";
    const existingTiming = append && (side ? state.compare.sideTiming?.[compareSide] : state.timing);
    writeTimingLog(services.logProcess, "info", `Parsing timing ${label}`, { ...context, code: "timing.parse-started" });
    return parseInput(() => importTimingText(text, { name: label, signal, existingTiming, onProgress: task?.update }),
      ready, error => {
        if (error?.name === "AbortError" || signal?.aborted) throw error;
        writeTimingLog(services.logProcess, "error", `Timing parse failed: ${errorMessage(error)}`,
          { ...context, code: "timing.parse-failed", error, phase: "parse", activityId: task?.activityId,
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
