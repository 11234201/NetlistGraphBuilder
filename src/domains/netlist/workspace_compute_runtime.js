import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { requestWorker, workerAbortError } from "../../foundation/worker_request.js";
import { isLayoutProviderId } from "../../layout/providerDefaults.js";
import { getProviderModuleSource } from "./provider_source_registry.js";
import { restoreNetlistScene } from "./netlist_scene.js";
import { createStartDistanceReader } from "../../analysis/path_query.js";

// Single and the two Compare panes have independent lifetimes. Aborting one
// computation must not evict the other side's document or publish a stale reply.
export function createWorkspaceComputeRuntime(createWorker, { buildLiveWorkspace } = {}) {
  if (!createWorker) return null;
  const lanes = new Map();
  // A live request can be between two Worker messages while waiting for RPC.
  // Keep the entire operation cancellable even when its Worker is idle.
  const liveRequests = new Map();
  function supports({ module, layoutProvider }) {
    return module && (buildLiveWorkspace || !getProviderModuleSource(module)) && layoutProvider?.executionMode === "async" &&
      isLayoutProviderId(layoutProvider.id);
  }
  async function run(key, input, makeRequest) {
    if (input.signal?.aborted) throw workerAbortError();
    let lane = lanes.get(key);
    if (lane?.controller) {
      lane.controller.abort();
      lane = null;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (!lane) {
      lane = { worker: createWorker() };
      lanes.set(key, lane);
    }
    lane.controller = controller;
    input.signal?.addEventListener("abort", abort, { once: true });
    const signal = controller.signal;
    let replied = false;
    try {
      const request = makeRequest(lane);
      // Reprojection sends the entire routed graph back to a separate Worker.
      // Repeated wire memberships can exceed a single clone in this direction too.
      const result = await requestWorker(lane.worker, request, { signal, keepAlive: true, onProgress: input.onProgress,
        streamRequest: request.kind === "adjust" || request.kind === "timing" });
      replied = true;
      if (result?.providerRequest && input.providerSource && !input.providerTrace) return result;
      if (!result?.graph || !result.scene) throw new Error("Missing computed workspace");
      // The private paint index contains typed buffers. It belongs to the
      // restored scene closure, never to the public immutable graph snapshot.
      const { scene, distanceData, ...workspace } = result;
      if (workspace.graph.path && workspace.graph.path.distancesAvailable !== false) {
        const read = input.autoGraph?.path?.fromStart || input.graph?.path?.fromStart || createStartDistanceReader(distanceData);
        for (const graph of [workspace.graph, workspace.autoGraph, workspace.sourceGraph]) {
          if (graph?.path) graph.path.fromStart = read;
        }
      }
      const data = await adoptWorkerSnapshot(workspace, { signal, allowFunctions: true });
      if (signal.aborted) throw workerAbortError();
      try { return { ...data, scene: restoreNetlistScene(scene) }; }
      catch (error) { error.workerPhase = "scene"; throw error; }
    } catch (error) {
      if (lanes.get(key) === lane) lanes.delete(key);
      if (replied) lane.worker.terminate();
      if (error.workerPhase === "scene") input.onSceneFailure?.(error);
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", abort);
      lane.controller = null;
    }
  }
  async function build(input) {
    if (input.signal?.aborted) throw workerAbortError();
    const key = input.compareQuery?.side || "single";
    liveRequests.get(key)?.abort();
    const source = getProviderModuleSource(input.module);
    if (!source || !buildLiveWorkspace) return buildWorkspace(input);
    const controller = new AbortController();
    liveRequests.set(key, controller);
    try { return await buildLiveWorkspace(input, source, buildWorkspace, controller); }
    finally { if (liveRequests.get(key) === controller) liveRequests.delete(key); }
  }
  function buildWorkspace(input) {
    const { document, module, moduleLibrary, artifactCache, layoutProvider, signal, onProgress, onSceneFailure,
      cellLibrary, timing, ...options } = input;
    const scope = JSON.stringify([options.artifactIdentity?.documentId, options.artifactIdentity?.sourceRevision]);
    return run(options.compareQuery?.side || "single", input, lane => {
      const library = moduleLibrary?.includes(module) ? moduleLibrary : [module, ...(moduleLibrary || []).filter(m => m.name !== module.name)];
      const reload = lane.scope !== scope || lane.library !== library;
      const sources = reload ? { moduleLibrary: library } : undefined;
      if (reload || timing !== lane.timing) options.timing = timing;
      if (reload || cellLibrary !== lane.cellLibrary) options.cellLibrary = cellLibrary;
      Object.assign(lane, { scope, library, timing, cellLibrary });
      return { kind: "workspace", scope, sources, moduleName: module.name, provider: layoutProvider.id, options };
    });
  }
  function project(input, kind, key) {
    const { signal, onProgress, ...options } = input;
    // Inspector edits update these two dictionaries in place. Capture the
    // current choices before the sender yields between graph fragments.
    if (options.timingOptions) {
      const { badgeChoices, badgePositions } = options.timingOptions;
      options.timingOptions = { ...options.timingOptions,
        ...(badgeChoices && { badgeChoices: { ...badgeChoices } }),
        ...(badgePositions && { badgePositions: { ...badgePositions } }) };
    }
    for (const name of ["graph", "autoGraph"]) {
      if (!options[name]?.path) continue;
      const { fromStart, ...path } = options[name].path;
      options[name] = { ...options[name], path };
    }
    return run(key, input, () => ({ kind, options }));
  }
  const adjust = input => project(input, "adjust", "adjust");
  const timing = input => project(input, "timing", "timing:" + (input.side || "single"));
  function dispose() {
    for (const controller of liveRequests.values()) controller.abort();
    liveRequests.clear();
    for (const lane of lanes.values()) {
      if (lane.controller) lane.controller.abort();
      else lane.worker.terminate();
    }
    lanes.clear();
  }
  return Object.freeze({ supports, build, adjust, timing, dispose });
}
