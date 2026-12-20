import { analysisRange } from "./analysis_display.js";

export const AIG_PANEL_PAGE_SIZE = 100;

// The document query owns the indexes. Selection changes reuse the last
// filtered/sorted result instead of scanning the model on every click.
const panelIndexes = new WeakMap();

export function revealAigNavigatorSelection(workspace, options, selectedId, fanoutThreshold = options?.fanoutThreshold) {
  let next = { ...options, tab: "objects" };
  let { context, type, analysisFilter, threshold } = getObjectView(workspace, { ...next, fanoutThreshold });
  if (!context.query.nodeById.has(selectedId)) return next;
  if (context.objects.findKey(selectedId) < 0) {
    const node = context.query.nodeById.get(selectedId);
    if (!matchesType(type, node.kind)) next.type = "all";
    if (!matchesAnalysis(workspace, analysisFilter, threshold, node)) next.analysisFilter = "all";
    if (next.query && !context.objects.matches(node)) next.query = "";
    ({ context } = getObjectView(workspace, { ...next, fanoutThreshold }));
  }
  return { ...next, page: Math.floor(context.objects.findKey(selectedId) / AIG_PANEL_PAGE_SIZE) };
}

export function getIndexes(workspace) {
  let context = panelIndexes.get(workspace.query);
  if (!context) {
    context = { query: workspace.query, bases: new Map() };
    panelIndexes.set(workspace.query, context);
  }
  return context;
}

export function thresholdOf(options) {
  const value = Number(options.fanoutThreshold);
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 2;
}

const matchesType = (type, kind) => type === "all" || type === kind || type === "ports" && ["pi", "po"].includes(kind);
const matchesAnalysis = (workspace, filter, threshold, entry) =>
  (filter !== "critical" || workspace.query.criticalNodes.has(entry.id)) &&
  (filter !== "fanout" || (workspace.document.analysis.fanout[entry.id] || 0) >= threshold);

export function getObjectView(workspace, options) {
  const context = getIndexes(workspace);
  const type = ["all", "pi", "po", "and", "constant"].includes(options.type) ? options.type : "ports";
  const query = String(options.query || "");
  const analysisFilter = ["critical", "fanout"].includes(options.analysisFilter) ? options.analysisFilter : "all";
  const sort = ["depth", "fanout"].includes(options.sort) ? options.sort : "name";
  const threshold = thresholdOf(options);
  const baseKey = JSON.stringify([type, analysisFilter, sort, analysisFilter === "fanout" && threshold]);
  objectRows(workspace, context, { baseKey, query, sort, eligible: entry =>
    matchesType(type, entry.kind) && matchesAnalysis(workspace, analysisFilter, threshold, entry) });
  return { context, type, query, analysisFilter, sort, threshold };
}

export function readAigNavigatorPage(workspace, options) {
  const entries = options.tab === "names" ? nameRows(workspace, getIndexes(workspace), options.nameQuery)
    : getObjectView(workspace, options).context.objects;
  const { page, start, end } = analysisRange(entries.count, options.page, AIG_PANEL_PAGE_SIZE);
  return { page: page + 1, total: entries.count, entries: Array.from({ length: end - start }, (_, i) => entries.at(start + i)) };
}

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

// The unfiltered order ends in the unique node ID. A binary lookup avoids
// building a second, full ID index for every sort or type switch.
function basePosition(base, node, compare) {
  if (!node) return -1;
  let lo = 0, hi = base.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const delta = compare(base[mid], node);
    if (!delta) return mid;
    if (delta < 0) lo = mid + 1;
    else hi = mid;
  }
  return -1;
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
  // Keep at most three sorted arrays (name, depth and fanout). Thresholds and
  // type combinations cannot accumulate indefinitely in an open document.
  let base = context.bases.get(baseKey);
  if (!base) {
    base = (indexed ? workspace.searchIndex : workspace.search("", Number.MAX_SAFE_INTEGER)).filter(eligible).sort(compare);
    work.sorted = base.length;
    if (context.bases.size === 3) context.bases.delete(context.bases.keys().next().value);
    context.bases.set(baseKey, base);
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
    term, work, base, order, count: order?.length ?? base.length,
    matches: filter.matches,
    keyAt: i => base[original(i)].id,
    rowNumber: i => original(i) + 1,
    findNumber: n => position(n - 1),
    findKey: id => position(basePosition(base, workspace.query.nodeById.get(id), compare)),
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
    const words = [...new Set(term.split(/\s+/))];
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
