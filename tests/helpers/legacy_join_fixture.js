import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { finalizeLayoutGraph } from "../../src/layout/layoutValidator.js";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";

export function legacyJoinFixture(providerId = DEFAULT_LAYOUT_PROVIDER_ID) {
  const fixed = value => ({ ...value, portLayout: { mode: "fixed" } });
  const nodes = [
    fixed({ id: "a", kind: "input", label: "a", x: 0, y: 20, width: 20, height: 20,
      ports: [{ pin: "a", direction: "output", side: "right", x: 20, y: 10 }] }),
    fixed({ id: "b", kind: "input", label: "b", x: 0, y: 80, width: 20, height: 20,
      ports: [{ pin: "b", direction: "output", side: "right", x: 20, y: 10 }] }),
    fixed({ id: "join", kind: "wiring", gateKind: "join", label: "join", x: 200, y: 30, width: 20, height: 30,
      ports: [{ pin: "tap0", direction: "input", side: "left", x: 0, y: 8 },
        { pin: "tap1", direction: "input", side: "left", x: 0, y: 22 },
        { pin: "joined", direction: "output", side: "right", x: 20, y: 15 }],
      busAdapter: { nodeId: "target", commonPin: "joined", taps: [{ pin: "tap0", net: "a" }, { pin: "tap1", net: "b" }] } }),
    fixed({ id: "target", kind: "cell", label: "target", x: 400, y: 30, width: 40, height: 30,
      ports: [{ pin: "A", direction: "input", side: "top", x: 20, y: 0 }] })
  ];
  const edge = (id, source, target, sourcePin, targetPin, net, points) => ({ id, source, target,
    sourcePin, targetPin, net, showLabel: false, routeStatus: "routed", points: points.map(([x, y]) => ({ x, y })) });
  return { moduleName: "legacy_join_camera", nodes, edges: [
    edge("join:tap0", "a", "join", "a", "tap0", "a", [[20, 30], [100, 30], [100, 38], [200, 38]]),
    edge("join:tap1", "b", "join", "b", "tap1", "b", [[20, 90], [100, 90], [100, 52], [200, 52]]),
    edge("join:trunk", "join", "target", "joined", "A", "joined", [[220, 45], [260, 45], [260, 0], [420, 0], [420, 30]])
  ], width: 700, height: 500, busProjection: true, layoutProvider: providerId };
}

export function routedLegacyJoinFixture() {
  const graph = legacyJoinFixture();
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}

export function routedLegacyJoinCollection(count) {
  const nodes = [], edges = [];
  for (let group = 0; group < count; group++) {
    const graph = legacyJoinFixture(), prefix = String(group).padStart(2, "0"), id = value => `${prefix}:${value}`;
    nodes.push(...graph.nodes.map(node => ({ ...node, id: id(node.id), y: node.y + group * 200,
      ...(node.busAdapter ? { busAdapter: { ...node.busAdapter, nodeId: id(node.busAdapter.nodeId),
        taps: node.busAdapter.taps.map(tap => ({ ...tap, net: id(tap.net) })) } } : {}) })));
    edges.push(...graph.edges.map(edge => ({ ...edge, id: id(edge.id), source: id(edge.source), target: id(edge.target), net: id(edge.net),
      points: edge.points.map(point => ({ ...point, y: point.y + group * 200 })) })));
  }
  const graph = { ...legacyJoinFixture(), nodes, edges, height: 500 + count * 200 };
  graph.wireRoutes = buildWireRoutes(edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}

export function routedLegacyTwoComponentFixture() {
  const graph = legacyJoinFixture();
  graph.nodes.push({ id: "island:a", kind: "input", label: "island:a", x: 1000, y: 400, width: 20, height: 20,
    portLayout: { mode: "fixed" }, ports: [{ pin: "A", direction: "output", side: "right", x: 20, y: 10 }] },
  { id: "island:y", kind: "output", label: "island:y", x: 1200, y: 400, width: 20, height: 20,
    portLayout: { mode: "fixed" }, ports: [{ pin: "Y", direction: "input", side: "left", x: 0, y: 10 }] });
  graph.edges.push({ id: "island:edge", source: "island:a", target: "island:y", sourcePin: "A", targetPin: "Y",
    net: "island:net", showLabel: false, routeStatus: "routed", points: [{ x: 1020, y: 410 }, { x: 1200, y: 410 }] });
  graph.width = 1300; graph.height = 600;
  graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
  return finalizeLayoutGraph(graph);
}
