import { FastLayoutError, FAST_LAYOUT_DEFAULTS } from "./core_graph.mjs";

// row-slab preserves each intermediate proper node's lane over the entire row.
// rank-plane restricts only the x position at each rank center; it permits the
// curve to leave that lane elsewhere in the row. Neither policy proves that
// spline intersections cannot increase between rank centers. Full-curve node
// and arrow collision checks remain independent and necessary.
const ROOT_STEPS = 40;
// Monotone normalized quadratic y can have zero endpoint derivative. Its
// inverse then has square-root conditioning, so use a conservative parameter
// guard rather than pretending that bisection alone certifies floating roots.
const PARAMETER_GUARD = Math.sqrt(128 * Number.EPSILON);
// A monotone cubic may have a double zero derivative. Its inverse then has
// cube-root conditioning. Ambiguous portal decisions are rejected, not rounded
// into the lane. These are fixed proof limits, not route-search retries.
const CUBIC_PARAMETER_GUARD = Math.cbrt(128 * Number.EPSILON);
const CUBIC_PORTAL_DEPTH = 12;
const finitePoint = point => point && Number.isFinite(point.x) && Number.isFinite(point.y);
const blend = (a, b, t) => (1 - t) * a + t * b;
const quadratic = (a, q, b, t) => blend(blend(a, q, t), blend(q, b, t), t);

export function createPortalGate(graph, options, tick) {
  const { nodes, layers, rowHeights } = graph;
  const policy = options.portalPolicy ?? FAST_LAYOUT_DEFAULTS.portalPolicy;
  const portals = new Map(), seen = new Set();
  const invalid = (message, context = {}) => {
    throw new FastLayoutError("AIG_FAST_PORTAL_GRAPH", message, context);
  };
  if (!Array.isArray(nodes) || !Array.isArray(layers) || !Array.isArray(rowHeights) || rowHeights.length !== layers.length) {
    invalid("Portal gate requires the positioned proper graph");
  }
  for (let rank = 0; rank < layers.length; rank++) {
    tick();
    const layer = layers[rank], height = rowHeights[rank];
    if (!Array.isArray(layer) || !Number.isFinite(height) || height < 0) invalid("Invalid portal row", { rank });
    for (let position = 0; position < layer.length; position++) {
      tick();
      const index = layer[position], node = nodes[index];
      if (!Number.isSafeInteger(index) || index < 0 || !node || seen.has(index) || node.rank !== rank ||
        !finitePoint(node) || !Number.isFinite(node.width) || node.width < 0) invalid("Invalid positioned portal node", { rank, index });
      seen.add(index);
      const left = position ? nodes[layer[position - 1]] : null;
      const right = position + 1 < layer.length ? nodes[layer[position + 1]] : null;
      if ((left && (left.x + left.width / 2 >= node.x - node.width / 2 || left.y !== node.y)) ||
        (right && (!finitePoint(right) || !Number.isFinite(right.width) || right.width < 0))) {
        invalid("Portal row does not have separated ordered columns", { rank, index });
      }
      if (!node.dummy) continue;
      // Half of the free gap belongs to each adjacent column. With two dummy
      // columns this yields exactly the same dividing line from either side.
      const lower = left ? (left.x + left.width / 2) / 2 + (node.x - node.width / 2) / 2 : -Infinity;
      const upper = right ? (node.x + node.width / 2) / 2 + (right.x - right.width / 2) / 2 : Infinity;
      const halfHeight = policy === "rank-plane" ? 0 : height / 2;
      const lowY = node.y - halfHeight, highY = node.y + halfHeight;
      if (!(lower < node.x && node.x < upper) || !Number.isFinite(lowY) || !Number.isFinite(highY)) {
        invalid("Portal arithmetic is not finite or leaves no lane", { rank, index });
      }
      portals.set(index, { lower, upper, lowY, highY });
    }
  }
  if (seen.size !== nodes.length) invalid("Portal layers do not cover every proper node");

  const accepts = (logical, start, control, end, charge) => {
    charge();
    if (!finitePoint(start) || !finitePoint(end) || !(start.y > end.y) ||
      (control && (!finitePoint(control) || control.y > start.y || control.y < end.y))) return false;
    const chain = logical?.chain;
    if (!Array.isArray(chain) || chain.length < 2) return false;
    const source = nodes[chain[0]], target = nodes[chain.at(-1)];
    if (!source || !target || target.rank - source.rank + 1 !== chain.length ||
      (logical.source !== undefined && logical.source !== chain[0]) ||
      (logical.target !== undefined && logical.target !== chain.at(-1))) return false;
    const span = start.y - end.y;
    if (!Number.isFinite(span)) return false;
    const firstSlope = control ? control.x / 2 - start.x / 2 : 0;
    const lastSlope = control ? end.x / 2 - control.x / 2 : 0;
    const denominator = firstSlope - lastSlope;
    if (control && ![firstSlope, lastSlope, denominator].every(Number.isFinite)) return false;
    const extremum = denominator ? firstSlope / denominator : -1;
    const valueAt = t => control ? quadratic(start.x, control.x, end.x, t) : blend(start.x, end.x, t);
    const parameter = y => {
      const amount = (start.y - y) / span;
      if (!Number.isFinite(amount) || amount < 0 || amount > 1) return null;
      if (amount === 0 || amount === 1) return [amount, amount];
      if (!control) return [Math.max(0, amount - PARAMETER_GUARD), Math.min(1, amount + PARAMETER_GUARD)];
      const initial = (start.y - control.y) / span;
      if (!Number.isFinite(initial) || initial < 0 || initial > 1) return null;
      let low = 0, high = 1;
      for (let step = 0; step < ROOT_STEPS; step++) {
        charge();
        const t = (low + high) / 2;
        // Nonnegative terms avoid cancellation when a control tangent is flat.
        const distance = 2 * initial * t * (1 - t) + t * t;
        if (distance < amount) low = t; else high = t;
      }
      return [Math.max(0, low - PARAMETER_GUARD), Math.min(1, high + PARAMETER_GUARD)];
    };
    for (let i = 1; i + 1 < chain.length; i++) {
      charge();
      const node = nodes[chain[i]], portal = portals.get(chain[i]);
      if (!node?.dummy || node.rank !== source.rank + i || !portal || portal.highY > start.y || portal.lowY < end.y) return false;
      const entry = parameter(portal.highY), exit = parameter(portal.lowY);
      if (!entry || !exit || entry[0] > exit[1]) return false;
      const first = entry[0], last = exit[1];
      let minimum = Math.min(valueAt(first), valueAt(last)), maximum = Math.max(valueAt(first), valueAt(last));
      if (control && extremum > first && extremum < last) {
        charge();
        const value = valueAt(extremum);
        minimum = Math.min(minimum, value); maximum = Math.max(maximum, value);
      }
      if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) return false;
      const magnitude = Math.max(1, Math.abs(start.x), Math.abs(end.x), control ? Math.abs(control.x) : 0,
        Number.isFinite(portal.lower) ? Math.abs(portal.lower) : 0, Number.isFinite(portal.upper) ? Math.abs(portal.upper) : 0);
      const guard = 32 * Number.EPSILON * magnitude;
      // Strict interiors prevent both neighboring dummy lanes from accepting
      // the same boundary. Numeric ambiguity rejects the candidate.
      if (!(minimum > portal.lower + guard && maximum < portal.upper - guard)) return false;
    }
    return true;
  };

  // The positioned graph is an immutable snapshot for this gate's lifetime.
  // Cache only complete validated chains; a throwing charger cannot publish a
  // partial chain. Binary lookup avoids scanning a long chain for every piece
  // produced by a recursive spline fit.
  const cubicChains = new WeakMap();
  const cubicChain = (logical, charge) => {
    charge();
    if (!logical || typeof logical !== "object") return null;
    if (cubicChains.has(logical)) return cubicChains.get(logical);
    const chain = logical.chain;
    if (!Array.isArray(chain) || chain.length < 2) return null;
    const source = nodes[chain[0]], target = nodes[chain.at(-1)];
    if (!source || !target || target.rank - source.rank + 1 !== chain.length ||
      (logical.source !== undefined && logical.source !== chain[0]) ||
      (logical.target !== undefined && logical.target !== chain.at(-1))) return null;
    const result = [];
    for (let i = 1; i + 1 < chain.length; i++) {
      charge();
      const node = nodes[chain[i]], portal = portals.get(chain[i]);
      if (!node?.dummy || node.rank !== source.rank + i || !portal ||
        (result.length && result.at(-1).lowY < portal.highY)) return null;
      result.push(portal);
    }
    cubicChains.set(logical, result);
    return result;
  };
  const cubicInPortals = (chain, curve, charge) => {
    let low = 0, high = chain.length;
    while (low < high) {
      charge(); const middle = (low + high) >>> 1;
      if (chain[middle].lowY > curve.start.y) low = middle + 1; else high = middle;
    }
    for (let index = low; index < chain.length; index++) {
      charge(); const portal = chain[index];
      if (portal.highY < curve.end.y) break;
      const top = Math.min(portal.highY, curve.start.y), bottom = Math.max(portal.lowY, curve.end.y);
      const entry = cubicParameter(curve, top, charge), exit = cubicParameter(curve, bottom, charge);
      if (!entry || !exit || entry[0] > exit[1] ||
        !cubicXInLane(curve.x, entry[0], exit[1], portal, charge)) return false;
    }
    return true;
  };
  return {
    acceptLine: (logical, start, end, charge = tick) => accepts(logical, start, null, end, charge),
    acceptQuadratic: (logical, start, control, end, charge = tick) => {
      if (!finitePoint(control)) { charge(); return false; }
      return accepts(logical, start, control, end, charge);
    },
    // A fit candidate may cover only part of the chain. Every intersected
    // partial slab is certified; complete coverage belongs to acceptCubicPath.
    acceptCubic: (logical, start, first, second, end, charge = tick) => {
      const chain = cubicChain(logical, charge), curve = describeCubic({ start, first, second, end }, charge);
      return !!chain && !!curve && cubicInPortals(chain, curve, charge);
    },
    acceptCubicPath: (logical, cubics, charge = tick) => {
      const chain = cubicChain(logical, charge);
      if (!chain || !Array.isArray(cubics) || !cubics.length) return false;
      let previous = null, first = null;
      for (const cubic of cubics) {
        charge(); const curve = describeCubic(cubic, charge);
        if (!curve || (previous && (previous.x !== curve.start.x || previous.y !== curve.start.y))) return false;
        first ||= curve.start; previous = curve.end;
        if (!cubicInPortals(chain, curve, charge)) return false;
      }
      if (!(first.y > previous.y)) return false;
      return !chain.length || (chain[0].highY <= first.y && chain.at(-1).lowY >= previous.y);
    }
  };
}

function describeCubic(cubic, charge) {
  charge();
  if (!cubic || ![cubic.start, cubic.first, cubic.second, cubic.end].every(finitePoint)) return null;
  const { start, first, second, end } = cubic;
  const span = start.y - end.y;
  if (!Number.isFinite(span) || span < 0) return null;
  const x = [start.x, first.x, second.x, end.x];
  if (!span) return first.y === start.y && second.y === start.y ? { start, end, x, span } : null;
  const a = (start.y - first.y) / span, b = (start.y - second.y) / span;
  if (![a, b].every(Number.isFinite)) return null;
  // The y-distance derivative is three times this quadratic in Bernstein form.
  // Nonnegative coefficients prove monotonicity directly. Otherwise its sole
  // possible interior minimum must be strictly positive beyond roundoff.
  const d0 = a, d1 = b - a, d2 = 1 - b;
  if (d0 < 0 || d2 < 0) return null;
  if (d1 < 0) {
    const denominator = d0 - 2 * d1 + d2, t = (d0 - d1) / denominator;
    const minimum = (1 - t) ** 2 * d0 + 2 * t * (1 - t) * d1 + t * t * d2;
    const guard = 128 * Number.EPSILON * Math.max(1, Math.abs(d0), Math.abs(d1), Math.abs(d2));
    if (!Number.isFinite(denominator) || !(t > 0 && t < 1) || !(minimum > guard)) return null;
  }
  return { start, end, x, span, y: [0, a, b, 1] };
}

function splitCubic(values, t) {
  const a = blend(values[0], values[1], t), b = blend(values[1], values[2], t), c = blend(values[2], values[3], t);
  const d = blend(a, b, t), e = blend(b, c, t), f = blend(d, e, t);
  return [[values[0], a, d, f], [f, e, c, values[3]]];
}

function cubicParameter(curve, y, charge) {
  if (!curve.span) return y === curve.start.y ? [0, 1] : null;
  const amount = (curve.start.y - y) / curve.span;
  if (!Number.isFinite(amount) || amount < 0 || amount > 1) return null;
  if (amount === 0 || amount === 1) return [amount, amount];
  let low = 0, high = 1;
  for (let step = 0; step < ROOT_STEPS; step++) {
    charge(); const t = (low + high) / 2;
    const value = splitCubic(curve.y, t)[0][3];
    if (value < amount) low = t; else high = t;
  }
  return [Math.max(0, low - CUBIC_PARAMETER_GUARD), Math.min(1, high + CUBIC_PARAMETER_GUARD)];
}

function cubicXInLane(values, first, last, portal, charge) {
  let restricted = first ? splitCubic(values, first)[1] : values;
  if (last < 1) restricted = splitCubic(restricted, (last - first) / (1 - first))[0];
  const magnitude = Math.max(1, ...values.map(Math.abs),
    Number.isFinite(portal.lower) ? Math.abs(portal.lower) : 0, Number.isFinite(portal.upper) ? Math.abs(portal.upper) : 0);
  const guard = 128 * Number.EPSILON * magnitude;
  const lower = portal.lower + guard, upper = portal.upper - guard;
  const stack = [{ values: restricted, depth: 0 }];
  while (stack.length) {
    charge(); const part = stack.pop(), controls = part.values;
    if (!controls.every(Number.isFinite)) return false;
    if (Math.min(...controls) > lower && Math.max(...controls) < upper) continue;
    if (!(controls[0] > lower && controls[0] < upper && controls[3] > lower && controls[3] < upper) ||
      part.depth >= CUBIC_PORTAL_DEPTH) return false;
    // The complete restricted curve lies in its Bernstein control interval.
    // Subdivision tightens that enclosure and includes all internal extrema;
    // checking samples or endpoints alone cannot establish acceptance.
    const [left, right] = splitCubic(controls, 0.5);
    stack.push({ values: right, depth: part.depth + 1 }, { values: left, depth: part.depth + 1 });
  }
  return true;
}
