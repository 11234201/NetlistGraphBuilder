import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { requestWorker, workerAbortError } from "../../foundation/worker_request.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../layout/providerDefaults.js";
import { getProviderModuleSource } from "./provider_source_registry.js";
import { restoreNetlistScene } from "./netlist_scene.js";
import { createStartDistanceReader } from "../../analysis/path_query.js";

// Single and the two Compare panes have independent lifetimes. Aborting one
// computation must not evict the other side's document or publish a stale reply.
export function createWorkspaceComputeRuntime(createWorker) {
  if (!createWorker) return null;
  const lanes = new Map();
  function supports({ module, layoutProvider }) {
    return module && !getProviderModuleSource(module) && layoutProvider?.executionMode === "async" &&
      layoutProvider.id === DEFAULT_LAYOUT_PROVIDER_ID;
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
      const result = await requestWorker(lane.worker, makeRequest(lane), { signal, keepAlive: true, onProgress: input.onProgress });
      replied = true;
      if (!result?.graph || !result.scene) throw new Error("Missing computed workspace");
      // The private paint index contains typed buffers. It belongs to the
      // restored scene closure, never to the public immutable graph snapshot.
      const { scene, distanceData, ...workspace } = result;
      if (workspace.graph.path) {
        const read = input.autoGraph?.path?.fromStart || createStartDistanceReader(distanceData);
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
  function build(input) {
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
  function adjust(input) {
    const { signal, onProgress, ...options } = input;
    if (options.autoGraph?.path) {
      const { fromStart, ...path } = options.autoGraph.path;
      options.autoGraph = { ...options.autoGraph, path };
    }
    return run("adjust", input, () => ({ kind: "adjust", options }));
  }
  function dispose() {
    for (const lane of lanes.values()) {
      if (lane.controller) lane.controller.abort();
      else lane.worker.terminate();
    }
    lanes.clear();
  }
  return Object.freeze({ supports, build, adjust, dispose });
}
