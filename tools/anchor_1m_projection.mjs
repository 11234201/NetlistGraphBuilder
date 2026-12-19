// Applied only by the diagnostic worker's load hook. Never retain a graph,
// rescan input, or extend an index lifetime to measure it in a later phase.
const projectionFiles = ["bus_port_bundling.js", "bus_projection_policy.js", "bus_overlap_refinement.js",
  "bus_terminal_adapters.js", "netlist_bus_projection.js"];

export function instrumentProjection(url, source) {
  const path = String(url).replaceAll("\\", "/");
  if (!projectionFiles.some(file => path.endsWith("/domains/netlist/" + file))) return source;
  const file = path.split("/").at(-1);
  if (source.includes("globalThis.__anchor1mProjection(")) {
    throw Object.assign(new Error("Repeated 1M projection probe in " + file), { code: "ANCHOR_1M_PROJECTION_ANCHOR" });
  }
  source = source.replaceAll("\r\n", "\n");
  function replace(anchor, code) {
    const index = source.indexOf(anchor);
    if (index < 0 || index !== source.lastIndexOf(anchor)) {
      const error = new Error("Missing or ambiguous 1M projection probe at " + anchor);
      error.code = "ANCHOR_1M_PROJECTION_ANCHOR";
      throw error;
    }
    source = source.replace(anchor, () => code);
  }
  const emit = (step, counts) => `globalThis.__anchor1mProjection("${step}", {${counts}})`;
  const before = (anchor, step, counts) => replace(anchor, `${emit(step, counts)};\n  ${anchor}`);

  // Sample the completed prefix before visiting the next item. This also
  // covers early continues (scalar edges, whole terminals, empty clusters).
  function track(loop, step, counts, suffix = "") {
    const visited = "__" + step, next = visited + "Next";
    replace(loop + suffix, `let ${visited} = 0, ${next} = 65536;
  ${loop}
    if (${visited} === ${next}) {
      ${emit(step + "Progress", "completed: " + visited + ", " + counts)};
      ${next} += Math.floor(${next} / 4);
    }
    ${visited}++;${suffix}`);
  }

  if (file === "bus_port_bundling.js") {
    const skip = "(endpoint.connectionIndex > 0 || endpoint.compactConnection)))) return null;";
    replace(skip, skip.replace("return null;", `return (${emit("identity", "")}, null);`));
    before("const { bundled, displayNodeIds } = projectPrimaryBusPorts(graph.nodes);", "eligible", "");
    before("const nodes = [], nodesByDisplayId = new Map();", "primaryPorts",
      "bundled: bundled.size, displayNodes: displayNodeIds.size");
    track("for (const node of graph.nodes) {", "lanes", "lanes: lanePositions.size");
    before("for (const source of graph.nodes) {", "lanes", "completed: __lanes, lanes: lanePositions.size");
    track("for (const source of graph.nodes) {", "terminals", "nodes: nodes.length, aliases: terminalAliases.size");
    before("const buckets = new Map(), scalars = [];", "terminals",
      "completed: __terminals, nodes: nodes.length, aliases: terminalAliases.size");
    track("for (const edge of graph.edges) {", "buckets", "buckets: buckets.size, scalars: scalars.length",
      "\n    const source = bundled.get(edge.source)");
    before("const edges = scalars;", "buckets", "completed: __buckets, buckets: buckets.size, scalars: scalars.length");
    track("for (const bucket of buckets.values()) {", "runs", "edges: edges.length, mergedRuns: mergedRuns.size");
    before("return { nodes, edges, displayNodeIds, nodesByDisplayId, mergedRuns };", "runs",
      "completed: __runs, edges: edges.length, mergedRuns: mergedRuns.size");
  }
  if (file === "bus_projection_policy.js") {
    replace("function terminalWidths(nodesByDisplayId, inputCandidates) {",
      'function terminalWidths(nodesByDisplayId, inputCandidates) {\n  const __step = inputCandidates ? "adapterWidths" : "overlapWidths";');
    track("for (const [id, node] of nodesByDisplayId) {", "widths", "indexedNodes: widths.size");
    replace('globalThis.__anchor1mProjection("widthsProgress",', 'globalThis.__anchor1mProjection(__step + "Progress",');
    before("return widths;", "widthCount", "completed: __widths, nodes: nodesByDisplayId.size, indexedNodes: widths.size");
    replace('globalThis.__anchor1mProjection("widthCount",', 'globalThis.__anchor1mProjection(__step,');
  }
  if (file === "bus_overlap_refinement.js") {
    track("for (let index = 0; index < edges.length; index++) {", "sourceGroups", "groups: terminalEdges.size",
      '\n    const edge = edges[index];\n    const key = terminalKey(edge.source, edge.sourcePin);');
    before("const directCarrierEdges = new Set();", "sourceGroups",
      "completed: __sourceGroups, groups: terminalEdges.size");
    track("for (const [key, tail] of terminalEdges) {", "carriers", "edges: directCarrierEdges.size");
    before("const bySource = new Map();", "carriers", "completed: __carriers, edges: directCarrierEdges.size");
    track("for (const edge of edges) {", "intervals", "groups: bySource.size",
      "\n    const width = edge.busWidth || 1, start = edge.sourceSequencePosition;");
    before("const replacements = new Map();", "intervals", "completed: __intervals, groups: bySource.size");
    track("for (const [, intervals] of [...bySource].sort(([a], [b]) => compare(a, b))) {", "clusters",
      "replacements: replacements.size, remainingBits");
    before("const expanded = replacements.size ?",
      "clusters", "completed: __clusters, replacements: replacements.size, remainingBits, omittedOverlapClusters, unresolvedOverlapClusters");
  }
  if (file === "bus_terminal_adapters.js") {
    track("for (const edge of edges) {", "adapterGroups", "outputs: byOutput.size",
      "\n    const key = adapterKey(edge.source, edge.sourcePin, true);");
    const splits = "for (const key of [...byOutput.keys()].sort(compare)) {";
    const joins = "for (const key of [...byInput.keys()].sort(compare)) {";
    before(splits, "adapterGroups", "completed: __adapterGroups, outputs: byOutput.size");
    track(splits, "splits", "nodes: nodes.length, edges: edges.length");
    before("byOutput.clear();", "splits", "completed: __splits, nodes: nodes.length, edges: edges.length, remainingSplitBits");
    track("for (let index = 0; index < originalEdgeCount; index++) {", "joinGroups",
      "inputs: byInput.size");
    before(joins, "joinGroups", "completed: __joinGroups, inputs: byInput.size");
    track(joins, "joins", "nodes: nodes.length, edges: edges.length");
    before("const diagnostics = [];\n  if (omittedSplitAdapters)", "joins",
      "completed: __joins, nodes: nodes.length, edges: edges.length, omittedSplitAdapters, unverifiedSplits");
  }
  if (file === "netlist_bus_projection.js") {
    before("const adapters = addTerminalAdapters(", "overlap", "edges: edges.length");
    track("for (const edge of edges) {", "displayIndex", "logicalEdges: displayEdgeIds.size",
      "\n    for (const id of edge.logicalEdgeIds || [edge.id]) {");
    before("return {\n    ...graph, nodes, edges,", "displayIndex",
      "completed: __displayIndex, logicalEdges: displayEdgeIds.size, diagnostics: projectionDiagnostics.length");
    // Separate the two potentially large conversions. The worker emits the
    // final projection leave event only after the second conversion succeeds.
    const firstTable = "displayNodeIds: Object.fromEntries(displayNodeIds),\n      ";
    replace(firstTable + "displayEdgeIds: Object.fromEntries(displayEdgeIds)",
      firstTable + `displayEdgeIds: (${emit("nodeTable", "")}, Object.fromEntries(displayEdgeIds))`);
  }
  return source;
}
