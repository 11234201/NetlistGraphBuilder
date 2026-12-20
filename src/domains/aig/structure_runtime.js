import { createStructureWorkerRuntime } from "../../analysis/structure_worker_runtime.js";

export function createAigStructureRuntime(model, options = {}) {
  // The Inspector owns names, source locations, CI fields and Level reports.
  // A distinct edge id per input slot preserves repeated and inverted fanins.
  const topology = {
    nodes: model.nodes.map(({ id, kind, level }) => ({ id, kind, level })),
    edges: model.edges.map(({ id, source, target, inverted }) => ({ id, source, target, inverted }))
  };
  return createStructureWorkerRuntime(topology, {
    workerFactory: () => new Worker(new URL("./structure_worker.js", import.meta.url), { type: "module" }),
    ...options
  });
}
