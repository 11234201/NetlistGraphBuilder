/*
 * Constraint construction adapted from Graphviz 16.1.0:
 * Copyright (c) 2011 AT&T Intellectual Property. All rights reserved.
 * SPDX-License-Identifier: EPL-2.0
 * Graphviz's accompanying license is retained at
 * ../../../vendor/graphviz/GRAPHVIZ-LICENSE.txt.
 * https://www.eclipse.org/legal/epl-2.0/
 *
 * This adapter implements the unlabelled, port-free AIG subset against this
 * project's unmerged proper graph. It is not the complete Graphviz position
 * phase: cluster/flat/loop/leaf-expansion and parallel-chain merging differ.
 */
import { FastLayoutError, FAST_LAYOUT_DEFAULTS, compare } from './core_graph.mjs';
import { solveNetworkSimplex } from './core_network_simplex.mjs';

export const DOT_COORDINATE_SOURCE = Object.freeze({ version: '16.1.0',
  commit: 'e41c710710be080ad37af1b51c6e2f8beffa9ee5', license: 'EPL-2.0',
  separation: 'lib/dotgen/position.c:219 make_LR_constraints; :183 make_aux_edge ROUND',
  pairs: 'lib/dotgen/position.c:327 make_edge_pairs; :571 set_xcoords',
  dummySize: 'lib/dotgen/fastgr.c:200 virtual_node; lib/dotgen/class2.c:45 incr_width / plain_vnode',
  weights: 'lib/dotgen/mincross.c:1695-1732 endpoint_class / virtual_weight; lib/dotgen/class2.c:168 degree classes',
  balance: 'lib/dotgen/position.c:143 rank(balance=2); lib/common/ns.c:778 LR_balance',
  vertical: 'lib/dotgen/position.c:732 set_ycoords; lib/common/input.c:659,673 POINTS spacing',
  absentPhase: 'No straighten_vnodes symbol exists in this pinned release; virtual-virtual weight=4 supplies the alignment objective.' });

const INT_MAX = 2147483647;
const CLUSTER_OFFSET = 8; // const.h CL_OFFSET; set_ycoords also takes max with this when no clusters exist.
function fail(message, diagnostic = {}, code = 'AIG_DOT_COORDINATE_INPUT') {
  throw new FastLayoutError(code, message, diagnostic);
}
function integer(value, label) {
  if (!Number.isSafeInteger(value)) fail(`Non-integer or overflowing ${label}`, { value }, 'AIG_DOT_COORDINATE_ARITHMETIC');
  return value;
}
// Graphviz ROUND uses ties away from zero. Constraint lengths here are positive.
function roundedPoints(value, label) {
  if (!Number.isFinite(value) || value < 0 || value > INT_MAX - 0.5) fail(`Unsupported ${label}`, { value });
  return integer(Math.floor(value + 0.5), label);
}
const properId = node => `p:${node.id}`;

/** Pure auxiliary construction: graph.x / graph.y and reference geometry are
 * never read. Node order and logical ranks are inputs, not reoptimized here. */
export function buildDotCoordinateProblem(graph, requested = {}, tick = () => {}) {
  const options = { ...FAST_LAYOUT_DEFAULTS, ...requested };
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.layers) || !Array.isArray(graph.logicalEdges)) fail('Expected a proper graph');
  const nodeSep = roundedPoints(options.nodeSpacing, 'node separation'), rankSep = roundedPoints(options.layerSpacing, 'rank separation');
  if (nodeSep < 1 || rankSep < 1) fail('Dot coordinate spacing must round to at least one point', { nodeSep, rankSep });
  const dummyHalfWidth = 1 + Math.floor(nodeSep / 2);
  const nodes = graph.nodes, ids = new Set(), widths = [], heights = [], originalRanks = [];
  let realCount = 0, dummyCount = 0;
  for (let index = 0; index < nodes.length; index++) {
    tick(); const node = nodes[index];
    if (!node || typeof node.id !== 'string' || !node.id || ids.has(node.id) || node.index !== index ||
      !Number.isSafeInteger(node.rank) || node.rank < 0 || node.rank >= graph.layers.length || typeof node.dummy !== 'boolean') fail('Invalid proper node', { index });
    ids.add(node.id); originalRanks.push(node.rank);
    if (node.dummy) { widths.push(2 * dummyHalfWidth); heights.push(1); dummyCount++; }
    else {
      if (!Number.isFinite(node.width) || !Number.isFinite(node.height) || node.width <= 0 || node.height <= 0) fail('Real node needs positive measured envelope', { nodeId: node.id });
      widths.push(node.width); heights.push(node.height); realCount++;
    }
  }
  if (graph.realNodeCount !== undefined && graph.realNodeCount !== realCount) fail('Incorrect real-node count');
  const properIds = nodes.map(properId), initial = new Array(nodes.length).fill(0), auxEdges = [], auxNodes = [];
  const layers = [], covered = new Set(), rowHeights = [];
  let minimumActualGap = Infinity, maximumRoundShortfall = 0, maximumRoundExcess = 0, separationCount = 0;
  for (let rank = 0; rank < graph.layers.length; rank++) {
    tick(); const layer = graph.layers[rank];
    if (!Array.isArray(layer)) fail('Invalid layer', { rank });
    layers.push([...layer]); let height = 0;
    for (let order = 0; order < layer.length; order++) {
      tick(); const index = layer[order], node = nodes[index];
      if (!Number.isSafeInteger(index) || !node || node.rank !== rank || covered.has(index)) fail('Incorrect or duplicate proper layer member', { rank, index });
      covered.add(index); height = Math.max(height, heights[index]);
      if (!order) continue;
      const previous = layer[order - 1], halfSum = widths[previous] / 2 + widths[index] / 2;
      const exact = halfSum + nodeSep, minimum = roundedPoints(exact, 'left-right separation');
      const gap = minimum - halfSum;
      // This ROUND can shorten requested separation by <0.5 point; with the
      // enforced nodesep>=1 it cannot make the measured envelopes overlap.
      if (!(gap > 0)) fail('Rounded constraint does not separate actual envelopes', { rank, order, gap });
      minimumActualGap = Math.min(minimumActualGap, gap);
      maximumRoundShortfall = Math.max(maximumRoundShortfall, exact - minimum);
      maximumRoundExcess = Math.max(maximumRoundExcess, minimum - exact);
      auxEdges.push({ id: `lr:${JSON.stringify([rank, nodes[previous].id, node.id])}`,
        source: properIds[previous], target: properIds[index], minLen: minimum, weight: 0 });
      initial[index] = integer(initial[previous] + minimum, 'feasible initial coordinate'); separationCount++;
    }
    rowHeights.push(height);
  }
  if (covered.size !== nodes.length) fail('Layers do not cover the proper graph');
  const degree = new Array(nodes.length).fill(0), logicalIds = new Set(), dummyUses = new Array(nodes.length).fill(0);
  tick(graph.logicalEdges.length * Math.ceil(Math.log2(graph.logicalEdges.length + 1)));
  const logicalEdges = [...graph.logicalEdges].sort((a, b) => compare(a?.original?.id, b?.original?.id));
  const endpointPairs = new Map(); let parallelLogicalEdges = 0;
  for (const logical of logicalEdges) {
    tick(); const original = logical?.original, chain = logical?.chain;
    if (!original || typeof original.id !== 'string' || !original.id || logicalIds.has(original.id) || !Array.isArray(chain) || chain.length < 2) fail('Invalid logical edge');
    logicalIds.add(original.id);
    const source = nodes[logical.source], target = nodes[logical.target];
    if (!source || !target || source.dummy || target.dummy || source.id !== original.source || target.id !== original.target ||
      chain[0] !== logical.source || chain.at(-1) !== logical.target || target.rank - source.rank + 1 !== chain.length) fail('Invalid forward logical chain', { edgeId: original.id });
    if ((original.weight !== undefined && original.weight !== 1) || original.tailPort || original.headPort || original.label) {
      fail('This coordinate adapter supports unweighted, unlabelled AIG edges without explicit ports', { edgeId: original.id });
    }
    degree[logical.source]++; degree[logical.target]++;
    const pair = JSON.stringify([original.source, original.target]), previous = endpointPairs.get(pair) || 0;
    if (previous) parallelLogicalEdges++;
    endpointPairs.set(pair, previous + 1);
    for (let i = 0; i < chain.length; i++) {
      tick(); const index = chain[i], node = nodes[index];
      if (!Number.isSafeInteger(index) || !node || node.rank !== source.rank + i ||
        (i > 0 && i + 1 < chain.length && !node.dummy)) fail('Chain is not a proper forward path', { edgeId: original.id, segment: i });
      if (node.dummy && ++dummyUses[index] !== 1) fail('Merged virtual chains need a separate Graphviz class2 adapter', { nodeId: node.id });
    }
  }
  for (let index = 0; index < nodes.length; index++) {
    tick(); if (nodes[index].dummy && dummyUses[index] !== 1) fail('Unowned virtual node', { nodeId: nodes[index].id });
    auxNodes.push({ id: properIds[index], initialRank: initial[index] });
  }
  const segments = [], weights = { ordinary: 0, singleton: 0, virtual: 0 }; let weightSum = 0;
  for (const logical of logicalEdges) for (let segment = 1; segment < logical.chain.length; segment++) {
    tick(); const source = logical.chain[segment - 1], target = logical.chain[segment];
    // endpoint_class examines ORIGINAL real-node total degree, not the number
    // of incoming/outgoing auxiliary edges. Virtual nodes have their own class.
    const type = index => nodes[index].dummy ? 2 : degree[index] <= 1 ? 1 : 0;
    const a = type(source), b = type(target), weight = a === 0 || b === 0 ? 1 : a === 2 && b === 2 ? 4 : 2;
    weights[weight === 1 ? 'ordinary' : weight === 2 ? 'singleton' : 'virtual']++;
    weightSum = integer(weightSum + weight, 'proper weight sum');
    const id = `s:${JSON.stringify([logical.original.id, segment])}`, initialRank = Math.min(initial[source], initial[target]) - 1;
    auxNodes.push({ id, initialRank });
    auxEdges.push({ id: `${id}:tail`, source: id, target: properIds[source], minLen: 1, weight },
      { id: `${id}:head`, source: id, target: properIds[target], minLen: 1, weight });
    segments.push({ source, target, weight, logicalId: logical.original.id, segment });
  }
  const traversalPolicy = options.dotCoordinateTraversal ?? 'canonical';
  if (!['canonical', 'source'].includes(traversalPolicy)) fail('Unknown coordinate traversal policy', { traversalPolicy });
  if (traversalPolicy === 'source') {
    const traversal = graph.dotSourceTraversal;
    if (!Array.isArray(traversal?.nodes) || traversal.nodes.length !== nodes.length ||
      !Array.isArray(traversal.logicalEdges) || traversal.logicalEdges.length !== logicalEdges.length) {
      fail('Source coordinate traversal requires a complete source-order graph');
    }
    const nodeSeen = new Set(), edgeSeen = new Set(), byLogical = new Map(), outgoing = nodes.map(() => []);
    for (let index = 0; index < segments.length; index++) {
      tick(); const segment = segments[index];
      if (!byLogical.has(segment.logicalId)) byLogical.set(segment.logicalId, []);
      byLogical.get(segment.logicalId).push(index);
    }
    for (const id of traversal.logicalEdges) {
      tick();
      if (!byLogical.has(id) || edgeSeen.has(id)) fail('Invalid source logical-edge traversal', { edgeId: id });
      edgeSeen.add(id);
      for (const index of byLogical.get(id)) { tick(); outgoing[segments[index].source].push(index); }
    }
    // position.c appends the rank-order separation constraints first. Each
    // make_edge_pairs slack node is then PREPENDED to GD_nlist by virtual_node;
    // its tail/head edges append to the respective endpoint adjacency lists.
    // Explicit sequence fields preserve this semantic order under raw input
    // permutations and let the solver validate/restore it in linear work.
    for (let index = 0; index < separationCount; index++) { tick(); auxEdges[index].sequence = index; }
    let pairSequence = 0;
    for (let order = 0; order < traversal.nodes.length; order++) {
      tick(); const index = traversal.nodes[order];
      if (!Number.isSafeInteger(index) || index < 0 || index >= nodes.length || nodeSeen.has(index)) fail('Invalid source proper-node traversal', { index });
      nodeSeen.add(index); auxNodes[index].sequence = segments.length + order;
      for (const segment of outgoing[index]) {
        tick(); auxNodes[nodes.length + segment].sequence = segments.length - 1 - pairSequence;
        auxEdges[separationCount + 2 * segment].sequence = separationCount + 2 * pairSequence;
        auxEdges[separationCount + 2 * segment + 1].sequence = separationCount + 2 * pairSequence + 1;
        pairSequence++;
      }
    }
    if (pairSequence !== segments.length) fail('Source coordinate traversal omitted proper segments');
  }
  return { problem: { nodes: auxNodes, edges: auxEdges }, properIds, originalRanks, layers,
    derivedWidths: widths, derivedHeights: heights, rowHeights, segments, weightSum, nodeSep, rankSep,
    stats: { coordinateBasePolicy: 'Graphviz-source auxiliary constraints and network simplex, LR balance',
      coordinateProperNodes: nodes.length, coordinateRealNodes: realCount, coordinateDummyNodes: dummyCount,
      coordinateAuxNodes: auxNodes.length, coordinateAuxEdges: auxEdges.length, coordinateSeparationConstraints: separationCount,
      coordinateSlackNodes: segments.length, coordinateWeight1Segments: weights.ordinary,
      coordinateWeight2Segments: weights.singleton, coordinateWeight4Segments: weights.virtual,
      coordinateTotalSegmentWeight: weightSum, coordinateDummyWidth: 2 * dummyHalfWidth, coordinateDummyHeight: 1,
      coordinateNodeSepPoints: nodeSep, coordinateRequestedNodeSep: options.nodeSpacing,
      coordinateRankSepPoints: rankSep, coordinateRequestedRankSep: options.layerSpacing,
      coordinateMinimumActualSeparationGap: separationCount ? minimumActualGap : null,
      coordinateMaximumRoundShortfall: maximumRoundShortfall, coordinateMaximumRoundExcess: maximumRoundExcess,
      coordinateParallelLogicalEdges: parallelLogicalEdges, coordinateSource: DOT_COORDINATE_SOURCE,
      coordinateTraversalPolicy: traversalPolicy,
      coordinateModelLimitations: 'Rank/order and unmerged proper chains supplied by this prototype; conservative measured envelopes approximate native ND_lw/rw/ht. No clusters, flat edges, loops, labels, explicit ports, leaf expansion, concentration, or class2 parallel-chain merging. Disconnected components handled by the solver rather than connectGraph zero-weight bridges.' } };
}

/** Verify an entire solver result before mutating the derived positioned graph.
 * Logical ranks, within-rank order, IDs, real shapes and labels remain intact. */
export function applyDotCoordinates(graph, built, solution, tick = () => {}) {
  if (!solution || !Array.isArray(solution.coordinates) || solution.coordinates.length !== built.problem.nodes.length) fail('Incomplete coordinate solution', {}, 'AIG_DOT_COORDINATE_SOLUTION');
  const expected = new Set(built.problem.nodes.map(node => node.id)), coordinates = new Map();
  for (const value of solution.coordinates) {
    tick();
    if (!value || !expected.has(value.id) || coordinates.has(value.id) || !Number.isSafeInteger(value.x)) fail('Invalid or duplicate auxiliary coordinate', { id: value?.id }, 'AIG_DOT_COORDINATE_SOLUTION');
    coordinates.set(value.id, value.x);
  }
  let objective = 0;
  for (const edge of built.problem.edges) {
    tick(); const length = integer(coordinates.get(edge.target) - coordinates.get(edge.source), 'auxiliary length');
    if (length < edge.minLen) fail('Network-simplex result violates an auxiliary constraint', { edgeId: edge.id, length, minLen: edge.minLen }, 'AIG_DOT_COORDINATE_INFEASIBLE');
    objective = integer(objective + edge.weight * length, 'auxiliary objective');
  }
  if (solution.objective !== objective) fail('Solver objective differs from the verified constraints', { reported: solution.objective, computed: objective }, 'AIG_DOT_COORDINATE_SOLUTION');
  if (graph.nodes.length !== built.properIds.length || graph.layers.length !== built.layers.length) fail('Proper graph changed before coordinate commit');
  const x = built.properIds.map(id => coordinates.get(id)), y = new Array(graph.nodes.length);
  let ordinate = 0, weightedL1 = 0;
  for (let rank = 0; rank < built.layers.length; rank++) {
    tick(); const layer = graph.layers[rank];
    if (!Array.isArray(layer) || layer.length !== built.layers[rank].length) fail('Layer changed before coordinate commit', { rank });
    if (rank) ordinate -= built.rowHeights[rank - 1] / 2 + Math.max(built.rankSep, CLUSTER_OFFSET) + built.rowHeights[rank] / 2;
    if (!Number.isFinite(ordinate)) fail('Vertical coordinate overflow', { rank }, 'AIG_DOT_COORDINATE_ARITHMETIC');
    for (let order = 0; order < layer.length; order++) {
      tick(); const index = layer[order], node = graph.nodes[index];
      if (index !== built.layers[rank][order] || properId(node) !== built.properIds[index] || node.rank !== built.originalRanks[index]) fail('Node identity/rank/order changed before coordinate commit', { rank, order });
      y[index] = ordinate;
    }
  }
  for (const segment of built.segments) { tick(); weightedL1 = integer(weightedL1 + segment.weight * Math.abs(x[segment.target] - x[segment.source]), 'proper weighted L1'); }
  const extraSlack = integer(objective - weightedL1 - 2 * built.weightSum, 'unused auxiliary slack');
  if (extraSlack < 0) fail('Auxiliary objective is below its weighted L1 bound', { extraSlack }, 'AIG_DOT_COORDINATE_SOLUTION');
  // Precharge the final assignment so a hard budget error leaves the graph
  // untouched, rather than committing only a prefix of the new coordinates.
  tick(graph.nodes.length + built.rowHeights.length);
  for (let index = 0; index < graph.nodes.length; index++) {
    const node = graph.nodes[index]; node.x = x[index]; node.y = y[index];
    if (node.dummy) { node.width = built.derivedWidths[index]; node.height = built.derivedHeights[index]; }
  }
  graph.rowHeights = [...built.rowHeights];
  return { ...built.stats, coordinatePolicy: 'dot-ns', coordinateAuxObjective: objective,
    coordinateProperWeightedL1: weightedL1, coordinateAuxExtraSlack: extraSlack,
    coordinateNsPivots: solution.pivots, coordinateNsOptimal: solution.optimal,
    coordinateNsTruncated: solution.truncated, coordinateNsTruncationReason: solution.truncationReason,
    coordinateNsStats: solution.stats, coordinateVerticalPolicy: 'Measured-envelope row maxima, virtual height 1, rounded ranksep with Graphviz set_ycoords no-cluster lower bound; translation deferred to geometry' };
}

export function positionDotCoordinates(graph, requested = {}, tick = () => {}) {
  const options = { ...FAST_LAYOUT_DEFAULTS, ...requested };
  if (!Number.isFinite(options.dotCoordinateIterationsPerNode) || options.dotCoordinateIterationsPerNode < 0 ||
    !Number.isSafeInteger(options.maxDotCoordinateSearchWork) || options.maxDotCoordinateSearchWork < 0 ||
    !Number.isSafeInteger(options.dotCoordinateSearchSize) || options.dotCoordinateSearchSize < 1 ||
    !Number.isFinite(options.dotRoutingWorkFraction) || options.dotRoutingWorkFraction < 0 ||
    options.dotRoutingWorkFraction > 1) fail('Invalid network-simplex coordinate policy');
  const built = buildDotCoordinateProblem(graph, options, tick);
  const maxPivots = integer(Math.floor(options.dotCoordinateIterationsPerNode * built.stats.coordinateRealNodes), 'coordinate pivot budget');
  // Final solver verification needs <= M+9N work. Applying the complete
  // auxiliary solution has a separate linear allowance; reserve downstream
  // routing work at this owning policy boundary. This is a search allocation,
  // not a promise that arbitrary geometry cannot hit the overall hard cap.
  const finalizeReserve = built.problem.edges.length + 9 * built.problem.nodes.length;
  const applyReserve = built.problem.nodes.length + built.problem.edges.length +
    2 * graph.nodes.length + 2 * graph.layers.length + built.segments.length;
  const routingReserve = Math.floor(options.maxWork * options.dotRoutingWorkFraction);
  // An atomic snapshot charges N nodes at once. A soft quota can therefore
  // overshoot by at most this block before returning the previous snapshot.
  const quotaBlockReserve = built.problem.nodes.length;
  const getSearchWorkLimit = typeof tick.remaining === 'function'
    ? () => Math.max(0, Math.floor(tick.remaining() - finalizeReserve - applyReserve - routingReserve - quotaBlockReserve)) : undefined;
  const solution = solveNetworkSimplex(built.problem, { balance: 'lr', maxPivots, maxWork: options.maxWork,
    maxSearchWork: options.maxDotCoordinateSearchWork, searchSize: options.dotCoordinateSearchSize, tick,
    traversalPolicy: options.dotCoordinateTraversal ?? 'canonical',
    ...(getSearchWorkLimit && { getSearchWorkLimit }) });
  return { ...applyDotCoordinates(graph, built, solution, tick), coordinateNsPivotLimit: maxPivots,
    coordinateNsSearchWorkLimit: solution.stats.searchWorkLimit,
    coordinateNsRequestedSearchWorkLimit: options.maxDotCoordinateSearchWork,
    coordinateFinalizeWorkReserve: finalizeReserve, coordinateApplyWorkReserve: applyReserve,
    coordinateRoutingWorkReserve: routingReserve, coordinateQuotaBlockReserve: quotaBlockReserve };
}
