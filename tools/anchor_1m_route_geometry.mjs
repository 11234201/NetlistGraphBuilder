// Only the active offline Join candidate owns these counters. Array queries
// report the entire returned set. A count query materializes no array, so its
// hits are the actual predicate calls, including ones skipped as same-net.
// Visits also cover the plain array fallback and respect early termination.
export const geometryCounters = [
  "validations", "validationMs", "nodeQueries", "nodeQueryMs", "nodeHits", "nodeVisits", "nodeTests",
  "endpointTests", "validationQueries", "validationQueryMs", "validationHits", "validationVisits",
  "validationSameNet", "validationCollinear", "validationParallel",
  "scores", "scoreMs", "scoreQueries", "scoreQueryMs", "scoreHits", "scoreVisits", "scoreSameNet",
  "scoreConflicts", "scoreCollinear", "scoreParallel",
  "columnBuilds", "columnBuildMs", "columnVisits", "columnEntries", "columnQueries",
  "columnConflicts", "columnCollinear", "columnParallel"
];

const active = "const __m = __details.local.current;";

// Instrument the expression at its original call site. Preserve the receiver,
// lazy dispatch, argument order and the index's own stop condition. Count
// timings include predicate work and are nested within validation or scoring.
function query(kind, segment, expression, count = false) {
  return `(__m ? __query${kind}(${segment}, () => ${expression}, ${count}) : ${expression})`;
}

function queryHelper(kind) {
  return `function __query${kind}(segment, run, count) {
    const row = __details.local.current;
    const label = __details.local.segment("${kind}", segment.start, segment.end);
    const hits = row.${kind}Hits;
    row.${kind}Queries++;
    const start = performance.now();
    let result, elapsed;
    try { result = run(); }
    finally { elapsed = performance.now() - start; row.${kind}QueryMs += elapsed; }
    if (!count && Array.isArray(result)) {
      row.${kind}Hits += Object.getOwnPropertyDescriptor(result, "length").value;
    }
    ${kind === "score" ? `row[label + "Scores"]++;
    row[label + "Hits"] += row.scoreHits - hits;
    row[label + "Ms"] += elapsed;` : ""}
    return result;
  }`;
}

function instrumentValidation({ before, after, replace }) {
  const entry = "export function routeCandidateIsUsable(points, context, options = {}) {";
  before(entry, queryHelper("node") + "\n" + queryHelper("validation"));
  after(entry, `${active}
    const __started = __m && performance.now();
    if (__m) __m.validations++;
    try {`);
  for (const [condition, reason] of [
    ["}, nodePadding, options.allowNodePaddingBoundary === true))", "node"],
    ["if (!routePreservesEndpointAccess(points, context.source, context.target))", "access"],
    ["context.targetPoint\n  ))", "side"],
    ["if (!isTargetEntryVisuallyClear(points, context))", "entry"],
    ["if (!near(start.x, end.x) && !near(start.y, end.y))", "diagonal"]
  ]) {
    replace(condition + " return false;", `${condition} {
      if (__m) __m.reject ??= "${reason}";
      return false;
    }`);
  }
  replace("return !options.rejectReservedOverlaps", "const __clear = !options.rejectReservedOverlaps");
  after("context.netGroupKey\n  );", `
      if (__m && !__clear) __m.reject = "reserved";
      return __clear;
    } finally { if (__m) __m.validationMs += performance.now() - __started; }`);

  after("allowPaddingBoundary = false\n) {", active);
  for (const expression of ["context.nodeIndex[queryMethod](segment, padding)",
    "context.nodeIndex.query(segmentBox(segment, padding))"]) {
    replace(expression, query("node", "segment", expression));
  }
  replace("node.id !== context.source.id &&", "(__m && __m.nodeVisits++, node.id !== context.source.id) &&");
  after("function intersectsObstacle(start, end, box, allowPaddingBoundary) {",
    active + " if (__m) __m.nodeTests++;");

  after("export function routeOverlapsReserved(points, net, reservedSegments, netGroupKey = undefined) {", active);
  before("const overlaps = (reserved) => {", "let __counting = false;");
  after("const overlaps = (reserved) => {", `
    if (__m) {
      __m.validationVisits++;
      if (__counting) __m.validationHits++;
    }`);
  before("return !sameNet &&", "if (__m && sameNet) __m.validationSameNet++;");
  for (const [predicate, key] of [["collinear", "Collinear"], ["parallel", "Parallel"]]) {
    const call = predicate + "SegmentsOverlap(candidate, reserved)";
    replace(call, `(__m && __m.validation${key}++, ${call})`);
  }
  after('if (typeof reservedSegments[countMethod] === "function") {', "__counting = true;");
  const count = `reservedSegments[countMethod](
        candidate,
        MINIMUM_FOREIGN_WIRE_SEPARATION,
        overlaps,
        1
      )`;
  replace(count, query("validation", "candidate", count, true));
  after("function getReservedCandidates(reservedSegments, candidate) {", active);
  for (const method of ["queryVerticalSegment", "querySegment"]) {
    const call = `reservedSegments.${method}(candidate, MINIMUM_FOREIGN_WIRE_SEPARATION)`;
    replace(call, query("validation", "candidate", call));
  }
}

function instrumentScoring({ after }) {
  after("export function scoreRouteCandidate(candidate, context = {}) {", `
    const __prior = __details.local.current;
    const __m = __prior && __details.local.scoring(candidate.kind);
    const __started = __m && performance.now();
    if (__m) __m.scores++;
    try {`);
  after("    bendCost\n  };", `} finally {
    if (__m) {
      __m.scoreMs += performance.now() - __started;
      __details.local.current = __prior;
    }
  }`);
}

function instrumentConflicts({ before, after, replace }) {
  after("export function routePreservesEndpointAccess(points, source, target) {", active);
  for (const box of ["sourceBox", "targetBox"]) {
    const call = `orthogonalSegmentIntersectsBox(start, end, ${box})`;
    replace(call, `(__m && __m.endpointTests++, ${call})`);
  }

  before("export function countRouteConflicts(", queryHelper("score"));
  before("let conflicts = 0;", active);
  before("if (typeof reservedSegments.countBox", `
    const __visit = (same, counted) => {
      if (__m) {
        __m.scoreVisits++;
        if (counted) __m.scoreHits++;
        if (same) __m.scoreSameNet++;
      }
      return same;
    };`);
  // Match both existing predicate chains exactly, including their short circuits.
  const same = "samePhysicalNet(reserved, segment, net, netGroupKey)";
  const predicates = ["segmentsConflict", "collinearSegmentsOverlap", "parallelSegmentsOverlap"];
  const counters = ["scoreConflicts", "scoreCollinear", "scoreParallel"];
  function predicate(counted, measured) {
    const indent = counted ? "          " : "        ";
    const terms = predicates.map((name, i) => {
      const call = name + "(segment, reserved)";
      return measured ? `(__m && __m.${counters[i]}++, ${call})` : call;
    });
    const skip = measured ? `__visit(${same}, ${counted})` : same;
    return `!${skip} &&\n${indent}(${terms.join(" ||\n" + indent + "  ")})`;
  }
  const count = `reservedSegments.countBox(
        segmentBounds(segment, MINIMUM_FOREIGN_WIRE_SEPARATION),
        (reserved) => ${predicate(true, false)},
        maximum - conflicts
      )`;
  const measured = count.replace(predicate(true, false), predicate(true, true));
  replace(count, query("score", "segment", measured, true));
  replace(predicate(false, false), predicate(false, true));
  const lookup = "reservedSegments.querySegment(segment)";
  replace(lookup, query("score", "segment", lookup));
}

export function instrumentRouteGeometry(file, hooks) {
  if (file === "routeCandidateValidation.js") instrumentValidation(hooks);
  else if (file === "detour_column_scores.js") {
    hooks.before("return preceding(column.starts", active + " if (__m) __m.columnQueries++;");
    hooks.after("function summarize(segments, span) {", active + `
      const __start = __m && performance.now();
      if (__m) __m.columnBuilds++;
      try {`);
    hooks.after("for (const segment of segments) {", "if (__m) __m.columnVisits++;");
    for (const [predicate, key] of [["segmentsConflict", "Conflicts"],
      ["collinearSegmentsOverlap", "Collinear"], ["parallelSegmentsOverlap", "Parallel"]]) {
      const call = predicate + "(span, segment)";
      hooks.replace(call, `(__m && __m.column${key}++, ${call})`);
    }
    hooks.after("return { starts, ends };", `
      } finally { if (__m) __m.columnBuildMs += performance.now() - __start; }`);
    hooks.before("starts.push(Math.min", "if (__m) __m.columnEntries++;");
  } else if (file === "routeScoring.js") instrumentScoring(hooks);
  else if (file === "orthogonalRouting.js") instrumentConflicts(hooks);
}
