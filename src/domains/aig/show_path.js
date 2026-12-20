import { buildPathIndex } from "../../analysis/path_query.js";
import { buildAigEndpoints, completeEndpointRead, needsSlicedAigEndpoints, rankAigEndpoints } from "./path_endpoints.js";

const indexes = new WeakMap();
export function aigPathIndex(model) {
  return indexes.get(model) || completeEndpointRead(buildAigPathIndex(model));
}

export function prepareAigPathIndex(model, execute, signal) {
  if (!execute || indexes.has(model) || !needsSlicedAigEndpoints(model)) return null;
  return execute(buildAigPathIndex(model), { signal });
}

function* buildAigPathIndex(model) {
  if (indexes.has(model)) return indexes.get(model);
  const endpoints = yield* buildAigEndpoints(model);
  function vertexFor(node) {
    const { label, sourceId, kind } = endpoints.get(node.id);
    const identity = [sourceId !== label && sourceId, kind].filter(Boolean).join(" · ");
    return { id: node.id, displayId: node.id, label, identity, cost: Number(node.kind === "and"), boundary: node.kind === "po" ? "output" : null };
  }
  const index = yield* buildPathIndex(model.nodes, model.edges, endpoints, [], {
    vertexFor, arcFor: edge => ({ source: edge.source, target: edge.target, wire: edge.id })
  });
  index.matches = term => completeEndpointRead(rankAigEndpoints(endpoints, term)).rows();
  indexes.set(model, index);
  return index;
}
