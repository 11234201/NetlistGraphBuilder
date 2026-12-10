import { pathError, SHOW_PATH_POLICY } from "../contracts/show_path.js";
import { queryCrossHierarchyPath } from "../domains/netlist/cross_hierarchy_path.js";
import { netlistPathIndex } from "../domains/netlist/show_path.js";
import { findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { readNetlistConnectivityTemplates } from "../domains/netlist/netlist_feature.js";

const ENDPOINT = "hierarchy-endpoint";

export function crossHierarchyEndpointKey(ref) {
  return JSON.stringify([ENDPOINT, ref.unitId, ref.occurrencePath || [], ref.kind, ref.localId, ref.terminalId || null]);
}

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

const occurrenceCatalogs = new WeakMap();
function occurrenceCatalog(design, rootModuleName) {
  let roots = occurrenceCatalogs.get(design);
  if (!roots) { roots = new Map(); occurrenceCatalogs.set(design, roots); }
  if (roots.has(rootModuleName)) return roots.get(rootModuleName);
  const modules = new Map((design.modules || []).map(module => [module.name, module]));
  const result = { modules, tree: buildModuleHierarchy(design, { rootModuleName }) };
  if (roots.size >= 8) roots.delete(roots.keys().next().value);
  roots.set(rootModuleName, result);
  return result;
}

function endpointEntry(unitId, occurrencePath, rootModuleName, kind, localId, terminalId) {
  const ref = { unitId, occurrencePath, kind, localId, terminalId };
  return { key: crossHierarchyEndpointKey(ref), kind: terminalId ? "pin" : kind,
    label: [rootModuleName, ...occurrencePath, localId, terminalId].filter(part => part != null).join("/") };
}

export function createCrossHierarchyEndpointPicker(design, documentId, rootModuleName) {
  function* entries(root = rootModuleName, exactLabel = null) {
    const { modules, tree } = occurrenceCatalog(design, root);
    const work = [...tree];
    let remaining = SHOW_PATH_POLICY.maximumObjects;
    while (work.length && remaining > 0) {
      const occurrence = work.pop();
      const path = occurrence.canonicalOccurrencePath;
      if (exactLabel && !exactLabel.startsWith([root, ...path, ""].join("/"))) continue;
      work.push(...[...occurrence.children].reverse());
      const { name, ports, nets, cells } = modules.get(occurrence.moduleName);
      for (const [kind, declarations] of [["port", ports], ["net", nets]]) {
        for (const declaration of declarations || []) {
          if (--remaining < 0) return;
          yield endpointEntry(name, path, root, kind, declaration.name);
        }
      }
      for (const cell of cells || []) {
        if (--remaining < 0) return;
        yield endpointEntry(name, path, root, "cell", cell.instance);
        for (const pin of cell.pins || []) {
          if (!pin.pin) continue;
          if (--remaining < 0) return;
          yield endpointEntry(name, path, root, "cell", cell.instance, pin.pin);
        }
      }
    }
  }
  function resolve(label, root = rootModuleName) {
    if (readCrossHierarchyEndpoint(label, documentId)) return label;
    const matching = name => {
      const matches = new Map();
      for (const entry of entries(root, name)) if (entry.label === name) matches.set(entry.key, entry);
      return [...matches.values()];
    };
    const exact = chooseExactEndpoint(matching(label), label, documentId);
    if (exact) return exact.key;
    const slice = label.match(/^(.*)\[(-?\d+)(?::(-?\d+))?\]$/);
    if (!slice) return null;
    const declarations = matching(slice[1]).filter(entry => entry.kind === "port" || entry.kind === "net");
    const declaration = chooseExactEndpoint(declarations, label, documentId);
    if (!declaration) return null;
    const [, unitId, path, , name] = JSON.parse(declaration.key);
    return JSON.stringify([ENDPOINT, unitId, path, "net", name, null, [Number(slice[2]), Number(slice[3] ?? slice[2])]]);
  }
  return {
    rootModuleName, entries, resolve,
    label(key, root = rootModuleName) {
      const value = readCrossHierarchyEndpoint(key, documentId);
      if (!value) return null;
      const { ref, signalSpan } = value;
      const label = endpointEntry(ref.unitId, ref.occurrencePath, root, ref.kind, ref.localId, ref.terminalId).label;
      return signalSpan ? label + `[${signalSpan.left}${signalSpan.left === signalSpan.right ? "" : ":" + signalSpan.right}]` : label;
    }
  };
}

function chooseExactEndpoint(matches, label, documentId) {
  if (matches.length < 2) return matches[0];
  // Ports and their own declared signals can share a name.
  const port = matches.find(entry => entry.kind === "port"), net = matches.find(entry => entry.kind === "net");
  if (matches.length === 2 && port && net) {
    const { ref } = readCrossHierarchyEndpoint(port.key, documentId);
    if (crossHierarchyEndpointKey({ ...ref, kind: "net" }) === net.key) return port;
  }
  throw pathError("ambiguous-endpoint", `More than one object has the path ${label}.`);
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
  const connectivity = { cellConfig: options.cellConfig, cellLibrary: options.cellLibrary, graphOverrides: options.graphOverrides,
    builtinCellRecognition: options.builtinCellRecognition, preserveLegacyProjection: options.preserveLegacyProjection };
  const result = await queryCrossHierarchyPath(options.document?.model || { modules: options.moduleLibrary }, {
    ...query, ...connectivity, signal: options.signal,
    readTemplates: options.document ? () => readNetlistConnectivityTemplates(options.document, connectivity) : undefined
  });
  return { ...result, fullGraph, visibleGraph: { ...result.visibleGraph, moduleName: unitId } };
}
