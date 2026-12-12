import { runWorkerTask } from "../../foundation/worker_task.js";
import { serializeGoldenRequest } from "./golden_export_request.js";

export function serializeGolden(graph, options, { signal, onProgress, svgParts,
  workerFactory = typeof Worker === "function" ? () => new Worker(new URL("./golden_export_worker.js", import.meta.url), { type: "module" }) : null } = {}) {
  // Neither document IR, search indexes, nor unrelated workspace artifacts
  // are sent. Ordinary saves intentionally never touch routes or quality.
  const project = source => ({
    moduleName: source.moduleName, moduleDisplayName: source.moduleDisplayName, nodes: source.nodes,
    ...(options.diagnostics && { edges: source.edges, wireRoutes: source.wireRoutes })
  });
  const projected = project(graph);
  const baseGraph = options.diagnostics && options.baseGraph;
  const request = { graph: projected, ...(options.diagnostics && svgParts && { svgParts }), options: { ...options,
    ...(baseGraph && { baseGraph: baseGraph === graph ? projected : project(baseGraph) }) } };
  return runWorkerTask(request, {
    signal, onProgress, workerFactory, runInline: serializeGoldenRequest,
    finish(reply) {
      // Check the response envelope without parsing the entire file on the UI.
      if (reply?.kind !== "netlist-layout-golden" || reply.moduleName !== projected.moduleName ||
          reply.diagnostics !== (options.diagnostics === true) || typeof reply.text !== "string" ||
          !reply.text.startsWith("{") || !reply.text.endsWith("}")) {
        throw Object.assign(new Error("Invalid Golden export Worker reply"), { code: "golden.invalid-export-reply" });
      }
      return reply.text;
    }
  });
}
