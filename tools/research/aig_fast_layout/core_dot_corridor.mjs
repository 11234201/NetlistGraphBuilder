import { FastLayoutError, compare } from './core_graph.mjs';
import { stringPullPortals } from './core_taut_routing.mjs';
import { rayBoundary } from './core_curve_geometry.mjs';
import { alignedCorridorSections } from './core_dot_straight_sections.mjs';

// Restricted AIG adaptation of the COMPLETE-CORRIDOR pipeline in Graphviz
// 16.1.0, commit e41c710710be080ad37af1b51c6e2f8beffa9ee5:
// common/splines.c beginpath/endpath; dotgen/dotsplines.c maximal_bbox,
// neighbor/pathscross, rank_box, completeregularpath/adjustregularpath;
// common/routespl.c routesplines_ (boxes -> polygon -> shortest path -> spline).
// This independently implemented module is not an upstream code translation.
// It uses measured-envelope rank cells and linear walls across EVERY gap.
// Endpoint policies retain shared slots, or opt into Graphviz's unconstrained
// center-port half boxes with dot-box. It does not implement the upstream full
// rectangle chain, clusters, explicit side ports or mutable recover_slack.
// Opt-in source-box and dot-box study neighbor skipping for intended crossings,
// with an explicit finite scan cap.
// The polygon proves lane containment, NOT a global edge-crossing count bound.
// Shape, arrow and edge-edge validation remain separate owning boundaries.
export const DOT_CORRIDOR_DEFAULTS = Object.freeze({ maxDotCorridorWork: 3000000,
  maxDotCorridorRouteWork: 100000, dotCorridorProofDepth: 16,
  dotCorridorMaxGates: 8192, dotCorridorInset: .001, dotCorridorCornerReserve: 8,
  dotCorridorEndpointPolicy: 'center-clip', dotCorridorCellPolicy: 'partition', dotCorridorNeighborScan: 16,
  dotSplineStraightPolicy: 'whole' });
const finitePoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const same = (a, b) => a.x === b.x && a.y === b.y;
const mix = (a, b, t) => ({ x: (1 - t) * a.x + t * b.x, y: (1 - t) * a.y + t * b.y });
const immutablePoint = p => Object.freeze({ x: p.x, y: p.y });
// core_geometry serializes M coordinates to four decimal places. The shared
// exit must also cover a fresh center-ray attachment with endpointClearance,
// even when all original distributed-x attachments lie above the row boundary.
const SERIALIZED_COORDINATE_HALF_STEP = .00005;
function invalid(message, diagnostic = {}) { throw new FastLayoutError('AIG_FAST_DOT_CORRIDOR_INPUT', message, diagnostic); }

/** Call prepareEdge before trying a DIFFERENT attachment pair. It replaces
 * that edge's private binding; other edges are unaffected. Subsequent partial
 * line/cubic checks use the binding, and acceptCubicPath requires its complete
 * start-to-tip span. Returned seeds contain the exact supplied endpoint values.
 * Original serialized M/arrow-tip anchors are used when anchors is omitted.
 */
export function createDotCorridorGate(graph, geometry, requested = {}, totalTick = () => {}) {
  const options = { ...DOT_CORRIDOR_DEFAULTS, ...requested };
  if (!['serialized', 'center-fan', 'center-clip', 'dot-box'].includes(options.dotCorridorEndpointPolicy)) invalid('Invalid endpoint policy');
  if (!['partition','source-box'].includes(options.dotCorridorCellPolicy) || !Number.isSafeInteger(options.dotCorridorNeighborScan) || options.dotCorridorNeighborScan < 1 || options.dotCorridorNeighborScan > 64) invalid('Invalid neighbor policy');
  if (!['whole','aligned'].includes(options.dotSplineStraightPolicy)) invalid('Invalid straight-section policy');
  const dotBox = options.dotCorridorEndpointPolicy === 'dot-box';
  const centerFan = options.dotCorridorEndpointPolicy === 'center-fan' || options.dotCorridorEndpointPolicy === 'center-clip';
  for (const key of ['maxDotCorridorWork', 'maxDotCorridorRouteWork', 'dotCorridorMaxGates', 'dotCorridorProofDepth']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) invalid(`Invalid ${key}`, { key });
  }
  if (options.dotCorridorProofDepth < 1 || options.dotCorridorProofDepth > 20 ||
    !Number.isFinite(options.dotCorridorInset) || options.dotCorridorInset <= 0 ||
    !Number.isFinite(options.dotCorridorCornerReserve) || options.dotCorridorCornerReserve < 0 || typeof totalTick !== 'function') invalid('Invalid corridor policy');
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.layers) || !Array.isArray(graph.rowHeights) ||
    graph.rowHeights.length !== graph.layers.length || !Array.isArray(graph.logicalEdges) || !Array.isArray(geometry?.edges) ||
    ![geometry.bounds?.width, geometry.bounds?.height].every(x => Number.isFinite(x) && x > 0)) invalid('Corridor requires positioned proper rows and geometry');
  const { nodes, layers, rowHeights } = graph, width = geometry.bounds.width, height = geometry.bounds.height;
  const endpointClearance = options.endpointClearance ?? .001;
  if (!Number.isFinite(endpointClearance) || endpointClearance < 0) invalid('Invalid endpoint clearance');
  const cells = new Map(), seen = new Set();
  for (let rank = 0; rank < layers.length; rank++) {
    totalTick(); const layer = layers[rank], rowHeight = rowHeights[rank];
    if (!Array.isArray(layer) || !Number.isFinite(rowHeight) || rowHeight < 0) invalid('Invalid corridor row', { rank });
    for (let i = 0; i < layer.length; i++) {
      totalTick(); const index = layer[i], n = nodes[index], left = nodes[layer[i - 1]], right = nodes[layer[i + 1]];
      if (!Number.isSafeInteger(index) || !n || seen.has(index) || n.rank !== rank || !finitePoint(n) ||
        !Number.isFinite(n.width) || n.width < 0 || (left && (left.y !== n.y || left.x + left.width / 2 >= n.x - n.width / 2))) invalid('Invalid ordered corridor node', { rank, index });
      if (right && (!finitePoint(right) || !Number.isFinite(right.width) || right.width < 0)) invalid('Invalid corridor neighbor', { rank, index });
      seen.add(index);
      const lower = left ? (left.x + left.width / 2) / 2 + (n.x - n.width / 2) / 2 : 0;
      const upper = right ? (n.x + n.width / 2) / 2 + (right.x - right.width / 2) / 2 : width;
      const lowY = n.y - rowHeight / 2, highY = n.y + rowHeight / 2;
      if (![lower, upper, lowY, highY].every(Number.isFinite) || !(lower < upper) || lower < 0 || upper > width) invalid('Invalid corridor cell arithmetic', { rank, index });
      cells.set(index, { lower, upper, lowY, highY });
    }
  }
  if (seen.size !== nodes.length) invalid('Corridor rows do not cover the graph');
  const cellStats = { dotCorridorCellPolicy: options.dotCorridorCellPolicy, dotCorridorSkippedNeighbors: 0,
    dotCorridorNeighborScanCapped: 0, dotCorridorExpandedCells: 0 };
  if (options.dotCorridorCellPolicy === 'source-box') {
    const nodeSep = options.nodeSpacing ?? 25.2;
    if (!Number.isFinite(nodeSep) || nodeSep <= 0) invalid('Invalid source-box separation');
    const order = new Int32Array(nodes.length), previous = new Int32Array(nodes.length).fill(-1), next = new Int32Array(nodes.length).fill(-1);
    for (const layer of layers) for (let i=0;i<layer.length;i++) { totalTick(); order[layer[i]]=i; }
    // Proper dummy chains are unmerged and therefore have unique predecessors
    // and successors. Real nodes stop lookahead; no original adjacency is used.
    for (const logical of graph.logicalEdges) {
      if (!Array.isArray(logical.chain)) invalid('Missing source-box chain');
      for(let i=1;i+1<logical.chain.length;i++) {
        totalTick(); const index=logical.chain[i];
        if (!nodes[index]?.dummy || previous[index]!==-1 || !nodes[logical.chain[i-1]] || !nodes[logical.chain[i+1]]) invalid('Invalid unmerged source-box chain');
        previous[index]=logical.chain[i-1]; next[index]=logical.chain[i+1];
      }
    }
    // dotsplines.c:2258 pathscross tests at most TWO ranks in either direction.
    const crosses = (a,b) => {
      const greater=order[a]>order[b];
      for(const links of [next,previous]) {
        let left=a,right=b;
        for(let step=0;step<2;step++) {
          totalTick(); left=links[left];right=links[right];
          if(left<0||right<0||left===right)break;
          if(greater!==(order[left]>order[right]))return true;
          if(!nodes[left].dummy||!nodes[right].dummy)break;
        }
      }
      return false;
    };
    const neighbor = (index,direction) => {
      const layer=layers[nodes[index].rank];let position=order[index]+direction;
      for(let scan=0;position>=0&&position<layer.length;position+=direction,scan++) {
        totalTick();const candidate=layer[position];
        if(!nodes[candidate].dummy||!crosses(candidate,index))return nodes[candidate];
        if(scan+1>=options.dotCorridorNeighborScan) {cellStats.dotCorridorNeighborScanCapped++;return nodes[candidate];}
        cellStats.dotCorridorSkippedNeighbors++;
      }
      return null;
    };
    for(let index=0;index<nodes.length;index++) {
      totalTick();const node=nodes[index];if(!node.dummy)continue;
      if(previous[index]<0||next[index]<0)invalid('Source-box dummy lacks a complete chain');
      const left=neighbor(index,-1),right=neighbor(index,1),cell=cells.get(index);
      // maximal_bbox gives the node all space up to its neighbors. FUDGE=4,
      // Splinesep=nodesep/4; real neighbors reserve nodesep/2. Endpoint cells
      // deliberately keep the jointly constructed disjoint fan windows.
      const lower=left?Math.min(node.x-node.width/2-4,left.x+left.width/2+nodeSep/(left.dummy?4:2)):0;
      const upper=right?Math.max(node.x+node.width/2+4,right.x-right.width/2-nodeSep/(right.dummy?4:2)):width;
      const expanded={...cell,lower:Math.max(0,lower),upper:Math.min(width,upper)};
      if(!(expanded.lower<expanded.upper))invalid('Empty source-box cell');
      if(expanded.lower<cell.lower||expanded.upper>cell.upper)cellStats.dotCorridorExpandedCells++;
      cells.set(index,expanded);
    }
  }
  const edges = new Map();
  for (const edge of geometry.edges) {
    totalTick();
    if (!edge || typeof edge.id !== 'string' || edges.has(edge.id)) invalid('Invalid corridor geometry edge');
    edges.set(edge.id, edge);
  }
  const entries = new Map(), outgoing = new Map(), incoming = new Map();
  const shapeNodes = new Map((geometry.nodes || []).map(node => [node.id, node]));
  function rayAnchor(index, neighbor, source) {
    const node = nodes[index], shape = shapeNodes.get(node.id)?.shapes?.[0];
    if (!shape) invalid('Center fan requires measured endpoint shapes', { nodeId: node.id });
    const dx = neighbor.x - node.x, dy = neighbor.y - node.y, length = Math.hypot(dx, dy);
    if (!(length > 0)) return null;
    const direction = { x: dx / length, y: dy / length };
    const boundary = rayBoundary(node, direction, shape, totalTick);
    if (boundary === null) return null;
    const distance = boundary + (source ? endpointClearance : 0);
    return { x: node.x + distance * direction.x, y: node.y + distance * direction.y };
  }
  for (const logical of graph.logicalEdges) {
    totalTick(); const id = logical?.original?.id, edge = edges.get(id), chain = logical?.chain;
    if (typeof id !== 'string' || entries.has(id) || !edge || !Array.isArray(chain) || chain.length < 2 ||
      !nodes[logical.source] || !nodes[logical.target] || chain[0] !== logical.source || chain.at(-1) !== logical.target ||
      !nodes[chain[1]] || !nodes[chain.at(-2)] ||
      edge.source !== logical.original.source || edge.target !== logical.original.target ||
      nodes[logical.source].id !== edge.source || nodes[logical.target].id !== edge.target) invalid('Invalid corridor logical identity', { edgeId: id });
    const anchors = centerFan || dotBox ? { start: null, tip: null } : readAnchors(edge, totalTick);
    const entry = { id, logical, anchors, source: logical.source, target: logical.target };
    entries.set(id, entry);
    if (!outgoing.has(entry.source)) outgoing.set(entry.source, []);
    if (!incoming.has(entry.target)) incoming.set(entry.target, []);
    outgoing.get(entry.source).push(entry); incoming.get(entry.target).push(entry);
  }
  if (entries.size !== edges.size) invalid('Geometry/logical edge sets differ');
  if (dotBox) assignEndpointBoxes(nodes, layers, cells, entries, width, options, endpointClearance, cellStats, totalTick);
  // Stable topological order and shared mid-slot dividers, constructed once.
  // All siblings share one exit/entry ordinate, including the 4-decimal M and
  // endpoint-clearance effects; per-edge exit shifts would create tiny overlaps.
  const groupOrder = (a, b, source) => {
    const ai = source ? a.logical.chain[1] : a.logical.chain.at(-2);
    const bi = source ? b.logical.chain[1] : b.logical.chain.at(-2);
    return nodes[ai].x - nodes[bi].x || compare(source ? a.logical.original.target : a.logical.original.source,
      source ? b.logical.original.target : b.logical.original.source) || a.logical.original.slot - b.logical.original.slot || compare(a.id, b.id);
  };
  for (const [source, groups] of (dotBox ? [] : [[true, outgoing], [false, incoming]])) for (const [index, values] of groups) {
    totalTick(values.length * Math.ceil(Math.log2(values.length + 1)) + 3 * values.length);
    const ordered = [...values].sort((a, b) => groupOrder(a, b, source)), cell = cells.get(index);
    if (centerFan) {
      const node = nodes[index];
      const ordinate = source ? cell.lowY - endpointClearance - SERIALIZED_COORDINATE_HALF_STEP : cell.highY;
      const projections = ordered.map(entry => {
        const next = nodes[source ? entry.logical.chain[1] : entry.logical.chain.at(-2)];
        return node.x + (next.x - node.x) * ((ordinate - node.y) / (next.y - node.y));
      });
      // A high fanout may aim beyond the endpoint's own row cell. Compress
      // the whole ordered fan ONCE about the endpoint center. Translating an
      // asymmetric fan can reverse a ray's direction; independent clamping
      // can merge sibling directions. A positive center-fixed scale does neither.
      const innerLeft = cell.lower + 2 * options.dotCorridorInset,
        innerRight = cell.upper - 2 * options.dotCorridorInset;
      const minimum = projections[0], maximum = projections.at(-1);
      let fanValid = Number.isFinite(innerLeft) && Number.isFinite(innerRight) && innerLeft < node.x && node.x < innerRight;
      if (fanValid && (minimum < innerLeft || maximum > innerRight)) {
        const leftExtent = Math.max(0, node.x - minimum), rightExtent = Math.max(0, maximum - node.x);
        const scale = Math.min(1, leftExtent > 0 ? (node.x - innerLeft) / leftExtent : 1,
          rightExtent > 0 ? (innerRight - node.x) / rightExtent : 1);
        fanValid = Number.isFinite(scale) && scale > 0;
        if (fanValid) for (let i = 0; i < projections.length; i++) {
          const direction = Math.sign(projections[i] - node.x);
          projections[i] = node.x + (projections[i] - node.x) * scale;
          if (Math.sign(projections[i] - node.x) !== direction) fanValid = false;
        }
      }
      const valid = fanValid && projections.every((x, i) => Number.isFinite(x) && (!i || x > projections[i - 1]));
      for (let i = 0; i < ordered.length; i++) {
        const lower = i ? Math.max(cell.lower, (projections[i - 1] + projections[i]) / 2) : cell.lower;
        const upper = i + 1 < ordered.length ? Math.min(cell.upper, (projections[i] + projections[i + 1]) / 2) : cell.upper;
        ordered[i][source ? 'sourceWindow' : 'targetWindow'] = { lower, upper, ordinate,
          center: { x: node.x, y: node.y }, valid: valid && lower < upper, count: ordered.length };
        ordered[i].anchors[source ? 'start' : 'tip'] = rayAnchor(index, { x: projections[i], y: ordinate }, source);
      }
      continue;
    }
    const endpoint = e => e.anchors?.[source ? 'start' : 'tip'];
    const valid = ordered.every((e, i) => finitePoint(endpoint(e)) && (!i || endpoint(ordered[i - 1]).x < endpoint(e).x));
    let ordinate = source ? cell.lowY - endpointClearance - SERIALIZED_COORDINATE_HALF_STEP : cell.highY;
    if (valid) for (const entry of ordered) ordinate = source ? Math.min(ordinate, endpoint(entry).y) : Math.max(ordinate, endpoint(entry).y);
    for (let i = 0; i < ordered.length; i++) {
      const point = endpoint(ordered[i]);
      const lower = valid && i ? (endpoint(ordered[i - 1]).x + point.x) / 2 : cell.lower;
      const upper = valid && i + 1 < ordered.length ? (point.x + endpoint(ordered[i + 1]).x) / 2 : cell.upper;
      ordered[i][source ? 'sourceWindow' : 'targetWindow'] = { lower, upper, ordinate, valid, count: ordered.length };
    }
  }
  const states = new Map(), routeQuota = Symbol('corridor route quota'), searchQuota = Symbol('corridor search quota');
  const stats = { ...cellStats, dotCorridorPrepareAttempts: 0, dotCorridorPrepared: 0, dotCorridorRejectedAnchor: 0,
    dotCorridorAnchorRejectReasons: {},
    dotCorridorRejectedEmpty: 0, dotCorridorRejectedGateLimit: 0, dotCorridorProofRejects: 0,
    dotCorridorProofNodes: 0, dotCorridorProofSplits: 0, dotCorridorUnprovedDepth: 0,
    dotCorridorRouteBudgetFallback: 0, dotCorridorSkippedSearchBudget: 0,
    dotCorridorSearchTruncated: false, dotCorridorSearchTruncatedReason: null,
    dotCorridorSearchWork: 0, dotCorridorSearchWorkLimit: options.maxDotCorridorWork,
    dotCorridorRouteWorkLimit: options.maxDotCorridorRouteWork, dotCorridorGates: 0, dotCorridorSeedPoints: 0,
    dotCorridorFallbackExamples: [], dotCorridorSourceCommit: 'e41c710710be080ad37af1b51c6e2f8beffa9ee5',
    dotCorridorPolicy: dotBox
      ? 'Complete monotone polygon: per-edge Graphviz center-port half boxes, full rank thickness and linear inter-rank walls; fit before shape clipping; independent of reference layout'
      : 'Complete monotone polygon: shared fan-out/fan-in slots, full rank thickness and linear inter-rank walls; inner-reserve shortest seed; independent of reference layout',
    dotCorridorLimitation: dotBox
      ? 'Endpoint half boxes only, not the upstream full rectangle chain; intermediate cells and linear walls remain; no clusters, explicit side ports, recover_slack or global crossing-count guarantee; finite neighbor scan cap'
      : 'Restricted measured-envelope AIG corridors; no clusters, side ports, recover_slack or global crossing-count guarantee; source-box neighbor lookahead has a finite scan cap' };
  function entryOf(logical) {
    const entry = entries.get(logical?.original?.id);
    if (!entry || entry.logical !== logical) invalid('Corridor logical binding mismatch', { edgeId: logical?.original?.id });
    return entry;
  }
  function reject(name, entry) {
    stats[name]++;
    if (stats.dotCorridorFallbackExamples.length < 12) stats.dotCorridorFallbackExamples.push({ edgeId: entry.id, reason: name });
    return null;
  }
  function charged(state, paid) {
    if (typeof paid !== 'function') invalid('Corridor requires a work callback');
    return (amount = 1) => {
      if (!Number.isSafeInteger(amount) || amount < 0) invalid('Invalid corridor work charge');
      paid(amount); state.work += amount; stats.dotCorridorSearchWork += amount;
      if (stats.dotCorridorSearchWork > options.maxDotCorridorWork) throw searchQuota;
      if (state.work > options.maxDotCorridorRouteWork) throw routeQuota;
    };
  }
  function bounded(state, operation) {
    if (stats.dotCorridorSearchTruncated) { stats.dotCorridorSkippedSearchBudget++; return null; }
    if (state.disabled) return null;
    try { return operation(); }
    catch (error) {
      if (error === routeQuota) { state.disabled = true; return reject('dotCorridorRouteBudgetFallback', state.entry); }
      if (error === searchQuota) { state.disabled = true; stats.dotCorridorSearchTruncated = true; stats.dotCorridorSearchTruncatedReason = 'maxDotCorridorWork'; return null; }
      throw error;
    }
  }
  function prepareEdge(logical, anchors, paid = totalTick) {
    const entry = entryOf(logical); stats.dotCorridorPrepareAttempts++;
    const prior = states.get(entry.id), clippedBinding = anchors && prior?.centerFit ? prior : null;
    // Shape clipping shortens an already fitted center path. Keep its exact
    // walls and remaining route quota, then restrict their y interval. Rebuilding
    // endpoint windows can reject an exterior boundary bracket a few ulps above
    // the target row; no tolerance expansion or shape-interior nudge is needed.
    const state = { entry, work: clippedBinding?.work ?? 0, disabled: clippedBinding?.disabled ?? false,
      corridor: null, centerFit: false, certified: new WeakMap() }; states.set(entry.id, state);
    return bounded(state, () => {
      const charge = charged(state, paid); charge();
      const endpointClip = !anchors && (dotBox || options.dotCorridorEndpointPolicy === 'center-clip');
      const chosen = anchors ?? (endpointClip ? { start: {x:nodes[entry.source].x,y:nodes[entry.source].y},
        tip: {x:nodes[entry.target].x,y:nodes[entry.target].y} } : entry.anchors),
        start = chosen?.start, tip = chosen?.tip;
      const sw = entry.sourceWindow, tw = entry.targetWindow;
      const insetWindow = w => ({ left: w.lower + options.dotCorridorInset, right: w.upper - options.dotCorridorInset });
      const s = insetWindow(sw), t = insetWindow(tw);
      const section = (window, slot, y) => {
        if (!centerFan) return slot;
        const ratio = (y - window.center.y) / (window.ordinate - window.center.y);
        return { left: window.center.x + ratio * (slot.left - window.center.x),
          right: window.center.x + ratio * (slot.right - window.center.x) };
      };
      const sa = section(sw, s, start?.y), ta = section(tw, t, tip?.y);
      const anchorReason = !finitePoint(start) || !finitePoint(tip) ? 'non-finite' : !sw.valid || !tw.valid ? (dotBox ? 'endpoint-box' : 'fan-order') :
        dotBox && start.y > sw.center.y ? 'source-half-box' : dotBox && tip.y < tw.center.y ? 'target-half-box' :
        !(start.y > tip.y) ? 'direction' : clippedBinding
          ? !insidePoint(start, clippedBinding.corridor.gates, charge) || !insidePoint(tip, clippedBinding.corridor.gates, charge) ? 'clipped-corridor' : null
          : start.y < sw.ordinate ? 'source-exit' : tip.y > tw.ordinate ? 'target-entry' :
          start.x < sa.left || start.x > sa.right ? 'source-slot' : tip.x < ta.left || tip.x > ta.right ? 'target-slot' :
            start.y > height || tip.y < 0 ? 'canvas' : null;
      if (anchorReason) {
        stats.dotCorridorAnchorRejectReasons[anchorReason] = (stats.dotCorridorAnchorRejectReasons[anchorReason] || 0) + 1;
        return reject('dotCorridorRejectedAnchor', entry);
      }
      const chain = logical.chain;
      if (2 * chain.length + 2 > options.dotCorridorMaxGates) return reject('dotCorridorRejectedGateLimit', entry);
      const source = nodes[entry.source], target = nodes[entry.target];
      if (target.rank - source.rank + 1 !== chain.length) invalid('Corridor chain does not cover consecutive ranks', { edgeId: entry.id });
      const gates = [];
      const append = (y, left, right, kind) => {
        charge();
        const endpoint = endpointClip && (kind === 'source-anchor' || kind === 'target-tip');
        if (![y, left, right].every(Number.isFinite) || (endpoint ? left > right : !(left < right)) || y < tip.y || y > start.y ||
          (gates.length && y > gates.at(-1).y)) return false;
        if (gates.length && y === gates.at(-1).y) {
          const last = gates.at(-1); last.left = Math.max(last.left, left); last.right = Math.min(last.right, right);
          last.reserve = last.reserve && kind === 'rank';
          return last.left < last.right;
        }
        gates.push({ y, left, right, reserve: kind === 'rank', kind }); return true;
      };
      if (clippedBinding) {
        const originalGates = clippedBinding.corridor.gates;
        const cut = y => {
          const i = locate(originalGates, y, charge), a = originalGates[i], b = originalGates[i + 1];
          const fraction = (a.y - y) / (a.y - b.y);
          // Difference interpolation retains constant half-box walls exactly.
          return { left: a.left + fraction * (b.left - a.left), right: a.right + fraction * (b.right - a.right) };
        };
        const first = cut(start.y), last = cut(tip.y);
        if (!append(start.y, first.left, first.right, 'source-anchor')) return reject('dotCorridorRejectedEmpty', entry);
        for (const gate of originalGates) {
          charge();
          if (gate.y < start.y && gate.y > tip.y && !append(gate.y, gate.left, gate.right, gate.kind)) return reject('dotCorridorRejectedEmpty', entry);
        }
        if (!append(tip.y, last.left, last.right, 'target-tip')) return reject('dotCorridorRejectedEmpty', entry);
      } else {
        if (!append(start.y, sa.left, sa.right, 'source-anchor') || !append(sw.ordinate, s.left, s.right, 'source-exit')) return reject('dotCorridorRejectedEmpty', entry);
        for (let i = 1; i + 1 < chain.length; i++) {
          charge(); const node = nodes[chain[i]], cell = cells.get(chain[i]);
          if (!node?.dummy || node.rank !== source.rank + i || !cell) invalid('Missing corridor proper dummy', { edgeId: entry.id });
          const lower = cell.lower + options.dotCorridorInset, upper = cell.upper - options.dotCorridorInset;
          if (!append(cell.highY, lower, upper, 'rank') || !append(cell.lowY, lower, upper, 'rank')) return reject('dotCorridorRejectedEmpty', entry);
        }
        if (!append(tw.ordinate, t.left, t.right, 'target-entry') || !append(tip.y, ta.left, ta.right, 'target-tip')) return reject('dotCorridorRejectedEmpty', entry);
      }
      if (gates.length < 2) return reject('dotCorridorRejectedEmpty', entry);
      // These are complete walls: between consecutive gates each side is
      // linear. No interval between ranks or outside the endpoint row is omitted.
      const inner = [];
      for (const gate of gates.slice(1, -1)) {
        charge(); const reserve = gate.reserve ? Math.min(options.dotCorridorCornerReserve, (gate.right - gate.left) / 4) : 0;
        inner.push({ y: gate.y, left: gate.left + reserve, right: gate.right - reserve });
      }
      // Explicit anchors are a direct-ray trial; it needs the corridor proof,
      // not an unused shortest-path search. Fallback prepares its own guide.
      const pulled = anchors ? { points: [{ ...start }, { ...tip }] } : stringPullPortals(start, tip, inner, charge);
      charge(2 * gates.length + pulled.points.length);
      const polygon = [...gates.map(g => immutablePoint({ x: g.left, y: g.y })), ...[...gates].reverse().map(g => immutablePoint({ x: g.right, y: g.y }))];
      const corridor = Object.freeze({ start: immutablePoint(start), tip: immutablePoint(tip),
        gates: Object.freeze(gates.map(g => Object.freeze(g))), polygon: Object.freeze(polygon),
        endpointPolicy: options.dotCorridorEndpointPolicy,
        seedPolicy: 'Shortest in inner corridor with reserved intermediate-row wall clearance; outer polygon is authoritative' });
      state.corridor = corridor;
      state.centerFit = endpointClip;
      stats.dotCorridorPrepared++; stats.dotCorridorGates += gates.length; stats.dotCorridorSeedPoints += pulled.points.length;
      const sections = !anchors && options.dotSplineStraightPolicy === 'aligned'
        ? alignedCorridorSections(nodes,chain,corridor,options.dotCorridorCornerReserve,charge) : null;
      return { points: pulled.points, endpointClip, anchors: { start: { x:start.x,y:start.y }, tip: { x:tip.x,y:tip.y } },
        startTangent: { x: 0, y: 0 }, endTangent: { x: 0, y: 0 }, corridor, ...(sections ? {sections} : {}) };
    });
  }
  function stateOf(logical, paid) {
    const entry = entryOf(logical);
    if (!states.has(entry.id)) prepareEdge(logical, undefined, paid);
    return states.get(entry.id);
  }
  function proof(state, cubic, charge) {
    charge(); const all = [cubic?.start, cubic?.first, cubic?.second, cubic?.end];
    const previous = finitePoint(all[0]) ? state.certified.get(all[0]) : null;
    if (previous && previous.first === all[1] && previous.second === all[2] && previous.end === all[3]) return true;
    if (!all.every(finitePoint) || !monotone(all) || !insidePoint(all[0], state.corridor.gates, charge) ||
      !insidePoint(all[3], state.corridor.gates, charge)) return false;
    const pending = [{ controls: all, depth: 0 }];
    while (pending.length) {
      charge(); stats.dotCorridorProofNodes++;
      const part = pending.pop();
      if (hullInside(part.controls, state.corridor.gates, charge)) continue;
      if (part.depth >= options.dotCorridorProofDepth) { stats.dotCorridorUnprovedDepth++; return false; }
      const [a, b] = split(part.controls);
      // Curve points may prove rejection, never acceptance.
      if (!insidePoint(a[3], state.corridor.gates, charge)) return false;
      stats.dotCorridorProofSplits++;
      pending.push({ controls: b, depth: part.depth + 1 }, { controls: a, depth: part.depth + 1 });
    }
    if (all.every(Object.isFrozen)) state.certified.set(all[0], { first: all[1], second: all[2], end: all[3] });
    return true;
  }
  function acceptCubic(logical, start, first, second, end, paid = totalTick) {
    const state = stateOf(logical, paid);
    if (!state?.corridor) return false;
    return !!bounded(state, () => {
      const valid = proof(state, { start, first, second, end }, charged(state, paid));
      if (!valid) stats.dotCorridorProofRejects++; return valid;
    });
  }
  function acceptCubicPath(logical, cubics, paid = totalTick) {
    const state = stateOf(logical, paid);
    if (!state?.corridor) return false;
    return !!bounded(state, () => {
      const charge = charged(state, paid); charge();
      if (!Array.isArray(cubics) || !cubics.length || !same(cubics[0]?.start || {}, state.corridor.start) ||
        !same(cubics.at(-1)?.end || {}, state.corridor.tip)) { stats.dotCorridorProofRejects++; return false; }
      let previous = state.corridor.start;
      for (const cubic of cubics) {
        charge();
        if (!same(cubic?.start || {}, previous) || !proof(state, cubic, charge)) { stats.dotCorridorProofRejects++; return false; }
        previous = cubic.end;
      }
      return true;
    });
  }
  function acceptLine(logical, start, end, paid = totalTick) {
    const state = stateOf(logical, paid);
    if (!state?.corridor) return false;
    return !!bounded(state, () => {
      const charge = charged(state, paid), gates = state.corridor.gates;
      charge();
      if (!finitePoint(start) || !finitePoint(end) || !(start.y > end.y) ||
        !insidePoint(start, gates, charge) || !insidePoint(end, gates, charge)) return false;
      // Both the segment and each wall are linear between gate ordinates.
      // Checking their interval endpoints is an exact containment certificate.
      for (let i = locate(gates, start.y, charge); i < gates.length && gates[i].y >= end.y; i++) {
        charge(); const gate = gates[i]; if (gate.y > start.y) continue;
        const x = start.x + (end.x - start.x) * ((start.y - gate.y) / (start.y - end.y));
        if (x < gate.left || x > gate.right) { stats.dotCorridorProofRejects++; return false; }
      }
      return true;
    });
  }
  return { stats, prepareEdge, acceptCubic, acceptCubicPath, acceptLine };
}

// dotsplines.c:1771/1844 supplies only the current oe/ie at a real tail/head.
// A shared node-level box is insufficient: the same neighboring virtual chain
// may cross one incident edge and not another. This opt-in path leaves the
// existing dummy-cell and shared-fan policies unchanged.
function assignEndpointBoxes(nodes, layers, cells, entries, width, options, endpointClearance, stats, charge) {
  const separation = options.nodeSpacing ?? 25.2;
  if (!Number.isFinite(separation) || separation <= 0) invalid('Invalid dot-box separation');
  const order = new Int32Array(nodes.length), previous = new Int32Array(nodes.length).fill(-1), next = new Int32Array(nodes.length).fill(-1);
  for (const layer of layers) for (let i = 0; i < layer.length; i++) { charge(); order[layer[i]] = i; }
  for (const entry of entries.values()) {
    charge(); const chain = entry.logical.chain;
    if (nodes[entry.source].dummy || nodes[entry.target].dummy) invalid('Dot-box requires real endpoints', { edgeId: entry.id });
    for (let i = 1; i + 1 < chain.length; i++) {
      charge(); const index = chain[i];
      if (!nodes[index]?.dummy || previous[index] !== -1 || !nodes[chain[i - 1]] || !nodes[chain[i + 1]]) invalid('Invalid unmerged dot-box chain', { edgeId: entry.id });
      previous[index] = chain[i - 1]; next[index] = chain[i + 1];
    }
  }
  for (let index = 0; index < nodes.length; index++) {
    charge();
    if (nodes[index].dummy && (previous[index] < 0 || next[index] < 0)) invalid('Dot-box dummy lacks a complete chain');
  }
  Object.assign(stats, { dotCorridorEndpointBoxes: 0, dotCorridorEndpointNeighborScans: 0,
    dotCorridorEndpointSkippedNeighbors: 0, dotCorridorEndpointNeighborScanCapped: 0 });
  // Each candidate is an unmerged virtual chain with one predecessor and one
  // successor, so pathscross's "both outdegrees differ from one" early return
  // cannot apply. Real candidates stop neighbor() before reaching this helper.
  const crosses = (candidate, index, adjacent, links) => {
    const greater = order[candidate] > order[index];
    let left = candidate, right = index;
    // The opposite direction has no ie/oe at a real endpoint and stops. In the
    // present direction, the first real-node hop uses this edge's chain only.
    for (let step = 0; step < 2; step++) {
      charge(); left = links[left]; right = step === 0 ? adjacent : links[right];
      if (left < 0 || right < 0 || left === right) break;
      if (greater !== (order[left] > order[right])) return true;
      if (!nodes[left].dummy || !nodes[right].dummy) break;
    }
    return false;
  };
  const neighbor = (index, direction, adjacent, links) => {
    const layer = layers[nodes[index].rank]; let position = order[index] + direction;
    for (let scan = 0; position >= 0 && position < layer.length; position += direction, scan++) {
      charge(); stats.dotCorridorEndpointNeighborScans++;
      const candidate = layer[position];
      if (!nodes[candidate].dummy || !crosses(candidate, index, adjacent, links)) return nodes[candidate];
      if (scan + 1 >= options.dotCorridorNeighborScan) { stats.dotCorridorEndpointNeighborScanCapped++; return nodes[candidate]; }
      stats.dotCorridorEndpointSkippedNeighbors++;
    }
    return null;
  };
  for (const entry of entries.values()) for (const source of [true, false]) {
    charge(); const index = source ? entry.source : entry.target, node = nodes[index], cell = cells.get(index);
    const adjacent = source ? entry.logical.chain[1] : entry.logical.chain.at(-2), links = source ? next : previous;
    const left = neighbor(index, -1, adjacent, links), right = neighbor(index, 1, adjacent, links);
    // maximal_bbox: FUDGE=4, real-neighbor nodesep/2, virtual nodesep/4.
    // Global canvas walls replace Graphviz's graph-coordinate global bounds.
    const lower = Math.max(0, left ? Math.round(Math.min(node.x - node.width / 2 - 4, left.x + left.width / 2 + separation / (left.dummy ? 4 : 2))) : 0);
    const upper = Math.min(width, right ? Math.round(Math.max(node.x + node.width / 2 + 4, right.x - right.width / 2 - separation / (right.dummy ? 4 : 2))) : width);
    // beginpath/endpath retain the full horizontal extent at the center-port
    // ordinate. No fan projection, midpoint slot, or center-to-row wedge is
    // introduced. A final explicit shape-clip rebind uses this same half box.
    // Only the source row ordinate includes this project's small clearance /
    // serialized-coordinate allowance; this extension is not in Graphviz.
    const ordinate = source ? cell.lowY - endpointClearance - SERIALIZED_COORDINATE_HALF_STEP : cell.highY;
    const valid = [lower, upper, ordinate].every(Number.isFinite) && lower + options.dotCorridorInset < node.x && node.x < upper - options.dotCorridorInset;
    entry[source ? 'sourceWindow' : 'targetWindow'] = { lower, upper, ordinate,
      center: { x: node.x, y: node.y }, valid, count: 1 };
    stats.dotCorridorEndpointBoxes++;
  }
}

function readAnchors(edge, charge) {
  if (!Array.isArray(edge.paths) || edge.paths.length !== 1 || typeof edge.paths[0] !== 'string' ||
    !Array.isArray(edge.arrows) || edge.arrows.length !== 1 || edge.arrows[0]?.type !== 'polygon' || edge.arrows[0].points?.length !== 3) return null;
  const text = edge.paths[0]; charge(Math.ceil(text.length / 32));
  const number = '([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)';
  const match = new RegExp(`^\\s*M\\s*${number}\\s*,?\\s*${number}(?=\\s|,|C)`).exec(text);
  const start = match && { x: Number(match[1]), y: Number(match[2]) }, tip = edge.arrows[0].points[0];
  return finitePoint(start) && finitePoint(tip) ? { start: { ...start }, tip: { ...tip } } : null;
}
function locate(gates, y, charge) {
  let low = 0, high = gates.length - 1;
  while (low + 1 < high) { charge(); const middle = (low + high) >>> 1; if (gates[middle].y >= y) low = middle; else high = middle; }
  return low;
}
function walls(gates, y, charge) {
  if (y > gates[0].y || y < gates.at(-1).y) return null;
  const i = locate(gates, y, charge), a = gates[i], b = gates[i + 1], t = (a.y - y) / (a.y - b.y);
  return { left: (1 - t) * a.left + t * b.left, right: (1 - t) * a.right + t * b.right };
}
function insidePoint(point, gates, charge) {
  if (!finitePoint(point)) return false;
  const bound = walls(gates, point.y, charge);
  return !!bound && point.x >= bound.left && point.x <= bound.right;
}
function hullInside(controls, gates, charge) {
  const high = Math.max(...controls.map(p => p.y)), low = Math.min(...controls.map(p => p.y));
  if (high > gates[0].y || low < gates.at(-1).y) return false;
  const breaks = controls.map(p => p.y);
  for (let i = locate(gates, high, charge); i < gates.length && gates[i].y >= low; i++) {
    charge(); if (gates[i].y <= high) breaks.push(gates[i].y);
  }
  // The convex hull section is linear between vertex ordinates; the walls are
  // linear between gate ordinates. Their joint breakpoints certify the ENTIRE
  // hull (six control-pair segments also cover crossed control polygons).
  for (const y of breaks) {
    charge(); const bound = walls(gates, y, charge); if (!bound) return false;
    let minimum = Infinity, maximum = -Infinity;
    for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
      charge(); const a = controls[i], b = controls[j];
      if (y < Math.min(a.y, b.y) || y > Math.max(a.y, b.y)) continue;
      if (a.y === b.y) { minimum = Math.min(minimum, a.x, b.x); maximum = Math.max(maximum, a.x, b.x); }
      else {
        const x = y === a.y ? a.x : y === b.y ? b.x : a.x + (b.x - a.x) * ((y - a.y) / (b.y - a.y));
        minimum = Math.min(minimum, x); maximum = Math.max(maximum, x);
      }
    }
    if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum < bound.left || maximum > bound.right) return false;
  }
  return true;
}
function split(points) {
  const [a, b, c, d] = points, ab = mix(a, b, .5), bc = mix(b, c, .5), cd = mix(c, d, .5);
  const abc = mix(ab, bc, .5), bcd = mix(bc, cd, .5), middle = mix(abc, bcd, .5);
  return [[a, ab, abc, middle], [middle, bcd, cd, d]];
}
function monotone([a, b, c, d]) {
  const span = a.y - d.y;
  if (!Number.isFinite(span) || span < 0) return false;
  if (!span) return b.y === a.y && c.y === a.y;
  const q0 = (a.y - b.y) / span, q1 = (b.y - c.y) / span, q2 = (c.y - d.y) / span;
  if (![q0, q1, q2].every(Number.isFinite) || q0 < 0 || q2 < 0) return false;
  if (q1 >= 0) return true;
  const divisor = q0 - 2 * q1 + q2, t = (q0 - q1) / divisor;
  const minimum = (1 - t) ** 2 * q0 + 2 * t * (1 - t) * q1 + t * t * q2;
  return Number.isFinite(divisor) && t > 0 && t < 1 && minimum > 128 * Number.EPSILON * Math.max(1, q0, Math.abs(q1), q2);
}
