import { pathError, crossHierarchyEndpointKey } from "../contracts/show_path.js";
export { crossHierarchyEndpointKey } from "../contracts/show_path.js";
import { queryCrossHierarchyPath } from "../domains/netlist/cross_hierarchy_path.js";
import { netlistPathIndex } from "../domains/netlist/show_path.js";
import { findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { createHierarchyEndpoints, hierarchyEndpointLabel, hierarchyEndpointOwner } from "../domains/netlist/hierarchy_endpoints.js";
import { readNetlistConnectivityTemplates } from "../domains/netlist/netlist_feature.js";
import { netlistRecognitionOptions } from "../domains/netlist/netlist_graph_projection.js";

const ENDPOINT = "hierarchy-endpoint";

function readCrossHierarchyEndpoint(key, documentId) {
  if (!key.startsWith(`["${ENDPOINT}",`)) return null;
  let parts;
  try { parts = JSON.parse(key); }
  catch { throw pathError("invalid-endpoint", "The cross-hierarchy endpoint is invalid."); }
  const [, unitId, occurrencePath, kind, localId, terminalId, range] = parts;
  if (typeof unitId !== "string" || !Array.isArray(occurrencePath) ||
      occurrencePath.some(part => typeof part !== "string") || typeof localId !== "string" ||
      !["cell", "port", "input", "output", "net", "expression", "pin"].includes(kind) ||
      terminalId != null && typeof terminalId !== "string" ||
      range != null && (kind !== "net" || !Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger))) {
    throw pathError("invalid-endpoint", "The cross-hierarchy endpoint is invalid.");
  }
  return { ref: { documentId, unitId, occurrencePath, kind, localId, ...(terminalId && { terminalId }) },
    ...(range && { signalSpan: { signalId: localId, left: range[0], right: range[1] } }) };
}

export function createCrossHierarchyEndpointPicker(design, documentId, rootModuleName) {
  const read = createHierarchyEndpoints(design);
  const entries = (root = rootModuleName, options) => read(root, options);
  function describe(key, root = rootModuleName) {
    const value = readCrossHierarchyEndpoint(key, documentId);
    if (!value) return null;
    const { ref, signalSpan } = value;
    const name = hierarchyEndpointLabel(root, ref.occurrencePath, ref.localId, ref.terminalId);
    const label = signalSpan ? name + `[${signalSpan.left}${signalSpan.left === signalSpan.right ? "" : ":" + signalSpan.right}]` : name;
    return { key, label, kind: ref.terminalId ? "pin" : ref.kind, owner: hierarchyEndpointOwner(root, ref.occurrencePath) };
  }
  function choices(label, root = rootModuleName, coverage = {}) {
    const encoded = describe(label, root);
    if (encoded) return [encoded];
    const matching = name => {
      const matches = new Map();
      for (const entry of entries(root, { exact: name, coverage })) matches.set(entry.key, entry);
      return [...matches.values()];
    };
    const exact = matching(label);
    if (exact.length || coverage.reason) return canonicalChoices(exact, documentId);
    const slice = label.match(/^(.*)\[(-?\d+)(?::(-?\d+))?\]$/);
    if (!slice) return [];
    const ranges = new Map();
    for (const entry of matching(slice[1])) {
      if (entry.kind !== "port" && entry.kind !== "net") continue;
      const { ref } = readCrossHierarchyEndpoint(entry.key, documentId);
      const key = crossHierarchyEndpointKey({ ...ref, kind: "net" },
        { signalId: ref.localId, left: Number(slice[2]), right: Number(slice[3] ?? slice[2]) });
      ranges.set(key, { ...describe(key, root), direction: entry.direction });
    }
    return [...ranges.values()];
  }
  function resolve(label, root = rootModuleName) {
    const coverage = {};
    const matches = choices(label, root, coverage);
    if (coverage.reason) throw Object.assign(pathError("budget",
      "Endpoint lookup reached the " + coverage.reason + " limit. Choose a smaller root module."), { pathContext: coverage });
    if (matches.length > 1) throw pathError("ambiguous-endpoint", `More than one object has the path ${label}.`);
    return matches[0]?.key ?? null;
  }
  return { rootModuleName, entries, choices, resolve, describe,
    label: (key, root) => describe(key, root)?.label ?? null };
}

function canonicalChoices(matches, documentId) {
  // Retain the established identity for a port and its own declared signal.
  // A same-name parent pin introduces a real choice of occurrence.
  if (matches.length !== 2) return matches;
  const port = matches.find(entry => entry.kind === "port"), net = matches.find(entry => entry.kind === "net");
  if (port && net) {
    const { ref } = readCrossHierarchyEndpoint(port.key, documentId);
    if (crossHierarchyEndpointKey({ ...ref, kind: "net" }) === net.key) return [port];
  }
  return matches;
}

export function resolveLocalCrossHierarchyEndpoint(graph, key, { documentId, unitId, occurrencePath }) {
  const identity = { documentId, unitId, occurrencePath };
  const [type, name, first, second] = key.startsWith("[") ? JSON.parse(key) : [];
  // Persisted bit ranges can be valid before a path index has resolved this
  // particular range. The occurrence query checks their declaration and bounds.
  if (type !== "signal" && !netlistPathIndex(graph).endpoints.has(key)) throw pathError("invalid-endpoint", `Unknown path endpoint ${key}`);
  if (type === "net") return { ref: { ...identity, kind: "net", localId: name } };
  if (type === "signal") return { ref: { ...identity, kind: "net", localId: name },
    signalSpan: { signalId: name, left: first, right: second } };
  if (type === "port") return { ref: { ...identity, kind: "port", localId: first } };
  const node = findGraphNodeById(graph, type === "pin" ? name : key);
  if (node?.kind === "cell") return { ref: { ...identity, kind: "cell", localId: node.ref?.instance || node.label,
    ...(type === "pin" && { terminalId: first }) } };
  if (node?.kind === "input" || node?.kind === "output") return { ref: { ...identity, kind: "port",
    localId: node.ref?.name || node.label } };
  throw pathError("invalid-endpoint", `The endpoint ${key} has no hierarchical identity.`);
}

export function readCrossHierarchyPathQuery(fullGraph, query, { documentId, unitId, rootModuleName, occurrencePath = [] }) {
  const endpoint = key => {
    const hierarchical = readCrossHierarchyEndpoint(key, documentId);
    if (hierarchical) return hierarchical;
    return resolveLocalCrossHierarchyEndpoint(fullGraph, key, { documentId, unitId, occurrencePath });
  };
  return {
    documentId, rootModuleName: query.rootModuleName || rootModuleName || unitId,
    starts: query.starts.map(endpoint), ends: query.ends.map(endpoint), through: (query.through || []).map(endpoint),
  };
}

export async function buildCrossHierarchyPathQuery(fullGraph, options) {
  const documentId = options.artifactIdentity?.documentId || "netlist:cross-path";
  const unitId = options.module.name;
  const scope = { documentId, unitId, rootModuleName: options.occurrenceRootModuleName, occurrencePath: options.occurrencePath || [] };
  const query = readCrossHierarchyPathQuery(fullGraph, options.showPath, scope);
  const connectivity = { ...netlistRecognitionOptions(options), graphOverrides: options.graphOverrides };
  const result = await queryCrossHierarchyPath(options.document?.model || { modules: options.moduleLibrary }, {
    ...query, ...connectivity, signal: options.signal,
    readTemplates: options.document ? () => readNetlistConnectivityTemplates(options.document, connectivity) : undefined
  });
  return { ...result, fullGraph, visibleGraph: { ...result.visibleGraph, moduleName: unitId } };
}
