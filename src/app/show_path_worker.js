import { createStartDistanceReader } from "../analysis/path_query.js";
import { netlistPathIndex } from "../domains/netlist/show_path.js";
import { serveWorker } from "../foundation/worker_request.js";
import { createEndpointScan, resolvePathEndpoint, resolveTimingPath } from "../search/path_endpoint_search.js";
import { createCrossHierarchyEndpointPicker } from "./cross_hierarchy_path_workspace.js";

let full, hierarchy, distances;
const scan = createEndpointScan();
serveWorker(self, ({ source, query }, progress) => {
  if (source?.full || source?.design) scan.release();
  if (source?.full) full = source.full;
  if (source?.design) hierarchy = createCrossHierarchyEndpointPicker(source.design, source.documentId, source.rootModuleName);
  if (source?.distances) distances = createStartDistanceReader(source.distances);
  const owner = { index: () => netlistPathIndex(full), hierarchy };
  progress({ phase: "query", detail: query.kind === "distances" ? "Tracing distances" : "Finding endpoints" });
  switch (query.kind) {
    case "find": return scan.read(owner, query);
    case "release-scan": return scan.release(query.stream);
    case "resolve": {
      try { return query.names.map(name => resolvePathEndpoint(owner, name, query.root)); }
      catch (error) {
        if (error.code === "AMBIGUOUS_ENDPOINT") error.pathContext = { candidates: error.candidates };
        throw error;
      }
    }
    case "timing": return resolveTimingPath(hierarchy, query.path);
    case "ref": return owner.index().resolveEndpoint(query.ref);
    case "labels": return query.keys.map(key => owner.index().endpoints.get(key)?.label || key);
    case "distances": return distances(query.id);
    default: throw new Error("Unknown Show Path lookup");
  }
});
