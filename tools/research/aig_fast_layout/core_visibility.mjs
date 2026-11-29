import { FastLayoutError } from "./core_graph.mjs";
import { along, subtract, bounds, rayBoundary, segmentInsideShape, triangleInsideShape } from "./core_curve_geometry.mjs";
import { createSmoother } from "./core_smoothing.mjs";
import { createPortalGate } from "./core_portals.mjs";
import { createSourceRayIndex } from "./core_source_rays.mjs";
import { createTautRouter } from "./core_taut_routing.mjs";
import { createDotSplineRouter } from "./core_dot_spline_routing.mjs";
import { createDotCorridorGate } from "./core_dot_corridor.mjs";
import { createShapeIndex } from "./core_shape_index.mjs";

// Restricted, independently implemented visibility experiment; not dot's
// spline/funnel router. A single shared spatial index checks exact straight
// segments and arrow interiors against measured shapes, including endpoints.
// No reference paths, no quality-evaluator predicates, and no repair loop.
const pointText = point => `${point.x},${point.y}`;

export function routeVisible(geometry, graph, options, tick) {
  const completeCorridor = options.routingPolicy === "dot-corridor";
  const recheckSourceRays = completeCorridor && options.dotCorridorEndpointPolicy === "dot-box";
  const fallbackRouting = ["visible-taut", "dot-spline", "dot-corridor"].includes(options.routingPolicy);
  const stats = { routingPolicy: options.routingPolicy, visibilityAttempts: 0, visibilityAccepted: 0,
    visibilityAttemptsLong: 0, visibilityAcceptedLong: 0,
    visibilityRejectedClipping: 0, visibilityRejectedPath: 0, visibilityRejectedArrow: 0,
    visibilityRejectedPortal: 0,
    visibilityRejectedSourceRay: 0, visibilityReservedSourceRays: 0,
    visibilitySkippedLong: 0, visibilitySkippedParallel: 0, visibilityIndexBuilds: 0,
    visibilityIndexCells: 0, visibilityQueryCells: 0, visibilityCandidateVisits: 0, visibilityCandidates: 0,
    visibilityCubicSegmentsSaved: 0,
    ...(fallbackRouting ? { visibleTautFallbackAttempts: 0,
      visibleTautFallbackAccepted: 0, visibleTautRouterBuilds: 0 } : {}),
    ...(completeCorridor ? { dotCorridorLegacyTautFallbackAccepted: 0, dotCorridorOriginalFallback: 0 } : {}),
    ...(recheckSourceRays ? { visibilitySourceRayRecheckAttempts: 0,
      visibilitySourceRayRecheckRecovered: 0, visibilitySourceRayRecheckIndexBuilds: 0 } : {}),
    visibilityPolicy: completeCorridor
      ? "Continuous endpoint and rank-gap corridor; certified whole-path spline from its own shortest guide"
      : options.routingPolicy === "dot-spline"
      ? "Portal-constrained direct rays; source-based whole-path cubic fitting with certified taut fallback"
      : options.routingPolicy === "visible-taut"
      ? "Portal-constrained direct rays first; certified row-corridor taut fallback for rejected unique long edges"
      : options.routingPolicy === "taut"
      ? "Row-corridor shortest polylines with locally certified corners; adjacent visible rays"
      : options.routingPolicy === "smooth"
      ? "Portal-constrained direct rays and certified single quadratics; corridor fallback"
      : options.routingPolicy === "visible-all"
      ? "Direct rays across all ranks; exact shape checks; corridor fallback"
      : options.routingPolicy === "visible-portal"
      ? "Portal-constrained direct rays; exact shape checks; corridor fallback"
      : "Direct adjacent-rank rays; exact shape checks; corridor fallback" };
  if (!["visible", "visible-all", "visible-portal", "visible-taut", "dot-spline", "dot-corridor", "smooth", "taut"].includes(options.routingPolicy) || !geometry.nodes.length) return stats;
  const byId = new Map(geometry.nodes.map(node => [node.id, node]));
  const pairs = new Map();
  for (const edge of graph.logicalEdges) {
    tick();
    const key = JSON.stringify([edge.original.source, edge.original.target]);
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }
  const grid = new Map();
  const visitCells = (box, query, visit, charge = tick) => {
    const x0 = Math.floor(box.x0 / options.visibilityCellSize), x1 = Math.floor(box.x1 / options.visibilityCellSize);
    const y0 = Math.floor(box.y0 / options.visibilityCellSize), y1 = Math.floor(box.y1 / options.visibilityCellSize);
    if (![x0, x1, y0, y1].every(Number.isSafeInteger)) throw new FastLayoutError("AIG_FAST_VISIBILITY_INDEX", "Visibility coordinates exceed index range");
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      charge(); stats[query ? "visibilityQueryCells" : "visibilityIndexCells"]++;
      visit(`${x}:${y}`);
    }
  };
  const queryBox = completeCorridor ? createShapeIndex(geometry.nodes, tick) : (box, charge = tick) => {
    const candidates = new Set();
    visitCells(box, true, key => {
      for (const node of grid.get(key) || []) {
        charge(); stats.visibilityCandidateVisits++; candidates.add(node);
      }
    }, charge);
    return candidates;
  };
  for (const node of geometry.nodes) {
    const box = { x0: node.x, x1: node.x + node.width, y0: node.y, y1: node.y + node.height };
    visitCells(box, false, key => {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(node);
    });
  }
  stats.visibilityIndexBuilds++;
  const sourceRays = createSourceRayIndex(geometry, tick);
  stats.visibilityReservedSourceRays = sourceRays.entries;
  let taut = options.routingPolicy === "taut" ? createTautRouter(graph, geometry, options, tick, queryBox, sourceRays) : null;
  const portalGate = completeCorridor ? createDotCorridorGate(graph, geometry, options, tick)
    : ["smooth", "visible-portal", "visible-taut", "dot-spline"].includes(options.routingPolicy) ? createPortalGate(graph, options, tick) : null;
  let spline = null;
  const smoother = options.routingPolicy === "smooth" ? createSmoother(graph, geometry, options, tick, queryBox, portalGate) : null;
  const attemptSmooth = (logical, source, target, index) => {
    if (!smoother || logical.chain.length === 2) return;
    const replacement = smoother.tryEdge(logical, source, target);
    if (replacement) {
      const previous = geometry.edges[index];
      stats.visibilityCubicSegmentsSaved += (previous.paths[0].match(/C/g) || []).length - 1;
      geometry.edges[index] = { ...previous, ...replacement };
    }
  };
  const pendingFallbacks = [];
  const pendingSourceRayRechecks = [], originalFallbacks = new Set();
  const attemptFallback = (logical, source, target, index, deferred = false) => {
    if (completeCorridor && !deferred) { pendingFallbacks.push({ logical, source, target, index }); return; }
    if (!fallbackRouting) { attemptSmooth(logical, source, target, index); return; }
    if (completeCorridor) {
      // This policy builds its guide directly from the continuous corridor.
      // It does not require the old local-corner router to complete first.
      stats.visibleTautFallbackAttempts++;
      const previous = geometry.edges[index], seed = portalGate.prepareEdge(logical);
      let replacement = null;
      if (seed) {
        spline ||= createDotSplineRouter(graph, geometry, options, tick, queryBox, portalGate, sourceRays);
        replacement = spline.tryEdge(logical, previous, seed);
      }
      if (!replacement && logical.chain.length > 2) {
        // Exhausting the new fit must not discard the earlier certified taut
        // route. This fallback has the OLD row-corridor certificate; report it
        // separately instead of claiming the continuous fan corridor passed.
        if (!taut) {
          taut = createTautRouter(graph, geometry, options, tick, queryBox, sourceRays);
          stats.visibleTautRouterBuilds++;
        }
        replacement = taut.tryEdge(logical, previous);
        if (replacement) stats.dotCorridorLegacyTautFallbackAccepted++;
      }
      if (!replacement) {
        stats.dotCorridorOriginalFallback++;
        if (recheckSourceRays) originalFallbacks.add(index);
        return;
      }
      stats.visibilityCubicSegmentsSaved += previous.paths.reduce((count, path) => count + (path.match(/C/g) || []).length, 0) -
        replacement.paths.reduce((count, path) => count + (path.match(/C/g) || []).length, 0);
      geometry.edges[index] = { ...previous, ...replacement };
      stats.visibleTautFallbackAccepted++;
      return;
    }
    if (logical.chain.length === 2) return;
    // The successful direct path pays no taut preprocessing or search cost.
    // A single lazy router shares the already constructed shape/stem indexes.
    if (!taut) {
      taut = createTautRouter(graph, geometry, options, tick, queryBox, sourceRays);
      stats.visibleTautRouterBuilds++;
    }
    stats.visibleTautFallbackAttempts++;
    const previous = geometry.edges[index], candidate = taut.tryEdge(logical, previous,
      { includeSplineSeed: options.routingPolicy === "dot-spline" });
    if (!candidate) return;
    const { splineSeed, ...safeFallback } = candidate;
    let replacement = safeFallback;
    if (splineSeed) {
      spline ||= createDotSplineRouter(graph, geometry, options, tick, queryBox, portalGate, sourceRays);
      replacement = spline.tryEdge(logical, previous, splineSeed) || safeFallback;
    }
    stats.visibilityCubicSegmentsSaved += previous.paths.reduce((count, path) => count + (path.match(/C/g) || []).length, 0) -
      replacement.paths.reduce((count, path) => count + (path.match(/C/g) || []).length, 0);
    geometry.edges[index] = { ...previous, ...replacement };
    stats.visibleTautFallbackAccepted++;
  };
  const attemptDirect = (logical, source, target, index, rays = sourceRays, recheck = false) => {
    const long = logical.chain.length !== 2;
    const reject = (counter, fallback = true) => {
      if (!recheck) {
        stats[counter]++;
        if (fallback) attemptFallback(logical, source, target, index);
      }
      return false;
    };
    const vector = subtract(target.center, source.center), distance = Math.hypot(vector.x, vector.y);
    if (!(distance > 0)) return reject('visibilityRejectedClipping', fallbackRouting);
    const direction = { x: vector.x / distance, y: vector.y / distance };
    const exit = rayBoundary(source.center, direction, source.shapes[0], tick);
    const enter = rayBoundary(target.center, { x: -direction.x, y: -direction.y }, target.shapes[0], tick);
    if (exit === null || enter === null || exit + enter + options.arrowLength + options.endpointClearance >= distance) {
      return reject('visibilityRejectedClipping');
    }
    const start = along(source.center, direction, exit + options.endpointClearance);
    const tip = along(target.center, direction, -enter);
    const base = along(tip, direction, -options.arrowLength);
    if (rays.blocks(source.id, logical.original.id, start, base)) {
      if (recheckSourceRays && !recheck) pendingSourceRayRechecks.push({ logical, source, target, index });
      return reject('visibilityRejectedSourceRay');
    }
    if ((long || completeCorridor) && portalGate &&
      (completeCorridor && !portalGate.prepareEdge(logical, { start, tip }) ||
        !portalGate.acceptLine(logical, start, completeCorridor ? tip : base))) {
      return reject('visibilityRejectedPortal');
    }
    const normal = { x: -direction.y, y: direction.x };
    const triangle = [tip, along(base, normal, options.arrowHalfWidth), along(base, normal, -options.arrowHalfWidth)];
    const candidates = new Set(), queried = new Set();
    const collect = key => {
      if (queried.has(key)) return;
      queried.add(key);
      for (const node of grid.get(key) || []) {
        tick(); stats.visibilityCandidateVisits++; candidates.add(node);
      }
    };
    // Narrow boxes along the segment cover every traversed cell with work
    // proportional to line length, not a long diagonal's bounding-box area.
    // Each piece spans at most one cell width on each axis. Repeated cells are
    // visited once for candidate collection; shape predicates remain decisive.
    const extent = Math.max(Math.abs(base.x - start.x), Math.abs(base.y - start.y));
    const steps = Math.max(1, Math.ceil(extent / options.visibilityCellSize));
    if (!Number.isSafeInteger(steps)) throw new FastLayoutError("AIG_FAST_VISIBILITY_INDEX", "Visibility segment exceeds index range", { steps });
    let previous = start;
    for (let step = 1; step <= steps; step++) {
      tick();
      const point = step === steps ? base : { x: start.x + (base.x - start.x) * step / steps,
        y: start.y + (base.y - start.y) * step / steps };
      visitCells(bounds([previous, point]), true, collect); previous = point;
    }
    visitCells(bounds(triangle), true, collect);
    let pathBlocked = false, arrowBlocked = false;
    for (const node of candidates) {
      tick(); stats.visibilityCandidates++;
      for (const shape of node.shapes) {
        tick();
        if (segmentInsideShape(start, base, shape, tick)) { pathBlocked = true; break; }
        if (triangleInsideShape(triangle, shape, tick)) { arrowBlocked = true; break; }
      }
      if (pathBlocked || arrowBlocked) break;
    }
    if (pathBlocked) return reject('visibilityRejectedPath');
    if (arrowBlocked) return reject('visibilityRejectedArrow');
    // Repeated endpoint controls give an exactly collinear cubic, including
    // after serialization. Full numeric precision avoids quantizing a clipped
    // tip toward an obstacle. Its geometric locus is the checked segment.
    const path = `M${pointText(start)} C${pointText(start)} ${pointText(base)} ${pointText(base)}`;
    const edge = geometry.edges[index];
    stats.visibilityCubicSegmentsSaved += (edge.paths[0].match(/C/g) || []).length - 1;
    geometry.edges[index] = { ...edge, paths: [path], arrows: [{ type: "polygon", points: triangle }] };
    stats.visibilityAccepted++;
    if (long) stats.visibilityAcceptedLong++;
    return true;
  };
  for (let index = 0; index < graph.logicalEdges.length; index++) {
    tick();
    const logical = graph.logicalEdges[index];
    const long = logical.chain.length !== 2;
    if (long && options.routingPolicy === "visible") { stats.visibilitySkippedLong++; continue; }
    const pair = JSON.stringify([logical.original.source, logical.original.target]);
    if (pairs.get(pair) > 1) { stats.visibilitySkippedParallel++; continue; }
    if (options.routingPolicy === "taut" && long) {
      const previous = geometry.edges[index], replacement = taut.tryEdge(logical, previous);
      if (replacement) {
        stats.visibilityCubicSegmentsSaved += (previous.paths[0].match(/C/g) || []).length -
          replacement.paths.reduce((count, path) => count + (path.match(/C/g) || []).length, 0);
        geometry.edges[index] = { ...previous, ...replacement };
      }
      continue;
    }
    stats.visibilityAttempts++;
    if (long) stats.visibilityAttemptsLong++;
    attemptDirect(logical, byId.get(logical.original.source), byId.get(logical.original.target), index);
  }
  // Finish inexpensive direct certificates for the entire graph before any
  // whole-path fit can consume the shared corridor search allowance.
  for (const pending of pendingFallbacks) attemptFallback(pending.logical, pending.source, pending.target, pending.index, true);
  const rechecks = pendingSourceRayRechecks.filter(pending => originalFallbacks.has(pending.index));
  if (rechecks.length) {
    // Rebuild ONCE from the completed first pass. Changed sibling paths no
    // longer reserve obsolete stems, but every retained stem stays reserved.
    // Rechecks share this frozen index: they cannot release one another's
    // reservations or trigger another fallback/fit/retry round. A recovered
    // direct line still proves its complete portal, node and arrow clearance.
    const firstPassRays = createSourceRayIndex(geometry, tick);
    stats.visibilitySourceRayRecheckIndexBuilds++;
    for (const pending of rechecks) {
      tick(); stats.visibilitySourceRayRecheckAttempts++;
      if (attemptDirect(pending.logical, pending.source, pending.target, pending.index, firstPassRays, true)) {
        stats.visibilitySourceRayRecheckRecovered++;
        stats.dotCorridorOriginalFallback--;
      }
    }
  }
  return { ...stats, ...(smoother?.stats || {}), ...(taut?.stats || {}), ...(spline?.stats || {}),
    ...(completeCorridor ? portalGate.stats : {}) };
}

