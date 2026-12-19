import { findGraphNodeById, resolveGraphSignalRange } from "./graph_object_refs.js";

const indexes = new WeakMap();
const formalPins = new WeakMap();
function pins(cell) {
  if (!formalPins.has(cell)) formalPins.set(cell, new Map((cell.pins || []).map(pin => [pin.pin, pin])));
  return formalPins.get(cell);
}
const invalid = () => Object.assign(new Error("The selected endpoint has no valid Provider source identity"),
  { code: "provider.invalid-endpoint" });
// The first selection resolves synchronously. A cell or pin lookup needs
// just the instance names, even when the module has many more nets.
function index(module, kind) {
  let cached = indexes.get(module);
  if (!cached) indexes.set(module, cached = Object.create(null));
  if (cached[kind]) return cached[kind];
  const entries = new Map();
  if (kind === "cell") {
    for (const cell of module.cells || []) entries.set(cell.instance, cell);
  } else if (kind === "port" || kind === "net") {
    const rows = kind === "port" ? module.ports : module.nets;
    for (const row of rows || []) entries.set(row.name, row);
  } else throw invalid();
  cached[kind] = entries;
  return entries;
}
const samePath = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

export function createProviderSourceLookup(moduleLibrary = [], module) {
  const modules = new Map(moduleLibrary.map(item => [item.name, item]));
  if (module) modules.set(module.name, module);
  const occurrences = new Map();
  const resolve = (rootModuleName, occurrencePath = []) => {
    if (typeof rootModuleName !== "string" || !Array.isArray(occurrencePath) || occurrencePath.length > 64 ||
        occurrencePath.some(name => typeof name !== "string" || !name)) throw invalid();
    const key = JSON.stringify([rootModuleName, occurrencePath]);
    if (occurrences.has(key)) return occurrences.get(key);
    let target = modules.get(rootModuleName);
    if (!target) throw invalid();
    for (const name of occurrencePath) {
      const instance = index(target, "cell").get(name);
      if (!instance?.isHinst) throw invalid();
      target = modules.get(instance.type);
      if (!target) throw invalid();
    }
    occurrences.set(key, target);
    return target;
  };
  resolve.object = (rootModuleName, occurrencePath, kind, canonicalId, terminalId) => {
    const target = resolve(rootModuleName, occurrencePath);
    const normalized = ["input", "output"].includes(kind) ? "port" : kind === "pin" ? "cell" : kind;
    const object = index(target, normalized).get(canonicalId);
    if (!object || terminalId != null && normalized !== "cell" || kind === "pin" && !terminalId) throw invalid();
    const pin = terminalId ? pins(object).get(terminalId) : null;
    if (terminalId && !pin) throw invalid();
    return { module: target, object, ...(pin && { pin }) };
  };
  return Object.freeze(resolve);
}

// Every identity is proven by original IR. Display labels never establish a
// net, formal pin or escaped identifier, including names ending in [n:m].
export function providerFocusedObjectRef(module, graph, value, scope = {}) {
  let kind, name, terminalId, span, path = scope.occurrencePath || [], target = module;
  let graphKey = false;
  if (value && typeof value === "object") {
    const ref = value.ref || value;
    kind = ref.kind; name = ref.canonicalId ?? ref.localId; terminalId = ref.terminalId;
    graphKey = ref.canonicalId == null;
    span = value.signalSpan ?? ref.signalSpan; path = ref.occurrencePath ?? path;
    const unit = ref.moduleName ?? ref.unitId ?? module.name;
    target = unit === module.name ? module : (scope.moduleLibrary || []).find(item => item.name === unit);
    if (!target || (!scope.crossHierarchy && (unit !== module.name || !samePath(path, scope.occurrencePath)))) throw invalid();
  } else if (typeof value === "string") {
    if (value.startsWith("[")) {
      let parts; try { parts = JSON.parse(value); } catch { throw invalid(); }
      if (parts[0] === "hierarchy-endpoint") return providerFocusedObjectRef(module, graph, {
        unitId: parts[1], occurrencePath: parts[2], kind: parts[3], canonicalId: parts[4], terminalId: parts[5],
        ...(parts[6] && { signalSpan: { signalId: parts[4], left: parts[6][0], right: parts[6][1] } })
      }, scope);
      if (parts[0] === "pin") { kind = "pin"; terminalId = parts[2]; value = parts[1]; }
      else if (parts[0] === "net" || parts[0] === "signal") {
        kind = "net"; name = parts[1];
        if (parts[0] === "signal") span = { signalId: name, left: parts[2], right: parts[3] };
      } else if (parts[0] === "port") { kind = "port"; name = parts[2]; }
      else throw invalid();
    }
    if (!name) {
      if (value.startsWith("net:")) { kind = "net"; name = value.slice(4); graphKey = true; }
      else {
        const node = findGraphNodeById(graph, value);
        const providerRef = node?.providerObjectRef || node?.ref?.providerObjectRef;
        if (providerRef) return providerFocusedObjectRef(module, graph, {
          ...providerRef, ...(terminalId && { kind: "pin", terminalId })
        }, scope);
        if (node?.kind === "cell") {
          kind = terminalId ? "pin" : "cell"; name = node.ref?.instance;
          if (terminalId) {
            const formal = (node.portDescriptors || node.ports || []).find(pin =>
              pin.pin === terminalId || pin.terminalId === terminalId || pin.rawPin === terminalId);
            terminalId = formal?.rawPin || formal?.pin || terminalId;
          }
        } else if (["input", "output"].includes(node?.kind)) {
          kind = "port"; name = node.ref?.parentName || node.ref?.name;
          if (Number.isSafeInteger(node.ref?.bitIndex)) span = { signalId: name, left: node.ref.bitIndex, right: node.ref.bitIndex };
        } else throw invalid();
      }
    }
  } else throw invalid();
  if (["input", "output"].includes(kind)) kind = "port";
  if (terminalId && kind === "cell") kind = "pin";
  const entries = index(target, kind === "pin" ? "cell" : kind);
  // A scalar named a[3:0] can coexist with the vector a. Only the graph's
  // explicit qualification proves that the bare UI key means a slice.
  const ids = graph?.signalConnections?.signalIds || {};
  const qualified = graphKey && Object.hasOwn(ids, name) && ids[name] !== name;
  if (kind === "net" && (!entries.has(name) || qualified) && target === module && !span) {
    if (!graph) throw invalid();
    const range = resolveGraphSignalRange(graph, name);
    const sourceName = Object.entries(ids).find(([, id]) => id === name || id === range?.signalId)?.[0];
    if (sourceName) { name = sourceName; span = range ? { signalId: name, left: range.left, right: range.right } : null; }
    else if (qualified) throw invalid();
  }
  if (kind === "port" && !entries.has(name) && target === module && !span) {
    const node = graph.nodes.find(node => ["input", "output"].includes(node.kind) && node.ref?.name === name);
    if (node?.ref?.parentName && Number.isSafeInteger(node.ref.bitIndex)) {
      name = node.ref.parentName; span = { signalId: name, left: node.ref.bitIndex, right: node.ref.bitIndex };
    }
  }
  const declaration = entries.get(name);
  if (!declaration || kind === "pin" && !pins(declaration).has(terminalId)) throw invalid();
  if (scope.sourceLookup && scope.sourceLookup(scope.rootModuleName, path) !== target) throw invalid();
  if (span) {
    const range = declaration.range;
    if (!["net", "port"].includes(kind) || span.signalId !== name || !range ||
        ![span.left, span.right].every(Number.isSafeInteger) ||
        Math.min(span.left, span.right) < Math.min(range.msb, range.lsb) ||
        Math.max(span.left, span.right) > Math.max(range.msb, range.lsb)) throw invalid();
  }
  return { canonicalId: name, displayName: declaration.instanceDisplayName || declaration.displayName || name,
    escaped: declaration.escaped === true, kind, moduleName: target.name, occurrencePath: [...path],
    signalSpan: span ? { signalId: name, left: span.left, right: span.right } : null,
    ...(kind === "pin" && { terminalId }) };
}

export function validateProviderTraceSourceRefs(dto, { module, moduleLibrary = [], rootModuleName, occurrencePath = [], crossHierarchy = false }) {
  const lookup = createProviderSourceLookup(moduleLibrary, module);
  const sourceIdentities = new Set();
  const fail = cause => { throw Object.assign(new Error("Provider trace object does not belong to the requested source hierarchy", cause === undefined ? undefined : { cause }),
    { code: "provider.invalid-source-ref" }); };
  function occurrence(ref) {
    let target; try { target = lookup(rootModuleName, ref.occurrencePath); } catch (error) { fail(error); }
    if (target.name !== ref.moduleName) fail();
    return target;
  }
  const sameRange = (a, b) => (a?.msb ?? null) === (b?.msb ?? null) && (a?.lsb ?? null) === (b?.lsb ?? null);
  function validateDeclaration(kind, entry, declaration, ref) {
    if (!declaration || ref && (ref.kind !== kind || ref.escaped !== (declaration.escaped === true))) fail();
    if (kind === "cell") {
      if (declaration.isHinst !== entry.isHinst || entry.type !== (declaration.providerCellType || declaration.type) ||
          entry.isHinst && entry.moduleName !== declaration.type) fail();
      const sourcePins = pins(declaration);
      for (const pin of entry.pins) {
        const source = sourcePins.get(pin.canonicalId);
        if (!source || pin.escaped !== (source.escaped === true) || pin.direction !== source.direction || !sameRange(pin.range, source.range)) fail();
      }
    } else if (!sameRange(entry.range, declaration.range) || kind === "port" && entry.direction !== declaration.direction) fail();
  }
  for (const [kind, declarations] of [["cell", dto.module.cells], ["port", dto.module.ports], ["net", dto.module.nets]]) {
    for (const entry of declarations) {
      if (entry.sourceRef) {
        const ref = entry.sourceRef, target = occurrence(ref);
        if (ref.signalSpan !== null) throw Object.assign(new Error("Provider trace source intervals are not supported by this view"),
          { code: "provider.unsupported-source-span" });
        const sourceIdentity = JSON.stringify([kind, ref.moduleName, ref.occurrencePath, ref.canonicalId]);
        if (sourceIdentities.has(sourceIdentity)) fail();
        sourceIdentities.add(sourceIdentity);
        if (occurrencePath.some((name, i) => ref.occurrencePath[i] !== name) ||
            !crossHierarchy && ref.occurrencePath.length !== occurrencePath.length) fail();
        const declaration = index(target, kind).get(ref.canonicalId);
        validateDeclaration(kind, entry, declaration, ref);
      } else validateDeclaration(kind, entry, index(module, kind).get(entry.canonicalId));
    }
  }
}

// A direct ROI has no local implementation to compare against. It must still
// prove the requested roots and preserve local/descendant occurrence scope.
export function validateDirectTrace(module, params) {
  const identities = new Set();
  const key = ref => JSON.stringify([ref.kind, ref.moduleName, ref.occurrencePath, ref.canonicalId]);
  function reject() {
    throw Object.assign(new Error("Provider region does not match the requested source identities"), { code: "provider.invalid-source-ref" });
  }
  for (const [kind, declarations] of [["cell", module.cells], ["port", module.ports], ["net", module.nets]]) {
    for (const row of declarations) {
      const ref = row.sourceRef || { kind, canonicalId: row.canonicalId, moduleName: params.moduleName, occurrencePath: params.occurrencePath };
      if (ref.kind !== kind || ref.signalSpan || identities.has(key(ref)) ||
          params.occurrencePath.some((part, i) => part !== ref.occurrencePath[i]) ||
          ref.occurrencePath.length === params.occurrencePath.length && ref.moduleName !== params.moduleName ||
          !params.crossHierarchy && ref.occurrencePath.length !== params.occurrencePath.length) reject();
      identities.add(key(ref));
    }
  }
  if (params.roots?.some(ref => !identities.has(key(ref)))) reject();
}

export function projectProviderTraceNetRefs(graph, module) {
  let hasSourceRefs = false;
  for (const node of graph.nodes) if (node.providerObjectRef || node.ref?.providerObjectRef) {
    hasSourceRefs = true;
    if (Number.isSafeInteger(node.ref?.bitIndex)) throw Object.assign(new Error("Provider trace source intervals are not supported by this view"),
      { code: "provider.unsupported-source-span" });
  }
  const refs = new Map(module.nets.filter(net => net.providerObjectRef).map(net => [net.name, net.providerObjectRef]));
  if (!refs.size) return hasSourceRefs ? { ...graph, providerSourceRefs: true } : graph;
  const signals = new Map(Object.entries(graph.signalConnections?.signalIds || {}).map(([name, id]) => [id, name]));
  return { ...graph, providerSourceRefs: true, edges: graph.edges.map(edge => {
    const name = signals.get(edge.signalSpan?.signalId) || edge.signalSpan?.rootName || edge.net;
    const providerObjectRef = refs.get(name);
    return providerObjectRef ? { ...edge, providerObjectRef } : edge;
  }) };
}
