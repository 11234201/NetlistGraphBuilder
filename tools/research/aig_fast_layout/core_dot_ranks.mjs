import { solveNetworkSimplex } from './core_network_simplex.mjs';

// Graphviz 16.1.0, e41c710710be080ad37af1b51c6e2f8beffa9ee5:
// dotgen/class1.c constructs unit minlen/weight constraints for this plain DAG;
// dotgen/rank.c:rank1 uses nslimit1 * agnnodes with TB balance;
// common/ns.c:TB_balance moves equal-in/out-weight vertices to least populated
// feasible ranks. Independent implementation, not a reference-rank importer.
// Parallel logical edges keep their multiplicity in the objective. Clusters,
// explicit min/max/same ranks and nonconstraint edges are not accepted here.
export class DotRankError extends Error {
  constructor(code, message, details = {}) {
    super(message); this.name = 'DotRankError'; this.code = code;
    this.diagnostic = { code, ...details };
  }
}
const lex = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const fail = (message, details = {}) => { throw new DotRankError('AIG_DOT_RANK_INPUT', message, details); };

/** Pure real-DAG rank solve; coordinates, labels and shapes are never read. */
export function solveDotRanks(nodes, logicalEdges, options, tick = () => {}) {
  if (!Array.isArray(nodes) || !Array.isArray(logicalEdges) || typeof tick !== 'function') fail('Expected real DAG nodes and edges');
  if (!Number.isFinite(options?.dotRankIterationsPerNode) || options.dotRankIterationsPerNode < 0 ||
    !Number.isSafeInteger(options?.maxDotRankSearchWork) || options.maxDotRankSearchWork < 0 ||
    !Number.isSafeInteger(options?.maxWork) || options.maxWork < 1 ||
    !Number.isSafeInteger(options?.maxRanks) || options.maxRanks < 1) fail('Invalid rank solver limits');
  const ids = new Set();
  const problemNodes = nodes.map((node, index) => {
    tick();
    if (!node || node.index !== index || typeof node.id !== 'string' || !node.id || ids.has(node.id) ||
      node.dummy || !Number.isSafeInteger(node.rank) || node.rank < 0) fail('Invalid real rank node', { index });
    ids.add(node.id); return { id: node.id, initialRank: node.rank };
  });
  const edgeIds = new Set();
  let initialAtLowerBound = true;
  const problemEdges = logicalEdges.map(edge => {
    tick(); const original = edge?.original;
    if (!original || typeof original.id !== 'string' || edgeIds.has(original.id) ||
      nodes[edge.source]?.id !== original.source || nodes[edge.target]?.id !== original.target ||
      (original.weight !== undefined && original.weight !== 1) ||
      (original.minLen !== undefined && original.minLen !== 1) || original.constraint === false) fail('Unsupported rank edge', { edgeId: original?.id });
    edgeIds.add(original.id);
    // Every term is bounded below by weight * minLen. In this unit DAG,
    // simultaneously attaining every edge's minLen certifies the global
    // optimum even if a particular tight-tree basis has negative cut values.
    // Check all validated edges; a single longer or infeasible edge leaves
    // feasibility construction and optimization with the ordinary solver.
    if (nodes[edge.target].rank - nodes[edge.source].rank !== 1) initialAtLowerBound = false;
    return { id: original.id, source: original.source, target: original.target, minLen: 1, weight: 1 };
  });
  const rawLimit = Math.floor(nodes.length * options.dotRankIterationsPerNode);
  if (!Number.isSafeInteger(rawLimit)) fail('Rank pivot limit overflow');
  const pivotLimit = Math.min(2147483647, rawLimit);
  const objectiveLowerBound = problemEdges.length;
  const solution = initialAtLowerBound ? {
    coordinates: problemNodes.map(node => { tick(); return { id: node.id, x: node.initialRank }; }),
    objective: objectiveLowerBound, pivots: 0, optimal: true, truncated: false, truncationReason: null,
    // No simplex tree or search is built on this branch. Validation and TB
    // balance still charge the unchanged owning total-work callback.
    stats: { solverInvoked: false, certificate: 'Every edge attains its unit minLen',
      nodes: problemNodes.length, constraints: problemEdges.length, work: 0, searchWork: 0,
      searchWorkLimit: options.maxDotRankSearchWork, requestedSearchWorkLimit: options.maxDotRankSearchWork,
      maxPivots: pivotLimit, initialObjective: objectiveLowerBound }
  } : solveNetworkSimplex({ nodes: problemNodes, edges: problemEdges }, {
    balance: 'none', maxPivots: pivotLimit, maxWork: options.maxWork,
    maxSearchWork: options.maxDotRankSearchWork, searchSize: 30, tick });
  const balanced = balanceDotRanks({ nodes: problemNodes, edges: problemEdges, coordinates: solution.coordinates },
    { maxRanks: options.maxRanks }, tick);
  if (balanced.objective !== solution.objective) {
    throw new DotRankError('AIG_DOT_RANK_OBJECTIVE', 'TB balance changed the weighted edge-span objective',
      { before: solution.objective, after: balanced.objective });
  }
  return { coordinates: balanced.coordinates, stats: {
    rankPolicy: 'Graphviz-source unit DAG network simplex with TB population balance',
    rankNsPivots: solution.pivots, rankNsPivotLimit: pivotLimit, rankNsOptimal: solution.optimal,
    rankNsTruncated: solution.truncated, rankNsTruncationReason: solution.truncationReason,
    rankNsSearchWorkLimit: options.maxDotRankSearchWork, rankNsObjective: solution.objective,
    rankNsStats: { ...solution.stats, solverInvoked: !initialAtLowerBound },
    rankNsSkipped: initialAtLowerBound, rankLowerBoundCertified: initialAtLowerBound,
    rankObjectiveLowerBound: objectiveLowerBound,
    rankTbMoves: balanced.moves, rankComponents: balanced.components,
    rankNsBudgetScope: 'Global pivot/search limits across weak components; Graphviz rank1 grants nslimit1 * total real-node count separately to each component.',
    rankModelLimitations: 'Plain DAG, unit edge weights/minlen, no explicit rank groups or clusters; stable DFS tie order for equal-rank TB nodes; global pivot cap is conservative for disconnected graphs.' } };
}

/** Source TB balance over a complete feasible rank snapshot. Range-min queries
 * replace the source's scan of every feasible rank without changing its tie
 * rule: smallest rank among the least populated. No caller objects mutate. */
export function balanceDotRanks(problem, { maxRanks = 100000 } = {}, tick = () => {}) {
  if (!Array.isArray(problem?.nodes) || !Array.isArray(problem.edges) || !Array.isArray(problem.coordinates) ||
    !Number.isSafeInteger(maxRanks) || maxRanks < 1 || typeof tick !== 'function') fail('Invalid TB rank problem');
  const nodes = [...problem.nodes], edges = [...problem.edges];
  tick(nodes.length * Math.ceil(Math.log2(nodes.length + 1)) + edges.length * Math.ceil(Math.log2(edges.length + 1)));
  nodes.sort((a, b) => lex(a?.id, b?.id));
  edges.sort((a, b) => lex(a?.source, b?.source) || lex(a?.target, b?.target) || lex(a?.id, b?.id));
  const byId = new Map(), incoming = nodes.map(() => []), outgoing = nodes.map(() => []), ranks = new Float64Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    tick(); const node = nodes[i];
    if (!node || typeof node.id !== 'string' || !node.id || byId.has(node.id)) fail('Invalid TB node');
    byId.set(node.id, i);
  }
  const seen = new Set();
  for (const item of problem.coordinates) {
    tick(); const index = byId.get(item?.id);
    if (index === undefined || seen.has(index) || !Number.isSafeInteger(item.x) || item.x < 0 || item.x >= maxRanks) fail('Invalid TB rank', { nodeId: item?.id });
    seen.add(index); ranks[index] = item.x;
  }
  if (seen.size !== nodes.length) fail('TB snapshot does not cover every node');
  const normalized = [], uniqueEdges = new Set();
  for (const edge of edges) {
    tick();
    if (!edge || typeof edge.id !== 'string' || uniqueEdges.has(edge.id) || !byId.has(edge.source) || !byId.has(edge.target) ||
      !Number.isSafeInteger(edge.minLen) || edge.minLen < 0 || !Number.isSafeInteger(edge.weight) || edge.weight < 0) fail('Invalid TB edge', { edgeId: edge?.id });
    uniqueEdges.add(edge.id);
    const item = { ...edge, source: byId.get(edge.source), target: byId.get(edge.target) }, index = normalized.length;
    if (ranks[item.target] - ranks[item.source] < item.minLen) fail('Infeasible TB input', { edgeId: edge.id });
    normalized.push(item); incoming[item.target].push(index); outgoing[item.source].push(index);
  }
  const processed = new Uint8Array(nodes.length), components = [];
  for (let root = 0; root < nodes.length; root++) {
    tick(); if (processed[root]) continue;
    const stack = [root], component = [];
    while (stack.length) {
      tick(); const node = stack.pop(); if (processed[node]) continue;
      processed[node] = 1; component.push(node);
      // Same mark-on-pop / incoming-then-outgoing reverse-push semantics as
      // dotgen/decomp.c. Canonical class1 adjacency construction is above.
      for (const group of [incoming[node], outgoing[node]]) for (let i = group.length - 1; i >= 0; i--) {
        tick(); const edge = normalized[group[i]], other = edge.source === node ? edge.target : edge.source;
        if (!processed[other]) stack.push(other);
      }
    }
    components.push(component);
  }
  let moves = 0;
  for (const component of components) {
    let lowRank = Infinity, highRank = 0;
    for (const index of component) { tick(); lowRank = Math.min(lowRank, ranks[index]); highRank = Math.max(highRank, ranks[index]); }
    for (const index of component) { tick(); ranks[index] -= lowRank; }
    highRank -= lowRank;
    const population = new Int32Array(highRank + 1);
    for (const index of component) { tick(); population[ranks[index]]++; }
    const tree = new RankPopulation(population, tick);
    // JS stable sorting preserves canonical source DFS order for equal ranks.
    tick(component.length * Math.ceil(Math.log2(component.length + 1)));
    const traversal = [...component].sort((a, b) => ranks[a] - ranks[b]);
    for (const index of traversal) {
      tick(); let inWeight = 0, outWeight = 0, low = 0, high = highRank;
      for (const edgeIndex of incoming[index]) {
        tick(); const edge = normalized[edgeIndex]; inWeight += edge.weight;
        low = Math.max(low, ranks[edge.source] + edge.minLen);
      }
      for (const edgeIndex of outgoing[index]) {
        tick(); const edge = normalized[edgeIndex]; outWeight += edge.weight;
        high = Math.min(high, ranks[edge.target] - edge.minLen);
      }
      if (!Number.isSafeInteger(inWeight) || !Number.isSafeInteger(outWeight) || low > high) fail('Invalid TB feasible interval');
      if (inWeight !== outWeight) continue;
      const choice = tree.minimum(low, high), previous = ranks[index];
      if (choice === previous) continue;
      tree.update(previous, -1); tree.update(choice, 1); ranks[index] = choice; moves++;
    }
  }
  let objective = 0;
  for (const edge of normalized) {
    tick(); const length = ranks[edge.target] - ranks[edge.source];
    if (length < edge.minLen || !Number.isSafeInteger(length)) fail('TB output is infeasible');
    objective += edge.weight * length;
    if (!Number.isSafeInteger(objective)) fail('TB objective overflow');
  }
  const coordinates = nodes.map((node, index) => { tick(); return { id: node.id, x: ranks[index] }; });
  return { coordinates, objective, moves, components: components.length };
}

class RankPopulation {
  constructor(values, tick) {
    this.tick = tick; this.size = 1;
    while (this.size < values.length) this.size *= 2;
    tick(this.size * 2);
    this.counts = new Float64Array(this.size * 2).fill(Infinity);
    for (let i = 0; i < values.length; i++) this.counts[this.size + i] = values[i];
    for (let i = this.size - 1; i > 0; i--) this.counts[i] = Math.min(this.counts[i * 2], this.counts[i * 2 + 1]);
  }
  update(rank, delta) {
    for (let index = this.size + rank; index > 0; index >>= 1) {
      this.tick();
      if (index >= this.size) this.counts[index] += delta;
      else this.counts[index] = Math.min(this.counts[index * 2], this.counts[index * 2 + 1]);
    }
  }
  minimum(low, high) {
    let left = low + this.size, right = high + this.size, count = Infinity;
    while (left <= right) {
      this.tick();
      if (left & 1) count = Math.min(count, this.counts[left++]);
      if (!(right & 1)) count = Math.min(count, this.counts[right--]);
      left >>= 1; right >>= 1;
    }
    // Find the leftmost occurrence in the requested interval. At most two
    // boundary paths plus one successful descent; entire worse subtrees skip.
    const pending = [{ index: 1, low: 0, high: this.size - 1 }];
    while (pending.length) {
      this.tick(); const item = pending.pop();
      if (item.high < low || item.low > high || this.counts[item.index] > count) continue;
      if (item.low === item.high) return item.low;
      const middle = (item.low + item.high) >>> 1;
      pending.push({ index: item.index * 2 + 1, low: middle + 1, high: item.high },
        { index: item.index * 2, low: item.low, high: middle });
    }
    fail('TB range minimum is absent');
  }
}
