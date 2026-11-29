import { FastLayoutError } from "./core_graph.mjs";
import { createDotSplineFitter } from "./core_dot_spline.mjs";
import { bounds, pointInsideShape, triangleInsideShape } from "./core_curve_geometry.mjs";
import { clipDotSplineEndpoints } from "./core_dot_endpoint_clipping.mjs";

const finitePoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const same = (a, b) => a.x === b.x && a.y === b.y;
const mix = (a, b, t) => ({ x: (1 - t) * a.x + t * b.x, y: (1 - t) * a.y + t * b.y });
const pointsOf = c => [c.start, c.first, c.second, c.end];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const text = p => `${p.x},${p.y}`;
const triangles = [[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]];
function invalid(message, diagnostic = {}) { throw new FastLayoutError("AIG_FAST_DOT_SPLINE_ROUTE_INPUT", message, diagnostic); }

function split(cubic, t) {
  const a = mix(cubic.start, cubic.first, t), b = mix(cubic.first, cubic.second, t), c = mix(cubic.second, cubic.end, t);
  const d = mix(a, b, t), e = mix(b, c, t), middle = mix(d, e, t);
  return [{ start: cubic.start, first: a, second: d, end: middle },
    { start: middle, first: e, second: c, end: cubic.end }];
}

/** Exact de Casteljau prefix, with a fixed signed bracket search for the
 * arrow's chord length. Distance need not be monotone along the whole cubic:
 * every update retains one outside and one inside endpoint of the bracket.
 * Graphviz common/arrows.c:285 arrowEndClip backs up when a final segment is
 * shorter than the arrow. Our corridor-only extension scans the bounded route
 * back to an outside endpoint, splitting that ACTUAL cubic. It never replaces
 * its endpoint with the tip. The caller must prove the new arrow chord, wings
 * and retained curves together before committing. Legacy trimming is retained.
 */
export function trimDotSplineArrow(cubics, length, charge, allowMultipleSegments = false) {
  charge();
  if (!Array.isArray(cubics) || !cubics.length || !Number.isFinite(length) || length <= 0) return null;
  let index = cubics.length - 1, last = cubics[index];
  const tip = last?.end;
  if (!pointsOf(last || {}).every(finitePoint)) return null;
  while (!(distance(last.start, tip) > length)) {
    if (!allowMultipleSegments || !index) return null;
    charge(); const next = last; last = cubics[--index];
    if (!pointsOf(last || {}).every(finitePoint) || !same(last.end, next.start)) return null;
  }
  let low = 0, high = 1;
  for (let step = 0; step < 48; step++) {
    charge(); const middle = (low + high) / 2, point = split(last, middle)[0].end;
    const span = distance(point, tip);
    if (!Number.isFinite(span)) return null;
    if (span >= length) low = middle; else high = middle;
  }
  if (!(low > 0 && low < 1)) return null;
  const prefix = split(last, low)[0], base = prefix.end, arrowLength = distance(base, tip);
  if (!(arrowLength >= length) || !Number.isFinite(arrowLength)) return null;
  const direction = { x: (tip.x - base.x) / arrowLength, y: (tip.y - base.y) / arrowLength };
  // A backward endpoint derivative must not produce an arrow-facing cusp.
  const previous = [prefix.second, prefix.first, prefix.start].find(point => !same(point, base));
  if (!previous || !((base.x - previous.x) * direction.x + (base.y - previous.y) * direction.y > 0)) return null;
  charge(cubics.length);
  return { cubics: [...cubics.slice(0, index), prefix], tip, base, direction, arrowLength,
    removedTerminalCubics: cubics.length - index - 1 };
}

/** Fit candidate-owned guides, then prove the final geometry. Seed points are
 * soft guidance, never a safety certificate. The existing source anchor and
 * target arrow tip remain fixed for dot-spline. The dot-corridor caller may
 * supply jointly derived shape anchors. No incident node is exempt.
 * The caller alone commits returned paths/arrows to its working geometry. */
export function createDotSplineRouter(graph, geometry, options, totalTick, queryBox, portalGate, sourceRays) {
  for (const key of ["maxDotSplineRouteWork", "maxDotSplineWork"]) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) invalid(`Invalid ${key}`);
  }
  if (!Number.isSafeInteger(options.dotSplineProofDepth) || options.dotSplineProofDepth < 1 || options.dotSplineProofDepth > 16 ||
    ![options.visibilityCellSize, options.arrowLength, options.arrowHalfWidth].every(value => Number.isFinite(value) && value > 0) ||
    !Array.isArray(geometry?.nodes) || ![geometry.bounds?.width, geometry.bounds?.height].every(value => Number.isFinite(value) && value > 0) ||
    typeof totalTick !== "function" || typeof queryBox !== "function" || typeof portalGate?.acceptCubic !== "function" ||
    typeof portalGate?.acceptCubicPath !== "function" || typeof sourceRays?.blocks !== "function") {
    invalid("Spline routing requires normalized limits, a finite canvas and shared shape/portal/source-ray certificates");
  }
  const byId = new Map();
  for (const node of geometry.nodes) {
    totalTick();
    if (!node || typeof node.id !== "string" || byId.has(node.id) || !Array.isArray(node.shapes) || !node.shapes.length) invalid("Invalid spline shape identity");
    byId.set(node.id, node);
  }
  const routeQuota = Symbol("dot spline adapter route quota"), searchQuota = Symbol("dot spline adapter search quota");
  const stats = { dotSplineAttempts: 0, dotSplineAccepted: 0, dotSplineAcceptedCubics: 0,
    dotSplineRejectedSeed: 0, dotSplineRejectedFit: 0, dotSplineRejectedTrim: 0,
    dotSplineRejectedPortal: 0, dotSplineRejectedArrow: 0, dotSplineRejectedBounds: 0,
    dotSplineRejectedShape: 0, dotSplineRejectedSourceRay: 0, dotSplineUnprovedDepth: 0,
    dotSplineClippedEndpoints: 0, dotSplineRejectedEndpointClip: 0, dotSplineRemovedTerminalCubics: 0, dotSplineAlignedSections: 0,
    dotSplineProofNodes: 0, dotSplineProofSplits: 0, dotSplineHullChecks: 0,
    dotSplineRouteBudgetFallback: 0, dotSplineSkippedSearchBudget: 0,
    dotSplineSearchTruncated: false, dotSplineSearchTruncatedReason: null,
    dotSplineSearchWork: 0, dotSplineSearchWorkLimit: options.maxDotSplineWork,
    dotSplineRouteWorkLimit: options.maxDotSplineRouteWork, dotSplineFallbackExamples: [], dotSplineFitterStats: {},
    dotSplinePolicy: "Candidate polyline fit; complete portal/shape/source-ray certificates; exact terminal split and reoriented arrow; preserve prior route on rejection",
    dotSplineEndpointPolicy: options.routingPolicy === 'dot-corridor'
      ? options.dotCorridorEndpointPolicy === 'dot-box'
        ? 'Per-edge Graphviz center-port half boxes; fit then shape clip; complete incident-shape certificate'
        : 'Candidate center-fan shape anchors; complete incident-shape certificate'
      : "Preserve existing source anchor and target arrow tip; no general endpoint curve clipping" };
  // A certificate belongs to this exact immutable cubic and route only.
  let certified = new WeakSet();
  let fittingCenters = false;
  const within = point => finitePoint(point) && point.x >= 0 && point.y >= 0 && point.x <= geometry.bounds.width && point.y <= geometry.bounds.height;
  const reject = (reason, id) => {
    stats[reason]++;
    if (stats.dotSplineFallbackExamples.length < 12) stats.dotSplineFallbackExamples.push({ edgeId: id, reason });
    return null;
  };

  function tryEdge(logical, oldEdge, seed) {
    stats.dotSplineAttempts++;
    if (stats.dotSplineSearchTruncated) { stats.dotSplineSkippedSearchBudget++; return null; }
    let work = 0, fitter;
    certified = new WeakSet();
    fittingCenters = options.routingPolicy === 'dot-corridor' && seed?.endpointClip === true;
    const charge = (amount = 1) => {
      if (!Number.isSafeInteger(amount) || amount < 0) invalid("Invalid spline adapter work charge");
      totalTick(amount); work += amount; stats.dotSplineSearchWork += amount;
      if (stats.dotSplineSearchWork > options.maxDotSplineWork) throw searchQuota;
      if (work > options.maxDotSplineRouteWork) throw routeQuota;
    };
    const id = logical?.original?.id;
    try {
      charge();
      if (typeof id !== "string" || oldEdge?.id !== id || oldEdge.source !== logical.original.source || oldEdge.target !== logical.original.target ||
        !byId.has(oldEdge.source) || !byId.has(oldEdge.target)) invalid("Spline logical/geometry identity mismatch", { edgeId: id });
      if (!Array.isArray(seed?.points) || seed.points.length < 2 || seed.points.length > options.dotSplineMaxInputPoints ||
        !Array.isArray(oldEdge.paths) || oldEdge.paths.length !== 1 || typeof oldEdge.paths[0] !== "string" ||
        !Array.isArray(oldEdge.arrows) || oldEdge.arrows.length !== 1 || oldEdge.arrows[0].type !== "polygon" ||
        oldEdge.arrows[0].points?.length !== 3) return reject("dotSplineRejectedSeed", id);
      charge(Math.ceil(oldEdge.paths[0].length / 32));
      const number = "([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)";
      const prefix = new RegExp(`^\\s*M\\s*${number}\\s*,?\\s*${number}(?=\\s|,|C)`).exec(oldEdge.paths[0]);
      if (!prefix) return reject("dotSplineRejectedSeed", id);
      // Only the continuous-corridor policy may reattach a route. The full
      // corridor and incident shapes still certify the returned endpoints.
      const newAnchors = options.routingPolicy === "dot-corridor" ? seed.anchors : null;
      let sourceAnchor = newAnchors?.start ?? { x: Number(prefix[1]), y: Number(prefix[2]) },
        tip = newAnchors?.tip ?? oldEdge.arrows[0].points[0];
      for (const point of seed.points) { charge(); if (!finitePoint(point)) return reject("dotSplineRejectedSeed", id); }
      if (!finitePoint(sourceAnchor) || !finitePoint(tip) || !same(seed.points[0], sourceAnchor) || !same(seed.points.at(-1), tip)) {
        return reject("dotSplineRejectedSeed", id);
      }
      // Fitter owns no shared routing state. Its charged callback includes every
      // fitting operation and every nested certificate in this adapter's quota.
      fitter = createDotSplineFitter(options, charge);
      const fitRequest = { edgeId: id, points: seed.points,
        startTangent: options.routingPolicy === "dot-corridor" ? seed.startTangent ?? { x: 0, y: 0 } : { x: 0, y: 0 },
        endTangent: options.routingPolicy === "dot-corridor" ? seed.endTangent ?? { x: 0, y: 0 } : { x: 0, y: 0 },
        acceptCubic: (cubic, paid) => acceptCubic(logical, oldEdge, cubic, paid),
        acceptPath: (cubics, paid) => {
          if (!same(cubics[0].start, sourceAnchor) || !same(cubics.at(-1).end, tip) || !portalGate.acceptCubicPath(logical, cubics, paid)) {
            stats.dotSplineRejectedPortal++; return false;
          }
          return true; // Every full cubic already passed the shape certificate.
        } };
      let accepted;
      if(options.routingPolicy==='dot-corridor'&&options.dotSplineStraightPolicy==='aligned'&&seed.sections) {
        if(!Array.isArray(seed.sections)||seed.sections.length>options.dotSplineMaxInputPoints)return reject('dotSplineRejectedSeed',id);
        const combined=[];let cursor=sourceAnchor;
        for(const section of seed.sections) {
          charge();
          if(!Array.isArray(section.points)||section.points.length<2||!same(section.points[0],cursor))return reject('dotSplineRejectedSeed',id);
          const end=section.points.at(-1);
          if(section.straight) {
            if(!finitePoint(end)||cursor.x!==end.x||!(cursor.y>end.y))return reject('dotSplineRejectedSeed',id);
            const cubic=Object.freeze({start:Object.freeze({...cursor}),first:Object.freeze({...cursor}),second:Object.freeze({...end}),end:Object.freeze({...end})});
            if(!acceptCubic(logical,oldEdge,cubic,charge))return reject('dotSplineRejectedFit',id);
            combined.push(cubic);
          } else {
            const part=fitter.fit({...fitRequest,points:section.points,startTangent:section.startTangent,endTangent:section.endTangent,
              acceptPath:()=>true}); // Final combined path gets the full span/continuity certificate below.
            if(!part)return reject('dotSplineRejectedFit',id);
            charge(part.cubics.length);combined.push(...part.cubics);
          }
          if(combined.length>options.dotSplineMaxSegments)return reject('dotSplineRejectedFit',id);
          cursor=end;
        }
        if(!same(cursor,tip)||!fitRequest.acceptPath(combined,charge))return reject('dotSplineRejectedFit',id);
        stats.dotSplineAlignedSections+=seed.sections.filter(s=>s.straight).length;
        accepted={cubics:combined};
      } else accepted=fitter.fit(fitRequest);
      if (!accepted) return reject("dotSplineRejectedFit", id);
      let route = accepted.cubics;
      if (fittingCenters) {
        route = clipDotSplineEndpoints(route, byId.get(oldEdge.source).shapes[0], byId.get(oldEdge.target).shapes[0], options.endpointClearance, charge);
        if (!route) return reject('dotSplineRejectedEndpointClip', id);
        sourceAnchor = route[0].start; tip = route.at(-1).end;
        fittingCenters = false; certified = new WeakSet();
        if (!portalGate.prepareEdge(logical, { start: sourceAnchor, tip }, charge)) return reject('dotSplineRejectedPortal', id);
        stats.dotSplineClippedEndpoints++;
      }
      const trimmed = trimDotSplineArrow(route, options.arrowLength, charge, options.routingPolicy === 'dot-corridor');
      if (!trimmed) return reject("dotSplineRejectedTrim", id);
      const { base, direction } = trimmed, normal = { x: -direction.y, y: direction.x };
      const arrow = [tip, { x: base.x + normal.x * options.arrowHalfWidth, y: base.y + normal.y * options.arrowHalfWidth },
        { x: base.x - normal.x * options.arrowHalfWidth, y: base.y - normal.y * options.arrowHalfWidth }];
      if (!arrow.every(within)) return reject("dotSplineRejectedBounds", id);
      for (const node of queryBox(bounds(arrow), charge)) for (const shape of node.shapes) {
        charge(); stats.dotSplineHullChecks++;
        if (triangleInsideShape(arrow, shape, charge)) return reject("dotSplineRejectedArrow", id);
      }
      const arrowCenterline = { start: base, first: base, second: tip, end: tip };
      const complete = [...trimmed.cubics, arrowCenterline]; charge(complete.length);
      if (!portalGate.acceptCubicPath(logical, complete, charge)) return reject("dotSplineRejectedPortal", id);
      for (const cubic of complete) if (!acceptCubic(logical, oldEdge, cubic, charge)) return null;
      let path = `M${text(trimmed.cubics[0].start)}`;
      for (const cubic of trimmed.cubics) { charge(); path += ` C${text(cubic.first)} ${text(cubic.second)} ${text(cubic.end)}`; }
      stats.dotSplineAccepted++; stats.dotSplineAcceptedCubics += trimmed.cubics.length;
      stats.dotSplineRemovedTerminalCubics += trimmed.removedTerminalCubics;
      return { paths: [path], arrows: [{ type: "polygon", points: arrow }] };
    } catch (error) {
      if (error === routeQuota) return reject("dotSplineRouteBudgetFallback", id);
      if (error === searchQuota) { stats.dotSplineSearchTruncated = true; stats.dotSplineSearchTruncatedReason = "maxDotSplineWork"; return null; }
      throw error;
    } finally {
      if (fitter) for (const [key, value] of Object.entries(fitter.stats)) {
        // Nested fitter work includes callback charges and is a subset of the
        // authoritative adapter total; do not add it to top-level work again.
        if (typeof value === "number" && !key.endsWith("Limit")) stats.dotSplineFitterStats[key] = (stats.dotSplineFitterStats[key] || 0) + value;
      }
    }
  }

  function acceptCubic(logical, oldEdge, cubic, charge) {
    charge(); if (options.routingPolicy === 'dot-corridor' && certified.has(cubic)) return true;
    const points = pointsOf(cubic);
    if (!points.every(within)) { stats.dotSplineRejectedBounds++; return false; }
    if (!portalGate.acceptCubic(logical, ...points, charge)) { stats.dotSplineRejectedPortal++; return false; }
    if (blockedCollinear(oldEdge, points, charge)) { stats.dotSplineRejectedSourceRay++; return false; }
    const pending = [{ cubic, depth: 0 }];
    while (pending.length) {
      charge(); stats.dotSplineProofNodes++;
      const part = pending.pop(), controls = pointsOf(part.cubic), box = bounds(controls);
      let subdivide = options.routingPolicy !== 'dot-corridor' &&
        (box.x1 - box.x0 > options.visibilityCellSize || box.y1 - box.y0 > options.visibilityCellSize);
      if (!subdivide) for (const node of queryBox(box, charge)) {
        // Center-port fitting intentionally starts inside its two incident
        // nodes. Exact clipping runs before final certification, which exempts
        // NO node; this temporary permission is never a final route proof.
        if (fittingCenters && (node.id === oldEdge.source || node.id === oldEdge.target)) continue;
        for (const shape of node.shapes) {
          charge(); let intersects = false;
          // Every point in a four-point convex hull belongs to a triangle of
          // three of its vertices. Testing all four triples also handles
          // crossed control polygons and degenerate/collinear hulls safely.
          for (const triple of triangles) {
            charge(); stats.dotSplineHullChecks++;
            if (triangleInsideShape(triple.map(index => controls[index]), shape, charge)) { intersects = true; break; }
          }
          if (!intersects) continue;
          const middle = split(part.cubic, 0.5)[0].end;
          // These points may prove rejection, never acceptance. Only disjoint
          // complete control hulls certify an entire curve interval.
          if ([part.cubic.start, middle, part.cubic.end].some(point => pointInsideShape(point, shape, charge))) {
            stats.dotSplineRejectedShape++; return false;
          }
          subdivide = true; break;
        }
        if (subdivide) break;
      }
      if (!subdivide) continue;
      if (part.depth >= options.dotSplineProofDepth) { stats.dotSplineUnprovedDepth++; return false; }
      stats.dotSplineProofSplits++;
      const [left, right] = split(part.cubic, 0.5);
      pending.push({ cubic: right, depth: part.depth + 1 }, { cubic: left, depth: part.depth + 1 });
    }
    if (options.routingPolicy === 'dot-corridor') certified.add(cubic);
    return true;
  }

  function blockedCollinear(edge, controls, charge) {
    charge(); const start = controls[0], end = controls[3], length = distance(start, end);
    if (!(length > 0) || !Number.isFinite(length)) return true;
    const direction = { x: (end.x - start.x) / length, y: (end.y - start.y) / length };
    const tolerance = 32 * Number.EPSILON * Math.max(1, ...controls.flatMap(point => [Math.abs(point.x), Math.abs(point.y)]));
    let low = 0, high = length;
    for (const point of controls) {
      charge(); const x = point.x - start.x, y = point.y - start.y;
      // A noncollinear polynomial cannot share a nonzero interval with a
      // straight reserved stem. Do not test its chord as though it were its
      // curve. Numeric ambiguity near collinearity is conservatively reserved.
      if (Math.abs(x * direction.y - y * direction.x) > tolerance) return false;
      const projection = x * direction.x + y * direction.y;
      low = Math.min(low, projection); high = Math.max(high, projection);
    }
    const first = { x: start.x + low * direction.x, y: start.y + low * direction.y };
    const last = { x: start.x + high * direction.x, y: start.y + high * direction.y };
    return sourceRays.blocks(edge.source, edge.id, first, last, charge) || sourceRays.blocks(edge.source, edge.id, last, first, charge);
  }
  return { stats, tryEdge };
}
