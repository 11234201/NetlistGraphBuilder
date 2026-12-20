import { readSignalSelection, selectedSignalName } from "./signal_reference.js";

export const SEARCH_RESULT_LIMIT = 24;

// Preserve ordinary IDs. A colon in either component makes the old
// spelling ambiguous, so keep it only as a lookup alias for earlier clients.
function scopedEntry(kind, moduleName, name) {
  const legacyId = `${kind}:${moduleName}:${name}`;
  return moduleName.includes(":") || name.includes(":")
    ? { id: "search:" + JSON.stringify([kind, moduleName, name]), legacyId }
    : { id: legacyId };
}

export function buildDesignSearchIndex(design) {
  const entries = [];
  for (const module of design?.modules || []) {
    const moduleName = module.name;
    const moduleLabel = module.displayName || module.name;
    entries.push(createEntry({
      id: `module:${moduleName}`,
      kind: "module",
      moduleName,
      label: moduleLabel,
      detail: "module",
      target: { kind: "module", name: moduleName }
    }));

    for (const port of module.ports) {
      entries.push(createEntry({
        ...scopedEntry("port", moduleName, port.name),
        kind: "port",
        moduleName,
        label: port.displayName || port.name,
        detail: port.direction,
        target: { kind: "port", name: port.name, direction: port.direction }
      }));
    }

    for (const net of module.nets) {
      entries.push(createEntry({
        ...scopedEntry("net", moduleName, net.name),
        kind: "net",
        moduleName,
        label: net.displayName || net.name,
        detail: net.declaredKind,
        ...(net.range && { range: net.range }),
        target: { kind: "net", name: net.name }
      }));
    }

    for (const cell of module.cells) {
      entries.push(createEntry({
        ...scopedEntry("cell", moduleName, cell.instance),
        kind: "instance",
        moduleName,
        label: cell.instanceDisplayName || cell.instance,
        detail: cell.typeDisplayName || cell.type,
        target: { kind: "cell", name: cell.instance }
      }));
    }
  }
  return entries;
}

export function searchDesignIndex(index, query, limit = SEARCH_RESULT_LIMIT, readGraph) {
  const rows = rankedMatches(index, query, readGraph);
  return rows.slice(0, Math.max(1, Number(limit) || SEARCH_RESULT_LIMIT)).map(resolveHit);
}

const compareLabels = new Intl.Collator().compare;

function resolveHit(hit) {
  return hit?.project ? hit.project(hit.entry) : hit?.entry;
}

// Keep one ranking for the current popup. Resolving a new visible window
// must not repeat ranking, signal selection or Compare scope filtering.
export function designSearchWindow(index, query, readGraph) {
  const rows = rankedMatches(index, query, readGraph);
  return { length: rows.length, at: i => resolveHit(rows[i]),
    ...(index?.incomplete?.length && { partial: true, restartable: true,
      status: "Partial search · " + index.incomplete.join(" · ") }) };
}

function rankedMatches(index, query, readGraph) {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [];
  }
  const expressionQuery = normalizedQuery.replace(/\s+/g, "");
  const selection = readSignalSelection(query);
  if (selection && !selection.escaped) selection.root = normalizeSearchText(selection.root);

  const hits = [];
  for (const { rows, side, project } of index?.partitions || [{ rows: index || [] }]) {
    for (const original of rows) {
      const entry = selection && (original.kind === "net" || original.kind === "port")
        ? selectedSignal(original, selection, normalizedQuery, readGraph, side) : original;
      const rank = rankEntry(entry, normalizedQuery, expressionQuery);
      if (Number.isFinite(rank)) hits.push({ entry, rank, project, kind: KIND_ORDER[entry.kind], label: entry.normalizedLabel });
    }
  }
  return hits.sort((left, right) =>
    left.rank - right.rank ||
    left.kind - right.kind || compareLabels(left.label, right.label)
  );
}

// Resolve an exact request on demand. A wide port must cost one index entry
// even when most of its bits have no drawable connections in Whole.
function selectedSignal(entry, { root, left, right, escaped }, query, readGraph, side) {
  if (entry.normalizedLabel !== query && (entry.kind !== "net" ||
      (escaped ? entry.target.name !== root : entry.normalizedLabel !== root))) return entry;
  const connections = readGraph?.(entry.moduleName, side ?? entry.side)?.signalConnections;
  const key = entry.target.name;
  const signalId = Object.hasOwn(connections?.signalIds || {}, key) ? connections.signalIds[key] : key;
  const withName = (name, change) => ({ ...entry, ...change,
    target: { ...entry.target, name, ...change?.target },
    ...(entry.objectRef && { objectRef: { ...entry.objectRef, localId: name } }) });
  // An escaped scalar called \\y[1] can coexist with bit 1 of vector y.
  if (entry.normalizedLabel === query) {
    return entry.label.startsWith("\\") ? withName(signalId, { target: { declaredName: key } }) : entry;
  }
  const range = Object.hasOwn(connections?.signalRanges || {}, signalId) ? connections.signalRanges[signalId] : entry.range;
  if (!range || ![range.msb, range.lsb, left, right].every(Number.isSafeInteger) ||
      Math.min(left, right) < Math.min(range.msb, range.lsb) || Math.max(left, right) > Math.max(range.msb, range.lsb)) return entry;
  const signalRange = { signalId, left, right };
  const displayRoot = entry.label.startsWith("\\") ? entry.label + " " : entry.label;
  return withName(selectedSignalName(signalRange), { id: "slice:" + JSON.stringify([entry.id, signalId, left, right]),
    ...(entry.legacyId && { legacyId: "slice:" + JSON.stringify([entry.legacyId, signalId, left, right]) }),
    label: selectedSignalName({ ...signalRange, signalId: displayRoot }), normalizedLabel: query,
    target: { signalRange, ...(entry.label.startsWith("\\") && { declaredName: key }) } });
}

const KIND_ORDER = Object.freeze({
  module: 0,
  port: 1,
  net: 2,
  instance: 3,
  expression: 4
});

function createEntry(entry) {
  return {
    ...entry,
    normalizedLabel: normalizeSearchText(entry.label),
    normalizedDetail: normalizeSearchText(entry.detail),
    normalizedModule: normalizeSearchText(entry.moduleName)
  };
}

function rankEntry(entry, query, expressionQuery) {
  if (entry.normalizedLabel === query) {
    return 0;
  }
  if (entry.normalizedLabel.startsWith(query)) {
    return 1;
  }
  if (entry.normalizedDetail === query) {
    return 2;
  }
  if (entry.normalizedDetail.startsWith(query)) {
    return 3;
  }
  if (entry.normalizedLabel.includes(query)) {
    return 4;
  }
  if (entry.normalizedDetail.includes(query) || entry.normalizedExpression?.includes(expressionQuery)) {
    return 5;
  }
  if (entry.normalizedModule.includes(query)) {
    return 6;
  }
  return Number.POSITIVE_INFINITY;
}

function normalizeSearchText(value) {
  return String(value || "")
    .replaceAll("\\", "")
    .trim()
    .toLocaleLowerCase();
}
