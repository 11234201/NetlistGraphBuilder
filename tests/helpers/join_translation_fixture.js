import { finalizeLayoutGraph } from "../../src/layout/layoutValidator.js";
import { getConnectionPoint } from "../../src/layout/nodeGeometry.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { routedLegacyJoinCollection } from "./legacy_join_fixture.js";

// The upper tap's stretched last segment would hit a small obstacle.
// Starting above that obstacle allows a later bend with no excess length.
export function obstructedJoinFixture(inputY, count = 1) {
  const graph = routedLegacyJoinCollection(count);
  const node = id => graph.nodes.find(n => n.id === id);
  for (const edge of graph.edges.filter(e => e.id.endsWith(":trunk"))) {
    const join = node(edge.source), target = node(edge.target);
    target.ports[0] = { ...target.ports[0], side: "left", x: 0, y: target.height / 2 };
    edge.points = [getConnectionPoint(join, edge.sourcePin, "source"),
      getConnectionPoint(target, edge.targetPin, "target")];
  }
  node("00:a").y = inputY - 10;
  const tap = graph.edges.find(edge => edge.id === "00:join:tap0");
  tap.points[0].y = tap.points[1].y = inputY;
  graph.nodes.push({ id: "blocker", kind: "cell", x: 296, y: 30, width: 14, height: 10, ports: [] });
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}
