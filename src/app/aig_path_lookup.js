import { runCooperativeTask } from "../application/cooperative_task.js";
import { SHOW_PATH_POLICY } from "../contracts/show_path.js";
import { buildAigEndpoints, rankAigEndpoints } from "../domains/aig/path_endpoints.js";
import { resolvePathEndpoint } from "../search/path_endpoint_search.js";

const readers = new WeakMap();
const IMMEDIATE_OBJECTS = 500;

// One sequential picker per projection. A command reads its own page and
// never consumes a pending UI cursor. Scope changes retire both the cursor
// and the partial result before either can reach the panel.
export function aigPathLookupFor(workspace) {
  const model = workspace.document.model.model;
  if (model.nodes.length + model.edges.length <= IMMEDIATE_OBJECTS) return null;
  if (!readers.has(workspace)) readers.set(workspace, createAigPathLookup(model, workspace.path));
  return readers.get(workspace);
}

export function createAigPathLookup(model, path, yieldControl) {
  let scan;
  async function lookup(query, { signal, isCurrent } = {}) {
    function check() {
      if (signal?.aborted || isCurrent?.() === false) throw new DOMException("Endpoint lookup superseded", "AbortError");
    }
    function* read() {
      check();
      if (query.kind === "distances") return path.fromStart(query.id);
      const endpoints = yield* buildAigEndpoints(model);
      if (query.kind === "labels") return query.keys.map(key => endpoints.get(key)?.label || key);
      if (query.kind === "resolve") {
        const owner = { index: () => ({ endpoints }) };
        return query.names.map(name => resolvePathEndpoint(owner, name));
      }
      if (query.kind !== "find") throw new Error("Unknown AIG endpoint request");
      const { term, stream, page } = query;
      const size = SHOW_PATH_POLICY.pageSize;
      let ranked = stream != null && scan?.stream === stream && scan.term === term && scan.ranked;
      if (!ranked) ranked = yield* rankAigEndpoints(endpoints, term);
      check();
      const rows = [];
      for (const row of ranked.rows(page * size)) {
        rows.push(row);
        if (rows.length > size) break;
      }
      if (stream != null) scan = rows.length > size ? { term, stream, ranked } : null;
      return rows;
    }
    return runCooperativeTask(read(), { signal, yieldControl, onProgress: check });
  }
  lookup.releaseScan = async stream => { if (scan?.stream === stream) scan = null; };
  return lookup;
}
