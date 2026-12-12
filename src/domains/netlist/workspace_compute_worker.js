import { serveWorker } from "../../foundation/worker_request.js";
import { getLayoutProvider } from "../../layout/layoutProvider.js";
import { compileNetlistSceneData } from "./netlist_scene.js";
import { pathDistanceData } from "../../analysis/path_query.js";
import { projectProviderTiming } from "./provider_timing_projection.js";

// The app bootstrap supplies the same pipeline used by Node and the browser.
// Each lane retains only its current document and a bounded derived cache.
export function installWorkspaceComputeWorker(port, { build, buildSide, adjust, createCache }) {
  let resident;
  serveWorker(port, async (request, onProgress) => {
    const sceneFactory = (graph, options) => {
      onProgress({ phase: "scene", detail: "Compiling scene" });
      return compileNetlistSceneData(graph, options);
    };
    if (request.kind === "adjust") {
      const { autoGraph, ...options } = request.options;
      onProgress({ phase: "adjust", detail: "Updating routes" });
      const graph = adjust(autoGraph, options);
      return { graph, scene: sceneFactory(graph, { presentationPolicy: options.presentationPolicy }) };
    }
    if (request.kind === "timing") {
      const { dataset, timingOptions, presentationPolicy, ...graphs } = request.options;
      onProgress({ phase: "timing", detail: "Matching live timing" });
      const result = projectProviderTiming(graphs, dataset, timingOptions);
      return { ...result, scene: sceneFactory(result.graph, { presentationPolicy }) };
    }
    const { scope, sources, moduleName, provider, options } = request;
    if (sources) {
      const modules = new Map(sources.moduleLibrary.map(module => [module.name, module]));
      resident = { scope, sources, modules, artifactCache: createCache() };
    }
    if (!resident || resident.scope !== scope || !resident.modules.has(moduleName)) {
      throw new Error("Workspace document is stale or module is missing");
    }
    for (const key of ["timing", "cellLibrary"]) {
      if (Object.hasOwn(options, key)) resident.sources[key] = options[key];
    }
    onProgress(resident.sources.timing
      ? { phase: "timing", detail: "Matching timing" }
      : { phase: "query", detail: "Preparing netlist" });
    const result = await (options.compareQuery ? buildSide : build)({
      ...resident.sources, ...options, module: resident.modules.get(moduleName),
      artifactCache: resident.artifactCache, layoutProvider: getLayoutProvider(provider),
      nativeLayered: { yieldControl: () => {} }, onProgress, sceneFactory
    });
    if (result.providerRequest || !result.graph.path) return result;
    const distanceData = pathDistanceData(result.graph.path.fromStart);
    const transferable = graph => {
      if (!graph?.path) return graph;
      const { fromStart, ...path } = graph.path;
      return { ...graph, path };
    };
    return { ...result, distanceData, sourceGraph: transferable(result.sourceGraph),
      graph: transferable(result.graph), autoGraph: transferable(result.autoGraph) };
  });
}
