// One cumulative row per boundary. Interval queries also serve the splitter.
// Snapshot at phase boundaries so no timer or probe runs per dependency.
export function newArcAccess() {
  return {
    intervalTrees: 0, intervalNodes: 0, intervalQueries: 0, intervalVisits: 0, intervalHits: 0,
    activeSegments: 0, endpointEntries: 0, nearbyQueries: 0, nearbyHits: 0, candidatePairs: 0,
    arcBlocks: 0, arcSlots: 0, arcBytes: 0, storedArcs: 0, arcPasses: 0, arcVisits: 0,
    adjacentLists: 0, adjacentVisits: 0, restores: 0, restoredArcs: 0
  };
}

// A critical split consumes the initial blocks. Check against the count
// captured before that transfer, and before aggregating unequal boundaries.
export function checkArcAccess(access, initial, compact, splits) {
  if (access.intervalTrees !== 1 + Number(splits > 0) || access.intervalQueries !== access.activeSegments + 2 * splits ||
      access.intervalHits > access.intervalVisits || access.nearbyQueries !== access.endpointEntries ||
      access.candidatePairs !== initial.pairs || access.arcBytes !== 17 * access.arcSlots ||
      access.storedArcs !== (compact ? initial.arcs : 0) || access.storedArcs > access.arcSlots ||
      access.restores !== Number(compact && splits > 0) ||
      access.arcVisits !== access.arcPasses * access.storedArcs ||
      access.restoredArcs !== access.restores * access.storedArcs) {
    throw new Error("Inconsistent routing arc access");
  }
}

export function instrumentArcAccess(file, { before, after, replace }) {
  if (file === "routing_dependencies.js") {
    after("const tree=build(0,sorted.length);", `
      const __access = __details.arcAccess;
      if (__access) { __access.intervalTrees++; __access.intervalNodes += sorted.length; }`);
    after("const stack=tree?[tree]:[];", "let __visits = 0, __hits = 0;");
    after("const current=stack.pop();", "__visits++;");
    replace(") visit(current.segment);", ") { __hits++; visit(current.segment); }");
    after("stack.push(current.right);\n    }", `
      if (__access) {
        __access.intervalQueries++;
        __access.intervalVisits += __visits;
        __access.intervalHits += __hits;
      }`);
    after("let candidatePairCount = 0;", "let __nearbyQueries = 0, __nearbyHits = 0;");
    // Measure both bounds once. For zero padding the open range may be inverted.
    replace("for (let i = lowerBound(values, value - padding, true); i < end; i++)", `
        const __begin = lowerBound(values, value - padding, true);
        __nearbyQueries++;
        if (__begin < end) __nearbyHits += end - __begin;
        for (let i = __begin; i < end; i++)`);
    before("return { dependencies, candidatePairCount, segmentCount: segments.length };", `
      const __access = __details.arcAccess;
      if (__access) {
        __access.activeSegments += active.length;
        __access.endpointEntries += incoming.length + outgoing.length;
        __access.nearbyQueries += __nearbyQueries;
        __access.nearbyHits += __nearbyHits;
        __access.candidatePairs += candidatePairCount;
        if (compact) __access.storedArcs += dependencies.length;
      }`);
  } else if (file === "routing_arcs.js") {
    // Count allocated array buffers, including unused tail slots, only on growth.
    replace("if (offset === 0) this.blocks.push({", "if (offset === 0) { this.blocks.push({");
    after("critical: new Uint8Array(this.capacity)\n    });", `
        const __access = __details.arcAccess;
        if (__access) {
          const block = this.blocks[this.blocks.length - 1];
          __access.arcBlocks++;
          __access.arcSlots += this.capacity;
          __access.arcBytes += block.source.byteLength + block.target.byteLength
            + block.weight.byteLength + block.critical.byteLength;
        }
      }`);
    after("start += count;\n    }", `
      const __access = __details.arcAccess;
      if (__access) { __access.arcPasses++; __access.arcVisits += start; }`);
    after("visitAdjacent(nodes, handles, outgoing, visitNeighbor) {", `
      const __access = __details.arcAccess;
      if (__access) { __access.adjacentLists++; __access.adjacentVisits += handles.length; }`);
    before("return records;", `
      const __access = __details.arcAccess;
      if (__access) { __access.restores++; __access.restoredArcs += records.length; }`);
  }
}
