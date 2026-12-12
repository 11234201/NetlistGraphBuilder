import { getProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { PROVIDER_LIMITS, ProviderDtoError } from "../contracts/data_provider.js";
import { providerFocusedObjectRef, validateProviderTraceSourceRefs, projectProviderTraceNetRefs, createProviderSourceLookup } from "../domains/netlist/provider_focused_roots.js";
import { providerModuleToIr } from "../domains/netlist/provider_ir_adapter.js";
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

function providerPathReport(graph, dto, params, query) {
  const endKeys = new Set(params.ends.map(ref => JSON.stringify(ref))), throughKeys = (params.through || []).map(ref => JSON.stringify(ref));
  const sameEndpoint = params.starts.some(start => {
    const key = JSON.stringify(start); return endKeys.has(key) && throughKeys.every(through => through === key);
  });
  const evidence = dto.module.cells.length > 0 || dto.module.assigns.length > 0 || sameEndpoint;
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
  // v1 returns a path ROI, not distances or a per-object cross-occurrence map.
  // Preserve the returned membership and expose unknown distances explicitly.
  const capabilities = params.crossHierarchy ? { distancesAvailable: false } : {};
  const rows = (refs, keys) => refs.map((ref, i) => {
    const node = graph.nodes.find(node => ref.kind === "port" ? node.ref?.name === ref.canonicalId :
      ["cell", "pin"].includes(ref.kind) && node.ref?.instance === ref.canonicalId);
    return { ...capabilities, key: keys[i], id: keys[i], label: ref.displayName, name: ref.displayName, objectRef: ref,
      displayId: noPath ? undefined : node?.id, reachable: false, reachabilityUnknown: !noPath, distanceUnknown: !noPath,
      distanceLabel: "Provider path", min: null, max: null, toTarget: null };
  });
  return { ...capabilities, operation: "provider.trace-path", nodeIds, edgeIds, query,
    starts: rows(params.starts, query.starts), ends: rows(params.ends, query.ends),
    startCount: params.starts.length, endCount: params.ends.length, automaticStarts: false, automaticEnds: false,
    status: noPath ? "no-path" : "partial",
    reasons: [...dto.boundaries.map(boundary => boundary.reason), ...(!noPath ? ["provider-distance-unavailable"] : [])],
    levels: new Map(), fromStart: () => new Map(),
    endpointsTruncated: false, unknownDistanceCount: nodeIds.size,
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
export async function buildLiveWorkspace(input, source, build, controller) {
  const { module } = input;
  const abort = () => controller.abort();
  check(source, input.signal);
  if (!leases.has(source)) leases.set(source, ++nextLease);
  const providerSource = { info: source.info, capabilities: source.capabilities, documentId: source.documentId,
    leaseId: leases.get(source), availableRevision: currentProviderWorkspaceRevision(module) };
  const options = { ...input, signal: controller.signal, providerSource };
  const context = requestContext(module, source, options);
  const checkRevision = () => {
    check(source, controller.signal);
    if (currentProviderWorkspaceRevision(module) !== providerSource.availableRevision) throw cancelled();
  };
  source.signal.addEventListener("abort", abort, { once: true });
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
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
  validateProviderTraceSourceRefs(dto, { module, moduleLibrary: options.moduleLibrary,
    rootModuleName: params.rootModuleName, occurrencePath: params.occurrencePath, crossHierarchy: params.crossHierarchy });
  const roi = providerModuleToIr(dto.module), currentProviderRevision = options.providerSource?.availableRevision ?? currentProviderWorkspaceRevision(module);
  const moduleLibrary = (options.moduleLibrary || []).filter(item => item.name !== roi.name).concat(roi);
  const graph = projectProviderTraceNetRefs(buildWorkspaceGraph(roi, { ...options, moduleLibrary, currentProviderRevision,
    connectionMode: options.preserveLegacyProjection ? undefined : options.presentationPolicy?.connectionMode }), roi);
  const transforms = { unroutedNets: options.graphOverrides?.unroutedNets, useFanoutHubs: options.useFanoutHubs !== false };
  // The remote query owns ROI membership. A second local cone/path query
  // could discard remote boundary objects or reinterpret hierarchical IDs.
  const path = params.queryKind === "path" ? providerPathReport(graph, dto, params, options.showPath) : null;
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
