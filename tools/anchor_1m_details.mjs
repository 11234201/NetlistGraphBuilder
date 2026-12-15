// Offline, synchronous observations only. The caller owns the module load hook
// and resets the collector between samples. No graph or phase snapshot escapes.
import { checkPlacement, instrumentPlacement, placementTimer } from "./anchor_1m_placement.mjs";
import { checkJoin, instrumentLocalRoute, localRouteProbe, newJoinCounts } from "./anchor_1m_local_route.mjs";
import { instrumentRouteGeometry } from "./anchor_1m_route_geometry.mjs";
import { instrumentRouting, routingMeter } from "./anchor_1m_routing.mjs";
import { checkArcAccess, instrumentArcAccess, newArcAccess } from "./anchor_1m_arcs.mjs";
import { createHash } from "node:crypto";
import { beginMerge, checkMerge, instrumentMerge } from "./anchor_1m_merge.mjs";

const SAMPLE_LIMIT = 8;
// The historical netcard pass had 22 sweeps. Retain the next power-of-two
// prefix, then use the existing logarithmic cadence for much longer passes.
const SWEEP_PREFIX = 32;

function sum(target, increments) {
  for (const [key, value] of Object.entries(increments)) target[key] = (target[key] ?? 0) + value;
}

function component(data, key, row, increments) {
  const phase = data[key] ??= { components: 0 };
  // Expansion can invert component size order. Compare all phases on the
  // unexpanded input and retain the actual P4/P5 workload separately.
  if ((key === "p4" || key === "p5") && data.proper) {
    row.mergedNodes = row.nodes;
    row.nodes = data.proper.last.nodes;
  }
  sum(phase, { components: 1, ...increments });
  phase.last = row;
  const size = record => record.originalNodes ?? record.nodes;
  if (!phase.largest || size(row) > size(phase.largest)) phase.largest = row;
}

function spans(ids, edges, ranks) {
  let low = Infinity, high = -Infinity, weightedSpan = 0;
  for (const id of ids) {
    const rank = ranks.get(id);
    low = Math.min(low, rank);
    high = Math.max(high, rank);
  }
  for (const edge of edges) {
    weightedSpan += edge.weight * (ranks.get(edge.targetNodeId) - ranks.get(edge.sourceNodeId));
  }
  return { layers: high - low + 1, weightedSpan };
}

// The simplex initial solution excludes peeled leaves. Independently compute
// the full DAG lower bound on the same integer identities, including leaves.
function dagEvidence(ids, edges, metadata) {
  const head = new Int32Array(ids.length).fill(-1), next = new Int32Array(edges.length);
  const incoming = new Uint32Array(ids.length), queue = new Uint32Array(ids.length);
  const ranks = new Float64Array(ids.length), parent = new Int32Array(ids.length).fill(-1);
  for (let i = edges.length - 1; i >= 0; i--) {
    const edge = edges[i];
    next[i] = head[edge.sourceNodeId];
    head[edge.sourceNodeId] = i;
    incoming[edge.targetNodeId]++;
  }
  let length = 0, end = 0;
  for (let i = 0; i < ids.length; i++) if (!incoming[i]) queue[length++] = i;
  for (let i = 0; i < length; i++) {
    const id = queue[i];
    if (ranks[id] > ranks[end]) end = id;
    for (let j = head[id]; j !== -1; j = next[j]) {
      const { targetNodeId: target, minimumLength } = edges[j];
      if (ranks[id] + minimumLength > ranks[target]) {
        ranks[target] = ranks[id] + minimumLength;
        parent[target] = j;
      }
      if (--incoming[target] === 0) queue[length++] = target;
    }
  }
  if (length !== ids.length) throw new Error("Incomplete P2 DAG probe");
  let weightedSpan = 0;
  for (const edge of edges) weightedSpan += edge.weight * (ranks[edge.targetNodeId] - ranks[edge.sourceNodeId]);
  const path = { nodes: 0, reversed: 0, ...(metadata && { mux: 0, assign: 0 }) };
  for (let i = end; ; ) {
    path.nodes++;
    const category = metadata?.get(ids[i]);
    if (category) path[category]++;
    if (parent[i] === -1) break;
    const edge = edges[parent[i]];
    if (edge.reversed) path.reversed++;
    i = edge.sourceNodeId;
  }
  return { layers: ranks[end] + 1, weightedSpan, path };
}

// Index edges once per physical net. Reuse the canonical port map to count
// inverted endpoints before merging. Only two extreme groups are retained.
function expansion(input, nodes, ports, invertedPorts, widthDelta) {
  const heads = new Map(), next = new Int32Array(input.edges.length);
  for (let i = 0; i < input.edges.length; i++) {
    const net = input.edges[i].physicalNetId;
    next[i] = heads.get(net) ?? -1;
    heads.set(net, i);
  }
  const row = { nodes: input.nodes.length, chains: input.edges.length, groups: 0, expectedSpan: 0, expectedInverted: 0 };
  for (const first of heads.values()) {
    const groups = new Map();
    for (let i = first; i !== -1; i = next[i]) {
      const edge = input.edges[i];
      const start = nodes.get(edge.sourceNodeId).layer, end = nodes.get(edge.targetNodeId).layer;
      const span = end - start;
      const group = groups.get(edge.sourcePortId) ?? { edgeIndex: i, fanout: 0, maxSpan: 0, ordinary: 0, inverted: 0 };
      group.fanout++;
      group.maxSpan = Math.max(group.maxSpan, span);
      group.ordinary += Math.max(0, span - 1);
      const source = invertedPorts && ports.get(edge.sourcePortId).side === "WEST";
      const target = invertedPorts && ports.get(edge.targetPortId).side === "EAST";
      group.inverted += Number(source) + Number(target);
      if (widthDelta) {
        widthDelta[start + (source ? 0 : 1)]++;
        widthDelta[end + (target ? 1 : 0)]--;
      }
      groups.set(edge.sourcePortId, group);
    }
    for (const group of groups.values()) {
      row.groups++;
      row.expectedSpan += group.ordinary;
      row.expectedInverted += group.inverted;
      if (!row.maxFanout || group.fanout > row.maxFanout.fanout) row.maxFanout = group;
      if (!row.maxOrdinary || group.ordinary > row.maxOrdinary.ordinary) row.maxOrdinary = group;
    }
  }
  return row;
}

function boundary(index, initial) {
  // Capture before the critical splitter can consume the compact arc blocks.
  return { index, segments: initial.segmentCount, pairs: initial.candidatePairCount,
    arcs: initial.dependencies.length, rebuiltArcs: 0, forcedArcs: 0 };
}

// Edges are already grouped, so selecting the first nonempty and the first
// widest boundary needs only the length of each bucket. This is a workload
// proxy, not a prediction of which dependency graph will be most expensive.
function routingProgress(work, stage, boundaries) {
  const total = boundaries.length;
  let first = 0, widest = 0, peak = 0;
  for (let i = 0; i < total; i++) {
    const count = boundaries[i].edges.length;
    if (count > peak) {
      first ||= i + 1;
      widest = i + 1;
      peak = count;
    }
  }
  // Never retain a boundary or any dependency records across iterations.
  return {
    begin(boundary, step) {
      const { sourceLayerIndex } = boundary;
      const ordinal = sourceLayerIndex + 2; // The outside left boundary is -1.
      this.current = ordinal <= SAMPLE_LIMIT || ordinal === first || ordinal === widest ||
        ordinal === total || !(ordinal & (ordinal - 1))
        ? { ordinal, sourceLayerIndex, total, boundaryEdges: boundary.edges.length,
          firstNonempty: ordinal === first, mostEdges: ordinal === widest }
        : null;
      this.mark(step);
    },
    mark(step, counts) {
      if (!this.current) return;
      work.sampled(() => {
        const cumulativeMs = work.values[step + "Ms"];
        stage("routeEdges", { ...this.current, step, ...counts,
          ...(cumulativeMs !== undefined && { cumulativeMs }) });
      });
    }
  };
}

// Extend the instrumented P5 meter only for --timeline. Sample after each
// existing timer stops and let the meter account for the callback separately.
function instrumentRoutingProgress(file, { before, after, replace }) {
  if (file === "routing_segments.js") {
    before("for(const boundary of boundaries)", `
      const __trace = __details.routeWork && __details.watchBoundaries(boundaries);`);
    after("for(const boundary of boundaries) {", '__trace?.begin(boundary, "prepareStart");');
    before("if(physicalAnchors)boundary.physicalAnchorAliases=", '__trace?.mark("adjacency");');
    before("const assigned=", '__trace?.mark("anchors");');
    before("let minimum=Number.MAX_VALUE;", '__trace?.mark("segments", { boundarySegments: segments.length });');
    after("__details.routeWork?.prepared(boundaries.length, boundary.edges.length, segments.length);",
      '__trace?.mark("threshold");');
  } else if (file === "p5_routing.js") {
    after("const left=boundary.sourceLayerIndex,right=left+1;", '__work.trace.begin(boundary, "boundaryStart");');
    before("const dependencyResult=buildDependencies(", '__work.trace.mark("place", { boundarySegments: boundary.segments.length });');
    before("capture('dependencies',", `__work.trace.mark("dependencies", {
      boundaryPairs: __boundary.pairs, boundaryArcs: __boundary.arcs });`);
    before("capture('after-critical',", `__work.trace.mark("split", {
      boundarySplits: split.splits.length, boundaryAfterSplitArcs: split.dependencies.length });`);
    before("const segmentById=", '__work.trace.mark("slots", { assignedSegments: slotResult.slots.size });');
    replace("__details.routed(__routing, __boundary, split, slotCount)",
      "__details.routed(__routing, __boundary, split, slotCount, __work.trace.current)");
    for (const key of ["nodeWriteMs", "edgeWriteMs", "freezeMs"]) {
      replace(`__work.step("${key}");`, `__work.milestone("${key}");`);
    }
  }
}

// Exact through 31, then 16 equal-width bins per power of two. Return the
// inclusive interval, never a point estimate masquerading as a measurement.
function addObservation(group, key, value) {
  const metric = group.metrics[key] ??= { sum: 0, max: 0, bins: new Map() };
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(metric.sum + value)) {
    throw new Error("Invalid P2 observation: " + key);
  }
  metric.sum += value;
  metric.max = Math.max(metric.max, value);
  const width = 2 ** Math.max(0, Math.floor(Math.log2(value || 1)) - 4);
  const low = Math.floor(value / width) * width;
  metric.bins.set(low, (metric.bins.get(low) ?? 0) + 1);
}

function summarizeGroup({ metrics, ...group }) {
  for (const [key, { bins, sum, max }] of Object.entries(metrics)) {
    const ordered = [...bins].sort(([a], [b]) => a - b);
    function percentile(fraction) {
      let left = Math.ceil(group.count * fraction);
      for (const [low, count] of ordered) {
        left -= count;
        if (left > 0) continue;
        if (low < 32) return low;
        return [low, Math.min(max, low + 2 ** (Math.floor(Math.log2(low)) - 4) - 1)];
      }
      throw new Error("Incomplete P2 histogram: " + key);
    }
    group[key] = { sum, max, p50: percentile(0.5), p95: percentile(0.95) };
  }
  return group;
}

function recordPivot(group, row, sample, pivot) {
  const { head, root, ...metrics } = sample;
  group.count++;
  group.head += Number(head);
  group.root += Number(root);
  for (const [key, value] of Object.entries(metrics)) addObservation(group, key, value);
  // At most 3^7 joint buckets. Exact ratios, including degree/E > 1, can
  // also be read from the marginal sums and the fixed core denominators.
  const band = (value, total) => value * 100 <= total ? "0" : value * 4 <= total ? "1" : "2";
  const key = ["S", "A", "D"].map(k => band(sample[k], row.coreNodes)).join("")
    + ["degree", "incident", "crossing", "eligible"].map(k => band(sample[k], row.coreEdges)).join("");
  group.joint[key] = (group.joint[key] ?? 0) + 1;
  for (const k of ["S", "A", "D", "degree", "crossing"]) {
    if (!group.extremes[k] || sample[k] > group.extremes[k][k]) group.extremes[k] = { pivot, ...sample };
  }
}

function pivotTrace(row, componentIndex) {
  const group = () => ({ count: 0, head: 0, root: 0, joint: {}, extremes: {}, metrics: {} });
  const zero = group(), nonzero = group(), hash = createHash("sha256");
  const bytes = Buffer.alloc(6 * 8);
  let pending, previousChecks = 0, expectedUpdates = 0, expectedMarks = 0;
  let expectedVisits = 0, indexed = 0;
  let actualWrites = 0, headWrites = 0;
  // Only the two old ancestor paths can change. Include the ancestors
  // above the LCA because regrouping floating-point sums can propagate.
  const path = [];
  // Keep the numeric scratch space for the next pivot. A shorter path
  // must never compare the saved tail from a previous exchange.
  let used = 0;
  function before(state, leaving, entering, minimum, headDegree, crossing, eligible, adjacent = false) {
    const started = performance.now();
    if (pending) throw new Error("Duplicate P2 pivot measurement");
    const { parent, size, divergence, childByEdge } = state;
    const child = childByEdge[leaving.id], subtree = size[child];
    const head = (leaving.targetNodeId === child) === (subtree * 2 <= row.coreNodes);
    const degree = head ? headDegree : 2 * row.coreEdges - headDegree;
    if (adjacent) { expectedVisits += degree; indexed++; }
    const remember = id => {
      if (!Number.isSafeInteger(id) || !(size[id] > 0) || used / 4 >= row.coreNodes) {
        throw new Error("Invalid P2 ancestor path");
      }
      path[used++] = id;
      path[used++] = parent[id];
      path[used++] = size[id];
      path[used++] = divergence[id];
      return parent[id];
    };
    let a = entering.sourceNodeId, b = entering.targetNodeId;
    // A strict ancestor always has a larger subtree.
    while (a !== b) {
      if (size[a] <= size[b]) a = remember(a);
      else b = remember(b);
    }
    const D = used / 4;
    let ancestor = a;
    while (ancestor >= 0) ancestor = remember(ancestor);
    if (ancestor !== -2) throw new Error("Invalid P2 root");
    pending = { head, root: parent[a] < 0, S: Math.min(subtree, row.coreNodes - subtree), D, A: size[a],
      degree, incident: (degree + crossing) / 2, crossing, eligible, leavingChecks: row.leavingScans - previousChecks,
      rankWrites: 0, parentChanges: 0, sizeChanges: 0, flowChanges: 0 };
    previousChecks = row.leavingScans;
    const fields = [componentIndex, zero.count + nonzero.count + 1, leaving.id, entering.id,
      state.cutValue(leaving), minimum];
    fields.forEach((value, i) => bytes.writeDoubleBE(value, i * 8));
    hash.update(bytes);
    row.probeMs += performance.now() - started;
  }
  function after({ parent, size, divergence }, minimum, writes) {
    const started = performance.now();
    if (!pending) throw new Error("Missing P2 pivot measurement");
    for (let i = 0; i < used; i += 4) {
      const id = path[i];
      if (parent[id] !== path[i + 1]) pending.parentChanges++;
      if (size[id] !== path[i + 2]) pending.sizeChanges++;
      if (!Object.is(divergence[id], path[i + 3])) pending.flowChanges++;
    }
    used = 0;
    pending.rankWrites = writes;
    const original = minimum === 0 ? 0 : pending.head ? pending.S : row.coreNodes - pending.S;
    headWrites += original;
    actualWrites += writes;
    if (!pending.parentChanges || !pending.leavingChecks || !pending.eligible ||
        pending.eligible >= pending.crossing || pending.incident > row.coreEdges ||
        writes !== (row.translate && minimum !== 0 ? pending.S : original)) {
      throw new Error("Inconsistent P2 pivot measurement");
    }
    const group = minimum === 0 ? zero : nonzero;
    expectedUpdates += row.incremental ? pending.D : row.coreNodes;
    if (row.incremental) expectedMarks += pending.S;
    recordPivot(group, row, pending, zero.count + nonzero.count + 1);
    pending = undefined;
    row.equivalentScans += row.coreEdges;
    row.probeMs += performance.now() - started;
  }
  return { before, after, snapshot(completed) {
    const builds = Number(completed > 0 && row.incremental === 1);
    if (pending || completed !== zero.count + nonzero.count || !Number.isSafeInteger(row.equivalentScans) ||
        !Number.isSafeInteger(row.treeUpdates) || !Number.isSafeInteger(row.leavingScans) || previousChecks > row.leavingScans ||
        row.equivalentScans !== completed * row.coreEdges || row.enteringScans !== (completed - indexed) * row.coreEdges ||
        row.adjacencySearches !== indexed || row.sequentialSearches !== completed - indexed ||
        row.adjacencyVisits !== expectedVisits || !Number.isSafeInteger(expectedVisits) ||
        !(row.translate === 0 || (row.translate === 1 && row.incremental === 1)) ||
        row.rankWrites !== actualWrites || !Number.isSafeInteger(headWrites) ||
        row.indexBuilds !== builds || row.indexReads !== builds * 2 * row.coreEdges ||
        row.indexBytes !== (builds ? 4 * (row.nodes + 1 + 2 * row.coreEdges) : 0) ||
        (builds && (!Number.isSafeInteger(row.indexPeakRssKiB) || row.indexPeakRssKiB <= 0 ||
          !Number.isFinite(row.indexMs) || row.indexMs < 0)) ||
        row.treeUpdates !== expectedUpdates || row.markedNodes !== expectedMarks ||
        row.fallbacks !== (row.incremental ? 0 : completed)) throw new Error("Incomplete P2 pivot trace");
    return { componentIndex, headWrites, decisionSha: hash.copy().digest("hex"),
      distribution: { zero: summarizeGroup(zero), nonzero: summarizeGroup(nonzero) } };
  } };
}

// Each insertion must have exactly one site. Abort on source drift rather than
// silently returning a zero for a measurement that was never made.
export function instrumentDetails(path, source, { timeline = false } = {}) {
  const file = String(path).replaceAll("\\", "/").split("/").at(-1);
  const replace = (target, replacement) => {
    const index = source.indexOf(target);
    if (index < 0 || index !== source.lastIndexOf(target)) {
      throw new Error("Missing or ambiguous 1M detail probe in " + file + " at " + target);
    }
    source = source.replace(target, () => replacement);
  };
  const before = (target, code) => replace(target, code + "\n" + target);
  const after = (target, code) => replace(target, target + "\n" + code);
  switch (file) {
    case "measured_anchor_layout.js":
      before("return { input, policy, projected };", "__details.metadata(nodeById);");
      before("const nodePositions=new Map(result.nodes.map", "__details.metadata(undefined);");
      break;
    case "network_simplex.js":
      after("const reduced = peelSubtrees(ids, edges);", `
        const __rank = { nodes: ids.length, edges: edges.length, coreNodes: reduced.ids.length,
          coreEdges: reduced.edges.length, tightRounds: 0, extensions: 0, tightScans: 0, dfsVisits: 0,
          tightDfsCount: 0, tightDfsMs: 0, finalDfsMs: 0, tightShiftMs: 0, tightWrites: 0,
          seedReads: 0, growthVisits: 0, tightBoundaryPeak: 0, tightSlotsPeak: 0,
          tightOut: 0, tightIn: 0, growthMs: 0, selectMs: 0,
          leavingScans: 0, leavingReads: 0, leavingRechecks: 0, leavingWords: 0, leavingBytes: 0,
          enteringScans: 0, equivalentScans: 0, adjacencyVisits: 0, extraHeadChecks: 0,
          adjacencySearches: 0, sequentialSearches: 0, adjacencyMs: 0, sequentialMs: 0,
          indexBuilds: 0, indexBytes: 0, indexReads: 0, indexMs: 0,
          rankWrites: 0, pivotEvidenceMs: 0,
          treeUpdates: 0, treeResets: 0, treeNeighborReads: 0, treeReductions: 0, markedNodes: 0, markMs: 0,
          fallbacks: 0, fallbackMs: 0, probeMs: 0, leavingMs: 0, enteringMs: 0, shiftMs: 0, rebuildMs: 0 };
        const __trace = __details.pivots(__rank);
        let __start;`);
      after("const observed = observe !== false;", "__rank.observed = Number(observed); __start = performance.now();");
      after("const initial = observed ? [...ranks].map(([nodeId, rank]) => ({ nodeId, rank })) : undefined;",
        "__rank.initialEvidenceMs = observed ? performance.now() - __start : 0;");
      replace("function growTightTree(ids, edges, ranks, signal, coreLength) {", `
        function growTightTree(ids, edges, ranks, signal, coreLength, __rank) {
          let __selectionReads = 0, __boundaryReads = 0, __expectedWrites = 0;
          const __degree = { sum: 0 };
          function __checkTightWork() {
            if (!Number.isSafeInteger(__selectionReads) || !Number.isSafeInteger(__boundaryReads) ||
                !Number.isSafeInteger(__degree.sum) || __degree.sum !== __rank.dfsVisits ||
                __rank.tightIncremental !== Number(incremental) ||
                (!incremental && (__rank.seedReads || __rank.growthVisits || __rank.tightSlotsPeak)) ||
                !Number.isSafeInteger(__expectedWrites) || __selectionReads !== __rank.tightScans ||
                __boundaryReads !== __rank.seedReads || __expectedWrites !== __rank.tightWrites ||
                __rank.tightBoundaryPeak > edges.length || __rank.tightSlotsPeak > edges.length ||
                (incremental && __rank.tightBoundaryPeak > __rank.tightSlotsPeak)) {
              throw new Error("Incomplete tight-tree work");
            }
          }
          function tightDfs(...args) {
            const start = performance.now();
            __rank.tightDfsCount++;
            __visitTight(__rank, __degree, ...args);
            const elapsed = performance.now() - start;
            __rank.tightDfsMs += elapsed;
            if (discoveryOrder.length === ids.length) {
              __rank.finalDfsMs = elapsed;
              __checkTightWork();
            }
          }`);
      after("const incremental = Number.isSafeInteger(3 * coreLength);", "__rank.tightIncremental = Number(incremental);");
      before("if (!boundary) {", `
        __checkTightWork();
        // Preserve the last completed reach's spanning count even when
        // the transient DFS Map has already been released.
        __details.rankProgress(__rank, "tight-tree", __rank.extensions, Math.max(0, discoveryOrder.length - 1));
        __rank.tightRounds++;`);
      replace("function tightDfs(root, incident, ranks, reached, discoveryOrder, tree)",
        "function __visitTight(__rank, __degree, root, incident, ranks, reached, discoveryOrder, tree)");
      after("const frame = stack.at(-1), connected = incident[frame.id];",
        "if (frame.next === 0) __degree.sum += connected.length;");
      before("const edge = connected[frame.next++]", "__rank.dfsVisits++;");
      replace("function extendTightReach(incident, ranks, reached, discoveryOrder, boundary)",
        "function extendTightReach(incident, ranks, reached, discoveryOrder, boundary, __rank)");
      after("for (const edge of boundary) {", "__rank.seedReads++;");
      before("if (reached[other]) continue;", "__rank.growthVisits++;");
      replace("extendTightReach(incident, ranks, reached, discoveryOrder, boundary);", `
        __boundaryReads += boundary.length;
        const __grow = performance.now();
        extendTightReach(incident, ranks, reached, discoveryOrder, boundary, __rank);
        __rank.growthMs += performance.now() - __grow;
        __rank.tightSlotsPeak = Math.max(__rank.tightSlotsPeak, boundary.length);`);
      before("const candidates = boundary ?? edges;", "const __select = performance.now(); __rank.extensions++;");
      after("const candidates = boundary ?? edges;", "__selectionReads += candidates.length; let __crossings = 0;");
      after("for (const edge of candidates) {", "__rank.tightScans++;");
      before("if (boundary) boundary[live++] = edge;", "__crossings++;");
      after("if (boundary) boundary.length = live;", `
        if (incremental && live !== __crossings) throw new Error("Incomplete tight-tree boundary");
        __rank.tightSlotsPeak = Math.max(__rank.tightSlotsPeak, live);
        __rank.tightBoundaryPeak = Math.max(__rank.tightBoundaryPeak, __crossings);
        __rank.selectMs += performance.now() - __select;`);
      replace("for (const id of discoveryOrder) ranks.set(id, ranks.get(id) + shift);", `
        if (reached[entering.sourceNodeId]) __rank.tightOut++;
        else __rank.tightIn++;
        __expectedWrites += discoveryOrder.length;
        const __move = performance.now();
        for (const id of discoveryOrder) { __rank.tightWrites++; ranks.set(id, ranks.get(id) + shift); }
        __rank.tightShiftMs += performance.now() - __move;`);
      replace("const tree = growTightTree(reduced.ids, reduced.edges, ranks, signal, coreLength);", `
        __rank.initialCore = __details.spans(__rank, reduced.ids, reduced.edges, ranks);
        __start = performance.now();
        const tree = growTightTree(reduced.ids, reduced.edges, ranks, signal, coreLength, __rank);
        __rank.tightMs = performance.now() - __start;
        const __dfs = __rank.tightIncremental ? Math.min(2, __rank.tightRounds) : __rank.tightRounds;
        if (__rank.tightRounds !== __rank.extensions + 1 || __rank.tightDfsCount !== __dfs ||
            __rank.tightOut + __rank.tightIn !== __rank.extensions ||
            (__rank.tightIncremental && __rank.dfsVisits + __rank.growthVisits !== 2 * __dfs * __rank.coreEdges)) {
          throw new Error("Incomplete tight-tree measurements");
        }`);
      before("function markCut(leaving)", "const __work = { updates: 0, neighbors: 0 };");
      after("for (let arc = links.first[id]; arc !== -1; arc = links.next[arc]) {", "__work.neighbors++;");
      after("while (from !== to) {", "__work.updates++;");
      before("const oldParent = parent[id], oldEdge", "__work.updates++;");
      after("return { incremental, markCut,", "parent, size, divergence, childByEdge, order, __work,");
      after("const state = createTreeState(reduced.ids, baseDivergence, tree, edges, exact);",
        "__rank.incremental = Number(state.incremental);");
      after("const translate = state.incremental && canTranslateRanks(coreLength + reduced.peeledLength, iterationLimit);",
        "__rank.translate = Number(translate); const __pivotStart = performance.now();");
      after("const iterationLimit = options.thoroughness * 4 * Math.floor(Math.sqrt(ids.length));",
        "__rank.iterationLimit = iterationLimit;");
      before("let leaving;", `
        __details.rankProgress(__rank, "pivot", pivotCount, tree.size, __trace);
        __start = performance.now();`);
      // leavingScans retains the original live Map prefix length. Count
      // physical cut reads separately, including the final post-budget query.
      before("if (state.cutValue(edge) < NEGATIVE_CUT_TOLERANCE)", "__rank.leavingScans++; __rank.leavingReads++;");
      replace("function createLeavingSearch(tree, edges, iterationLimit)",
        "function createLeavingSearch(tree, edges, iterationLimit, __rank)");
      replace("rechecks = createLeavingSearch(tree, edges, iterationLimit);",
        "rechecks = createLeavingSearch(tree, edges, iterationLimit, __rank);");
      after("let used = 0, first = dirty.length;", `
        __rank.leavingBytes = position.byteLength + ordinal.byteLength + dirty.byteLength;
        const __live = new Uint8Array(dirty.length);
        let __prefix = 0;`);
      before("const bits = dirty[first];", "__rank.leavingWords++;");
      before("if (cutValue(changed) < NEGATIVE_CUT_TOLERANCE)", "__rank.leavingReads++; __rank.leavingRechecks++;");
      before("position[changed.id] = 0;", `
        for (let word = 0; word < first; word++) __rank.leavingScans += __live[word];
        for (let i = first * 32; i <= slot; i++) {
          if (position[ordinal[i]] === i + 1) __rank.leavingScans++;
        }
        __live[first]--;
        __prefix--;`);
      after("const item = cursor.next();", "if (item.done) __rank.leavingScans += __prefix;");
      before("if (cutValue(unseen) < NEGATIVE_CUT_TOLERANCE) return unseen;", "__rank.leavingReads++;");
      replace("if (cutValue(unseen) < NEGATIVE_CUT_TOLERANCE) return unseen;", `
        if (cutValue(unseen) < NEGATIVE_CUT_TOLERANCE) {
          __rank.leavingScans += __prefix + 1;
          return unseen;
        }
        __live[used >>> 5]++;
        __prefix++;`);
      before("if (!leaving) break;", `
        __rank.leavingMs += performance.now() - __start;
        if (!Number.isSafeInteger(__rank.leavingReads) || __rank.leavingReads < __rank.leavingRechecks ||
            __rank.leavingReads > __rank.leavingScans || (!__rank.leavingBytes && __rank.leavingReads !== __rank.leavingScans)) {
          throw new Error("Incomplete P2 leaving search");
        }`);
      before("state.markCut(leaving);", "__start = performance.now();");
      after("state.markCut(leaving);", `
        __rank.markMs += performance.now() - __start;
        if (state.incremental) {
          __rank.markedNodes += state.order.length;
          __rank.treeNeighborReads = state.__work.neighbors;
        }`);
      replace("function coreAdjacency(capacity, coreEdges)", "function coreAdjacency(capacity, coreEdges, __rank)");
      before("offsets[edge.sourceNodeId]++;", "__rank.indexReads++;");
      after("const edge = coreEdges[i];", "__rank.indexReads++;");
      replace("if (state.incremental && !index) index = coreAdjacency(ids.length, reduced.edges);", `
        if (state.incremental && !index) {
          __start = performance.now();
          index = coreAdjacency(ids.length, reduced.edges, __rank);
          __rank.indexBuilds++;
          __rank.indexMs = performance.now() - __start;
          __rank.indexBytes = index.offsets.byteLength + index.ordinals.byteLength;
          __rank.indexPeakRssKiB = process.resourceUsage().maxRSS;
        }`);
      replace("function findEntering(state, leaving, ranks, edges, coreEdges, index)",
        "function findEntering(state, leaving, ranks, edges, coreEdges, index, __scan)");
      after("if (shouldUseAdjacency(degree, coreEdges.length)) {", `
        __scan.adjacent = true;
        __scan.headDegree = head ? degree : 2 * coreEdges.length - degree;`);
      after("const edge = edges[ordinals[i]];", `
        __scan.reads++;
        if ((edge.sourceNodeId === id) !== head) __scan.extra++;
        if (state.inHead(otherEnd(edge, id), leaving) === head) continue;
        __scan.crossing++;`);
      replace("if ((edge.sourceNodeId === id) !== head || state.inHead(otherEnd(edge, id), leaving) === head) continue;",
        "if ((edge.sourceNodeId === id) !== head) continue; __scan.eligible++;");
      replace("if (!state.inHead(edge.sourceNodeId, leaving) || state.inHead(edge.targetNodeId, leaving)) continue;", `
        __scan.reads++;
        const __source = state.inHead(edge.sourceNodeId, leaving);
        const __target = state.inHead(edge.targetNodeId, leaving);
        if (!__source) __scan.extra++;
        __scan.headDegree += Number(__source) + Number(__target);
        if (__source !== __target) __scan.crossing++;
        if (!__source || __target) continue;
        __scan.eligible++;`);
      replace("const { entering, minimum } = findEntering(state, leaving, ranks, edges, reduced.edges, index);", `
        const __scan = { adjacent: false, headDegree: 0, crossing: 0, eligible: 0, reads: 0, extra: 0 };
        const __previousWrites = __rank.rankWrites;
        __start = performance.now();
        const { entering, minimum } = findEntering(state, leaving, ranks, edges, reduced.edges, index, __scan);
        const __elapsed = performance.now() - __start;
        __rank.enteringMs += __elapsed;
        if (__scan.adjacent) {
          __rank.adjacencySearches++;
          __rank.adjacencyVisits += __scan.reads;
          __rank.adjacencyMs += __elapsed;
        } else {
          __rank.sequentialSearches++;
          __rank.enteringScans += __scan.reads;
          __rank.sequentialMs += __elapsed;
        }
        __rank.extraHeadChecks += __scan.extra;
        if (entering) __trace.before(state, leaving, entering, minimum,
          __scan.headDegree, __scan.crossing, __scan.eligible, __scan.adjacent);
        __start = performance.now();`);
      replace("function shiftRanks(state, leaving, ranks, ids, minimum, translate)",
        "function shiftRanks(state, leaving, ranks, ids, minimum, translate, __rank)");
      replace("shiftRanks(state, leaving, ranks, reduced.ids, minimum, translate);",
        "shiftRanks(state, leaving, ranks, reduced.ids, minimum, translate, __rank);");
      replace("for (const id of side.ids) ranks.set(id, ranks.get(id) + delta);",
        "for (const id of side.ids) { __rank.rankWrites++; ranks.set(id, ranks.get(id) + delta); }");
      replace("if (state.inHead(id, leaving)) ranks.set(id, ranks.get(id) + minimum);",
        "if (state.inHead(id, leaving)) { __rank.rankWrites++; ranks.set(id, ranks.get(id) + minimum); }");
      before("pivotCount++;", "__rank.shiftMs += performance.now() - __start;");
      before("pivots.push({ leaveEdgeId:", "__start = performance.now();");
      after("cutValue: state.cutValue(leaving), shift: minimum });", "__rank.pivotEvidenceMs += performance.now() - __start;");
      before("state.rebuild(leaving, entering, rechecks);", "__start = performance.now();");
      after("state.rebuild(leaving, entering, rechecks);", `
        const __updateMs = performance.now() - __start;
        __rank.rebuildMs += __updateMs;
        if (state.incremental) {
          __rank.treeUpdates = state.__work.updates;
        } else {
          __rank.fallbacks++;
          __rank.fallbackMs += __updateMs;
          __rank.treeUpdates += state.order.length;
          __rank.treeResets += state.parent.length + state.size.length + state.divergence.length;
          __rank.treeNeighborReads += 2 * tree.size;
          __rank.treeReductions += state.order.length - 1;
        }
        __trace.after(state, minimum, __rank.rankWrites - __previousWrites);`);
      before("const balancingOrder = [...reduced.ids];", `
        __rank.pivotLoopMs = performance.now() - __pivotStart;
        __details.rankProgress(__rank, "finished", pivotCount, tree.size, __trace);
        __start = performance.now();`);
      before("const balancing = options.balanceLayers", `
        __rank.restoreMs = performance.now() - __start;
        __rank.postPivot = __details.spans(__rank, ids, edges, ranks);
        __start = performance.now();`);
      before("const objectiveWeightedSpan = edges.reduce", `
        __rank.balanceMs = performance.now() - __start;
        __rank.balanced = __details.spans(__rank, ids, edges, ranks);
        __start = performance.now();`);
      before("const cutValues = observed ? [] : undefined;", `
        __rank.objectiveMs = performance.now() - __start;
        __start = performance.now();`);
      before("const optimal = negativeCutCount === 0;", `
        __rank.finalCutsMs = performance.now() - __start;
        __start = performance.now();`);
      replace("return { ranks, evidence };", `
        __rank.summaryMs = performance.now() - __start;
        return { ranks, evidence, __rank };`);
      before("const ranks = new Map([...result.ranks]", "const __rankStart = performance.now();");
      after("const evidence = result.evidence;", `
        result.__rank.externalRanksMs = performance.now() - __rankStart;
        const __convert = performance.now();`);
      before("return { ranks, evidence: converted };", `
        result.__rank.externalEvidenceMs = observe === false ? 0 : performance.now() - __convert;
        __details.ranks(ids, indexedEdges, result.__rank, converted);`);
      break;
    case "p2_layering.js":
      before("const nodes = input.nodes.map", "const __nodes = performance.now();");
      before("let layerCount = 0;", "const __nodeRecordsMs = performance.now() - __nodes;");
      before("validateP2(result);", "const __validate = performance.now();");
      replace("return observe === false ? result : freezeRecord(result);", `
        const __freeze = performance.now();
        const __output = observe === false ? result : freezeRecord(result);
        if (components.length) __details.layered(components.length, __nodeRecordsMs, __freeze - __validate,
          observe === false ? 0 : performance.now() - __freeze);
        return __output;`);
      break;
    case "proper_graph.js":
      if (timeline) {
        after("validateP2(input);", '__details.stage("buildProperGraph", { step: "checkedP2" });');
        before("const nodeById = new IdMap()", '__details.stage("buildProperGraph", { step: "checkedRecords", fixed });');
        before("const makeDummy =", `
          const __portCount = portById.size, __widths = new Float64Array(input.layers.length + 1);
          __details.stage("buildProperGraph", { step: "endpoints", nodes: nodeById.size, ports: __portCount });`);
        before("edges.sort((a, b)", '__mark("nodesSorted");');
        before("const layers = input.layers.map(", '__mark("edgesSorted");');
        before("const result = { ...input, phase: 'proper'", `
          let __maxWidth = 0;
          for (const layer of layers) __maxWidth = Math.max(__maxWidth, layer.nodeIds.length);
          if (__maxWidth !== __expectedWidth) throw new Error("P2 width estimate disagrees with expanded layers");
          __details.stage("buildProperGraph", {
            step: "layers", layers: layers.length, maxWidth: __maxWidth });`);
        after("freezeRecord(result);", '__mark("frozen");');
      }
      before("const makeDummy =", `
        const __expansion = __details.expansion(input, nodeById, portById, invertedPorts${timeline ? ", __widths" : ""});
        const __dummies = __expansion.expectedSpan + __expansion.expectedInverted;
        const __mark = step => __details.stage("buildProperGraph", {
          step, nodes: nodes.length, edges: edges.length, chains: chains.length });
        __details.stage("buildProperGraph", { step: "expected", nodes: nodes.length + __dummies,
          edges: input.edges.length + __dummies, chains: input.edges.length,
          ordinary: __expansion.expectedSpan, inverted: __expansion.expectedInverted });
        let __next = 65536;`);
      if (timeline) before("const makeDummy =", `
        let __expectedWidth = 0, __active = 0;
        for (const layer of input.layers) {
          __active += __widths[layer.index];
          __expectedWidth = Math.max(__expectedWidth, layer.nodeIds.length + __active);
        }
        __details.stage("buildProperGraph", { step: "predictedLayers", layers: input.layers.length,
          maxWidth: __expectedWidth, ports: __portCount + 2 * __dummies });`);
      before("segmentIds[index] = id;", `
        if (edges.length === __next) {
          __mark("segments");
          __next += Math.floor(__next / 4);
        }`);
      before("nodes.sort((a, b)", `
        __details.proper(__expansion, nodes, edges, chains);
        __mark("built");`);
      before("validateProperGraph(result);", '__mark("sorted");');
      after("validateProperGraph(result);", '__mark("validated");');
      break;
    case "p3_ordering.js":
      after("let best = copyLayers(current), bestScore = scoreLayers(current);", `
        let __sweeps = 0;
        const __pass = layoutUnits ? "unit-sweep" : "baseline";
        __details.stage("orderAnchorLayers", { step: "initial", pass: __pass, passSweeps: 0, crossings: bestScore });`);
      if (timeline) {
        after("while (true) {", "const __scanStart = performance.now();");
        before("const score = scoreLayers(current);", "const __scoreStart = performance.now();");
        after("const improves = score < retainedScore;", `
          __sweeps++;
          if (__sweeps <= ${SWEEP_PREFIX} || !(__sweeps & (__sweeps - 1))) {
            __details.stage("orderAnchorLayers", { step: "sweep", pass: __pass, passSweeps: __sweeps,
              attempt, model, forward, crossings: score, retained: improves,
              previousRetained: first ? null : retainedScore, scanMs: __scoreStart - __scanStart,
              scoreMs: performance.now() - __scoreStart });
          }`);
        // A retained sweep beats only its own attempt. Report the independent
        // decision against the best attempt, including the stable tie break.
        before("if (improves) { best = retained; bestScore = retainedScore; }", `
          if (attempt < ${SWEEP_PREFIX} || !((attempt + 1) & attempt)) {
            __details.stage("orderAnchorLayers", { step: "attempt", pass: __pass, passSweeps: __sweeps,
              attempt, model, crossings: retainedScore, previousBest: bestScore, retained: improves });
          }`);
        break;
      }
      after("const improves = score < retainedScore;", `
        __sweeps++;
        if ((__sweeps & (__sweeps - 1)) === 0) {
          __details.stage("orderAnchorLayers", { step: "sweep", pass: __pass, passSweeps: __sweeps,
            attempt, model, forward, crossings: score, retained: improves });
        }`);
      break;
    case "hyperedge_merge.js":
      instrumentMerge({ before, after, replace });
      break;
    case "bk_alignment.js":
    case "bk_compaction.js":
    case "p4_placement.js":
      instrumentPlacement(file, { before, after, replace });
      break;
    case "routing_dependencies.js":
    case "routing_arcs.js":
      instrumentArcAccess(file, { before, after, replace });
      break;
    case "validate_p4.js":
    case "p5_routing.js":
    case "routing_segments.js":
    case "routing_cycles.js":
    case "restore_edges.js":
      instrumentRouting(file, { before, after, replace });
      if (timeline) instrumentRoutingProgress(file, { before, after, replace });
      break;
    case "routing_split.js":
      instrumentRouting(file, { before, after, replace });
      replace("criticalThreshold,edgeSpacing,{signal}={})", "criticalThreshold,edgeSpacing,{signal,__boundary}={})");
      before("addDependency({source:id,target:causeId", "const __remaining = allEdges.size;");
      before("const rebuilt = [];", "const __forced = allEdges.size - __remaining;");
      before("splits.push({segment:id", `
        if (__boundary) {
          __boundary.forcedArcs += __forced;
          __boundary.rebuiltArcs += allEdges.size - __remaining - __forced;
        }`);
      break;
    case "localOrthogonalRouter.js":
    case "localRouteCandidates.js":
    case "routeLaneCandidates.js":
      instrumentLocalRoute(file, { before, after, replace });
      break;
    case "routeCandidateValidation.js":
    case "detour_column_scores.js":
    case "routeScoring.js":
    case "orthogonalRouting.js":
      instrumentRouteGeometry(file, { before, after, replace });
      break;
    case "netlist_bus_adapter_placement.js":
      replace("export function placeNetlistBusJoins(graph, options = {}) {", `
export function placeNetlistBusJoins(...args) { return __details.join(__placeJoins, args); }
function __placeJoins(graph, options = {}) {`);
      before("if (ordered.length === 0)", "__details.count('candidates', ordered.length);");
      replace("const index = createNodeSpatialIndex(nodes);", "const index = __details.time('candidateIndexMs', () => createNodeSpatialIndex(nodes));");
      before("candidatePositions.set(join.id, position);", "__details.count('selected');");
      replace("if (incidentEdgeCount + incidentEdges > MAXIMUM_JOIN_REROUTE_EDGES) continue;",
        "if (incidentEdgeCount + incidentEdges > MAXIMUM_JOIN_REROUTE_EDGES) { __details.count('incidentRejected'); continue; }");
      before("const candidate = applyPositionedOverrides(",
        "const __prior = __details.routeCount(), __batch = __details.retainedCount();");
      replace('if (candidate?.layoutStatus !== "routed") return apply(nodePositions);',
        `if (candidate?.layoutStatus !== "routed") {
          __details.count("fallback");
          __details.count("discardedCalls", __details.routeCount() - __prior);
          return apply(nodePositions);
        }
        if (__details.retainedCount() > __batch) __details.count("discardedCalls", __details.routeCount() - __prior);
        __details.count("adopted");`);
      break;
    case "positionedRouting.js":
      source = source.replaceAll("\r\n", "\n");
      after("export function applyPositionedOverrides(positionedGraph, options = {}) {", "__details.count('positioned');");
      before("if (rerouteEdgeIds.size >", "__details.count('invalidated', rerouteEdgeIds.size);");
      replace("if (rerouteEdgeIds.size > (options.maximumRerouteEdges ?? Infinity)) return null;", `
        if (rerouteEdgeIds.size > (options.maximumRerouteEdges ?? Infinity)) {
          __details.count("budgetRejected");
          __details.count("declinedEdges", rerouteEdgeIds.size);
          return null;
        }`);
      after("const routedById = new Map(translated?.edges);", "__details.count('reusedEdges', routedById.size);");
      after("!preservesRouteQuality(positionedGraph, result, edgeIds, keys)) {", "__details.count('qualityRejected');");
      before("const retainedNodes = positionedGraph.nodes.map(", "__details.count('retainedBatch');");
      after("if (!source || !target) {", "__details.count('missingEndpoints');");
      replace("const nodeIndex = createNodeSpatialIndex(nodes);", "const nodeIndex = __details.time('nodeIndexMs', () => createNodeSpatialIndex(nodes));");
      replace("const reservedSegments = new RouteSegmentIndex(", "const reservedSegments = __details.time('reservedIndexMs', () => new RouteSegmentIndex(");
      replace(".flatMap((edge) => getOwnedRouteSegments(edge)));", ".flatMap((edge) => getOwnedRouteSegments(edge))));");
      replace("const route = selectLocalOrthogonalRoute({", "const __routeOptions = {");
      replace("reservedSegments\n    });", "reservedSegments\n    }; const route = __details.routeEdge(edge.id, () => selectLocalOrthogonalRoute(__routeOptions));");
      replace("const edges = placeWireLabelsIncremental(", "const edges = __details.time('labelsMs', () => placeWireLabelsIncremental(");
      replace("...changedNodes]\n  });", "...changedNodes]\n  }));");
      replace("const wireRoutes = updateWireRoutes(", "const wireRoutes = __details.time('wiresMs', () => updateWireRoutes(");
      replace('=== "elk-layered" }\n  );', '=== "elk-layered" }\n  ));');
      replace(": finalizeLayoutGraph(adjustedGraph);", ": __details.time('validateMs', () => finalizeLayoutGraph(adjustedGraph));");
      break;
    case "wireRoutes.js":
      before("let tree = buildTree(!options.measuredRoutes);", "let __second = false;");
      replace("if (options.measuredRoutes && tree.treeFallback) tree = buildTree(true);",
        "if (options.measuredRoutes && tree.treeFallback) { __second = true; tree = buildTree(true); }");
      after("__second = true; tree = buildTree(true); }", "__details.wire(sortedEdges, tree.segments, tree.treeFallback, __second);");
      break;
    default: return source;
  }
  return "const __details = globalThis.__anchor1mDetails;\n" + source;
}

export function createDetails(onProgress, { pivotAt, stopAfterPivots, onStage } = {}) {
  let data = {}, metadata, joinActive = false;
  const local = localRouteProbe();
  return {
    local,
    meter(restoring, now) { return routingMeter(restoring, now, restoring ? undefined : onStage); },
    watchBoundaries(boundaries) {
      const work = this.routeWork;
      work.trace = work.sampled(() => routingProgress(work, this.stage, boundaries));
      return work.trace;
    },
    arcAccess: null, routeWork: null, newArcAccess, checkArcAccess, addCounts: sum,
    reset() {
      data = {}; metadata = undefined; joinActive = false; local.reset();
      this.arcAccess = this.routeWork = null;
    },
    snapshot() { return structuredClone(data); },
    latest(key) { return structuredClone(data[key]?.last ?? data[key]); },
    assertComplete(components) {
      for (const key of ["p2", "proper", "merge", "p4", "p5", "routingCost", "restoreCost"]) {
        if (data[key]?.components !== components) throw new Error("Missing component details for " + key);
      }
      if (data.p2.validatedComponents !== components || data.p4.candidates !== 4 * components || data.join?.calls !== 1 ||
          (data.proper.segments && !data.wires?.nets)) throw new Error("Incomplete 1M layout details");
      checkJoin(data.join);
    },
    metadata(nodes) {
      // Avoid retaining adapter node records and their source references
      // across asynchronous components, including failed layout attempts.
      metadata = nodes && new Map();
      if (nodes) for (const [id, node] of nodes) {
        if (node.kind === "assign") metadata.set(id, "assign");
        else if (node.gateKind === "mux") metadata.set(id, "mux");
      }
    },
    expansion, boundary,
    stage: onStage ?? (() => {}),
    placementTimer: placementTimer(onStage),
    spans(row, ids, edges, ranks) {
      const start = performance.now();
      const result = spans(ids, edges, ranks);
      row.probeMs += performance.now() - start;
      return result;
    },
    pivots(row) { return pivotTrace(row, data.p2?.components ?? 0); },
    // Sample completed iterations before the next scan. Keep partial
    // measurements separate from the evidence for a completed component.
    rankProgress(row, step, completed, treeEdges, trace) {
      const final = step === "finished";
      if (!final && (!onProgress || (completed && !Number.isInteger(Math.log2(completed))
          && completed !== pivotAt && completed !== stopAfterPivots))) return;
      const start = performance.now();
      const extra = trace?.snapshot(completed);
      if (final) Object.assign(row, extra);
      onProgress?.(structuredClone({ ...row, ...extra, step, completed, treeEdges }));
      if (trace) row.probeMs += performance.now() - start;
    },
    ranks(ids, edges, row, evidence) {
      const start = performance.now();
      row.dag = dagEvidence(ids, edges, metadata);
      row.probeMs += performance.now() - start;
      const { pivotCount, iterationLimit, zeroShiftCount, negativeCutCount, termination } = evidence;
      const arrays = ["nodeIds", "initialRanks", "treeEdges", "cutValues", "pivots", "peeledNodeIds", "balancing"];
      if (row.observed !== 0 && row.observed !== 1 ||
          row.iterationLimit !== iterationLimit || row.balanced.weightedSpan !== evidence.objectiveWeightedSpan ||
          !Number.isSafeInteger(negativeCutCount) || negativeCutCount < 0 || negativeCutCount >= row.coreNodes ||
          evidence.optimal !== (negativeCutCount === 0) || termination !== (evidence.optimal ? "optimal" : "iteration-limit") ||
          arrays.some(key => row.observed ? !Array.isArray(evidence[key]) : Object.hasOwn(evidence, key)) ||
          (row.observed && (evidence.nodeIds.length !== row.nodes || evidence.initialRanks.length !== row.coreNodes ||
            evidence.treeEdges.length !== row.coreNodes - 1 || evidence.cutValues.length !== row.coreNodes - 1 ||
            evidence.peeledNodeIds.length !== row.nodes - row.coreNodes || evidence.pivots.length !== pivotCount))) {
        throw new Error("Incomplete P2 observation");
      }
      row.evidenceEntries = row.observed ? arrays.reduce((n, key) => n + evidence[key].length, 0) : 0;
      const { initialCore, dag, postPivot, balanced, distribution, decisionSha, componentIndex,
        indexPeakRssKiB, tightBoundaryPeak, tightSlotsPeak, ...counts } = row;
      if (!decisionSha || distribution?.zero.count !== zeroShiftCount ||
          distribution.nonzero.count + zeroShiftCount !== pivotCount ||
          componentIndex !== (data.p2?.components ?? 0)) throw new Error("Incomplete P2 decision evidence");
      Object.assign(row, { pivotCount, iterationLimit, zeroShiftCount, negativeCutCount, termination });
      component(data, "p2", row, { ...counts, pivotCount, zeroShiftCount, negativeCutCount,
        limited: Number(termination === "iteration-limit") });
      data.p2.peakIndexBytes = Math.max(data.p2.peakIndexBytes ?? 0, row.indexBytes);
      data.p2.tightBoundaryPeak = Math.max(data.p2.tightBoundaryPeak ?? 0, tightBoundaryPeak);
      data.p2.tightSlotsPeak = Math.max(data.p2.tightSlotsPeak ?? 0, tightSlotsPeak);
      if (indexPeakRssKiB !== undefined) {
        data.p2.indexPeakRssKiB = Math.max(data.p2.indexPeakRssKiB ?? 0, indexPeakRssKiB);
      }
    },
    layered(componentCount, nodeRecordsMs, validationMs, freezeMs) {
      const timings = { nodeRecordsMs, validationMs, freezeMs };
      sum(data.p2, { ...timings, validatedComponents: componentCount });
      if (componentCount === 1) Object.assign(data.p2.last, timings);
    },
    proper(row, nodes, edges, chains) {
      let ordinary = 0, inverted = 0;
      for (let i = row.nodes; i < nodes.length; i++) {
        if (nodes[i].dummyRole === "span") ordinary++;
        else inverted++;
      }
      if (ordinary !== row.expectedSpan || inverted !== row.expectedInverted ||
          chains.length !== row.chains || edges.length !== row.chains + ordinary + inverted) {
        throw new Error("P2 span and expanded dummy counts disagree");
      }
      Object.assign(row, { ordinary, inverted, segments: edges.length });
      component(data, "proper", row, { ordinary, inverted, segments: edges.length, groups: row.groups });
    },
    beginMerge() { return beginMerge(onStage); },
    merged(row, result) {
      checkMerge(row, result);
      row.originalNodes = data.proper?.last.nodes ?? row.nodes;
      const { candidateSha, equivalenceSha, ...counts } = row;
      component(data, "merge", row, counts);
    },
    placement(row, selected) {
      const times = checkPlacement(row, selected);
      row.selected = selected;
      component(data, "p4", row, { ...times, candidates: row.directions.length });
      const totals = data.p4.directions ??= {};
      for (const { direction, alignMs, compactMs, feasible } of row.directions) {
        sum(totals[direction] ??= {}, { alignMs, compactMs, feasible: Number(feasible) });
      }
      sum(data.p4.selections ??= {}, { [selected]: 1 });
    },
    routed(row, item, split, slots, progress) {
      Object.assign(item, { slots, splits: split.splits.length, afterSplitArcs: split.dependencies.length });
      const { index, ...counts } = item;
      sum(row, { boundaries: 1, ...counts });
      if (!row.peak || item.arcs > row.peak.arcs) row.peak = item;
      row.peakSlots = Math.max(row.peakSlots ?? 0, slots);
      row.peakAfterSplitArcs = Math.max(row.peakAfterSplitArcs ?? 0, item.afterSplitArcs);
      if (row.sample.length < SAMPLE_LIMIT) row.sample.push(item);
      if (progress || !(row.boundaries & (row.boundaries - 1))) {
        onStage?.("routeEdges", { ...(progress && { ...progress, boundarySlots: slots }),
          step: "boundary", completed: row.boundaries, pairs: row.pairs,
          peakArcs: row.peak.arcs, peakAfterSplitArcs: row.peakAfterSplitArcs, peakSlots: row.peakSlots });
      }
    },
    restored(values) {
      sum(data.restoreCost ??= {}, { ...values, components: 1 });
    },
    routing(row, cost) {
      if (cost) {
        if (row.pairs !== cost.candidatePairs || row.forcedArcs !== 2 * row.splits ||
            row.arcs - cost.removedArcs + row.rebuiltArcs + row.forcedArcs !== row.afterSplitArcs ||
            row.afterSplitArcs !== cost.connections + cost.dropped || cost.reversed > cost.connections ||
            cost.junctions > cost.serialized || cost.serialized > cost.junctionTests) {
          throw new Error("Inconsistent P5 boundary accounting");
        }
        sum(data.routingCost ??= {}, { ...cost, components: 1 });
      }
      const { nodes, sample, peak, peakSlots, peakAfterSplitArcs, ...counts } = row;
      component(data, "p5", row, counts);
      data.p5.peakArcs = Math.max(data.p5.peakArcs ?? 0, peak?.arcs ?? 0);
      data.p5.peakAfterSplitArcs = Math.max(data.p5.peakAfterSplitArcs ?? 0, peakAfterSplitArcs ?? 0);
      data.p5.peakSlots = Math.max(data.p5.peakSlots ?? 0, peakSlots ?? 0);
    },
    join(fn, args) {
      const counters = data.join ??= newJoinCounts();
      counters.calls++;
      joinActive = true;
      try {
        const result = fn(...args);
        if (result === args[0]) counters.unchanged++;
        return result;
      } finally { joinActive = false; }
    },
    count(name, value = 1) { if (joinActive) sum(data.join, { [name]: value }); },
    routeCount() { return data.join?.routeCalls ?? 0; },
    retainedCount() { return data.join?.retainedBatch ?? 0; },
    routeEdge(id, fn) {
      if (!joinActive) return fn();
      return local.route(data.join, id, () => this.time("routeMs", fn));
    },
    time(name, fn) {
      if (!joinActive) return fn();
      const start = performance.now();
      try { return fn(); }
      finally { sum(data.join, { [name]: performance.now() - start }); }
    },
    wire(edges, segments, fallback, secondBuild) {
      const row = data[joinActive ? "joinWires" : "wires"] ??= { nets: 0, peakFanout: 0, peakOwners: 0 };
      let owners = 0;
      for (const segment of segments) owners += segment.logicalEdgeIds.length;
      const count = segments.length;
      const item = { index: row.nets, fanout: edges.length, segments: count, owners };
      sum(row, { nets: 1, fanout: edges.length, segments: count, owners,
        treeFallback: Number(fallback), secondBuild: Number(secondBuild) });
      if (!row.largest || owners > row.peakOwners) row.largest = item;
      row.peakOwners = Math.max(row.peakOwners, owners);
      row.peakFanout = Math.max(row.peakFanout, edges.length);
      row.peakSegments = Math.max(row.peakSegments ?? 0, count);
      if (!joinActive && !(row.nets & (row.nets - 1))) {
        onStage?.("buildWireRoutes", { step: "nets", completed: row.nets, segments: row.segments, owners: row.owners });
      }
      // Sample at powers of two and record-breaking nets, not a process peak.
      if (!(row.nets & (row.nets - 1)) || row.largest === item) {
        row.sampledMaxRssBytes = Math.max(row.sampledMaxRssBytes ?? 0, process.memoryUsage.rss());
      }
    }
  };
}
