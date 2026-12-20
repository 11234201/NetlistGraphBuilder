import { SHOW_PATH_POLICY } from "../contracts/show_path.js";

function *matchingEndpoints({ index, hierarchy }, { term, acrossHierarchy, root }, coverage) {
  if (!term.trim()) return;
  const terms = term.toLowerCase().trim().split(/\s+/);
  if (acrossHierarchy && hierarchy) {
    const exact = hierarchy.choices(term.trim(), root, coverage);
    if (exact.length || coverage.reason) {
      yield* exact;
      return;
    }
  }
  const local = !(acrossHierarchy && hierarchy) && index();
  if (local?.matches) { yield* local.matches(term); return; }
  const entries = local ? local.endpoints.values() : hierarchy.entries(root, { term, coverage });
  for (const entry of entries) {
    const { key, label, kind, displayId } = entry;
    const text = (label + " " + kind + " " + key).toLowerCase();
    if (terms.every(term => text.includes(term))) yield acrossHierarchy && hierarchy ? entry : { key, label, kind, displayId };
  }
}

function beginScan(owner, query) {
  const coverage = {};
  return { rows: matchingEndpoints(owner, query, coverage), coverage };
}

function readBatch({ rows, next, coverage }, skip = 0) {
  const found = next ? [next] : [];
  while (found.length <= SHOW_PATH_POLICY.pageSize) {
    const row = rows.next();
    if (row.done) break;
    if (skip > 0) { skip--; continue; }
    found.push(row.value);
  }
  // Structured clone preserves enumerable array fields. The command boundary
  // lifts incomplete coverage into its JSON envelope before slicing the rows.
  if (coverage.reason && found.length <= SHOW_PATH_POLICY.pageSize) found.coverage = coverage;
  return found;
}

// Unrelated random-access command reads do not displace a scrolling reader.
export function findPathEndpoints(owner, query) {
  return readBatch(beginScan(owner, query), SHOW_PATH_POLICY.pageSize * query.page);
}

// At most one sequential scan lives in the shared lookup Worker or local
// picker. Carry the lookahead row across batches, including the last row.
export function createEndpointScan() {
  let scan;
  function release(stream) {
    if (scan && (stream === undefined || scan.stream === stream)) {
      scan.rows.return();
      scan = null;
    }
  }
  function read(owner, query) {
    const { stream, page, term, root, acrossHierarchy } = query;
    if (stream === undefined) return findPathEndpoints(owner, query);
    const same = scan && scan.stream === stream && scan.term === term &&
      scan.root === root && scan.acrossHierarchy === acrossHierarchy;
    // A seek starts another sequential run, including replay of old batches.
    // Repeated reads after Home must not rescan the prefix for each batch.
    if (!same || page !== scan.page) {
      release();
      scan = { stream, term, root, acrossHierarchy, page, ...beginScan(owner, query) };
    }
    try {
      const batch = readBatch(scan, scan.next ? 0 : page * SHOW_PATH_POLICY.pageSize);
      scan.page++;
      scan.next = batch[SHOW_PATH_POLICY.pageSize];
      if (!scan.next) release();
      return batch;
    } catch (error) {
      release();
      throw error;
    }
  }
  return { read, release };
}

export function resolvePathEndpoint({ index, hierarchy }, name, root) {
  const cross = hierarchy?.resolve(name, root) ||
    (hierarchy && root && root !== hierarchy.rootModuleName ? hierarchy.resolve(name) : null);
  if (cross) return cross;
  const endpoints = index().endpoints;
  if (endpoints.has(name)) return name;
  const matches = [];
  for (const entry of endpoints.values()) {
    if (entry.label === name || entry.key === entry.displayId && entry.shortLabel === name) matches.push(entry.key);
  }
  if (matches.length > 1) throw Object.assign(new Error("Ambiguous path endpoint"), {
    code: "AMBIGUOUS_ENDPOINT", candidates: matches
  });
  if (!matches.length) throw Object.assign(new Error("Unknown path endpoint"), { code: "ENDPOINT_NOT_FOUND" });
  return matches[0];
}

export function resolveTimingPath(hierarchy, path) {
  const rootModuleName = path.rootModuleName;
  const resolve = label => {
    const key = hierarchy.resolve(label, rootModuleName);
    if (!key) throw Object.assign(new Error("Unknown STA endpoint " + label), { code: "ENDPOINT_NOT_FOUND" });
    return key;
  };
  return { starts: path.starts.map(resolve), ends: path.ends.map(resolve), through: (path.through || []).map(resolve),
    acrossHierarchy: true, rootModuleName };
}
