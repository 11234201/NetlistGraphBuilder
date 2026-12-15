import { pathDistanceData } from "../analysis/path_query.js";
import { requirePathLevels } from "../contracts/show_path.js";
import { SEARCH_FIRST_NODE_THRESHOLD } from "../domains/netlist/netlist_graph_projection.js";
import { requestWorker, workerAbortError } from "../foundation/worker_request.js";

// One panel is shared by Single and Compare. Keep one lazy lookup Worker,
// independent of either layout job, and never send a published scene or path
// closure. A side switch invalidates the relevant source by object identity.
export function createPathLookupRuntime(createWorker, idleMs = 30000) {
  let lane, timer, queue = Promise.resolve();
  function release() {
    clearTimeout(timer);
    lane?.worker.terminate();
    lane = null;
  }
  async function run(owner, query, { signal, onProgress, isCurrent }) {
    if (signal?.aborted || isCurrent?.() === false) throw workerAbortError();
    if (query.kind === "release-scan" && !lane) return;
    const source = {};
    if (query.kind === "distances") requirePathLevels(owner.path);
    if (query.kind === "distances" && lane?.reader !== owner.path.fromStart) {
      source.distances = pathDistanceData(owner.path.fromStart);
      // An unregistered reader must never reuse a previous local reader.
      if (!source.distances) return owner.path.fromStart(query.id);
    }
    clearTimeout(timer);
    lane ??= { worker: createWorker() };
    const hierarchy = query.acrossHierarchy || query.kind === "timing" || query.kind === "resolve";
    if (hierarchy && owner.design && (lane.modules !== owner.design.modules || lane.scope !== owner.scope)) {
      Object.assign(source, { design: owner.design, documentId: owner.documentId, rootModuleName: owner.rootModuleName });
      lane.modules = owner.design.modules;
      lane.scope = owner.scope;
    }
    if (query.kind === "distances") lane.reader = owner.path.fromStart;
    else if (lane.full !== owner.full && !query.acrossHierarchy && !["timing", "release-scan"].includes(query.kind)) {
      source.full = owner.full;
      lane.full = owner.full;
    }
    try {
      const result = await requestWorker(lane.worker, { source, query }, { signal, onProgress, keepAlive: true });
      timer = setTimeout(release, idleMs);
      return result;
    } catch (error) {
      // requestWorker terminates failed or aborted workers.
      lane = null;
      if (error.code === "AMBIGUOUS_ENDPOINT") error.candidates = error.pathContext?.candidates;
      throw error;
    }
  }
  return {
    request(owner, query, options = {}) {
      // requestWorker owns the event handlers for exactly one request. Do
      // not let a background label read replace an explicit command's reply.
      const result = queue.then(() => run(owner, query, options));
      queue = result.catch(() => {});
      return result;
    },
    release
  };
}

const panel = typeof Worker === "function" && createPathLookupRuntime(() =>
  new Worker(new URL("./show_path_worker.js", import.meta.url), { type: "module" }));

export function pathLookupFor(owner) {
  if (!panel) return null;
  // Keep tiny single-module selections immediate. In a hierarchy even a
  // small visible module can lead to a much larger occurrence catalog.
  if (owner.design?.modules?.length === 1 &&
      owner.full.nodes.length + owner.full.edges.length <= SEARCH_FIRST_NODE_THRESHOLD) return null;
  const lookup = (query, options) => panel.request(owner, query, options);
  lookup.releaseScan = stream => panel.request(owner, { kind: "release-scan", stream });
  return lookup;
}
