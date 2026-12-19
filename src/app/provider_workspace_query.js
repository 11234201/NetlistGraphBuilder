import { getProviderModuleSource, rememberProviderProjection } from "../domains/netlist/provider_source_registry.js";
import { hydrateProviderModule } from "../application/provider_lazy_loader.js";
import { directProviderParams } from "./provider_navigation.js";
import { PROVIDER_LIMITS, ProviderDtoError } from "../contracts/data_provider.js";
import { providerFocusedObjectRef, validateProviderTraceSourceRefs, validateDirectTrace, projectProviderTraceNetRefs, createProviderSourceLookup } from "../domains/netlist/provider_focused_roots.js";
import { providerModuleToIr, providerModuleStub } from "../domains/netlist/provider_ir_adapter.js";
import { buildWorkspaceGraph, applyWorkspaceGraphTransforms } from "../domains/netlist/netlist_graph_projection.js";
import { queryProviderWorkspaceRequest, captureProviderWorkspaceFailure } from "../application/provider_workspace.js";
import { netlistPathIndex } from "../domains/netlist/show_path.js";
import { projectProviderPathPresentation } from "../domains/netlist/provider_path_presentation.js";
let sequence = 0;
const prefix = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
const cancelled = () => Object.assign(new Error("Provider workspace request was cancelled"), { name: "AbortError" });
function check(source, signal) {
  if (source.signal.aborted || signal?.aborted || source.isCurrent && source.isCurrent() !== true) throw cancelled();
}
export function currentProviderWorkspaceRevision(module) {
  const source = getProviderModuleSource(module);
  if (!source) return undefined;
  try {
    check(source);
    const revision = source.availableRevision?.() ?? source.info.sourceRevision;
    if (!Number.isSafeInteger(revision) || revision < source.info.sourceRevision) throw new TypeError("Invalid available Provider revision");
    return revision;
  } catch (error) { throw captureProviderWorkspaceFailure(error, { operation: "provider.workspace.revision", designId: source.info.designId,
    documentRevision: source.info.sourceRevision, moduleName: module.name, documentId: source.documentId }); }
}

function requestScope(module, source, options) {
  const rootModuleName = options.showPath?.rootModuleName || options.occurrenceRootModuleName || module.providerRootModuleName || module.name;
  const occurrencePath = options.occurrencePath || module.occurrencePath || [];
  return { designId: source.info.designId, revision: source.info.sourceRevision, moduleName: module.name,
    rootModuleName, occurrencePath: [...occurrencePath] };
}
function requestParams(module, source, fullGraph, options) {
  const scope = requestScope(module, source, options), pathQuery = options.showPath?.enabled === true;
  const sourceLookup = createProviderSourceLookup(options.moduleLibrary, module);
  const roots = value => (Array.isArray(value) ? value : value ? [value] : []).map(value =>
    providerFocusedObjectRef(module, fullGraph, value, { ...scope, sourceLookup, moduleLibrary: options.moduleLibrary,
      crossHierarchy: pathQuery && options.showPath.acrossHierarchy === true }));
  const request = { ...scope, queryKind: pathQuery ? "path" : "cone",
    crossHierarchy: pathQuery && options.showPath.acrossHierarchy === true,
    maxNodes: options.maximumVisibleNodes ?? 512, requestId: `workspace:${prefix}:${++sequence}` };
  if (pathQuery) {
    const through = options.showPath.through;
    if (through !== undefined && (!Array.isArray(through) || through.length > PROVIDER_LIMITS.maxTraceCheckpoints))
      throw new ProviderDtoError("$.params.through", "expected a bounded ordered checkpoint list");
    if (through?.length) {
      if (!source.capabilities.includes("traceOrderedPath")) throw Object.assign(new Error("Provider does not support ordered path checkpoints"),
        { code: "provider.unsupported-query" });
      request.through = roots(through);
    }
    request.starts = roots(options.showPath.starts); request.ends = roots(options.showPath.ends);
  } else {
    request.roots = [...roots(options.focusedRootNodeIds ?? options.coneRootNodeId),
      ...roots((options.focusedRootNetIds || []).map(name => `net:${name}`))];
    request.roots = [...new Map(request.roots.map(ref => [JSON.stringify(ref), ref])).entries()]
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, ref]) => ref);
    request.faninDepth = options.faninDepth ?? options.coneDepth ?? 3;
    request.fanoutDepth = options.fanoutDepth ?? options.coneDepth ?? 3;
  }
  return request;
}

// Match typed source identities before looking at display IDs. A vector port
// may have several drawn bits, and a flattened ROI may reuse a leaf name.
function providerPathEndpoints(graph, params) {
  const index = new Map(), key = (kind, name, scope) => JSON.stringify([kind, name, scope.moduleName, scope.occurrencePath]);
  for (const node of graph.nodes) {
    const port = node.kind === "input" || node.kind === "output";
    if (!port && node.kind !== "cell") continue;
    const source = node.providerObjectRef || node.ref?.providerObjectRef;
    const name = source?.canonicalId ?? (port ? node.ref?.parentName || node.ref?.name : node.ref?.instance);
    const id = key(port ? "port" : "cell", name, source || params);
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(node);
  }
  return ref => {
    const nodes = index.get(key(ref.kind === "pin" ? "cell" : ref.kind, ref.canonicalId, ref)) || [];
    if (ref.kind === "pin") return nodes.filter(node => node.ref?.pins?.some(pin => pin.pin === ref.terminalId));
    if (!ref.signalSpan) return nodes;
    const { left, right } = ref.signalSpan;
    return nodes.filter(node => Number.isSafeInteger(node.ref.bitIndex) &&
      node.ref.bitIndex >= Math.min(left, right) && node.ref.bitIndex <= Math.max(left, right));
  };
}

// Verify the single provider witness actually links the requested endpoints.
// Retained interface declarations alone do not prove a connection. Do not
// reselect members, infer levels or reinterpret the provider's checkpoints.
function hasProviderWitness(edges, endpoint, start, end) {
  const starts = endpoint(start), ends = endpoint(end);
  if (!starts.length || !ends.length) return false;
  const slots = (ref, nodes) => ref.kind === "pin" ? new Set(nodes.flatMap(node => (node.portDescriptors || [])
    .filter(port => (port.rawPin || port.pin) === ref.terminalId).map(port => port.pin))) : null;
  const startSlots = slots(start, starts), endSlots = slots(end, ends);
  const sources = new Set(starts.map(node => node.id));
  const targets = new Set(ends.map(node => node.id)), next = new Map();
  for (const edge of edges) {
    if (startSlots && sources.has(edge.source) && !startSlots.has(edge.sourcePin)) continue;
    if (endSlots && targets.has(edge.target) && !endSlots.has(edge.targetPin)) continue;
    if (!next.has(edge.source)) next.set(edge.source, []);
    next.get(edge.source).push(edge.target);
  }
  const reached = new Set(sources);
  for (const id of reached) {
    for (const target of next.get(id) || []) {
      if (targets.has(target)) return true;
      reached.add(target);
    }
  }
  return false;
}

function providerPathReport(graph, dto, params, query, roi) {
  const endKeys = new Set(params.ends.map(ref => JSON.stringify(ref))), throughKeys = (params.through || []).map(ref => JSON.stringify(ref));
  const sameEndpoint = params.starts.some(start => {
    const key = JSON.stringify(start); return endKeys.has(key) && throughKeys.every(through => through === key);
  });
  const evidence = roi.cells.length > 0 || roi.assigns.length > 0 || sameEndpoint;
  const noPath = !dto.truncated && !dto.boundaries.length && !evidence;
  if (!params.crossHierarchy && !noPath) {
    const index = netlistPathIndex(graph);
    if ([...query.starts, ...query.ends].every(key => index.endpoints.has(key))) {
      const path = index.query(query);
      return { ...path, operation: "provider.trace-path", providerBoundaries: dto.boundaries,
        ...(dto.truncated && { status: "partial", reasons: [...path.reasons, "provider-budget"] }) };
    }
  }
  const nodeIds = new Set(noPath ? [] : graph.nodes.map(node => node.id)), edgeIds = new Set(noPath ? [] : graph.edges.map(edge => edge.id));
  // v1 returns the matched path ROI. With one pair and both source identities
  // present it proves that pair, including any ordered checkpoints. A union of
  // possible pairs cannot establish which individual endpoints are reachable.
  const capabilities = params.crossHierarchy ? { distancesAvailable: false } : {};
  const endpoint = noPath ? () => [] : providerPathEndpoints(graph, params);
  const connected = params.crossHierarchy && !noPath && !dto.truncated && !dto.boundaries.length &&
    params.starts.length === 1 && params.ends.length === 1 &&
    (sameEndpoint || hasProviderWitness(graph.edges, endpoint, params.starts[0], params.ends[0]));
  const unknown = !noPath && !connected;
  const rows = (refs, keys) => refs.map((ref, i) => {
    const [node] = endpoint(ref);
    return { ...capabilities, key: keys[i], id: keys[i], label: ref.displayName, name: ref.displayName, objectRef: ref,
      displayId: node?.id, reachable: connected, reachabilityUnknown: unknown, distanceUnknown: !params.crossHierarchy && !noPath,
      distanceLabel: "Provider path", min: null, max: null, toTarget: null };
  });
  const reasons = dto.boundaries.map(boundary => boundary.reason);
  if (dto.truncated && !reasons.includes("budget")) reasons.push("provider-budget");
  if (unknown && !reasons.length) reasons.push(params.crossHierarchy ? "provider-reachability-unknown" : "provider-distance-unavailable");
  return { ...capabilities, operation: "provider.trace-path", nodeIds, edgeIds, query,
    starts: rows(params.starts, query.starts), ends: rows(params.ends, query.ends),
    startCount: params.starts.length, endCount: params.ends.length, automaticStarts: false, automaticEnds: false,
    status: noPath ? "no-path" : connected ? "complete" : "partial", reasons,
    ...(unknown && { code: dto.truncated || reasons.includes("budget") ? "show-path.budget-truncated" : "show-path.partial" }),
    levels: new Map(), fromStart: () => new Map(),
    endpointsTruncated: false, unknownDistanceCount: params.crossHierarchy ? 0 : nodeIds.size,
    boundaryDiagnostics: dto.boundaries.map(boundary => ({ code: "provider.trace-" + boundary.reason, reason: boundary.reason })),
    boundaryDiagnosticCount: dto.boundaries.length, boundaryDiagnosticsTruncated: false,
    truncated: dto.truncated, providerBoundaries: dto.boundaries };
}

function needsTrace(options) {
  return options.showPath?.enabled || options.viewMode === "focused" &&
    (options.focusedRootNodeIds?.length || options.coneRootNodeId || options.focusedRootNetIds?.length);
}

function requestContext(module, source, options) {
  return { operation: options.showPath?.enabled ? "provider.workspace.path" : "provider.workspace.focused",
    ...(options.commandRequestId && { commandRequestId: options.commandRequestId }),
    ...(options.deferred && { deferred: true }),
    designId: source.info.designId, documentRevision: source.info.sourceRevision,
    documentId: source.documentId || options.artifactIdentity?.documentId,
    moduleName: module.name, rootModuleName: options.showPath?.rootModuleName || options.occurrenceRootModuleName || module.providerRootModuleName || module.name,
    occurrencePath: [...(options.occurrencePath || module.occurrencePath || [])], jobId: options.jobId,
    sessionId: options.artifactIdentity?.sessionId };
}

function progress(options, phase, detail) {
  try { options.onProgress?.({ phase, detail }); } catch { /* Progress is advisory. */ }
}

// Only source metadata crosses the Worker boundary. Resolving a navigation
// target and canonical pin references requires the Worker's actual full graph.
export function prepareProviderTraceRequest({ module, fullGraph, options }) {
  if (!needsTrace(options)) return null;
  progress(options, "provider.references", "Resolving provider references");
  return requestParams(module, options.providerSource, fullGraph, options);
}

const leases = new WeakMap();
let nextLease = 0;
const libraries = new WeakMap();

// Canvas drill-down can visit a verified parent without ever expanding it
// in the directory. Retain only path identities, separately for each live
// source, with room for two deep branches even after graph cache eviction.
const visitedModules = new WeakMap();
const occurrenceKey = (root, path) => JSON.stringify([root, path]);
function rememberModule(lazy, module) {
  const { providerRootModuleName: root, occurrencePath: path, name } = module;
  if (!root || !path?.length) return;
  if (!visitedModules.has(lazy)) visitedModules.set(lazy, { entries: new Map(), characters: 0 });
  const recent = visitedModules.get(lazy), key = occurrenceKey(root, path);
  if (recent.entries.has(key)) recent.characters -= key.length + recent.entries.get(key).length;
  recent.entries.delete(key);
  recent.entries.set(key, name);
  recent.characters += key.length + name.length;
  while (recent.entries.size > 2 * PROVIDER_LIMITS.maxOccurrenceDepth || recent.characters > PROVIDER_LIMITS.maxTotalCharacters) {
    const [old, value] = recent.entries.entries().next().value;
    recent.entries.delete(old);
    recent.characters -= old.length + value.length;
  }
}

function timingAncestors(lazy, { rootModuleName, occurrencePath }) {
  const visited = visitedModules.get(lazy)?.entries;
  return occurrencePath.map((_, depth) => {
    if (!depth) return rootModuleName;
    const path = occurrencePath.slice(0, depth);
    return lazy.moduleAt?.(rootModuleName, path) || visited?.get(occurrenceKey(rootModuleName, path)) || null;
  });
}

function withProjection(options, module) {
  const previous = libraries.get(module);
  if (!previous || previous.base !== options.moduleLibrary) {
    const modules = new Map((options.moduleLibrary || []).map(item => [item.name, item]));
    modules.set(module.name, module);
    // A paged directory may not contain the next level yet. The overview
    // still needs those module names to resolve the direct hierarchy cells.
    for (const cell of module.cells) if (cell.isHinst && !modules.has(cell.type))
      modules.set(cell.type, providerModuleStub(module.providerBinding, cell.type));
    libraries.set(module, { base: options.moduleLibrary, library: [...modules.values()] });
  }
  return { ...options, module, moduleLibrary: libraries.get(module).library, preparedFullGraph: null };
}

export async function buildLiveWorkspace(input, source, build, controller) {
  const { module } = input;
  const abort = () => controller.abort();
  check(source, input.signal);
  if (!leases.has(source)) leases.set(source, ++nextLease);
  const providerSource = { info: source.info, capabilities: source.capabilities, documentId: source.documentId,
    leaseId: leases.get(source), availableRevision: currentProviderWorkspaceRevision(module) };
  let options = { ...input, signal: controller.signal, providerSource };
  const context = requestContext(module, source, options);
  if (source.lazy && input.timing && !input.timing.providerBinding && context.occurrencePath.length) {
    // Send only the selected branch to the timing matcher. Directory stubs
    // remain structural source data, without fabricated cells or ports.
    providerSource.timingAncestors = timingAncestors(source.lazy, context);
  }
  const checkRevision = () => {
    check(source, controller.signal);
    if (currentProviderWorkspaceRevision(module) !== providerSource.availableRevision) throw cancelled();
  };
  source.signal.addEventListener("abort", abort, { once: true });
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (source.lazy && needsTrace(options) && !options.navigationFocus && !options.pinNavigation) {
      progress(options, "fetching", "Fetching provider region");
      const scope = requestScope(module, source, options);
      const result = await queryProviderWorkspaceRequest({ source, context, signal: controller.signal,
        makeParams: () => directProviderParams(scope, options, source, `workspace:${prefix}:${++sequence}`),
        ownsProjectionFailure: error => error instanceof ProviderDtoError || error?.code?.startsWith("provider."),
        async toResult(dto, params) {
          checkRevision();
          validateDirectTrace(dto.module, params);
          const projection = providerModuleToIr(dto.module, { hydrated: false, childCount: module.providerChildCount });
          // The IR already crosses the Worker boundary as the active source.
          // Retain only trace metadata here to avoid a second payload copy.
          const { boundaries, truncated } = dto;
          const result = await build({ ...withProjection(options, projection),
            providerTrace: { dto: { boundaries, truncated }, params, direct: true } });
          checkRevision();
          rememberModule(source.lazy, projection);
          rememberProviderProjection(result.fullGraph, projection);
          rememberProviderProjection(result.graph, projection);
          return result;
        } });
      checkRevision();
      return result;
    }
    if (source.lazy && (options.viewMode !== "search-first" || options.providerVerifyModule || options.navigationFocus || options.pinNavigation)) {
      const includeLeafCells = options.viewMode !== "hierarchy-overview" && !options.providerVerifyModule;
      progress(options, "fetching", includeLeafCells ? "Fetching module from provider" : "Fetching hierarchy overview");
      const projection = await hydrateProviderModule({ source, scope: requestScope(module, source, options),
        signal: controller.signal, context, includeLeafCells, toModule: dto => providerModuleToIr(dto, { hydrated: includeLeafCells }) });
      checkRevision();
      options = withProjection(options, projection);
    }
    let result = await build(options);
    checkRevision();
    if (result.providerRequest) {
      progress(options, "fetching", "Fetching trace from provider");
      // Cache the DTO only after the Worker's canonical source validation.
      // Downstream layout and rendering errors keep their own diagnostics.
      result = await queryProviderWorkspaceRequest({ source, context, signal: controller.signal,
        makeParams: () => result.providerRequest, ownsProjectionFailure: error => error?.workerPhase === "provider.projection",
        toResult(dto, params) {
          checkRevision();
          return build({ ...options, providerTrace: { dto, params } });
        } });
      checkRevision();
    }
    if (source.lazy && options.module !== module) {
      rememberModule(source.lazy, options.module);
      rememberProviderProjection(result.fullGraph, options.module);
    }
    return result;
  } catch (error) {
    checkRevision();
    if (error?.workerPhase === "provider.references")
      throw captureProviderWorkspaceFailure(error, context);
    throw error;
  } finally {
    source.signal.removeEventListener("abort", abort);
    input.signal?.removeEventListener("abort", abort);
  }
}

// Null preserves the synchronous offline path. Each live request has its own
// cancellation signal; only completed normalized DTOs share a bounded cache.
export function queryProviderWorkspace({ module, fullGraph, options }) {
  const source = options.providerSource || getProviderModuleSource(module);
  if (!source || !needsTrace(options)) return null;
  const context = requestContext(module, source, options);
  const project = (dto, params) => {
    progress(options, "provider.projection", "Preparing provider trace");
    return projectTrace({ module, fullGraph, options, context, dto, params });
  };
  if (options.providerTrace) return project(options.providerTrace.dto, options.providerTrace.params);
  progress(options, "fetching", "Fetching trace from provider");
  return queryProviderWorkspaceRequest({ source, context, signal: options.signal,
    makeParams: () => requestParams(module, source, fullGraph, options), toResult: project });
}

function projectTrace({ module, fullGraph, options, context, dto, params }) {
  const direct = options.providerTrace?.direct === true;
  if (!direct) validateProviderTraceSourceRefs(dto, { module, moduleLibrary: options.moduleLibrary,
    rootModuleName: params.rootModuleName, occurrencePath: params.occurrencePath, crossHierarchy: params.crossHierarchy });
  const roi = direct ? module : providerModuleToIr(dto.module), currentProviderRevision = options.providerSource?.availableRevision ?? currentProviderWorkspaceRevision(module);
  const moduleLibrary = (options.moduleLibrary || []).filter(item => item.name !== roi.name).concat(roi);
  const graph = projectProviderTraceNetRefs(direct ? fullGraph : buildWorkspaceGraph(roi, { ...options, moduleLibrary, currentProviderRevision,
    connectionMode: options.preserveLegacyProjection ? undefined : options.presentationPolicy?.connectionMode }), roi);
  const transforms = { unroutedNets: options.graphOverrides?.unroutedNets, useFanoutHubs: options.useFanoutHubs !== false };
  // The remote query owns ROI membership. A second local cone/path query
  // could discard remote boundary objects or reinterpret hierarchical IDs.
  const path = params.queryKind === "path" ? providerPathReport(graph, dto, params, options.showPath, roi) : null;
  const membership = path?.status === "no-path" ? { ...graph, nodes: [], edges: [] } : graph;
  const result = { fullGraph, path, visibleGraph: applyWorkspaceGraphTransforms(membership,
    { ...transforms, fullGraph, preserveLegacyProjection: options.preserveLegacyProjection }) };
  const visibleGraph = params.queryKind === "path" && params.crossHierarchy
    ? projectProviderPathPresentation(result.visibleGraph, params) : result.visibleGraph;
  return { ...result, fullGraph, visibleGraph: { ...visibleGraph,
    view: { ...visibleGraph.view, mode: params.queryKind === "path" ? params.crossHierarchy ? "cross-hierarchy-path" : "provider-path" : "focused",
      rootNodeIds: options.focusedRootNodeIds || [], rootNetIds: options.focusedRootNetIds || [],
      providerTrace: true, providerQueryKind: params.queryKind,
      providerSourceScope: Object.freeze({ designId: params.designId, sourceRevision: params.revision,
        moduleName: params.moduleName, rootModuleName: params.rootModuleName,
        occurrencePath: Object.freeze([...params.occurrencePath]),
        ...(context.documentId && { documentId: context.documentId }) }),
      providerBoundaries: dto.boundaries, truncated: dto.truncated || result.visibleGraph.view?.truncated === true } } };
}
