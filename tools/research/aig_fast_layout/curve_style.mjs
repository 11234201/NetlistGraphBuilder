// Offline visual diagnostics, not a geometry-validity or product acceptance gate.
// quality.mjs keeps its parser/flattening private; this independent implementation
// deliberately does not change that evaluator or any runtime layout policy.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createProcessLog } from '../../../src/app/processLog.js';

export const CURVE_STYLE_DEFAULTS = Object.freeze({ tolerance: 0.2, epsilon: 1e-7,
  turnSignEpsilonRadians: 0.001, maxFlattenDepth: 18, maxSegments: 1000000,
  maxCubicSplits: 1000000, maxPathCharacters: 16000000, maxCommands: 500000,
  maxNodes: 250000, maxEdges: 250000, maxPaths: 500000, topCount: 20 });
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const scalarKeys = ['tolerance', 'epsilon', 'turnSignEpsilonRadians'];
const metricKeys = ['cubicSegmentCount', 'polylineLength', 'lengthErrorUpperBound', 'endpointChordLength',
  'absolutePolylineTurnRadians', 'polylineTurnSignChanges', 'horizontalDirectionChanges'];
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const hash = value => createHash('sha256').update(value).digest('hex');

function failure(message, code = 'AIG_CURVE_STYLE_INVALID_GEOMETRY', diagnostic = {}) {
  return Object.assign(new Error(message), { code, diagnostic });
}
function invalid(message) { throw failure(message); }
function policyFor(options) {
  for (const key of Object.keys(options)) if (!(key in CURVE_STYLE_DEFAULTS)) throw failure(`Unknown curve style option: ${key}`, 'AIG_CURVE_STYLE_INVALID_OPTIONS');
  const policy = { ...CURVE_STYLE_DEFAULTS, ...options };
  for (const [key, value] of Object.entries(policy)) if (!Number.isFinite(value) || value <= 0 ||
    (!scalarKeys.includes(key) && !Number.isSafeInteger(value))) throw failure(`Invalid curve style option: ${key}`, 'AIG_CURVE_STYLE_INVALID_OPTIONS');
  if (policy.epsilon >= policy.tolerance || policy.turnSignEpsilonRadians >= Math.PI || policy.maxFlattenDepth > 30) {
    throw failure('Invalid epsilon, angle threshold or flattening depth', 'AIG_CURVE_STYLE_INVALID_OPTIONS');
  }
  return policy;
}

export function evaluateCurveStyle(geometry, options = {}) {
  const policy = policyFor(options);
  const work = { pathCharacters: 0, commands: 0, paths: 0, segments: 0, cubicSplits: 0 };
  let edgeId = null, pathIndex = null;
  const charge = (key, limit, count = 1) => {
    work[key] += count;
    if (work[key] > policy[limit]) throw failure(`Curve style budget exhausted: ${limit}`, 'AIG_CURVE_STYLE_BUDGET_EXCEEDED',
      { limit, edgeId, pathIndex, work: { ...work } });
  };
  const boundedCount = (count, limit) => {
    if (count > policy[limit]) throw failure(`Curve style budget exhausted: ${limit}`, 'AIG_CURVE_STYLE_BUDGET_EXCEEDED', { limit, count });
  };
  try {
    if (geometry?.kind !== 'curve-geometry.v1' || !Array.isArray(geometry.nodes) || !Array.isArray(geometry.edges)) invalid('Expected curve-geometry.v1');
    boundedCount(geometry.nodes.length, 'maxNodes'); boundedCount(geometry.edges.length, 'maxEdges');
    const nodes = new Set();
    for (const node of geometry.nodes) {
      if (typeof node?.id !== 'string' || !node.id || nodes.has(node.id)) invalid('Missing or duplicate node ID');
      nodes.add(node.id);
    }
    const identities = new Set(), edges = [];
    for (const edge of geometry.edges) if (typeof edge?.id !== 'string' || !edge.id) invalid('Missing edge ID');
    for (const edge of [...geometry.edges].sort(byId)) {
      edgeId = edge?.id; pathIndex = null;
      if (typeof edgeId !== 'string' || !edgeId || identities.has(edgeId)) invalid('Missing or duplicate edge ID');
      if (!nodes.has(edge.source) || !nodes.has(edge.target)) invalid('Missing edge endpoint');
      if (!Array.isArray(edge.paths) || !edge.paths.length) invalid('Edge has no paths');
      identities.add(edgeId);
      const row = { id: edgeId, source: edge.source, target: edge.target, pathCount: edge.paths.length,
        subpathCount: 0, zeroChordSubpathCount: 0, cubicSegmentCount: 0, lineSegmentCount: 0,
        flattenedSegmentCount: 0, polylineLength: 0, lengthErrorUpperBound: 0, endpointChordLength: 0,
        absolutePolylineTurnRadians: 0, polylineTurnSignChanges: 0, horizontalDirectionChanges: 0 };
      for (pathIndex = 0; pathIndex < edge.paths.length; pathIndex++) {
        const path = edge.paths[pathIndex];
        if (typeof path !== 'string') invalid('Path is not a string');
        charge('paths', 'maxPaths'); charge('pathCharacters', 'maxPathCharacters', path.length);
        for (const subpath of parsePath(path, () => charge('commands', 'maxCommands'))) {
          const points = [subpath.start]; let lengthError = 0;
          for (const command of subpath.commands) {
            if (command.type === 'L') {
              row.lineSegmentCount++; charge('segments', 'maxSegments'); points.push(command.end);
            } else {
              row.cubicSegmentCount++;
              const stack = [{ points: [points.at(-1), command.first, command.second, command.end], depth: 0 }];
              while (stack.length) {
                const item = stack.pop(), [a, b, c, d] = item.points;
                const chord = distance(a, d), controlLength = distance(a, b) + distance(b, c) + distance(c, d);
                if (!Number.isFinite(controlLength)) invalid('Curve coordinate arithmetic overflow');
                const excess = Math.max(0, controlLength - chord);
                if (Math.max(pointSegmentDistance(b, a, d), pointSegmentDistance(c, a, d)) <= policy.tolerance &&
                  excess <= policy.tolerance && (chord > policy.epsilon || controlLength <= policy.epsilon)) {
                  charge('segments', 'maxSegments'); points.push(d); lengthError += excess;
                } else {
                  if (item.depth >= policy.maxFlattenDepth) throw failure('Curve style budget exhausted: maxFlattenDepth',
                    'AIG_CURVE_STYLE_BUDGET_EXCEEDED', { limit: 'maxFlattenDepth', edgeId, pathIndex, work: { ...work } });
                  charge('cubicSplits', 'maxCubicSplits');
                  const [left, right] = splitCubic(item.points);
                  stack.push({ points: right, depth: item.depth + 1 }, { points: left, depth: item.depth + 1 });
                }
              }
            }
          }
          const metrics = polylineMetrics(points, policy);
          row.subpathCount++; row.flattenedSegmentCount += points.length - 1;
          if (metrics.endpointChordLength <= policy.epsilon) row.zeroChordSubpathCount++;
          for (const key of metricKeys) if (key in metrics) row[key] += metrics[key];
          row.lengthErrorUpperBound += lengthError;
        }
      }
      row.lengthToChordRatio = row.endpointChordLength > policy.epsilon ? row.polylineLength / row.endpointChordLength : null;
      row.nonStraightFlattened = row.absolutePolylineTurnRadians > policy.turnSignEpsilonRadians;
      if (!metricKeys.every(key => Number.isFinite(row[key])) || (row.lengthToChordRatio !== null && !Number.isFinite(row.lengthToChordRatio))) invalid('Curve metric arithmetic overflow');
      edges.push(row);
    }
    const summary = { edgeCount: edges.length, cubicEdgeCount: 0, nonStraightFlattenedEdgeCount: 0,
      edgesWithPolylineTurnSignChanges: 0, edgesWithHorizontalDirectionChanges: 0,
      zeroChordSubpathCount: 0, ...Object.fromEntries(metricKeys.map(key => [key, 0])) };
    for (const row of edges) {
      summary.cubicEdgeCount += Number(row.cubicSegmentCount > 0);
      summary.nonStraightFlattenedEdgeCount += Number(row.nonStraightFlattened);
      summary.edgesWithPolylineTurnSignChanges += Number(row.polylineTurnSignChanges > 0);
      summary.edgesWithHorizontalDirectionChanges += Number(row.horizontalDirectionChanges > 0);
      summary.zeroChordSubpathCount += row.zeroChordSubpathCount;
      for (const key of metricKeys) summary[key] += row[key];
    }
    if (!Object.values(summary).every(Number.isFinite)) invalid('Curve summary arithmetic overflow');
    summary.totalLengthToChordRatio = summary.endpointChordLength > policy.epsilon ? summary.polylineLength / summary.endpointChordLength : null;
    if (summary.totalLengthToChordRatio !== null && !Number.isFinite(summary.totalLengthToChordRatio)) invalid('Curve summary ratio overflow');
    return { schema: 'aig-curve-style.v1', status: 'completed', summary, edges,
      topEdges: [...edges].sort(styleOrder).slice(0, policy.topCount), policy, work,
      precision: { method: 'adaptive-de-casteljau-polyline', coordinateUnits: 'input geometry units',
        angleUnits: 'radians', acceptedLeafRules: 'Control-point distance to chord and control-polygon length excess each <= tolerance.',
        lengthBounds: 'Polyline length is a lower bound and plus lengthErrorUpperBound an upper bound in exact arithmetic; floating-point rounding is not interval-certified.',
        turnDefinition: 'Sum of absolute atan2 turns between consecutive nonzero flattened segments; includes joins between commands within each subpath.',
        signChangeDefinition: 'Changes in sign of flattened turns with absolute angle > turnSignEpsilonRadians; zero/small turns are skipped. This is not an analytic cubic curvature-root count.',
        horizontalDefinition: 'Changes in sign of segment dx when abs(dx) > epsilon; vertical/tiny horizontal steps are skipped.',
        chordDefinition: 'Sum of endpoint distances of individual subpaths; no artificial links across M commands or path array entries. Arrows are excluded.',
        limitations: 'Tessellation and thresholds affect angular diagnostics and may miss sub-tolerance bends. No collision, attachment, semantic or visual-equivalence acceptance is established.' } };
  } catch (error) {
    error.diagnostic = { ...error.diagnostic, edgeId, pathIndex };
    throw error;
  }
}

function styleOrder(a, b) {
  return b.polylineTurnSignChanges - a.polylineTurnSignChanges ||
    b.absolutePolylineTurnRadians - a.absolutePolylineTurnRadians ||
    b.horizontalDirectionChanges - a.horizontalDirectionChanges ||
    b.cubicSegmentCount - a.cubicSegmentCount || byId(a, b);
}

export function compareCurveStyles(leftGeometry, rightGeometry, options = {}) {
  const evaluate = (geometry, side) => {
    try { return evaluateCurveStyle(geometry, options); }
    catch (error) { error.diagnostic = { ...error.diagnostic, side }; throw error; }
  };
  const left = evaluate(leftGeometry, 'left'), right = evaluate(rightGeometry, 'right');
  const rightById = new Map(right.edges.map(row => [row.id, row])), leftIds = new Set(left.edges.map(row => row.id));
  const leftOnly = [], rows = [];
  for (const row of left.edges) {
    const other = rightById.get(row.id);
    if (!other) { leftOnly.push(row.id); continue; }
    if (row.source !== other.source || row.target !== other.target) throw failure('Matched edge has different endpoints',
      'AIG_CURVE_STYLE_IDENTITY_MISMATCH', { edgeId: row.id });
    rows.push({ id: row.id, ...Object.fromEntries(metricKeys.map(key => [key, other[key] - row[key]])) });
  }
  const rightOnly = right.edges.filter(row => !leftIds.has(row.id)).map(row => row.id);
  const limit = left.policy.topCount;
  const delta = Object.fromEntries(Object.keys(left.summary).map(key => [key,
    left.summary[key] === null || right.summary[key] === null ? null : right.summary[key] - left.summary[key]]));
  return { schema: 'aig-curve-style-comparison.v1', status: 'completed', left, right,
    comparison: { direction: 'right minus left; ranking is lexicographic turn-sign changes, absolute turn, horizontal changes, cubic segments, stable ID',
      matchedEdgeCount: rows.length, leftOnlyCount: leftOnly.length, rightOnlyCount: rightOnly.length,
      leftOnlyExamples: leftOnly.slice(0, limit), rightOnlyExamples: rightOnly.slice(0, limit), summaryDelta: delta,
      edgeDeltas: rows, topIncreases: [...rows].filter(row => styleOrder(row, { ...row, ...Object.fromEntries(metricKeys.map(key => [key, 0])) }) < 0).sort(styleOrder).slice(0, limit),
      topDecreases: [...rows].filter(row => styleOrder(row, { ...row, ...Object.fromEntries(metricKeys.map(key => [key, 0])) }) > 0).sort((a, b) => styleOrder(b, a)).slice(0, limit),
      acceptanceGate: false } };
}

// M/L/C (absolute or relative), repeated parameter groups and multiple subpaths.
// The producer's controlled curve geometry uses this subset; other SVG commands
// fail explicitly instead of disappearing from the metrics.
function parsePath(path, charge) {
  const token = /([MLCmlc]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?)/y;
  const separator = /[\s,]*/y;
  let offset = 0, lookahead, command, current = { x: 0, y: 0 };
  const take = () => {
    if (lookahead !== undefined) { const value = lookahead; lookahead = undefined; return value; }
    separator.lastIndex = offset; separator.exec(path); offset = separator.lastIndex;
    if (offset === path.length) return null;
    token.lastIndex = offset;
    const match = token.exec(path);
    if (!match) invalid(`Unsupported or malformed curve path at character ${offset}`);
    offset = token.lastIndex;
    const value = /^[MLCmlc]$/.test(match[1]) ? match[1] : Number(match[1]);
    if (typeof value === 'number' && !Number.isFinite(value)) invalid('Non-finite path coordinate');
    return value;
  };
  const paths = [];
  while (true) {
    const value = take(); if (value === null) break;
    if (typeof value === 'string') command = value; else lookahead = value;
    if (!command) invalid('Curve must start with M');
    charge();
    const upper = command.toUpperCase(), relative = upper !== command, count = upper === 'C' ? 6 : 2;
    const values = Array.from({ length: count }, take);
    if (values.some(item => typeof item !== 'number')) invalid('Incomplete curve command');
    const point = index => {
      const result = { x: values[index] + (relative ? current.x : 0), y: values[index + 1] + (relative ? current.y : 0) };
      if (!Number.isFinite(result.x) || !Number.isFinite(result.y)) invalid('Relative coordinate arithmetic overflow');
      return result;
    };
    if (upper === 'M') {
      current = point(0); paths.push({ start: current, commands: [] }); command = relative ? 'l' : 'L';
    } else {
      if (!paths.length) invalid('Curve must start with M');
      const end = point(count - 2);
      paths.at(-1).commands.push(upper === 'L' ? { type: 'L', end } : { type: 'C', first: point(0), second: point(2), end });
      current = end;
    }
  }
  if (!paths.length || paths.some(item => !item.commands.length)) invalid('Curve has no drawable segments');
  return paths;
}
function splitCubic([a, b, c, d]) {
  const mid = (p, q) => ({ x: p.x / 2 + q.x / 2, y: p.y / 2 + q.y / 2 });
  const ab = mid(a, b), bc = mid(b, c), cd = mid(c, d), abc = mid(ab, bc), bcd = mid(bc, cd), center = mid(abc, bcd);
  return [[a, ab, abc, center], [center, bcd, cd, d]];
}
function pointSegmentDistance(point, a, b) {
  const length = distance(a, b);
  if (!length) return distance(point, a);
  const ux = (b.x - a.x) / length, uy = (b.y - a.y) / length;
  const projection = Math.max(0, Math.min(length, (point.x - a.x) * ux + (point.y - a.y) * uy));
  return Math.hypot(point.x - a.x - projection * ux, point.y - a.y - projection * uy);
}
function polylineMetrics(points, policy) {
  let previous, lastTurnSign = 0, lastHorizontalSign = 0;
  const metrics = { polylineLength: 0, endpointChordLength: distance(points[0], points.at(-1)),
    absolutePolylineTurnRadians: 0, polylineTurnSignChanges: 0, horizontalDirectionChanges: 0 };
  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - points[i - 1].x, dy = points[i].y - points[i - 1].y, length = Math.hypot(dx, dy);
    if (!Number.isFinite(length)) invalid('Curve coordinate arithmetic overflow');
    metrics.polylineLength += length;
    if (length <= policy.epsilon) continue;
    const horizontalSign = Math.abs(dx) > policy.epsilon ? Math.sign(dx) : 0;
    if (horizontalSign) {
      if (lastHorizontalSign && lastHorizontalSign !== horizontalSign) metrics.horizontalDirectionChanges++;
      lastHorizontalSign = horizontalSign;
    }
    const current = { x: dx / length, y: dy / length };
    if (previous) {
      const angle = Math.atan2(previous.x * current.y - previous.y * current.x, previous.x * current.x + previous.y * current.y);
      metrics.absolutePolylineTurnRadians += Math.abs(angle);
      if (Math.abs(angle) > policy.turnSignEpsilonRadians) {
        const sign = Math.sign(angle);
        if (lastTurnSign && lastTurnSign !== sign) metrics.polylineTurnSignChanges++;
        lastTurnSign = sign;
      }
    }
    previous = current;
  }
  if (!previous) invalid('Subpath has no nonzero flattened segment');
  return metrics;
}

// node tools/research/aig_fast_layout/curve_style.mjs --left old/geometry.json
//   --right new/geometry.json --output dc_runs/NEW_curve_style.json [--tolerance 0.2]
export async function runCurveStyleCli(args, io = process) {
  const log = createProcessLog({ capacity: 4 }), flags = {}, context = { operation: 'aig-curve-style', location: { file: import.meta.url } };
  try {
    const allowed = new Set(['--left', '--right', '--output', '--tolerance', '--max-segments', '--top']);
    for (let i = 0; i < args.length; i += 2) {
      if (!allowed.has(args[i]) || !args[i + 1] || Object.hasOwn(flags, args[i])) throw failure('Usage: --left FILE --right FILE --output NEW_FILE [--tolerance N] [--max-segments N] [--top N]', 'AIG_CURVE_STYLE_ARGUMENTS');
      flags[args[i]] = args[i + 1];
    }
    if (!flags['--left'] || !flags['--right'] || !flags['--output']) throw failure('Both geometry files and a new output file are required', 'AIG_CURVE_STYLE_ARGUMENTS');
    const options = {};
    for (const [flag, key] of [['--tolerance', 'tolerance'], ['--max-segments', 'maxSegments'], ['--top', 'topCount']]) if (flags[flag]) options[key] = Number(flags[flag]);
    policyFor(options);
    const inputs = {};
    for (const side of ['left', 'right']) {
      context.side = side; context.inputPath = resolve(flags[`--${side}`]);
      if ((await stat(context.inputPath)).size > MAX_INPUT_BYTES) throw failure('Geometry input exceeds byte budget', 'AIG_CURVE_STYLE_INPUT_BUDGET');
      const bytes = await readFile(context.inputPath);
      if (bytes.length > MAX_INPUT_BYTES) throw failure('Geometry input exceeds byte budget', 'AIG_CURVE_STYLE_INPUT_BUDGET');
      inputs[side] = { path: context.inputPath, sha256: hash(bytes), bytes: bytes.length, geometry: JSON.parse(bytes.toString('utf8')) };
    }
    delete context.side; delete context.inputPath;
    const result = compareCurveStyles(inputs.left.geometry, inputs.right.geometry, options);
    result.inputs = Object.fromEntries(Object.entries(inputs).map(([side, { geometry, ...metadata }]) => [side, metadata]));
    result.toolSha256 = hash(await readFile(new URL(import.meta.url)));
    context.outputPath = resolve(flags['--output']);
    await writeFile(context.outputPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    io.stdout.write(JSON.stringify({ status: 'completed', output: context.outputPath, left: result.left.summary, right: result.right.summary }) + '\n');
    return 0;
  } catch (error) {
    log.append({ level: 'error', phase: 'layout', message: 'Offline curve style comparison failed',
      details: { ...context, code: error.code || 'AIG_CURVE_STYLE_FAILED', diagnostic: error.diagnostic, error } });
    try { io.stderr.write(log.toJsonLines() + '\n'); } catch { /* The diagnostic sink must not replace the original failure. */ }
    return 1;
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) process.exitCode = await runCurveStyleCli(process.argv.slice(2));
