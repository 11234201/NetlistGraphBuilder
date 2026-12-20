import { createPathIndex } from "../../analysis/path_query.js";
import { buildAigEndpoints, completeEndpointRead, rankAigEndpoints } from "./path_endpoints.js";

const indexes = new WeakMap();
export function aigPathIndex(model) {
  if (indexes.has(model)) return indexes.get(model);
  const endpoints = completeEndpointRead(buildAigEndpoints(model));
  const vertices = model.nodes.map((node) => {
    const { label, sourceId, kind } = endpoints.get(node.id);
    const identity = [sourceId !== label && sourceId, kind].filter(Boolean).join(" · ");
    return { id: node.id, displayId: node.id, label, identity, cost: Number(node.kind === "and"), boundary: node.kind === "po" ? "output" : null };
  });
  const index = createPathIndex(vertices, model.edges.map((e) => ({ source: e.source, target: e.target, wire: e.id })), endpoints);
  index.matches = term => completeEndpointRead(rankAigEndpoints(endpoints, term)).rows();
  indexes.set(model, index);
  return index;
}
