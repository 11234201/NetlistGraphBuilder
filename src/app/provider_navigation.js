import { getProviderModuleSource, shareProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { providerModuleStub } from "../domains/netlist/provider_ir_adapter.js";
import { crossHierarchyEndpointKey } from "../contracts/show_path.js";
import { ProviderDtoError } from "../contracts/data_provider.js";
import { resolveProviderOccurrence } from "../application/provider_lazy_loader.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";

const invalid = () => { throw Object.assign(new Error("A canonical Provider endpoint is required"), { code: "INVALID_ARGUMENT" }); };
const samePath = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A typed endpoint can be resolved by the Provider before a full module exists.
// Keep literal identifiers intact; a slash or brackets never imply hierarchy.
function reference(value, scope, across = false) {
  let input = value?.providerObjectRef || value;
  if (typeof input === "string") {
    if (input.startsWith("[")) {
      let key;
      try { key = JSON.parse(input); } catch { invalid(); }
      if (key[0] === "pin" && typeof key[1] === "string") input = { kind: "pin", canonicalId: key[1].replace(/^cell:/, ""), terminalId: key[2] };
      else if (key[0] === "net" || key[0] === "signal")
        input = { kind: "net", canonicalId: key[1], signalSpan: key[0] === "signal" ? { signalId: key[1], left: key[2], right: key[3] } : null };
      else if (key[0] === "port") input = { kind: "port", canonicalId: key[2] };
      else if (key[0] === "hierarchy-endpoint") input = { moduleName: key[1], occurrencePath: key[2], kind: key[3],
        canonicalId: key[4], terminalId: key[5], signalSpan: key[6] ? { signalId: key[4], left: key[6][0], right: key[6][1] } : null };
      else invalid();
    } else {
      const prefix = /^(cell|net|port|input|output):/.exec(input);
      input = { kind: ["input", "output"].includes(prefix?.[1]) ? "port" : prefix?.[1] || "cell",
        canonicalId: input.slice(prefix?.[0].length || 0) };
    }
  }
  const canonicalId = input?.canonicalId ?? input?.localId ?? input?.name;
  if (input?.kind === "cell" && input.terminalId) input = { ...input, kind: "pin" };
  if (input?.kind === "pin" && !input.terminalId) invalid();
  if (typeof canonicalId !== "string" || !canonicalId || !["cell", "net", "pin", "port"].includes(input?.kind)) invalid();
  const moduleName = input.moduleName || input.unitId || scope.moduleName;
  const occurrencePath = input.occurrencePath ?? scope.occurrencePath;
  if (!Array.isArray(occurrencePath) || scope.occurrencePath.some((id, i) => occurrencePath[i] !== id) ||
      !across && (moduleName !== scope.moduleName || !samePath(scope.occurrencePath, occurrencePath))) invalid();
  return { kind: input.kind, canonicalId, escaped: input.escaped === true, displayName: input.displayName || canonicalId,
    moduleName, occurrencePath, signalSpan: input.signalSpan ?? null,
    ...(input.kind === "pin" && { terminalId: input.terminalId }) };
}

function keyFor(ref, across) {
  if (across) return crossHierarchyEndpointKey({ ...ref, unitId: ref.moduleName, localId: ref.canonicalId }, ref.signalSpan);
  if (ref.kind === "pin") return JSON.stringify(["pin", "cell:" + ref.canonicalId, ref.terminalId]);
  if (ref.kind === "net" && ref.signalSpan) return JSON.stringify(["signal", ref.canonicalId, ref.signalSpan.left, ref.signalSpan.right]);
  return ref.kind + ":" + ref.canonicalId;
}

export async function resolveProviderNavigation(module, options) {
  const source = getProviderModuleSource(module);
  if (!source?.lazy) return null;
  const { signal, commandRequestId, deferred } = options;
  const target = options.target?.providerObjectRef ?? options.target;
  const occurrencePath = target?.occurrencePath ?? options.occurrence;
  if (!occurrencePath || options.moduleName || target?.moduleName || target?.unitId ||
      samePath(occurrencePath, options.currentOccurrence || [])) return providerNavigation(module, options);
  const rootModuleName = options.rootModuleName || source.lazy.root;
  const lookup = occurrencePath.length ? options.beginLookup?.() : null;
  try {
    const owner = occurrencePath.length ? await resolveProviderOccurrence({ source, rootModuleName, occurrencePath,
      signal, context: { commandRequestId, deferred }, wasReported: wasProviderRequestReported }) : rootModuleName;
    return providerNavigation(module, { ...options, owner });
  } finally { lookup?.finish(); }
}

export function providerNavigation(module, options) {
  const source = getProviderModuleSource(module);
  if (!source?.lazy) return null;
  const { signal, commandRequestId, deferred, starts, ends, through, acrossHierarchy, faninDepth, fanoutDepth } = options;
  const target = options.target?.providerObjectRef ?? options.target;
  const moduleName = options.moduleName || target?.moduleName || target?.unitId || options.owner || module.name;
  const occurrencePath = target?.occurrencePath ?? options.occurrence ?? [];
  const rootModuleName = occurrencePath.length ? options.rootModuleName || source.lazy.root : moduleName;
  const scope = { moduleName, occurrencePath, rootModuleName };
  const shared = { ...scope, signal, commandRequestId, deferred };
  const base = { showPath: null, focusedRootNodeIds: [], coneRootNodeId: null, activeFocusedRootNodeId: null };
  if (options.moduleName && !target) return { ...shared,
    providerView: { ...base, viewMode: "search-first", providerVerifyModule: true } };
  if (starts || ends) {
    if (!starts?.length || !ends?.length) invalid();
    // Display keys cannot carry escaped names or a port's bit interval.
    // Keep typed references until the initial RPC, separate from persisted view keys.
    const refs = values => values.map(value => reference(value, scope, acrossHierarchy));
    const providerPathRefs = { starts: refs(starts), ends: refs(ends), through: refs(through || []) };
    const keys = values => values.map(ref => keyFor(ref, acrossHierarchy));
    return { ...shared, providerView: { ...base, viewMode: "whole", providerPathRefs, showPath: {
      enabled: true, starts: keys(providerPathRefs.starts), ends: keys(providerPathRefs.ends),
      through: keys(providerPathRefs.through), acrossHierarchy, rootModuleName } } };
  }
  const root = reference(target, scope);
  if (root.kind === "pin") invalid();
  const id = keyFor(root, false);
  return { ...shared, providerView: { ...base, viewMode: "focused", providerRoots: [root],
    focusedRootNodeIds: [id], activeFocusedRootNodeId: id, coneRootNodeId: id,
    ...(faninDepth !== undefined && { faninDepth }), ...(fanoutDepth !== undefined && { fanoutDepth }) } };
}

export function providerNavigationModule(current, name) {
  const source = getProviderModuleSource(current);
  return source?.lazy && shareProviderModuleSource(providerModuleStub(source.info, name), source);
}

export function directProviderParams(scope, options, source, requestId) {
  const path = options.showPath?.enabled ? options.showPath : null;
  const crossHierarchy = Boolean(path?.acrossHierarchy);
  const maxNodes = Math.min(source.lazy.limits.maxNodes, options.maximumVisibleNodes ?? 512);
  const refs = values => values.map(value => reference(value, scope, crossHierarchy));
  const common = { ...scope, requestId, maxNodes, crossHierarchy };
  if (path) {
    const endpoints = options.providerPathRefs || path;
    if (endpoints.through?.length && !source.capabilities.includes("traceOrderedPath"))
      throw Object.assign(new Error("Provider does not support ordered checkpoints"), { code: "provider.unsupported-query" });
    return { ...common, queryKind: "path", starts: refs(endpoints.starts), ends: refs(endpoints.ends),
      ...(endpoints.through?.length && { through: refs(endpoints.through) }) };
  }
  const ids = options.focusedRootNodeIds ?? (options.coneRootNodeId ? [options.coneRootNodeId] : []);
  const roots = options.providerRoots || [...ids, ...(options.focusedRootNetIds || []).map(id => "net:" + id)];
  const faninDepth = options.faninDepth ?? options.coneDepth ?? 3, fanoutDepth = options.fanoutDepth ?? options.coneDepth ?? 3;
  if (Math.max(faninDepth, fanoutDepth) > source.lazy.limits.maxDepth)
    throw new ProviderDtoError("$.params", "requested cone exceeds provider depth");
  return { ...common, queryKind: "cone", roots: refs(roots), faninDepth, fanoutDepth };
}
