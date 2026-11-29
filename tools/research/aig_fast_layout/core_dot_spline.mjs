/*
 * Source-adapted spline construction from Graphviz 16.1.0:
 * lib/pathplan/route.c: Proutespline, reallyroutespline, mkspline, splinefits.
 * Copyright (c) 2011 AT&T Intellectual Property. All rights reserved.
 * This adaptation is made available under the Eclipse Public License v2.0.
 * See vendor/graphviz/GRAPHVIZ-LICENSE.txt and
 * https://gitlab.com/graphviz/graphviz/-/blob/e41c710710be080ad37af1b51c6e2f8beffa9ee5/lib/pathplan/route.c
 *
 * Scope: chord-length fitting, source handle trials, maximum-error subdivision
 * and shared split tangents. This is NOT the upstream polygon/barrier solver.
 * Mandatory caller certificates replace splineisinside; in particular, we do
 * not ignore near-vertex intersections or force an unproved two-point chord.
 * No Graphviz coordinates or reference curves are consumed by this module.
 */
import { FastLayoutError } from './core_graph.mjs';

export const DOT_SPLINE_DEFAULTS = Object.freeze({ maxDotSplineRouteWork: 200000,
  maxDotSplineWork: 3000000, dotSplineMaxSegments: 64, dotSplineMaxDepth: 32,
  dotSplineMaxInputPoints: 4096 });
const SOURCE_COMMIT = 'e41c710710be080ad37af1b51c6e2f8beffa9ee5';
// splinefits starts at 4, halves while a > .01, then tries exactly zero.
const HANDLE_SCALES = Object.freeze([4, 2, 1, .5, .25, .125, .0625, .03125, .015625, .0078125, 0]);
const finitePoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const same = (a, b) => a.x === b.x && a.y === b.y;
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const scale = (p, s) => ({ x: p.x * s, y: p.y * s });
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const dot = (a, b) => a.x * b.x + a.y * b.y;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const immutablePoint = p => Object.freeze({ x: p.x, y: p.y });
const cubic = (start, first, second, end) => Object.freeze({ start: immutablePoint(start),
  first: immutablePoint(first), second: immutablePoint(second), end: immutablePoint(end) });
function invalid(message, context = {}) { throw new FastLayoutError('AIG_FAST_DOT_SPLINE_INPUT', message, context); }

/** Both endpoint vectors point FORWARD along the route. Zero denotes a free
 * endpoint, as in common/routespl.c when a port is not constrained. Callbacks
 * receive immutable candidates and the charged work callback. They MUST return
 * a boolean synchronously; all original exceptions propagate unchanged.
 *
 * acceptCubic proves each proposed segment (including partial portal spans).
 * acceptPath proves the completed route, including clipping, attachment, arrow,
 * source-ray and complete portal coverage at the owning integration boundary.
 * This module never commits geometry and returns null on a bounded soft failure.
 */
export function createDotSplineFitter(requested = {}, totalTick = () => {}) {
  const options = { ...DOT_SPLINE_DEFAULTS, ...requested };
  for (const key of Object.keys(DOT_SPLINE_DEFAULTS)) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) invalid(`Invalid ${key}`, { key });
  }
  if (typeof totalTick !== 'function') invalid('Spline work callback is required');
  const routeQuota = Symbol('dot spline route quota'), searchQuota = Symbol('dot spline search quota');
  const stats = { dotSplineAttempts: 0, dotSplineAccepted: 0, dotSplineFitNodes: 0,
    dotSplineHandleTrials: 0, dotSplineSplits: 0, dotSplineShortcutRejects: 0,
    dotSplineCubicRejects: 0, dotSplinePathRejects: 0, dotSplineTerminalRejects: 0,
    dotSplineInputLimitFallback: 0, dotSplineSegmentLimitFallback: 0, dotSplineDepthLimitFallback: 0,
    dotSplineNumericFallback: 0, dotSplineDegenerateFallback: 0, dotSplineRouteBudgetFallback: 0,
    dotSplineSkippedSearchBudget: 0, dotSplineAcceptedCubics: 0, dotSplineDuplicatePoints: 0,
    dotSplineSearchTruncated: false, dotSplineSearchTruncatedReason: null,
    dotSplineSearchWork: 0, dotSplineSearchWorkLimit: options.maxDotSplineWork,
    dotSplineRouteWorkLimit: options.maxDotSplineRouteWork, dotSplineFallbackExamples: [],
    dotSplineSourceCommit: SOURCE_COMMIT,
    dotSplinePolicy: 'Graphviz chord-length least-squares, 4-to-zero handle trials and maximum-error split; mandatory full certificates, no forced acceptance' };
  const reject = (name, edgeId) => {
    stats[name]++;
    if (stats.dotSplineFallbackExamples.length < 12) stats.dotSplineFallbackExamples.push({ edgeId: typeof edgeId === 'string' ? edgeId : null, reason: name });
    return null;
  };

  function fit(request) {
    stats.dotSplineAttempts++;
    if (stats.dotSplineSearchTruncated) { stats.dotSplineSkippedSearchBudget++; return null; }
    let work = 0, splits = 0, trials = 0;
    const charge = (amount = 1) => {
      if (!Number.isSafeInteger(amount) || amount < 0) invalid('Invalid spline work charge');
      totalTick(amount); // A hard owning-job exception always wins over soft quota.
      work += amount; stats.dotSplineSearchWork += amount;
      if (!Number.isSafeInteger(work) || !Number.isSafeInteger(stats.dotSplineSearchWork)) invalid('Spline work arithmetic overflow');
      if (stats.dotSplineSearchWork > options.maxDotSplineWork) throw searchQuota;
      if (work > options.maxDotSplineRouteWork) throw routeQuota;
    };
    const edgeId = request?.edgeId;
    try {
      charge();
      if (!request || !Array.isArray(request.points) || request.points.length < 2 ||
        typeof request.acceptCubic !== 'function' || typeof request.acceptPath !== 'function') {
        invalid('Spline requires a polyline and both segment and complete-path certificates', { edgeId });
      }
      if (request.points.length > options.dotSplineMaxInputPoints) return reject('dotSplineInputLimitFallback', edgeId);
      const points = [];
      for (const p of request.points) {
        charge();
        if (!finitePoint(p)) invalid('Spline point must be finite', { edgeId });
        if (points.length && same(p, points.at(-1))) { stats.dotSplineDuplicatePoints++; continue; }
        points.push({ x: p.x, y: p.y });
      }
      if (points.length < 2) return reject('dotSplineDegenerateFallback', edgeId);
      const initial = request.startTangent ?? { x: 0, y: 0 }, final = request.endTangent ?? { x: 0, y: 0 };
      if (!finitePoint(initial) || !finitePoint(final)) invalid('Spline endpoint tangent must be finite', { edgeId });
      const firstTangent = normalize(initial), lastTangent = normalize(final);
      if (!finitePoint(firstTangent) || !finitePoint(lastTangent)) return reject('dotSplineNumericFallback', edgeId);
      const pending = [{ low: 0, high: points.length - 1, startTangent: firstTangent, endTangent: lastTangent, depth: 0 }];
      const output = [];
      while (pending.length) {
        charge(); stats.dotSplineFitNodes++;
        // Each unresolved interval will need at least one output cubic.
        if (output.length + pending.length > options.dotSplineMaxSegments) return reject('dotSplineSegmentLimitFallback', edgeId);
        const item = pending.pop(), { low, high, startTangent, endTangent, depth } = item;
        const fitted = makeSpline(points, low, high, startTangent, endTangent, charge);
        if (!fitted) return reject('dotSplineNumericFallback', edgeId);
        let accepted = null;
        for (const factor of HANDLE_SCALES) {
          charge(); trials++; stats.dotSplineHandleTrials++;
          const candidate = cubic(points[low], add(points[low], scale(fitted.firstVector, factor / 3)),
            sub(points[high], scale(fitted.lastVector, factor / 3)), points[high]);
          if (![candidate.start, candidate.first, candidate.second, candidate.end].every(finitePoint)) return reject('dotSplineNumericFallback', edgeId);
          if (factor === HANDLE_SCALES[0]) {
            const polygonLength = distance(candidate.start, candidate.first) + distance(candidate.first, candidate.second) + distance(candidate.second, candidate.end);
            if (!Number.isFinite(polygonLength)) return reject('dotSplineNumericFallback', edgeId);
            // Source shortcut guard uses CONTROL-POLYGON length, not the curve
            // length. Exact caller certificates remain authoritative afterwards.
            if (polygonLength < fitted.polylineLength - .001) { stats.dotSplineShortcutRejects++; break; }
          }
          const valid = request.acceptCubic(candidate, charge);
          if (typeof valid !== 'boolean') invalid('Spline segment certificate must return a boolean', { edgeId });
          if (valid) { accepted = candidate; break; }
          stats.dotSplineCubicRejects++;
        }
        if (accepted) { output.push(accepted); continue; }
        if (high - low === 1) return reject('dotSplineTerminalRejects', edgeId);
        if (depth >= options.dotSplineMaxDepth) return reject('dotSplineDepthLimitFallback', edgeId);
        // Upstream chooses the first strictly greatest error at the ORIGINAL
        // factor-1 fit (not the last rejected/shrunken candidate).
        const first = add(points[low], scale(fitted.firstVector, 1 / 3));
        const second = sub(points[high], scale(fitted.lastVector, 1 / 3));
        let maximum = -1, split = -1;
        for (let i = low + 1; i < high; i++) {
          charge();
          const d = distance(evaluate(points[low], first, second, points[high], fitted.parameters[i - low]), points[i]);
          if (!Number.isFinite(d)) return reject('dotSplineNumericFallback', edgeId);
          if (d > maximum) { maximum = d; split = i; }
        }
        if (split <= low || split >= high) return reject('dotSplineNumericFallback', edgeId);
        const splitTangent = normalize(add(normalize(sub(points[split], points[split - 1])), normalize(sub(points[split + 1], points[split]))));
        if (!finitePoint(splitTangent)) return reject('dotSplineNumericFallback', edgeId);
        stats.dotSplineSplits++; splits++;
        // Explicit depth-first stack preserves upstream left-then-right order
        // without exposing the JavaScript call stack to the input path length.
        pending.push({ low: split, high, startTangent: splitTangent, endTangent, depth: depth + 1 });
        pending.push({ low, high: split, startTangent, endTangent: splitTangent, depth: depth + 1 });
      }
      charge(output.length);
      const cubics = Object.freeze(output);
      const valid = request.acceptPath(cubics, charge);
      if (typeof valid !== 'boolean') invalid('Spline complete-path certificate must return a boolean', { edgeId });
      if (!valid) return reject('dotSplinePathRejects', edgeId);
      stats.dotSplineAccepted++; stats.dotSplineAcceptedCubics += cubics.length;
      return { cubics, work, splits, handleTrials: trials, sourceCommit: SOURCE_COMMIT };
    } catch (error) {
      if (error === routeQuota) return reject('dotSplineRouteBudgetFallback', edgeId);
      if (error === searchQuota) {
        stats.dotSplineSearchTruncated = true; stats.dotSplineSearchTruncatedReason = 'maxDotSplineWork';
        return null;
      }
      throw error;
    }
  }
  return { stats, fit };
}

// Match route.c normv: tiny vectors (squared length <= 1e-6) stay unchanged.
function normalize(p) {
  const length = Math.hypot(p.x, p.y);
  if (!Number.isFinite(length)) return { x: NaN, y: NaN };
  return length > .001 ? { x: p.x / length, y: p.y / length } : { x: p.x, y: p.y };
}

function makeSpline(points, low, high, startTangent, endTangent, charge) {
  const parameters = [0]; let polylineLength = 0;
  for (let i = low + 1; i <= high; i++) { charge(); polylineLength += distance(points[i - 1], points[i]); parameters.push(polylineLength); }
  if (!(polylineLength > 0) || !Number.isFinite(polylineLength)) return null;
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < parameters.length; i++) {
    charge();
    const t = parameters[i] / polylineLength, u = 1 - t;
    parameters[i] = t;
    const b1 = 3 * t * u * u, b2 = 3 * t * t * u;
    const a0 = scale(startTangent, b1), a1 = scale(endTangent, b2);
    const residual = sub(points[low + i], add(scale(points[low], u * u * (u + 3 * t)), scale(points[high], t * t * (3 * u + t))));
    c00 += dot(a0, a0); c01 += dot(a0, a1); c11 += dot(a1, a1);
    x0 += dot(a0, residual); x1 += dot(a1, residual);
  }
  const determinant = c00 * c11 - c01 * c01;
  let startScale = 0, endScale = 0;
  if (Math.abs(determinant) >= 1e-6) {
    startScale = (x0 * c11 - x1 * c01) / determinant;
    endScale = (c00 * x1 - c01 * x0) / determinant;
  }
  // Preserve upstream's signs and fallback exactly. Although a conventional
  // endpoint-handle least-squares system may negate its second basis vector,
  // route.c uses +ev1*B2 here and subtracts the resulting vector in splinefits.
  if (Math.abs(determinant) < 1e-6 || startScale <= 0 || endScale <= 0) {
    startScale = endScale = distance(points[low], points[high]) / 3;
  }
  const firstVector = scale(startTangent, startScale), lastVector = scale(endTangent, endScale);
  if (![c00, c01, c11, x0, x1, determinant, startScale, endScale].every(Number.isFinite) ||
    !finitePoint(firstVector) || !finitePoint(lastVector)) return null;
  return { firstVector, lastVector, parameters, polylineLength };
}

function evaluate(a, b, c, d, t) {
  const u = 1 - t, w0 = u * u * u, w1 = 3 * t * u * u, w2 = 3 * t * t * u, w3 = t * t * t;
  return { x: w0 * a.x + w1 * b.x + w2 * c.x + w3 * d.x,
    y: w0 * a.y + w1 * b.y + w2 * c.y + w3 * d.y };
}
