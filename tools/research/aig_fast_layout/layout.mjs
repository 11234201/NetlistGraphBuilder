import { FastLayoutError, normalizeOptions, prepareGraph } from "./core_graph.mjs";
import { orderLayers, positionNodes } from "./core_order.mjs";
import { buildGeometry } from "./core_geometry.mjs";
import { translateRanks } from "./core_rank_translation.mjs";
import { routeVisible } from "./core_visibility.mjs";
import { positionDotCoordinates } from "./core_dot_coordinates.mjs";

export { FastLayoutError, FAST_LAYOUT_DEFAULTS } from "./core_graph.mjs";

/**
 * Research-only independent DAG layout. Input node shapes and labels are measured
 * around (0, 0); no oracle positions or edge paths are accepted or consulted.
 * The default ordering independently studies Graphviz 16.1.0 mincross; the old
 * prototype remains an explicit ablation. The opt-in dot-ns coordinates build
 * Graphviz's auxiliary constraints and solve them with network simplex. The
 * complete prototype is still not a dot-equivalent layout implementation.
 */
export function layoutMeasuredDag(input, requestedOptions = {}) {
  const started = performance.now();
  let phase = "options", work = 0;
  try {
    const options = normalizeOptions(requestedOptions);
    const timingsMs = {};
    const tick = (amount = 1) => {
      work += amount;
      if (work > options.maxWork) throw new FastLayoutError("AIG_FAST_WORK_BUDGET", "Layout work budget exceeded", { phase, work, limit: options.maxWork });
    };
    // The coordinate adapter requests its search allowance only after building
    // a complete feasible tree. Hard failures remain owned by this total cap.
    tick.remaining = () => Math.max(0, options.maxWork - work);
    const measure = (name, operation) => {
      phase = name;
      const time = performance.now(), value = operation();
      timingsMs[name] = performance.now() - time;
      return value;
    };
    const graph = measure("ranksAndProperGraph", () => prepareGraph(input, options, tick));
    const orderingOptions = options.coordinatePolicy === "dot-ns"
      ? { ...options, maxOrderingWork: Math.min(options.maxOrderingWork, Math.floor(options.maxWork * options.dotOrderingWorkFraction)) }
      : options;
    const ordering = measure("ordering", () => orderLayers(graph, orderingOptions, tick));
    const placement = measure("coordinates", () => options.coordinatePolicy === "dot-ns"
      ? positionDotCoordinates(graph, options, tick) : positionNodes(graph, options, tick));
    const translation = options.coordinatePolicy === "dot-ns" ? { rankTranslationPasses: 0 }
      : measure("rankTranslation", () => translateRanks(graph, options, tick));
    const { geometry, stats } = measure("routingAndGeometry", () => buildGeometry(graph, options, tick));
    const visibility = measure("visibilityRouting", () => routeVisible(geometry, graph, options, tick));
    timingsMs.total = performance.now() - started;
    return { geometry, stats: { ...graph.stats, ...ordering, ...placement, ...translation, ...stats, ...visibility,
      cubicSegments: stats.cubicSegments - visibility.visibilityCubicSegmentsSaved, work, options,
      researchOnly: true, qualityClaim: "No claim of Graphviz visual equivalence; compare the captured results" }, timingsMs };
  } catch (error) {
    if (error instanceof FastLayoutError) {
      error.context = { phase, work, ...error.context };
      error.diagnostic = { code: error.code, ...error.context };
      throw error;
    }
    throw new FastLayoutError("AIG_FAST_INTERNAL", "AIG prototype layout failed", { phase, work }, error);
  }
}
