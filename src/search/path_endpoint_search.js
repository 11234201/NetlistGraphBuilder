import { SHOW_PATH_POLICY } from "../contracts/show_path.js";

function *matchingEndpoints({ index, hierarchy }, { term, acrossHierarchy, root }) {
  if (!term.trim()) return;
  const terms = term.toLowerCase().trim().split(/\s+/);
  if (acrossHierarchy && hierarchy) {
    const key = hierarchy.resolve(term.trim(), root);
    if (key) {
      yield { key, label: hierarchy.label(key, root), kind: "endpoint" };
      return;
    }
  }
  const entries = acrossHierarchy && hierarchy ? hierarchy.entries(root) : index().endpoints.values();
  for (const { key, label, kind, displayId } of entries) {
    const text = (label + " " + kind + " " + key).toLowerCase();
    if (terms.every(term => text.includes(term))) yield { key, label, kind, displayId };
  }
}

function readBatch(rows, first, skip = 0) {
  while (skip-- > 0) if (rows.next().done) return [];
  const found = first ? [first] : [];
  while (found.length <= SHOW_PATH_POLICY.pageSize) {
    const row = rows.next();
    if (row.done) break;
    found.push(row.value);
  }
  return found;
}

// Unrelated random-access command reads do not displace a scrolling reader.
export function findPathEndpoints(owner, query) {
  return readBatch(matchingEndpoints(owner, query), null, SHOW_PATH_POLICY.pageSize * query.page);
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
      scan = { stream, term, root, acrossHierarchy, page, rows: matchingEndpoints(owner, query) };
    }
    try {
      const batch = readBatch(scan.rows, scan.next, scan.next ? 0 : page * SHOW_PATH_POLICY.pageSize);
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
    if (entry.label === name) matches.push(entry.key);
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
