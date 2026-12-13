// Compact JSON over the layout protocol's plain data records. Bound each
// native stringify, including a single unusually long identifier or key.
const sliceSize = 8192;
const omitted = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';

function* quoted(text) {
  if (text.length <= sliceSize) {
    yield JSON.stringify(text);
    return;
  }
  yield '"';
  for (let from = 0; from < text.length;) {
    let end = Math.min(from + sliceSize, text.length);
    const last = text.charCodeAt(end - 1);
    // Let JSON.stringify see both halves of any well-formed pair together.
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield JSON.stringify(text.slice(from, end)).slice(1, -1);
    from = end;
  }
  yield '"';
}

// The digest writer can use native JSON for bounded canonical records.
// Charge at least one unit per field/element. Strings expand at most sixfold.
function remaining(value, budget) {
  if (typeof value === 'string') return budget - value.length - 2;
  if (!value || typeof value !== 'object') return budget - 25;
  budget -= 2;
  if (Array.isArray(value)) {
    if (value.length > budget) return -1;
    for (let i = 0; i < value.length && budget >= 0; i++) budget = remaining(value[i], budget - 1);
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      budget = remaining(value[key], budget - key.length - 4);
      if (budget < 0) break;
    }
  }
  return budget;
}

export function* jsonChunks(value, compact = false, projectNodes) {
  if (typeof value === 'string') {
    yield* quoted(value);
  } else if (!value || typeof value !== 'object'
      || (compact && !projectNodes && remaining(value, sliceSize) >= 0)) {
    yield JSON.stringify(value) ?? 'null';
  } else if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i) yield ',';
      yield* jsonChunks(projectNodes ? projectNodes(value[i]) : value[i], compact);
    }
    yield ']';
  } else {
    yield '{';
    let first = true;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const field = value[key];
      if (omitted(field)) continue;
      if (!first) yield ',';
      first = false;
      yield* quoted(key);
      yield ':';
      yield* jsonChunks(field, compact, key === 'nodes' ? projectNodes : undefined);
    }
    yield '}';
  }
}

export function compareJson(left, right) {
  const a = jsonChunks(left), b = jsonChunks(right);
  let x = a.next(), y = b.next(), i = 0, j = 0;
  while (!x.done && !y.done) {
    const length = Math.min(x.value.length - i, y.value.length - j);
    const first = x.value.slice(i, i + length), second = y.value.slice(j, j + length);
    if (first !== second) return first < second ? -1 : 1;
    i += length;
    j += length;
    if (i === x.value.length) { x = a.next(); i = 0; }
    if (j === y.value.length) { y = b.next(); j = 0; }
  }
  return x.done ? (y.done ? 0 : -1) : 1;
}
