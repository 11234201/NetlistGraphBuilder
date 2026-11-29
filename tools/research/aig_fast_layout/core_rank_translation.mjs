import { FastLayoutError } from "./core_graph.mjs";

// A restricted coordinate experiment motivated by dot's auxiliary-coordinate
// L1 objective, not an implementation of Graphviz network simplex. Freeze all
// within-rank positions and optimize only one horizontal translation per rank.
// Proper edges connect consecutive ranks: every gap difference T[r+1]-T[r]
// is independent, so the median of (source.x-target.x) exactly minimizes its
// unit-segment horizontal L1. One pass, no relaxation/retry iterations.
export function translateRanks(graph, options, tick) {
  const { nodes, layers } = graph;
  const shifts = new Float64Array(layers.length);
  let before = 0, objectiveAfter = 0, occupiedGaps = 0, translatedRanks = 0, maxShift = 0, segments = 0;
  for (let rank = 0; rank + 1 < layers.length; rank++) {
    tick();
    const differences = [];
    for (const index of layers[rank]) for (const target of nodes[index].outgoing) {
      tick();
      const difference = nodes[index].x - nodes[target].x;
      differences.push(difference); before += Math.abs(difference); segments++;
    }
    let delta = 0;
    if (differences.length) {
      occupiedGaps++;
      if (options.coordinatePolicy === "rank-median") {
        differences.sort((a, b) => { tick(); return a - b; });
        const middle = Math.floor(differences.length / 2);
        delta = differences.length % 2 ? differences[middle]
          : differences[middle - 1] + (differences[middle] - differences[middle - 1]) / 2;
      }
      for (const difference of differences) { tick(); objectiveAfter += Math.abs(difference - delta); }
    }
    shifts[rank + 1] = shifts[rank] + delta;
    if (!Number.isFinite(shifts[rank + 1])) throw new FastLayoutError("AIG_FAST_COORDINATE_ARITHMETIC", "Rank translation is not finite", { rank: rank + 1 });
  }
  for (let rank = 0; rank < layers.length; rank++) {
    const shift = shifts[rank];
    if (shift !== 0) translatedRanks++;
    maxShift = Math.max(maxShift, Math.abs(shift));
    for (const index of layers[rank]) { tick(); nodes[index].x += shift; }
  }
  // Evaluate the coordinates actually assigned, rather than reporting only the
  // analytic median objective; accumulated offsets can have floating error.
  let after = 0, coordinateMagnitude = 0;
  for (const node of nodes) for (const target of node.outgoing) {
    tick(); after += Math.abs(node.x - nodes[target].x);
    coordinateMagnitude += Math.abs(node.x) + Math.abs(nodes[target].x);
  }
  // Account for subtraction after a long chain of accumulated translations;
  // a large absolute offset can lose low bits even when local lengths are small.
  const tolerance = 64 * Number.EPSILON * Math.max(1, before, after, objectiveAfter, coordinateMagnitude);
  if (!Number.isFinite(after) || after > before + tolerance || Math.abs(after - objectiveAfter) > tolerance) {
    throw new FastLayoutError("AIG_FAST_COORDINATE_OBJECTIVE", "Rank translation violates its horizontal L1 objective", {
      before, after, analyticAfter: objectiveAfter, tolerance });
  }
  return { coordinatePolicy: options.coordinatePolicy, horizontalL1Before: before, horizontalL1After: after,
    horizontalL1AnalyticAfter: objectiveAfter, horizontalL1NumericalTolerance: tolerance,
    rankTranslationSegments: segments, rankTranslationOccupiedGaps: occupiedGaps,
    rankTranslationTranslatedRanks: translatedRanks, rankTranslationMaxAbs: maxShift,
    rankTranslationPasses: options.coordinatePolicy === "rank-median" ? 1 : 0,
    coordinateObjective: "Unit unmerged proper-segment horizontal L1; fixed within-rank coordinates" };
}
