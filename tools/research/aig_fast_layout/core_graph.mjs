import { solveDotRanks } from './core_dot_ranks.mjs';

export class FastLayoutError extends Error {
  constructor(code, message, context = {}, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AigFastLayoutError";
    this.code = code;
    this.context = context;
    // The existing Worker transport explicitly preserves diagnostic (but not
    // arbitrary Error properties such as context).
    this.diagnostic = { code, ...context };
  }
}

export const FAST_LAYOUT_DEFAULTS = Object.freeze({ viewStyle: "standard", sweeps: 8, orderingPolicy: "dot", transposePasses: 4,
  logicRankPolicy: "latest-feasible", attachmentPolicy: "ordered", dotSourceReorderPolicy: "batched",
  coordinatePolicy: "rank-median", coordinateSweeps: 6, nodeSpacing: 25.2, layerSpacing: 46.8, dummySpacing: 8,
  dotCoordinateIterationsPerNode: 2, maxDotCoordinateSearchWork: 30000000, dotCoordinateSearchSize: 30,
  dotCoordinateTraversal: 'canonical',
  dotRankIterationsPerNode: 2, maxDotRankSearchWork: 5000000,
  dotOrderingWorkFraction: 0.3, dotRoutingWorkFraction: 0.2,
  routingPolicy: "visible", visibilityCellSize: 128, portalPolicy: "row-slab",
  smoothMaxCandidates: 4, smoothMaxDepth: 12, smoothWidening: 1.35,
  maxSmoothRouteWork: 20000, maxSmoothWork: 2000000,
  maxTautRouteWork: 30000, maxTautWork: 3000000, tautCornerRadius: 8, tautPortalInset: 0.001,
  maxDotSplineRouteWork: 200000, maxDotSplineWork: 3000000,
  dotSplineMaxSegments: 64, dotSplineMaxDepth: 32, dotSplineMaxInputPoints: 4096, dotSplineProofDepth: 12,
  maxDotCorridorWork: 3000000, maxDotCorridorRouteWork: 100000,
  dotCorridorProofDepth: 16, dotCorridorMaxGates: 8192, dotCorridorInset: 0.001, dotCorridorCornerReserve: 8,
  dotCorridorEndpointPolicy: 'center-clip',
  dotCorridorCellPolicy: 'partition', dotCorridorNeighborScan: 16,
  dotSplineStraightPolicy: 'whole',
  dummyWidth: 2, padding: 24, arrowLength: 6.5, arrowHalfWidth: 3.25, endpointClearance: 0.001,
  maxDummyNodes: 250000, maxRanks: 100000, maxOrderingWork: 30000000, maxWork: 50000000 });

export function normalizeOptions(value) {
  const options = { ...FAST_LAYOUT_DEFAULTS, ...value };
  if (options.orderingPolicy === "dot-source") {
    // Graphviz mincross_options: MinQuit=8, MaxIter=24, scaled by the
    // production view's mclimit (.25 in Logic, default 1 in Standard).
    options.dotSourceMclimit = options.viewStyle === "abc" ? 0.25 : 1;
    options.dotSourceMinQuit = options.viewStyle === "abc" ? 2 : 8;
    if (value?.sweeps === undefined) options.sweeps = options.viewStyle === "abc" ? 6 : 24;
  }
  if (!["standard", "abc"].includes(options.viewStyle)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown view style", { viewStyle: options.viewStyle });
  if (!["latest-feasible", "input-only", "dot-ns"].includes(options.logicRankPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown Logic View rank policy", { logicRankPolicy: options.logicRankPolicy });
  if (!["ordered", "fixed"].includes(options.attachmentPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown curve attachment policy", { attachmentPolicy: options.attachmentPolicy });
  if (!["dot", "dot-source", "prototype"].includes(options.orderingPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown ordering policy", { orderingPolicy: options.orderingPolicy });
  if (!["batched", "literal"].includes(options.dotSourceReorderPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown source reorder implementation", { dotSourceReorderPolicy: options.dotSourceReorderPolicy });
  if (!["dot-ns", "rank-median", "isotonic"].includes(options.coordinatePolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown coordinate policy", { coordinatePolicy: options.coordinatePolicy });
  if (!["canonical", "source"].includes(options.dotCoordinateTraversal)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown auxiliary coordinate traversal", { dotCoordinateTraversal: options.dotCoordinateTraversal });
  if (!["serialized", "center-fan", "center-clip", "dot-box"].includes(options.dotCorridorEndpointPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown continuous corridor endpoint policy", { dotCorridorEndpointPolicy: options.dotCorridorEndpointPolicy });
  if (!["partition", "source-box"].includes(options.dotCorridorCellPolicy) || !Number.isSafeInteger(options.dotCorridorNeighborScan) || options.dotCorridorNeighborScan < 1 || options.dotCorridorNeighborScan > 64) throw new FastLayoutError("AIG_FAST_OPTIONS", "Invalid corridor neighbor policy", { dotCorridorCellPolicy: options.dotCorridorCellPolicy, dotCorridorNeighborScan: options.dotCorridorNeighborScan });
  if (!["whole", "aligned"].includes(options.dotSplineStraightPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown straight-section policy", { dotSplineStraightPolicy: options.dotSplineStraightPolicy });
  if (!["visible", "visible-all", "visible-portal", "visible-taut", "dot-spline", "dot-corridor", "smooth", "taut", "corridor"].includes(options.routingPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown routing policy", { routingPolicy: options.routingPolicy });
  if (!["row-slab", "rank-plane"].includes(options.portalPolicy)) throw new FastLayoutError("AIG_FAST_OPTIONS", "Unknown portal policy", { portalPolicy: options.portalPolicy });
  for (const key of ["sweeps", "transposePasses", "coordinateSweeps", "maxDummyNodes", "maxRanks", "maxOrderingWork", "maxWork",
    "smoothMaxCandidates", "smoothMaxDepth", "maxSmoothRouteWork", "maxSmoothWork", "maxTautRouteWork", "maxTautWork",
    "maxDotCoordinateSearchWork", "dotCoordinateSearchSize", "maxDotSplineRouteWork", "maxDotSplineWork",
    "dotSplineMaxSegments", "dotSplineMaxDepth", "dotSplineMaxInputPoints", "dotSplineProofDepth",
    "maxDotCorridorWork", "maxDotCorridorRouteWork", "dotCorridorProofDepth", "dotCorridorMaxGates", "maxDotRankSearchWork"]) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) throw new FastLayoutError("AIG_FAST_OPTIONS", `Invalid ${key}`, { key });
  }
  if (options.dotSplineMaxSegments < 1 || options.dotSplineMaxDepth < 1 || options.dotSplineMaxDepth > 64 ||
    options.dotSplineMaxInputPoints < 2 || options.dotSplineProofDepth < 1 || options.dotSplineProofDepth > 16) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Invalid dot spline capacity");
  }
  if (options.dotCorridorProofDepth < 1 || options.dotCorridorProofDepth > 20 || options.dotCorridorMaxGates < 2 ||
    !Number.isFinite(options.dotCorridorInset) || options.dotCorridorInset <= 0 ||
    !Number.isFinite(options.dotCorridorCornerReserve) || options.dotCorridorCornerReserve < 0) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Invalid continuous corridor capacity or inset");
  }
  if (!Number.isFinite(options.dotCoordinateIterationsPerNode) || options.dotCoordinateIterationsPerNode < 0 ||
    options.dotCoordinateSearchSize < 1) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Dot coordinate iterations must be non-negative and search size positive");
  }
  if (!Number.isFinite(options.dotRankIterationsPerNode) || options.dotRankIterationsPerNode < 0) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Dot rank iterations must be non-negative");
  }
  for (const key of ["dotOrderingWorkFraction", "dotRoutingWorkFraction"]) {
    if (!Number.isFinite(options[key]) || options[key] < 0 || options[key] > 1) {
      throw new FastLayoutError("AIG_FAST_OPTIONS", `Invalid ${key}`, { key });
    }
  }
  if (options.dotOrderingWorkFraction + options.dotRoutingWorkFraction >= 1) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Dot search shares must leave work for feasible coordinate construction");
  }
  if (options.smoothMaxCandidates > 4 || options.smoothMaxDepth < 1 || options.smoothMaxDepth > 16 ||
    !Number.isFinite(options.smoothWidening) || options.smoothWidening < 1 || options.smoothWidening > 2) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Smooth candidates must be at most 4, proof depth 1..16 and widening 1..2");
  }
  if (!Number.isFinite(options.tautCornerRadius) || options.tautCornerRadius < 0 ||
    !Number.isFinite(options.tautPortalInset) || options.tautPortalInset <= 0) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Taut corner radius must be non-negative and portal inset positive");
  }
  if (options.sweeps > 32 || options.transposePasses > 32 || options.coordinateSweeps > 32 || options.maxRanks < 1 || options.maxWork < 1) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Sweeps must be at most 32; rank/work budgets must be positive");
  }
  for (const key of ["nodeSpacing", "layerSpacing", "dummySpacing", "dummyWidth", "padding", "arrowLength", "arrowHalfWidth", "visibilityCellSize"]) {
    if (!Number.isFinite(options[key]) || options[key] <= 0) throw new FastLayoutError("AIG_FAST_OPTIONS", `Invalid ${key}`, { key });
  }
  if (!Number.isFinite(options.endpointClearance) || options.endpointClearance < 0 || options.endpointClearance >= options.layerSpacing / 2) {
    throw new FastLayoutError("AIG_FAST_OPTIONS", "Endpoint clearance must be non-negative and less than half the layer spacing", { endpointClearance: options.endpointClearance });
  }
  if (options.layerSpacing < 2 * options.arrowLength) throw new FastLayoutError("AIG_FAST_OPTIONS", "Layer spacing must reserve arrow clearance");
  return options;
}

export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function prepareGraph(input, options, tick) {
  if (!input || !Array.isArray(input.nodes) || !Array.isArray(input.edges)) throw new FastLayoutError("AIG_FAST_INPUT", "Expected node and edge arrays");
  // Charge a stable sort allowance, not engine-dependent comparisons: the same
  // graph cannot cross a work-budget threshold merely because arrays reversed.
  tick(input.nodes.length * Math.ceil(Math.log2(input.nodes.length + 1)) +
    input.edges.length * Math.ceil(Math.log2(input.edges.length + 1)));
  const originalNodes = [...input.nodes].sort((a, b) => compare(a?.id, b?.id));
  const edges = [...input.edges].sort((a, b) => compare(a?.id, b?.id));
  const nodes = [], byId = new Map(), edgeIds = new Set();
  for (const source of originalNodes) {
    tick();
    if (!source || typeof source.id !== "string" || !source.id || byId.has(source.id)) throw new FastLayoutError("AIG_FAST_NODE_ID", "Missing or duplicate node ID", { id: source?.id });
    if (!["pi", "po", "and", "constant", "boundary"].includes(source.kind)) throw new FastLayoutError("AIG_FAST_NODE_KIND", "Unsupported AIG node kind", { id: source.id, kind: source.kind });
    if (![source.width, source.height].every(value => Number.isFinite(value) && value > 0)) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Node requires positive measured bounds", { id: source.id });
    if (!Array.isArray(source.shapes) || !source.shapes.length || !Array.isArray(source.labels)) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Measured shapes and labels are required", { id: source.id });
    if (!Number.isSafeInteger(source.level) || source.level < 0) throw new FastLayoutError("AIG_FAST_LEVEL", "Node level must be a non-negative integer", { id: source.id, level: source.level });
    const envelope = measuredEnvelope(source, tick);
    const node = { id: source.id, source, index: nodes.length, incoming: [], outgoing: [], rank: 0,
      ...envelope, dummy: false, x: 0, y: 0 };
    byId.set(source.id, node.index); nodes.push(node);
  }
  const logicalEdges = [];
  for (const edge of edges) {
    tick();
    if (!edge || typeof edge.id !== "string" || !edge.id || edgeIds.has(edge.id)) throw new FastLayoutError("AIG_FAST_EDGE_ID", "Missing or duplicate edge ID", { id: edge?.id });
    edgeIds.add(edge.id);
    if (!byId.has(edge.source) || !byId.has(edge.target)) throw new FastLayoutError("AIG_FAST_MISSING_NODE", "Edge references an absent node", { edgeId: edge.id, source: edge.source, target: edge.target });
    if (!Number.isSafeInteger(edge.slot) || edge.slot < 0 || typeof edge.inverted !== "boolean") throw new FastLayoutError("AIG_FAST_EDGE_SEMANTICS", "Edge slot and polarity must be explicit", { edgeId: edge.id });
    const source = byId.get(edge.source), target = byId.get(edge.target);
    const item = { original: edge, source, target, chain: [] };
    nodes[source].outgoing.push(logicalEdges.length); nodes[target].incoming.push(logicalEdges.length);
    logicalEdges.push(item);
  }
  const pending = nodes.map(node => node.incoming.length);
  const queue = nodes.filter(node => !pending[node.index]).map(node => node.index);
  const topological = [];
  for (let head = 0; head < queue.length; head++) {
    const index = queue[head]; topological.push(index); tick();
    for (const edgeIndex of nodes[index].outgoing) {
      tick();
      const target = logicalEdges[edgeIndex].target;
      nodes[target].rank = Math.max(nodes[target].rank, nodes[index].rank + 1);
      if (--pending[target] === 0) queue.push(target);
    }
  }
  if (topological.length !== nodes.length) throw new FastLayoutError("AIG_FAST_CYCLE", "AIG layout requires an acyclic graph", { nodes: nodes.filter(node => pending[node.index]).slice(0, 16).map(node => node.id) });
  const earliestRanks = nodes.map(node => node.rank);
  let rankStats = {};
  let earliestTotalSpan = 0, tightenedNodes = 0, totalRankShift = 0;
  for (const edge of logicalEdges) { tick(); earliestTotalSpan += earliestRanks[edge.target] - earliestRanks[edge.source]; }
  if (options.viewStyle === "standard") {
    let lastLogicRank = 0;
    for (const node of nodes) if (node.source.kind !== "po") {
      node.rank = node.source.level + Number(node.source.boundaryDirection === "out");
      lastLogicRank = Math.max(lastLogicRank, node.rank);
    }
    for (const node of nodes) if (node.source.kind === "po") node.rank = lastLogicRank + 1;
  } else if (options.logicRankPolicy === "dot-ns") {
    let ranked;
    try { ranked = solveDotRanks(nodes, logicalEdges, options, tick); }
    catch (error) {
      if (error instanceof FastLayoutError) throw error;
      throw new FastLayoutError("AIG_FAST_RANK_SOLVER", "Source-based DAG rank assignment failed",
        { rankPolicy: options.logicRankPolicy, solverCode: error?.code }, error);
    }
    const result = new Map(ranked.coordinates.map(item => [item.id, item.x]));
    for (const node of nodes) {
      tick(); const rank = result.get(node.id);
      if (!Number.isSafeInteger(rank) || rank < 0 || rank >= options.maxRanks) {
        throw new FastLayoutError("AIG_FAST_RANK_SOLUTION", "Rank solver returned an invalid node rank", { nodeId: node.id, rank });
      }
    }
    tick(nodes.length);
    for (const node of nodes) {
      node.rank = result.get(node.id);
      if (node.rank !== earliestRanks[node.index]) { tightenedNodes++; totalRankShift += node.rank - earliestRanks[node.index]; }
    }
    rankStats = ranked.stats;
  } else {
    // Reverse-topological latest-feasible tightening keeps each sink's original
    // longest-path rank. Any predecessor can move toward its earliest user,
    // including multi-gate computations produced long before their first use.
    // The input-only variant retains the initial experiment for ablation.
    for (let i = topological.length - 1; i >= 0; i--) {
      const node = nodes[topological[i]];
      if ((options.logicRankPolicy === "latest-feasible" || ["pi", "constant"].includes(node.source.kind)) && node.outgoing.length) {
        let nearest = Infinity;
        for (const edgeIndex of node.outgoing) { tick(); nearest = Math.min(nearest, nodes[logicalEdges[edgeIndex].target].rank); }
        const latest = nearest - 1;
        if (latest < earliestRanks[node.index]) throw new FastLayoutError("AIG_FAST_RANK_FEASIBILITY", "Latest-feasible rank violates a longest-path lower bound", {
          nodeId: node.id, latest, earliest: earliestRanks[node.index] });
        node.rank = latest;
        if (latest > earliestRanks[node.index]) { tightenedNodes++; totalRankShift += latest - earliestRanks[node.index]; }
      }
    }
  }
  let maximumRank = 0, totalSpan = 0, dummyCount = 0;
  for (const node of nodes) maximumRank = Math.max(maximumRank, node.rank);
  if (maximumRank >= options.maxRanks) throw new FastLayoutError("AIG_FAST_RANK_BUDGET", "Rank capacity exceeded", { ranks: maximumRank + 1, limit: options.maxRanks });
  for (const edge of logicalEdges) {
    tick();
    const span = nodes[edge.target].rank - nodes[edge.source].rank;
    if (span < 1) throw new FastLayoutError("AIG_FAST_INCONSISTENT_LEVEL", "An edge does not advance a layer", { edgeId: edge.original.id, sourceRank: nodes[edge.source].rank, targetRank: nodes[edge.target].rank });
    totalSpan += span; dummyCount += span - 1;
  }
  if (dummyCount > options.maxDummyNodes) throw new FastLayoutError("AIG_FAST_DUMMY_BUDGET", "Proper-graph dummy budget exceeded", {
    dummyCount, totalSpan, ranks: maximumRank + 1, nodes: nodes.length, edges: logicalEdges.length, limit: options.maxDummyNodes });
  const realNodeCount = nodes.length;
  for (const node of nodes) { node.incoming = []; node.outgoing = []; }
  const layers = Array.from({ length: nodes.length ? maximumRank + 1 : 0 }, () => []);
  for (const node of nodes) layers[node.rank].push(node.index);
  let segmentCount = 0;
  for (const edge of logicalEdges) {
    const chain = [edge.source];
    for (let rank = nodes[edge.source].rank + 1; rank < nodes[edge.target].rank; rank++) {
      tick();
      const index = nodes.length;
      nodes.push({ id: `@${edge.original.id}:${rank}`, index, rank, width: options.dummyWidth, height: 0,
        dummy: true, incoming: [], outgoing: [], x: 0, y: 0 });
      layers[rank].push(index); chain.push(index);
    }
    chain.push(edge.target); edge.chain = chain;
    for (let i = 1; i < chain.length; i++) {
      tick(); segmentCount++;
      nodes[chain[i - 1]].outgoing.push(chain[i]); nodes[chain[i]].incoming.push(chain[i - 1]);
    }
  }
  for (const layer of layers) layer.sort((a, b) => { tick(); return compare(nodes[a].id, nodes[b].id) || a - b; });
  return { nodes, logicalEdges, layers, realNodeCount, stats: { ...rankStats, nodes: realNodeCount, edges: logicalEdges.length,
    ranks: layers.length, totalSpan, earliestTotalSpan, tightenedNodes, totalRankShift,
    logicRankPolicy: options.viewStyle === "abc" ? options.logicRankPolicy : "not-applicable",
    dummyNodes: dummyCount, properNodes: nodes.length, properSegments: segmentCount } };
}

function measuredEnvelope(source, tick) {
  // Graphviz stores width/height in rounded inches, while drawing commands
  // carry point coordinates; their extents can differ. Reserve the exact draw
  // envelope (including asymmetric triangles) before spacing or routing.
  let halfWidth = source.width / 2, halfHeight = source.height / 2;
  for (const shape of source.shapes) {
    tick();
    if (shape.type === "ellipse") {
      if (![shape.cx, shape.cy, shape.rx, shape.ry].every(Number.isFinite) || shape.rx <= 0 || shape.ry <= 0) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Invalid measured ellipse", { nodeId: source.id });
      halfWidth = Math.max(halfWidth, Math.abs(shape.cx) + shape.rx);
      halfHeight = Math.max(halfHeight, Math.abs(shape.cy) + shape.ry);
    } else if (shape.type === "polygon" && Array.isArray(shape.points) && shape.points.length >= 3) {
      for (const point of shape.points) {
        tick();
        if (![point.x, point.y].every(Number.isFinite)) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Invalid measured polygon", { nodeId: source.id });
        halfWidth = Math.max(halfWidth, Math.abs(point.x)); halfHeight = Math.max(halfHeight, Math.abs(point.y));
      }
    } else throw new FastLayoutError("AIG_FAST_NODE_SHAPE", "Prototype supports measured ellipse and polygon nodes", { nodeId: source.id, shape: shape.type });
  }
  return { width: 2 * halfWidth, height: 2 * halfHeight };
}
