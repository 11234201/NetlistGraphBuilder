import { createSingleQueryCandidate, fitViewport } from "./view_query_candidate.js";
import { runFocusedViewCommand } from "../application/focused_view_command.js";

// Keep the command's existing completion contract, including immediate locate
// and capacity rejection. Only a query/layout change needs a detached mount.
export function navigateFocusedView(activity, services, fullGraph, options) {
  if (!activity) return runFocusedViewCommand(options);
  const candidate = createSingleQueryCandidate(services.singleViewSession, fullGraph, [options.command]);
  const { query, layout } = candidate.result.effects;
  if (candidate.result.rejected || (!query && !layout && options.isReady())) return runFocusedViewCommand(options);
  return runFocusedViewCommand({
    ...options,
    dispatch: () => candidate.result,
    resetViewport() {},
    onAccepted() {},
    rebuild: callbacks => options.rebuild({
      ...callbacks, activityOptions: { operation: "navigation.focus", title: "Opening Focused view" },
      viewCandidate: {
        single: candidate.single, viewportData: fitViewport,
        commit() {
          candidate.commit();
          options.onAccepted?.(candidate.result);
        }
      }
    })
  });
}
