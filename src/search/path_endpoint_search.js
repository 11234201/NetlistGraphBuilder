import { SHOW_PATH_POLICY } from "../contracts/show_path.js";

// Keep the panel, remote commands and Worker on the same canonical endpoint
// matching rules. Only a page and its lookahead row leave the search boundary.
export function findPathEndpoints({ index, hierarchy }, { term, page, acrossHierarchy, root }) {
  const found = [];
  if (!term.trim()) return found;
  const terms = term.toLowerCase().trim().split(/\s+/);
  const skip = SHOW_PATH_POLICY.pageSize * page;
  let count = 0;
  if (acrossHierarchy && hierarchy) {
    const key = hierarchy.resolve(term.trim(), root);
    if (key) return page === 0 ? [{ key, label: hierarchy.label(key, root), kind: "endpoint" }] : [];
  }
  const entries = acrossHierarchy && hierarchy ? hierarchy.entries(root) : index().endpoints.values();
  for (const { key, label, kind, displayId } of entries) {
    const text = (label + " " + kind + " " + key).toLowerCase();
    if (!terms.every(term => text.includes(term))) continue;
    if (count++ >= skip) found.push({ key, label, kind, displayId });
    if (found.length > SHOW_PATH_POLICY.pageSize) break;
  }
  return found;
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
