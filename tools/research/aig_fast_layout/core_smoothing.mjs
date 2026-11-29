import { along, subtract, bounds, rayBoundary, pointInsideShape, triangleInsideShape } from "./core_curve_geometry.mjs";

const text = point => `${point.x},${point.y}`;
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const cubicControl = (endpoint, control) => ({ x: endpoint.x + (control.x - endpoint.x) * 2 / 3,
  y: endpoint.y + (control.y - endpoint.y) * 2 / 3 });

// Fixed single-quadratic candidates, never a general path search. Acceptance
// requires certified control-hull exclusion, including source/target shapes.
// Exhausted local proof/search limits retain the original corridor geometry.
export function createSmoother(graph, geometry, options, totalTick, queryBox, portalGate) {
  const routeLimit = Symbol("smooth route quota"), searchLimit = Symbol("smooth search quota");
  const stats = { smoothAttempts: 0, smoothCandidates: 0, smoothAccepted: 0,
    smoothRejectedClipping: 0, smoothRejectedCollision: 0, smoothRejectedPortal: 0,
    smoothRejectedBounds: 0, smoothUnprovedDepth: 0, smoothNoControlCandidates: 0,
    smoothProofNodes: 0, smoothProofSubdivisions: 0, smoothHullChecks: 0,
    smoothRouteBudgetFallback: 0, smoothSkippedSearchBudget: 0,
    smoothSearchTruncated: false, smoothSearchTruncatedReason: null, smoothSearchWork: 0,
    smoothSearchWorkLimit: options.maxSmoothWork, smoothRouteWorkLimit: options.maxSmoothRouteWork };
  function tryEdge(logical, source, target) {
    stats.smoothAttempts++;
    if (stats.smoothSearchTruncated) { stats.smoothSkippedSearchBudget++; return null; }
    let routeWork = 0;
    const tick = (amount = 1) => {
      totalTick(amount); routeWork += amount; stats.smoothSearchWork += amount;
      if (stats.smoothSearchWork > options.maxSmoothWork) throw searchLimit;
      if (routeWork > options.maxSmoothRouteWork) throw routeLimit;
    };
    try {
      const startCenter = source.center, endCenter = target.center, middle = midpoint(startCenter, endCenter);
      let numerator = 0, denominator = 0, extremeDeviation = 0, extremeControl = 0;
      for (let i = 1; i + 1 < logical.chain.length; i++) {
        tick();
        const dummy = graph.nodes[logical.chain[i]];
        const t = (dummy.y - startCenter.y) / (endCenter.y - startCenter.y);
        if (!(t > 0 && t < 1)) continue;
        const factor = 2 * t * (1 - t);
        const deviation = dummy.x - (startCenter.x + (endCenter.x - startCenter.x) * t);
        numerator += factor * deviation; denominator += factor * factor;
        if (Math.abs(deviation) > Math.abs(extremeDeviation)) {
          extremeDeviation = deviation; extremeControl = deviation / factor;
        }
      }
      const fitted = denominator ? numerator / denominator : 0;
      const offsets = [...new Set([fitted, extremeControl, fitted * options.smoothWidening,
        extremeControl * options.smoothWidening].filter(value => Number.isFinite(value) && Math.abs(value) > 1e-8))];
      if (!offsets.length || !options.smoothMaxCandidates) { stats.smoothNoControlCandidates++; return null; }
      for (const offset of offsets.slice(0, options.smoothMaxCandidates)) {
        tick(); stats.smoothCandidates++;
        const control = { x: middle.x + offset, y: middle.y };
        const fromSource = subtract(control, startCenter), towardTarget = subtract(endCenter, control);
        const sourceDistance = Math.hypot(fromSource.x, fromSource.y), targetDistance = Math.hypot(towardTarget.x, towardTarget.y);
        if (!(sourceDistance > 0 && targetDistance > 0)) { stats.smoothRejectedClipping++; continue; }
        const out = { x: fromSource.x / sourceDistance, y: fromSource.y / sourceDistance };
        const into = { x: towardTarget.x / targetDistance, y: towardTarget.y / targetDistance };
        const sourceExit = rayBoundary(startCenter, out, source.shapes[0], tick);
        const targetEnter = rayBoundary(endCenter, { x: -into.x, y: -into.y }, target.shapes[0], tick);
        if (sourceExit === null || targetEnter === null || sourceDistance <= sourceExit + options.endpointClearance ||
          targetDistance <= targetEnter + options.arrowLength) { stats.smoothRejectedClipping++; continue; }
        const start = along(startCenter, out, sourceExit + options.endpointClearance);
        const tip = along(endCenter, into, -targetEnter), end = along(tip, into, -options.arrowLength);
        if (portalGate && !portalGate.acceptQuadratic(logical, start, control, end, tick)) { stats.smoothRejectedPortal++; continue; }
        if (!withinCanvas(start, control, end, geometry.bounds)) { stats.smoothRejectedBounds++; continue; }
        const normal = { x: -into.y, y: into.x };
        const arrow = [tip, along(end, normal, options.arrowHalfWidth), along(end, normal, -options.arrowHalfWidth)];
        let arrowBlocked = false;
        for (const node of queryBox(bounds(arrow), tick)) {
          for (const shape of node.shapes) {
            tick();
            if (triangleInsideShape(arrow, shape, tick)) { arrowBlocked = true; break; }
          }
          if (arrowBlocked) break;
        }
        if (arrowBlocked) { stats.smoothRejectedCollision++; continue; }
        const proof = certify(start, control, end, options, queryBox, tick, stats);
        if (proof === "collision") { stats.smoothRejectedCollision++; continue; }
        if (proof === "depth") { stats.smoothUnprovedDepth++; continue; }
        const first = cubicControl(start, control), second = cubicControl(end, control);
        stats.smoothAccepted++;
        return { paths: [`M${text(start)} C${text(first)} ${text(second)} ${text(end)}`],
          arrows: [{ type: "polygon", points: arrow }] };
      }
    } catch (error) {
      if (error === routeLimit) stats.smoothRouteBudgetFallback++;
      else if (error === searchLimit) {
        stats.smoothSearchTruncated = true; stats.smoothSearchTruncatedReason = "maxSmoothWork";
      } else throw error;
    }
    return null;
  }
  return { stats, tryEdge };
}

function certify(start, control, end, options, queryBox, tick, stats) {
  const stack = [{ start, control, end, depth: 0 }];
  while (stack.length) {
    tick(); stats.smoothProofNodes++;
    const part = stack.pop(), hull = [part.start, part.control, part.end], box = bounds(hull);
    let split = box.x1 - box.x0 > options.visibilityCellSize || box.y1 - box.y0 > options.visibilityCellSize;
    if (!split) {
      for (const node of queryBox(box, tick)) {
        for (const shape of node.shapes) {
          tick(); stats.smoothHullChecks++;
          if (!triangleInsideShape(hull, shape, tick)) continue;
          // A point inside proves rejection, never acceptance. The complete
          // curve is accepted only when every surviving hull is disjoint.
          const atMiddle = midpoint(midpoint(part.start, part.control), midpoint(part.control, part.end));
          if ([part.start, atMiddle, part.end].some(point => pointInsideShape(point, shape, tick))) return "collision";
          split = true; break;
        }
        if (split) break;
      }
    }
    if (!split) continue;
    if (part.depth >= options.smoothMaxDepth) return "depth";
    stats.smoothProofSubdivisions++;
    const left = midpoint(part.start, part.control), right = midpoint(part.control, part.end), middle = midpoint(left, right);
    stack.push({ start: middle, control: right, end: part.end, depth: part.depth + 1 },
      { start: part.start, control: left, end: middle, depth: part.depth + 1 });
  }
  return "clear";
}

function withinCanvas(start, control, end, canvas) {
  if (!canvas) return true;
  const values = [start, end];
  for (const axis of ["x", "y"]) {
    const denominator = start[axis] - 2 * control[axis] + end[axis];
    const t = denominator ? (start[axis] - control[axis]) / denominator : 0;
    if (t > 0 && t < 1) values.push({ x: (1 - t) ** 2 * start.x + 2 * t * (1 - t) * control.x + t * t * end.x,
      y: (1 - t) ** 2 * start.y + 2 * t * (1 - t) * control.y + t * t * end.y });
  }
  return values.every(point => point.x >= 0 && point.y >= 0 && point.x <= canvas.width && point.y <= canvas.height);
}
