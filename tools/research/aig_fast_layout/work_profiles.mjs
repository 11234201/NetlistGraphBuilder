// Research experiment capacities, not product defaults. The quality profile
// separates convergence/visual acceptance from the earlier 50M work screen.
// Both profiles remain bounded and retain Graphviz's original 2N pivot limits.
export function experimentWorkProfile(id = 'bounded') {
  if (id === 'bounded') return {};
  if (id !== 'quality') throw Object.assign(new TypeError(`Unknown AIG experiment work profile: ${id}`), { code:'AIG_FAST_WORK_PROFILE' });
  return { maxWork: 2000000000, maxOrderingWork: 240000000, maxDotCoordinateSearchWork: 1000000000,
    maxDotCorridorWork: 100000000, maxDotSplineWork: 100000000, maxTautWork: 10000000,
    maxDotCorridorRouteWork: 2000000, maxDotSplineRouteWork: 2000000 };
}
export function experimentQualityCapacity(id = 'bounded') {
  experimentWorkProfile(id); // Same strict profile identity at both boundaries.
  return id === 'quality'
    ? { maxSegments: 2000000, maxIndexCells: 64000000, maxCandidateChecks: 1000000000, maxPathCharacters: 64000000 }
    : { maxSegments: 1000000, maxIndexCells: 8000000, maxCandidateChecks: 20000000, maxPathCharacters: 32000000 };
}
export const experimentPhaseTimeout = id => { experimentWorkProfile(id); return id === 'quality' ? 180000 : 20000; };
