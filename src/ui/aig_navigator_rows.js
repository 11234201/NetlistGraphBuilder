// The sorted base owns original row numbers. Each projection captures its own
// order and reader so a new filter cannot change already mounted rows.
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function createOrder(workspace, sort) {
  const { nodeById } = workspace.query;
  const { fanout } = workspace.document.analysis;
  return (left, right, a = left.label, b = right.label) => {
    const difference = sort === "depth" ? nodeById.get(right.id).level - nodeById.get(left.id).level
      : sort === "fanout" ? (fanout[right.id] || 0) - (fanout[left.id] || 0) : 0;
    return difference || compareText(a, b) || compareText(left.id, right.id);
  };
}

// Standalone presenters can provide an array search instead of a full index.
function arrayFilter(workspace, term) {
  const matches = term ? new Map(workspace.search(term, Number.MAX_SAFE_INTEGER).map(row => [row.id, row])) : null;
  return {
    matches: row => !matches || matches.has(row.id),
    describe: row => matches?.get(row.id) || row,
    sortLabel: row => matches.get(row.id).label
  };
}

export function objectRows(workspace, context, { baseKey, query, sort, eligible }) {
  const term = query.trim().toLowerCase();
  const sameBase = context.baseKey === baseKey;
  if (sameBase && context.objects.term === term) return context.objects;
  const work = { scanned: 0, sorted: 0, materialized: 0 };
  const compare = createOrder(workspace, sort);
  const previous = sameBase && context.objects;
  const indexed = workspace.searchIndex && workspace.query.objectFilter;
  const filter = indexed ? workspace.query.objectFilter(term) : arrayFilter(workspace, term);
  const base = sameBase ? previous.base :
    (indexed ? workspace.searchIndex : workspace.search("", Number.MAX_SAFE_INTEGER)).filter(eligible).sort(compare);
  const positions = sameBase ? previous.positions : new Map();
  if (!sameBase) {
    work.sorted = base.length;
    for (let i = 0; i < base.length; i++) positions.set(base[i].id, i);
  }

  let order, inverse;
  if (term) {
    const candidates = previous && term.startsWith(previous.term) ? previous.order : null;
    const labels = new Array(base.length);
    const compareRows = (i, j) => compare(base[i], base[j], labels[i], labels[j]);
    let sorted = true;
    order = [];
    work.scanned = candidates?.length ?? base.length;
    for (let i = 0; i < work.scanned; i++) {
      const index = candidates ? candidates[i] : i;
      const entry = base[index];
      if (!filter.matches(entry)) continue;
      labels[index] = filter.sortLabel(entry);
      if (sorted && order.length && compareRows(order[order.length - 1], index) > 0) sorted = false;
      order.push(index);
    }
    if (!sorted) {
      order.sort(compareRows);
      work.sorted += order.length;
    }
    inverse = new Uint32Array(base.length);
    for (let i = 0; i < order.length; i++) inverse[order[i]] = i + 1;
  }
  const original = i => order ? order[i] : i;
  const position = i => inverse ? (inverse[i] || 0) - 1 : i ?? -1;
  const rows = {
    term, work, base, positions, order, count: order?.length ?? base.length,
    matches: filter.matches,
    keyAt: i => base[original(i)].id,
    rowNumber: i => original(i) + 1,
    findNumber: n => position(n - 1),
    findKey: id => position(positions.get(id)),
    at(i) {
      work.materialized++;
      return filter.describe(base[original(i)]);
    }
  };
  context.baseKey = baseKey;
  context.objects = rows;
  return rows;
}

export function nameRows(workspace, context, query) {
  const term = String(query || "").trim().toLowerCase();
  const all = workspace.document.model.nameMappings;
  const previous = context.names;
  if (previous?.term === term) return previous;
  const work = { scanned: 0, normalized: 0, characters: context.characters || 0 };
  let order;
  if (term) {
    if (!context.nameText) {
      context.nameText = all.map(row => {
        const text = [row.signalId, row.name, row.nodeId].join(" ").toLowerCase();
        work.characters += text.length;
        return text;
      });
      context.characters = work.characters;
      work.normalized = all.length;
    }
    const words = term.split(/\s+/);
    const candidates = previous && term.startsWith(previous.term) ? previous.order : null;
    work.scanned = candidates?.length ?? all.length;
    order = [];
    for (let i = 0; i < work.scanned; i++) {
      const index = candidates ? candidates[i] : i;
      if (words.every(word => context.nameText[index].includes(word))) order.push(index);
    }
  }
  const original = i => order ? order[i] : i;
  const rows = { term, work, order, original, count: order?.length ?? all.length, at: i => all[original(i)] };
  context.names = rows;
  return rows;
}
